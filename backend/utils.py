from __future__ import annotations

import base64
import json
import os
import re
import threading
import time

import requests
from yt_dlp import YoutubeDL
from mutagen.easyid3 import EasyID3
from mutagen.id3 import APIC, ID3
from mutagen.mp3 import MP3
from flask import Response, stream_with_context

from audio_client import PlaylistClient
from config import progress_store, scrape_job_progress, CANCELLED_TRACKS, CANCELLED_PLAYLIST_JOBS, _playlist_client, WARP_PROXY_URL

_DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/120.0.0.0 Safari/537.36"
)


def _get_proxy_url() -> str:
    """Return the WARP proxy URL.

    All network calls must use WARP. There is no direct fallback, so this
    function always returns a proxy URL (config default is 127.0.0.1:4000).
    """
    return WARP_PROXY_URL


def _get_proxy_for_requests() -> dict[str, str]:
    proxy_url = _get_proxy_url()
    return {"http": proxy_url, "https": proxy_url}


def _get_proxy_for_ytdlp() -> str:
    return _get_proxy_url()


_WARP_VERIFY_LOCK = threading.Lock()
_WARP_VERIFY_CACHE = {"ts": 0.0, "works": False, "warp_on": False}
_WARP_VERIFY_TTL = 25.0
_WARP_TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace"


def warp_proxy_status(force: bool = False) -> dict:
    """Return cached WARP proxy status without calling warp-cli or opening
    bare TCP connections.

    A real HTTP request through the proxy (Cloudflare trace) both validates
    that the proxy is usable and confirms WARP egress. Bare socket probes and
    repeated `warp-cli status` calls caused noisy daemon warnings, so status
    is cached and shared between /api/health and /api/warp-status.
    """
    now = time.time()
    works = False
    warp_on = False
    with _WARP_VERIFY_LOCK:
        cached = _WARP_VERIFY_CACHE
        if not force and cached["ts"] > 0 and (now - cached["ts"]) < _WARP_VERIFY_TTL:
            works = bool(cached["works"])
            warp_on = bool(cached["warp_on"])
            fresh = True
        else:
            fresh = False
    if not fresh:
        try:
            resp = requests.get(
                _WARP_TRACE_URL,
                proxies=_get_proxy_for_requests(),
                headers={"User-Agent": _DEFAULT_USER_AGENT},
                timeout=5,
            )
            works = resp.status_code == 200
            warp_on = works and "warp=on" in resp.text.lower()
        except Exception:
            works = False
            warp_on = False
        with _WARP_VERIFY_LOCK:
            _WARP_VERIFY_CACHE["ts"] = time.time()
            _WARP_VERIFY_CACHE["works"] = works
            _WARP_VERIFY_CACHE["warp_on"] = warp_on
    connected = bool(works and warp_on)
    return {
        "connected": connected,
        "socket": connected,
        "proxyWorks": works,
        "warpOn": warp_on,
        "proxy": _get_proxy_url(),
    }


_LOGGED_WARP_ACTIONS: set[str] = set()
_LOGGED_WARP_ACTIONS_LOCK = threading.Lock()


def _log_warp_context(action: str):
    # No network probe here: the actual request immediately following this
    # log goes through the WARP proxy anyway, and bare socket probes make the
    # WARP daemon emit "Socks greeting failed" warnings.
    #
    # Log once per action per process. Hot paths such as get_yt_info are called
    # once per track during scraping/discover refresh, and logging the same
    # proxy line thousands of times drowned out the useful request logs.
    with _LOGGED_WARP_ACTIONS_LOCK:
        if action in _LOGGED_WARP_ACTIONS:
            return
        _LOGGED_WARP_ACTIONS.add(action)
    print(f"[WARP Proxy] {action} - via {_get_proxy_url()}", flush=True)

# YouTube search result cache: avoids re-searching the same track
_YT_CACHE: dict[str, tuple[str, str, float]] = {}
_YT_CACHE_LOCK = threading.Lock()
_YT_CACHE_TTL = 3600 * 6


def _yt_cache_key(title: str, artists: str) -> str:
    return f"{title.strip().lower()}|{artists.strip().lower()}"


def _yt_cache_get(title: str, artists: str) -> tuple[str, str] | None:
    key = _yt_cache_key(title, artists)
    with _YT_CACHE_LOCK:
        entry = _YT_CACHE.get(key)
        if entry and (time.time() - entry[2]) < _YT_CACHE_TTL:
            return entry[0], entry[1]
    return None


def _yt_cache_set(title: str, artists: str, thumbnail: str, video_url: str) -> None:
    key = _yt_cache_key(title, artists)
    with _YT_CACHE_LOCK:
        _YT_CACHE[key] = (thumbnail, video_url, time.time())
        if len(_YT_CACHE) > 2000:
            cutoff = time.time() - _YT_CACHE_TTL
            stale = [k for k, v in _YT_CACHE.items() if v[2] < cutoff]
            for k in stale:
                del _YT_CACHE[k]


def _youtube_extractor_args():
    # Let yt-dlp pick its default (currently tv_samsung/visionos) clients.
    # The previous web/web_embedded + formats=missing_pot setup only returned
    # storyboard (mhtml) formats and 403/404 googlevideo URLs.
    return {
        "youtube": {
            "player_client": ["default"],
        }
    }


class _QuietYTDLPLogger:
    def debug(self, *args, **kwargs):
        pass

    def info(self, *args, **kwargs):
        pass

    def warning(self, *args, **kwargs):
        pass

    def error(self, *args, **kwargs):
        pass


def _clean_ytdlp_error(exc: Exception) -> str:
    message = str(exc)
    lowered = message.lower()
    if "sign in to confirm you're not a bot" in lowered or "sign in to confirm you\u2019re not a bot" in lowered:
        return "YouTube blocked anonymous access for this video."
    if "http error 429" in lowered or "too many requests" in lowered:
        return "YouTube rate-limited the request."
    if "requested format is not available" in lowered:
        return "No streamable audio format is available for this video."
    if "only images are available for download" in lowered:
        return "YouTube only exposed image data for this video."
    return message


def _best_thumbnail_url(thumbnails, fallback=""):
    if not isinstance(thumbnails, list):
        return fallback or ""

    best_url = ""
    best_score = -1

    for thumb in thumbnails:
        if not isinstance(thumb, dict):
            continue
        url = thumb.get("url", "")
        if not url:
            continue
        width = thumb.get("width") or 0
        height = thumb.get("height") or 0
        try:
            score = int(width) * int(height)
        except (TypeError, ValueError):
            score = 0
        if score >= best_score:
            best_score = score
            best_url = url

    return best_url or fallback or ""


_AUDIO_CONTENT_TYPES = {
    "m4a": "audio/mp4",
    "mp4": "audio/mp4",
    "webm": "audio/webm",
    "ogg": "audio/ogg",
    "opus": "audio/ogg",
    "mp3": "audio/mpeg",
    "aac": "audio/aac",
}


def _audio_content_type(fmt) -> str:
    ext = str((fmt or {}).get("ext") or "").lower()
    return _AUDIO_CONTENT_TYPES.get(ext, "audio/webm")


def _is_storyboard_format(fmt: dict) -> bool:
    ext = str(fmt.get("ext") or "").lower()
    format_id = str(fmt.get("format_id") or "").lower()
    protocol = str(fmt.get("protocol") or "").lower()
    if ext in ("mhtml", "json"):
        return True
    if format_id.startswith("sb"):
        return True
    if protocol in ("mhtml", "json"):
        return True
    return False


def _is_direct_http_audio_url(fmt: dict) -> bool:
    url = str(fmt.get("url") or "")
    if not url.lower().startswith(("http://", "https://")):
        return False
    protocol = str(fmt.get("protocol") or "").lower()
    bare_url = url.split("?", 1)[0].lower()
    if "m3u8" in protocol or "dash" in protocol or bare_url.endswith((".m3u8", ".mpd")):
        return False
    return True


def _pick_audio_format(formats):
    """Pick the best directly streamable audio format.

    Explicitly rejects storyboards/image-only entries (``sb*`` / ``mhtml``),
    HLS/DASH manifests, and video-only formats. Audio-only HTTPS formats are
    preferred; muxed formats are only a last resort and must actually contain
    an audio codec.
    """
    candidates = []
    for order, fmt in enumerate(formats or []):
        if not isinstance(fmt, dict):
            continue
        if not fmt.get("url") or _is_storyboard_format(fmt):
            continue
        if not _is_direct_http_audio_url(fmt):
            continue
        ext = str(fmt.get("ext") or "").lower()
        vcodec = str(fmt.get("vcodec") or "").lower()
        acodec = str(fmt.get("acodec") or "").lower()
        has_video = vcodec not in ("", "none")
        has_audio_codec = acodec not in ("", "none")
        if not has_audio_codec:
            # A few muxed/audio formats omit acodec in metadata; accept them
            # only when there is no video stream and they look like audio.
            if has_video or ext not in ("m4a", "webm", "mp4", "ogg", "opus", "mp3", "aac"):
                continue
            if not (fmt.get("abr") or fmt.get("tbr")):
                continue
        is_audio_only = not has_video
        abr = 0.0
        for key in ("abr", "tbr"):
            try:
                value = float(fmt.get(key) or 0)
            except (TypeError, ValueError):
                value = 0.0
            if value > 0:
                abr = value
                break
        ext_rank = 2 if ext in ("m4a", "mp4", "mp3") else 1 if ext in ("webm", "ogg", "opus") else 0
        score = (1 if is_audio_only else 0, ext_rank, abr, order)
        candidates.append((score, fmt))

    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates[0][1]


_SEARCH_CACHE: dict[tuple[str, int], tuple[float, list[dict]]] = {}
_SEARCH_CACHE_LOCK = threading.Lock()
_SEARCH_CACHE_TTL = 60.0
_YT_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
# Long mixes / "playlist" uploads and 24/7 radio streams are not individual
# songs and the live ones cannot be proxied as a direct audio stream anyway.
_YT_SEARCH_MAX_DURATION_SECONDS = 20 * 60


def _is_song_search_result(entry) -> bool:
    """Filter YouTube search entries down to regular, playable song videos."""
    if not isinstance(entry, dict):
        return False
    # Skip playlist/channel search results; keep plain video entries.
    if entry.get("_type") not in (None, "url", "video"):
        return False
    ie_key = entry.get("ie_key")
    if ie_key and ie_key not in ("Youtube", "YoutubeIE"):
        return False
    vid = str(entry.get("id") or "")
    if not _YT_VIDEO_ID_RE.match(vid):
        return False
    live_status = str(entry.get("live_status") or "").lower()
    if entry.get("is_live") or live_status in ("is_live", "is_upcoming", "post_live"):
        return False
    try:
        duration = float(entry.get("duration"))
    except (TypeError, ValueError):
        return False
    if duration <= 0 or duration > _YT_SEARCH_MAX_DURATION_SECONDS:
        return False
    return True


def search_youtube_tracks(query: str, limit: int = 15) -> list[dict]:
    """Search YouTube for songs (flat extraction, single fast round-trip)."""
    query = (query or "").strip()
    if not query:
        return []
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = 15
    limit = max(1, min(limit, 30))

    cache_key = (query.lower(), limit)
    with _SEARCH_CACHE_LOCK:
        cached = _SEARCH_CACHE.get(cache_key)
        if cached and (time.time() - cached[0]) < _SEARCH_CACHE_TTL:
            return [dict(track) for track in cached[1]]

    _log_warp_context("search_tracks")
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "skip_download": True,
        "extract_flat": "in_playlist",
        "extractor_args": _youtube_extractor_args(),
        "remote_components": ["ejs:github"],
        "proxy": _get_proxy_for_ytdlp(),
        "socket_timeout": 20,
        "cachedir": False,
        "logger": _QuietYTDLPLogger(),
    }
    # Fetch extra entries so filtering live streams/long mixes still leaves
    # enough real song results up to `limit`.
    fetch_limit = min(50, max(limit * 2, limit + 10))
    info = extract_info(f"ytsearch{fetch_limit}:{query}", opts, download=False)
    entries = info.get("entries") or [] if isinstance(info, dict) else []

    tracks = []
    skipped = 0
    for entry in entries:
        if len(tracks) >= limit:
            break
        if not _is_song_search_result(entry):
            skipped += 1
            continue
        vid = entry.get("id") or ""
        entry_url = entry.get("url") or entry.get("webpage_url") or ""
        if not str(entry_url).startswith("http"):
            entry_url = f"https://www.youtube.com/watch?v={vid}"
        thumbnail = _best_thumbnail_url(
            entry.get("thumbnails") or [],
            entry.get("thumbnail") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
        )
        if not thumbnail:
            thumbnail = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
        try:
            duration_ms = int(float(entry.get("duration") or 0) * 1000)
        except (TypeError, ValueError):
            duration_ms = 0
        tracks.append({
            "id": f"yt_{vid}",
            "title": entry.get("title") or "Unknown Track",
            "artists": entry.get("channel") or entry.get("uploader") or entry.get("creator") or "",
            "album": "",
            "cover": thumbnail,
            "releaseDate": "",
            "downloadLink": "",
            "sourceUrl": f"https://www.youtube.com/watch?v={vid}",
            "durationMs": duration_ms,
        })

    with _SEARCH_CACHE_LOCK:
        _SEARCH_CACHE[cache_key] = (time.time(), [dict(track) for track in tracks])
        if len(_SEARCH_CACHE) > 200:
            cutoff = time.time() - _SEARCH_CACHE_TTL
            for key in [k for k, v in _SEARCH_CACHE.items() if v[0] < cutoff]:
                _SEARCH_CACHE.pop(key, None)
    print(
        f"[Search] '{query}' (limit={limit}) -> {len(tracks)} results "
        f"(filtered {skipped} live/long/non-video entries)",
        flush=True,
    )
    return tracks


def _run_ytdl_once(source, base_opts, download=False):
    ydl_opts = dict(base_opts)
    ydl_opts["quiet"] = True
    ydl_opts["no_warnings"] = True
    ydl_opts["logger"] = _QuietYTDLPLogger()
    with YoutubeDL(ydl_opts) as ydl:
        return ydl.extract_info(source, download=download)


def extract_info(source, base_opts, download=False):
    try:
        return _run_ytdl_once(source, base_opts, download=download)
    except Exception as exc:
        raise RuntimeError(_clean_ytdlp_error(exc))


def extract_info_with_tracking(source, base_opts, download=False):
    """Extract info and return (info, None) for interface compatibility."""
    return _run_ytdl_once(source, base_opts, download=download), None


def http_get(url, **kwargs):
    kwargs.setdefault("proxies", _get_proxy_for_requests())
    return requests.get(url, **kwargs)


def get_yt_info(track_title, artists):
    cached = _yt_cache_get(track_title, artists)
    if cached:
        return cached
    try:
        _log_warp_context("get_yt_info")
        search_query = f"ytsearch1:{track_title} {artists} audio"
        base_opts = {
            "quiet": True,
            "noplaylist": True,
            "skip_download": True,
            "extractor_args": _youtube_extractor_args(),
            "remote_components": ["ejs:github"],
            "proxy": _get_proxy_for_ytdlp(),
        }
        info = extract_info(search_query, base_opts, download=False)
        if 'entries' in info and info['entries']:
            info = info['entries'][0]

        video_id = info.get('id', '')
        video_url = f"https://www.youtube.com/watch?v={video_id}" if video_id else ""

        thumbnail = _best_thumbnail_url(info.get("thumbnails", []), info.get("thumbnail") or "")

        _yt_cache_set(track_title, artists, thumbnail, video_url)
        return thumbnail, video_url
    except Exception as e:
        print(f"[YT] Info fetch failed for '{track_title}' - '{artists}': {e}", flush=True)
        return "", ""


_SPOTIFY_SHORT_RE = re.compile(r'https?://open\.spotify\.com/(?:intl-[a-zA-Z]+/)?s/([a-zA-Z0-9]+)')
_SPOTIFY_CANONICAL_RE = re.compile(r'open\.spotify\.com/(?:intl-[a-zA-Z]+/)?(track|playlist|album)/([a-zA-Z0-9]+)')
# code -> canonical "type/id", so repeated imports of the same shared link
# don't re-hit the network.
_SHORT_LINK_CACHE: dict[str, tuple[str, str]] = {}
_SHORT_LINK_LOCK = threading.Lock()


def _extract_spotify_canonical(text):
    m = _SPOTIFY_CANONICAL_RE.search(text or "")
    if not m:
        return None
    return m.group(1), m.group(2)


def _canonical_from_short_page(html):
    """Pull the real target out of a /s/<code> landing page.

    The page doesn't redirect; it ships a base64 `urlSchemeConfig` blob whose
    JSON holds the canonical `redirectUrl` (and a `spotify://` urlScheme).
    """
    m = re.search(
        r'<script[^>]+id="urlSchemeConfig"[^>]*>([A-Za-z0-9+/=]+)</script>',
        html or "",
    )
    if not m:
        return None
    try:
        padded = m.group(1) + "=" * (-len(m.group(1)) % 4)
        config = json.loads(base64.b64decode(padded).decode("utf-8", "replace"))
    except Exception:
        return None
    for key in ("redirectUrl", "urlScheme"):
        val = config.get(key)
        if isinstance(val, str) and val:
            found = _extract_spotify_canonical(val)
            if found:
                return found
    return None


def resolve_spotify_short_link(url):
    """Expand an open.spotify.com/s/<code> share link to its real target.

    Spotify's Android share sheet hands out short links like
    https://open.spotify.com/s/zuDumlq instead of a /playlist/<id> URL. The
    landing page is JS-driven (no HTTP redirect), so we decode the embedded
    urlSchemeConfig blob, then fall back to sniffing redirects/body.
    Returns (url_type, item_id) or None when the link can't be resolved.
    """
    raw = (url or "").strip()
    m = _SPOTIFY_SHORT_RE.search(raw)
    if not m:
        return None
    code = m.group(1)

    with _SHORT_LINK_LOCK:
        cached = _SHORT_LINK_CACHE.get(code)
    if cached:
        return cached

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/120.0.0.0 Safari/537.36"
        ),
        "Accept-Language": "en-US,en;q=0.9",
    }
    resolved = None
    try:
        resp = requests.get(
            raw,
            headers=headers,
            timeout=15,
            allow_redirects=True,
            proxies=_get_proxy_for_requests(),
        )
        # 1) the JS config blob is the reliable source for /s/ links
        resolved = _canonical_from_short_page(resp.text)
        # 2) final URL / redirect chain
        if not resolved:
            resolved = _extract_spotify_canonical(resp.url)
        if not resolved:
            for hop in list(resp.history) + [resp]:
                resolved = _extract_spotify_canonical(getattr(hop, "url", "") or "")
                if resolved:
                    break
        # 3) last resort: any entity URL in the body
        if not resolved:
            resolved = _extract_spotify_canonical(resp.text)
    except Exception as e:
        print(f"[Spotify] short-link resolve failed for {raw}: {e}", flush=True)

    if resolved:
        print(f"[Spotify] short link {raw} -> {resolved[0]}/{resolved[1]}", flush=True)
        with _SHORT_LINK_LOCK:
            _SHORT_LINK_CACHE[code] = resolved
    else:
        print(f"[Spotify] short link {raw} could not be resolved", flush=True)
    return resolved


def detect_url_service(url):
    url = url.strip()

    m = re.search(r'open\.spotify\.com/(track|playlist)/([a-zA-Z0-9]+)', url)
    if m:
        return 'spotify', m.group(1), m.group(2)

    # Shared short link (Spotify Android share sheet) -> resolve to real target.
    resolved = resolve_spotify_short_link(url)
    if resolved:
        return 'spotify', resolved[0], resolved[1]

    m = re.search(r'(?:youtube\.com/watch\?.*v=|youtu\.be/|music\.youtube\.com/watch\?.*v=|youtube\.com/shorts/)([a-zA-Z0-9_-]{11})', url)
    if m:
        return 'youtube', 'track', m.group(1)

    m = re.search(r'(?:youtube\.com|music\.youtube\.com)/playlist\?.*list=([a-zA-Z0-9_-]+)', url)
    if m:
        return 'youtube', 'playlist', m.group(1)

    m = re.search(r'soundcloud\.com/([a-zA-Z0-9_-]+)/sets/', url)
    if m:
        return 'soundcloud', 'playlist', url

    m = re.search(r'soundcloud\.com/([a-zA-Z0-9_-]+)/([a-zA-Z0-9_-]+)', url)
    if m:
        return 'soundcloud', 'track', url

    return None, None, None


def scrape_external_data(url, service, url_type, progress_job_id=None):
    is_flat = url_type == "playlist"
    base_opts = {
        "quiet": True,
        "skip_download": True,
        "extract_flat": is_flat,
        "extractor_args": _youtube_extractor_args(),
        "remote_components": ["ejs:github"],
        "cachedir": False,
        "proxy": _get_proxy_for_ytdlp(),
    }
    info = extract_info(url, base_opts, download=False)

    if not info:
        raise ValueError(f"Could not fetch data from {url}")

    if url_type == "playlist":
        entries = info.get("entries", [])
        if progress_job_id:
            scrape_job_progress[progress_job_id] = {'total': len(entries), 'completed': 0, 'status': 'scraping'}
        tracks = []
        for i, entry in enumerate(entries):
            if not entry:
                continue
            vid = entry.get("id", "")
            entry_url = entry.get("url") or entry.get("webpage_url") or ""
            if not entry_url and vid:
                if service == "youtube":
                    entry_url = f"https://www.youtube.com/watch?v={vid}"
                elif service == "soundcloud":
                    uploader = entry.get("uploader_id") or entry.get("channel_id") or ""
                    slug = entry.get("title", "").lower().replace(" ", "-") if entry.get("title") else ""
                    if uploader and slug:
                        entry_url = f"https://soundcloud.com/{uploader}/{slug}"

            thumbnail = _best_thumbnail_url(entry.get("thumbnails", []), entry.get("thumbnail", ""))
            if not thumbnail and service == "youtube" and vid:
                thumbnail = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
            if not thumbnail and service == "soundcloud":
                thumbnails = entry.get("thumbnails", [])
                if thumbnails:
                    thumbnail = thumbnails[-1].get("url", "")

            tracks.append({
                "id": vid or entry_url,
                "title": entry.get("title", "Unknown Track"),
                "artists": entry.get("channel") or entry.get("uploader") or "",
                "album": "",
                "cover": thumbnail,
                "releaseDate": "",
                "downloadLink": "",
                "sourceUrl": entry_url,
                # Flat playlist entries usually have no duration, but include it
                # when yt-dlp did resolve one so the client can show lengths.
                "durationMs": int(entry.get("duration") or 0) * 1000,
            })
            if progress_job_id and (i % 5 == 0 or i == len(entries) - 1):
                p = scrape_job_progress.get(progress_job_id)
                if p:
                    p['completed'] = len(tracks)
                    print(
                        f"[Scrape] Job {progress_job_id} progress: {p['completed']}/{p.get('total', len(entries))} tracks scraped",
                        flush=True,
                    )
        playlist_name = info.get("title", f"{service.title()} Playlist")
    else:
        vid = info.get("id", "")
        thumbnail = _best_thumbnail_url(info.get("thumbnails", []), info.get("thumbnail", ""))
        if not thumbnail and service == "youtube" and vid:
            thumbnail = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"

        entry_url = info.get("webpage_url") or url
        artists = info.get("channel") or info.get("uploader") or ""
        tracks = [{
            "id": vid or url,
            "title": info.get("title", "Unknown Track"),
            "artists": artists,
            "album": "",
            "cover": thumbnail,
            "releaseDate": "",
            "downloadLink": "",
            "sourceUrl": entry_url,
            # Single items are fully extracted, so the duration is real.
            "durationMs": int(info.get("duration") or 0) * 1000,
        }]
        playlist_name = f"{info.get('title', 'Track')} - {artists}" if artists else info.get('title', 'Track')

    return playlist_name, tracks


def get_playlist_client():
    global _playlist_client
    if _playlist_client is None:
        _playlist_client = PlaylistClient()
    return _playlist_client


def download_cover(url):
    try:
        if not url: return None, None
        resp = requests.get(url, timeout=10, stream=True, proxies=_get_proxy_for_requests())
        try:
            if resp.status_code == 200:
                content_type = resp.headers.get("Content-Type", "image/jpeg")
                return resp.content, content_type
        finally:
            resp.close()
    except Exception:
        pass
    return None, None


def apply_metadata(filepath, track_title, artists, album, release_date, cover_url):
    try:
        audio = MP3(filepath)
        if audio.tags is None:
            audio.add_tags()
            audio.tags.save(filepath, v2_version=3)

        audio_easy = EasyID3(filepath)
        audio_easy["title"] = track_title or ""
        audio_easy["artist"] = artists or ""
        audio_easy["album"] = album or ""
        audio_easy["date"] = release_date or ""
        audio_easy.save(v2_version=3)

        cover_data, mime_type = download_cover(cover_url)
        if cover_data:
            audio_id3 = ID3(filepath)
            audio_id3["APIC"] = APIC(
                encoding=3,
                mime=mime_type or "image/jpeg",
                type=3,
                desc="Cover",
                data=cover_data
            )
            audio_id3.save(v2_version=3)

    except Exception as e:
        print(f"Failed to write metadata: {e}")


def download_track_logic(track_id, track_title, artists, album, release_date, cover_url, output_dir, job_id=None, source_url=None):
    _log_warp_context("download")
    source = source_url if source_url else f"ytsearch1:{track_title} {artists} audio"
    output_template = os.path.join(output_dir, f"%(title)s.%(ext)s")

    if track_id in CANCELLED_TRACKS:
        CANCELLED_TRACKS.discard(track_id)

    def yt_progress_hook(d):
        if track_id in CANCELLED_TRACKS or (job_id and job_id in CANCELLED_PLAYLIST_JOBS):
            raise Exception("Download cancelled by user")

        if d['status'] == 'downloading':
            try:
                raw_pct = d.get('_percent_str', '0.0%').strip()
                clean_pct = re.sub(r'\x1b\[[0-9;]*m', '', raw_pct).replace('%', '')
                progress_store[track_id] = float(clean_pct) * 0.90
            except Exception:
                pass
        elif d['status'] == 'finished':
            progress_store[track_id] = 90.0

    # visionos first: yt-dlp's default client currently hands out googlevideo
    # URLs that return 403 when fetched from WARP, while visionos works.
    download_strategies = [
        {"youtube": {"player_client": ["visionos"]}},
        _youtube_extractor_args(),
    ]

    info = None
    final_path = None
    last_error = None
    try:
        for strat_idx, extractor_args in enumerate(download_strategies, 1):
            if final_path:
                break
            print(
                f"[Download] {track_title} - trying strategy {strat_idx}/{len(download_strategies)}",
                flush=True,
            )
            base_opts = {
                "format": "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
                "noplaylist": True,
                "quiet": True,
                "no_warnings": True,
                "outtmpl": output_template,
                "progress_hooks": [yt_progress_hook],
                "postprocessors": [
                    {
                        "key": "FFmpegExtractAudio",
                        "preferredcodec": "mp3",
                        "preferredquality": "192",
                    }
                ],
                "extractor_args": extractor_args,
                "remote_components": ["ejs:github"],
                "proxy": _get_proxy_for_ytdlp(),
                "cachedir": False,
            }
            try:
                info = _run_ytdl_once(source, base_opts, download=True)
                if not info or ('entries' in info and not info['entries']):
                    print(f"Track not found on YouTube: {track_title}")
                    progress_store[track_id] = -1.0
                    return None

                if 'entries' in info and info['entries']:
                    info = info['entries'][0]

                ydl_opts = dict(base_opts)
                ydl_opts["quiet"] = True
                ydl_opts["no_warnings"] = True
                ydl_opts["logger"] = _QuietYTDLPLogger()
                with YoutubeDL(ydl_opts) as ydl:
                    filepath = ydl.prepare_filename(info)
                base, _ = os.path.splitext(filepath)
                final_path = base + ".mp3"
                break
            except Exception as exc:
                last_error = exc
        if final_path is None:
            raise RuntimeError(_clean_ytdlp_error(last_error or RuntimeError("yt-dlp download failed")))
    except Exception as e:
        print(f"[Download] Failed for {track_title} - {artists}: {e}", flush=True)
        progress_store[track_id] = -1.0
        return None

    if os.path.exists(final_path):
        progress_store[track_id] = 95.0

        dl_cover = _best_thumbnail_url(info.get("thumbnails", []), info.get("thumbnail", ""))

        if not dl_cover:
            vid = info.get('id')
            if vid:
                dl_cover = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"

        cover_url = (cover_url or dl_cover) if source_url else (dl_cover or cover_url)

        print(f"Applying metadata to {final_path} with cover: {cover_url}")
        apply_metadata(final_path, track_title, artists, album, release_date, cover_url)
        progress_store[track_id] = 100.0
        print(f"[Download] Completed: {track_title} - {artists}", flush=True)

    if not os.path.exists(final_path):
        progress_store[track_id] = -1.0
        return None

    return final_path


_AUDIO_URL_CACHE: dict[str, tuple[str, str, dict, float]] = {}
_AUDIO_CACHE_LOCK = threading.Lock()
# URLs are validated with a live request on every playback, so they can be
# reused for a long time; a dead URL falls through to a fresh extraction.
_AUDIO_CACHE_MAX_AGE = 6 * 3600
_AUDIO_KEY_LOCKS: dict[str, threading.Lock] = {}
_AUDIO_KEY_LOCKS_GUARD = threading.Lock()


def _audio_cache_key(source: str) -> str:
    text = (source or "").strip()
    match = re.search(
        r"(?:youtube\.com/watch\?.*v=|youtu\.be/|music\.youtube\.com/watch\?.*v=|youtube\.com/shorts/)([a-zA-Z0-9_-]{11})",
        text,
    )
    if match:
        return f"yt:{match.group(1)}"
    return f"src:{text}"


def _audio_key_lock(key: str) -> threading.Lock:
    with _AUDIO_KEY_LOCKS_GUARD:
        lock = _AUDIO_KEY_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _AUDIO_KEY_LOCKS[key] = lock
        return lock


def _audio_cache_get(key: str):
    with _AUDIO_CACHE_LOCK:
        entry = _AUDIO_URL_CACHE.get(key)
        if not entry:
            return None
        url, content_type, headers, ts = entry
        if (time.time() - ts) > _AUDIO_CACHE_MAX_AGE:
            _AUDIO_URL_CACHE.pop(key, None)
            return None
        return url, content_type, dict(headers), ts


def _audio_cache_set(key: str, url: str, content_type: str, headers: dict) -> None:
    with _AUDIO_CACHE_LOCK:
        _AUDIO_URL_CACHE[key] = (url, content_type, dict(headers or {}), time.time())
        if len(_AUDIO_URL_CACHE) > 500:
            now = time.time()
            for stale_key in [
                k for k, v in _AUDIO_URL_CACHE.items() if (now - v[3]) > _AUDIO_CACHE_MAX_AGE
            ]:
                _AUDIO_URL_CACHE.pop(stale_key, None)
            if len(_AUDIO_URL_CACHE) > 500:
                oldest = sorted(_AUDIO_URL_CACHE.items(), key=lambda kv: kv[1][3])[:100]
                for old_key, _ in oldest:
                    _AUDIO_URL_CACHE.pop(old_key, None)


def _audio_cache_drop(key: str) -> None:
    with _AUDIO_CACHE_LOCK:
        _AUDIO_URL_CACHE.pop(key, None)


def _open_upstream_audio(
    audio_url: str,
    content_type: str,
    base_headers: dict,
    range_header: str | None,
    head_only: bool = False,
    label: str = "",
):
    req_headers = {
        str(k): str(v)
        for k, v in (base_headers or {}).items()
        if v is not None
    }
    if not any(k.lower() == "user-agent" for k in req_headers):
        req_headers["User-Agent"] = _DEFAULT_USER_AGENT
    if range_header:
        req_headers["Range"] = range_header

    try:
        upstream = requests.get(
            audio_url,
            headers=req_headers,
            stream=True,
            proxies=_get_proxy_for_requests(),
            timeout=30,
            allow_redirects=True,
        )
    except Exception as exc:
        return None, None, f"googlevideo request failed: {exc}"

    if upstream.status_code not in (200, 206):
        status = upstream.status_code
        try:
            upstream.close()
        except Exception:
            pass
        return None, None, f"googlevideo returned HTTP {status}"

    status_code = upstream.status_code
    resp_headers = {
        "Content-Type": content_type,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
    }
    content_length = upstream.headers.get("Content-Length")
    if content_length:
        resp_headers["Content-Length"] = content_length
    content_range = upstream.headers.get("Content-Range")
    if content_range:
        resp_headers["Content-Range"] = content_range
    elif status_code == 206 and range_header:
        resp_headers["Content-Range"] = range_header.replace("bytes=", "bytes ") + "/*"

    print(
        f"[Stream] {label + ' ' if label else ''}SUCCESS: status={status_code} ct={content_type} "
        f"length={content_length or 'chunked'}",
        flush=True,
    )

    if head_only:
        try:
            upstream.close()
        except Exception:
            pass
        return (
            Response(b"", status=status_code, headers=resp_headers),
            status_code,
            None,
        )

    def generate(_upstream=upstream):
        try:
            for chunk in _upstream.iter_content(chunk_size=65536):
                if chunk:
                    yield chunk
        finally:
            try:
                _upstream.close()
            except Exception:
                pass

    return (
        Response(
            stream_with_context(generate()),
            status=status_code,
            headers=resp_headers,
            direct_passthrough=True,
        ),
        status_code,
        None,
    )


def open_audio_stream(source, range_header=None, head_only=False):
    _log_warp_context("stream")
    print(f"[Stream] Requested source: {source[:200]}", flush=True)
    if range_header:
        print(f"[Stream] Range header: {range_header}", flush=True)

    key = _audio_cache_key(source)
    # Single-flight per source: concurrent requests for the same track wait
    # for one extraction and then reuse the cached googlevideo URL instead of
    # running several yt-dlp processes in parallel.
    with _audio_key_lock(key):
        cached = _audio_cache_get(key)
        if cached:
            cached_url, cached_type, cached_headers, _ = cached
            response, _, cache_err = _open_upstream_audio(
                cached_url,
                cached_type,
                cached_headers,
                range_header,
                head_only=head_only,
                label="Cache",
            )
            if response is not None:
                return response, None
            print(
                f"[Stream] Cached audio URL failed ({cache_err}); re-extracting...",
                flush=True,
            )
            _audio_cache_drop(key)

        # visionos first: it currently gives playable googlevideo URLs through
        # WARP, whereas yt-dlp's default client returns URLs that 403.
        # mweb/android_vr are extra fallbacks in case YouTube rotates clients.
        strategies = [
            {"youtube": {"player_client": ["visionos"]}},
            _youtube_extractor_args(),
            {"youtube": {"player_client": ["mweb"]}},
            {"youtube": {"player_client": ["android_vr"]}},
        ]
        last_err = None
        for strat_idx, extractor_args in enumerate(strategies, 1):
            player_clients = extractor_args.get("youtube", {}).get("player_client", [])
            base_opts = {
                "format": "bestaudio/best",
                "noplaylist": True,
                "quiet": True,
                "no_warnings": True,
                "socket_timeout": 30,
                "extractor_args": extractor_args,
                "remote_components": ["ejs:github"],
                "proxy": _get_proxy_for_ytdlp(),
                "cachedir": False,
                "logger": _QuietYTDLPLogger(),
            }
            try:
                print(
                    f"[Stream] Strategy {strat_idx} ({player_clients}): extracting info...",
                    flush=True,
                )
                with YoutubeDL(base_opts) as ydl:
                    info = ydl.extract_info(source, download=False)
                if not info or ('entries' in info and not info.get('entries')):
                    last_err = f"Strategy {strat_idx} ({player_clients}): no results returned"
                    print(f"[Stream] {last_err}", flush=True)
                    continue
                if 'entries' in info and info['entries']:
                    info = info['entries'][0]
                if not isinstance(info, dict):
                    last_err = f"Strategy {strat_idx} ({player_clients}): invalid info payload"
                    continue
                # A flat search result may not include formats; resolve the video.
                if not info.get("formats") and info.get("id"):
                    watch_url = f"https://www.youtube.com/watch?v={info['id']}"
                    with YoutubeDL(base_opts) as ydl:
                        info = ydl.extract_info(watch_url, download=False)
                if not isinstance(info, dict):
                    last_err = f"Strategy {strat_idx} ({player_clients}): invalid info payload"
                    continue

                video_title = info.get("title", "Unknown")
                video_id = info.get("id", "")
                print(f"[Stream] Found: [{video_id}] {video_title}", flush=True)

                live_status = str(info.get("live_status") or "").lower()
                if info.get("is_live") or live_status in ("is_live", "is_upcoming", "post_live"):
                    last_err = "Live streams are not supported for playback."
                    print(
                        f"[Stream] {last_err} [{video_id}] {video_title}",
                        flush=True,
                    )
                    break

                formats = info.get("formats", []) or []
                selected_fmt = _pick_audio_format(formats)
                if not selected_fmt:
                    last_err = (
                        f"Strategy {strat_idx} ({player_clients}): no streamable audio format available"
                    )
                    print(f"[Stream] {last_err}", flush=True)
                    continue

                audio_url = selected_fmt["url"]
                content_type = _audio_content_type(selected_fmt)
                print(
                    f"[Stream] Selected audio format: {selected_fmt.get('format_id')} "
                    f"ext={selected_fmt.get('ext')} abr={selected_fmt.get('abr', '?')}kbps",
                    flush=True,
                )
                fmt_headers = selected_fmt.get("http_headers")
                top_headers = info.get("http_headers")
                if isinstance(fmt_headers, dict) and fmt_headers:
                    base_headers = dict(fmt_headers)
                elif isinstance(top_headers, dict):
                    base_headers = dict(top_headers)
                else:
                    base_headers = {}

                print(
                    f"[Stream] Strategy {strat_idx}: proxying via WARP to googlevideo...",
                    flush=True,
                )
                response, _, upstream_err = _open_upstream_audio(
                    audio_url,
                    content_type,
                    base_headers,
                    range_header,
                    head_only=head_only,
                    label=f"Strategy {strat_idx}",
                )
                if upstream_err:
                    last_err = f"Strategy {strat_idx} ({player_clients}): {upstream_err}"
                    print(f"[Stream] {last_err}", flush=True)
                    continue

                _audio_cache_set(key, audio_url, content_type, base_headers)
                return response, None
            except Exception as exc:
                last_err = f"Strategy {strat_idx} ({player_clients}): {_clean_ytdlp_error(exc)}"
                print(f"[Stream] Strategy {strat_idx} FAILED: {exc}", flush=True)
                continue

        print(
            f"[Stream] All strategies exhausted for: {source[:150]} - last error: {last_err}",
            flush=True,
        )
        return None, last_err or "All extraction strategies failed"
