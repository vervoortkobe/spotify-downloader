from __future__ import annotations

import gc
import os
import re
import requests
import tempfile
import shutil
import uuid
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed

from flask import Blueprint, jsonify, request, send_file, after_this_request

from audio_client import (
    SpotifyDownAPIError,
    SpotifyEmbedAPI,
    detect_spotify_url_type,
    sanitize_filename,
)

from config import progress_store, scrape_job_progress, scrape_job_results, CANCELLED_TRACKS, CANCELLED_PLAYLIST_JOBS, JOB_STORE, COMPLETED_JOBS_DIR
from utils import (
    get_yt_info,
    get_playlist_client,
    download_track_logic,
    detect_url_service,
    scrape_external_data,
    extract_info,
    open_audio_stream,
    search_youtube_tracks,
    warp_proxy_status,
    _best_thumbnail_url,
    _youtube_extractor_args,
    _get_proxy_for_requests,
    _get_proxy_for_ytdlp,
)

routes = Blueprint("routes", __name__)

# Match the server's 6-thread budget by default. Override with THREADS.
TRACK_WORKERS = max(1, int(os.environ.get("THREADS", "6")))

# Published app version. Bump on release; the Android build reads the same
# string for its Settings row so the two can be compared server-side.
APP_VERSION = "1.0.0"
APP_VERSION_LABEL = "Beta"
APP_DOWNLOAD_URL = "https://github.com/vervoortkobe/spotify-downloader/releases"


@routes.after_request
def add_no_cache_headers(response):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    return response


@routes.route("/api/scrape-playlist", methods=["POST"])
def scrape_playlist():
    try:
        data = request.get_json()
        input_url = data.get("playlistUrl", "").strip()
        service = data.get("service", "auto")
        progress_job_id = data.get("progressJobId")

        if not input_url:
            return jsonify({"event": "error", "data": {"message": "No URL provided"}}), 400

        if not progress_job_id:
            progress_job_id = str(uuid.uuid4())

        print(f"[Scrape] Starting background job {progress_job_id} for {input_url}", flush=True)

        scrape_job_progress[progress_job_id] = {'total': 0, 'completed': 0, 'status': 'starting'}

        thread = threading.Thread(target=_run_scrape_job, args=(input_url, service, progress_job_id))
        thread.daemon = True
        thread.start()

        return jsonify({"jobId": progress_job_id})

    except Exception as e:
        print(f"Scrape start error: {e}")
        return jsonify({"event": "error", "data": {"message": str(e)}}), 500


def _run_scrape_job(input_url, service, progress_job_id):
    try:
        from utils import scrape_external_data as _scrape_external

        print(f"[Scrape] Background job {progress_job_id} started", flush=True)

        if service == "auto":
            detected_service, url_type, item_id = detect_url_service(input_url)
            service = detected_service
        else:
            _, url_type, item_id = detect_url_service(input_url)

        if not service:
            scrape_job_results[progress_job_id] = {'error': 'Unsupported URL'}
            scrape_job_progress[progress_job_id].update({'total': 0, 'completed': 0, 'status': 'error'})
            return

        if not url_type or not item_id:
            scrape_job_results[progress_job_id] = {'error': 'Could not parse URL'}
            scrape_job_progress[progress_job_id].update({'total': 0, 'completed': 0, 'status': 'error'})
            return

        scrape_job_progress[progress_job_id].update({'status': 'scraping'})
        tracks: list[dict] = []

        if service == "spotify":
            client = get_playlist_client()

            if url_type == "track":
                api = SpotifyEmbedAPI()
                track = api.get_track(item_id)
                yt_cover, yt_url = get_yt_info(track.title, track.artists)
                tracks.append({
                    "id": track.spotify_id,
                    "title": track.title,
                    "artists": track.artists,
                    "album": track.album or "",
                    "cover": track.cover_url or yt_cover or "",
                    "releaseDate": track.release_date or "",
                    "downloadLink": "",
                    "sourceUrl": yt_url,
                    # The client shows this in the mini player, queue and
                    # playlist rows, so it has to travel with the track.
                    "durationMs": int(track.duration_ms or 0),
                })
                playlist_name = f"{track.title} - {track.artists}"
            else:
                metadata = client.get_playlist_metadata(item_id)
                playlist_name = f"{metadata.name} - {metadata.owner or 'Unknown'}"

                # Set total early from metadata so the frontend can show
                # meaningful progress from the start, even before all tracks
                # are fetched.
                expected_total = metadata.track_count or 0
                scrape_job_progress[progress_job_id].update({'total': expected_total, 'completed': 0})
                print(f"[Scrape] Job {progress_job_id} expecting {expected_total} Spotify tracks", flush=True)

                raw_tracks = list(client.iter_playlist_tracks(item_id))

                # Update total to actual count if different from metadata
                actual_total = len(raw_tracks)
                if actual_total != expected_total:
                    print(f"[Scrape] Job {progress_job_id} metadata said {expected_total}, got {actual_total}", flush=True)
                    scrape_job_progress[progress_job_id]['total'] = actual_total

                def process_track(track, index, total):
                    print(
                        f"[Scrape] Job {progress_job_id} track {index}/{total}: {track.title} - {track.artists}",
                        flush=True,
                    )
                    yt_cover, yt_url = get_yt_info(track.title, track.artists)
                    return {
                        "id": track.spotify_id,
                        "title": track.title,
                        "artists": track.artists,
                        "album": track.album or "",
                        "cover": track.cover_url or yt_cover or "",
                        "releaseDate": track.release_date or "",
                        "downloadLink": "",
                        "sourceUrl": yt_url,
                        # See above: needed for lengths in the client.
                        "durationMs": int(track.duration_ms or 0),
                    }

                progress_lock = threading.Lock()
                completed_count = [0]

                def process_track_with_progress(track, index, total):
                    result = process_track(track, index, total)
                    with progress_lock:
                        completed_count[0] += 1
                        p = scrape_job_progress.get(progress_job_id)
                        if p:
                            p['completed'] = completed_count[0]
                            p['current'] = index
                            print(
                                f"[Scrape] Job {progress_job_id} progress: {completed_count[0]}/{total} tracks scraped",
                                flush=True,
                            )
                    return result

                with ThreadPoolExecutor(max_workers=TRACK_WORKERS) as executor:
                    futures = {
                        executor.submit(process_track_with_progress, track, index, len(raw_tracks)): index
                        for index, track in enumerate(raw_tracks, start=1)
                    }
                    tracks_by_index = {}
                    for future in as_completed(futures):
                        index = futures[future]
                        tracks_by_index[index] = future.result()
                    tracks = [tracks_by_index[i] for i in range(1, len(raw_tracks) + 1)]

                gc.collect()
        elif service in ("youtube", "soundcloud"):
            playlist_name, tracks = _scrape_external(input_url, service, url_type, progress_job_id)
        else:
            scrape_job_results[progress_job_id] = {'error': f'Unsupported service: {service}'}
            scrape_job_progress[progress_job_id].update({'status': 'error'})
            return

        gc.collect()

        print(f"[Scrape] Job {progress_job_id} fetched \"{playlist_name}\" with {len(tracks)} tracks", flush=True)

        # Send back the canonical entity URL so the client stores a stable id
        # (shared short links like /s/<code> would otherwise be the key).
        canonical_url = ""
        if service == "spotify" and url_type in ("track", "playlist") and item_id:
            canonical_url = f"https://open.spotify.com/{url_type}/{item_id}"

        # Publish the result BEFORE flipping the status to complete. A client
        # watches /scrape-progress and fetches /scrape-result the moment it sees
        # "complete"; if the status flipped first there is a window where the
        # progress says finished but the result is still missing, and the client
        # reports a failure even though the backend succeeded.
        scrape_job_results[progress_job_id] = {
            'playlistName': playlist_name,
            'tracks': tracks,
            'canonicalUrl': canonical_url,
        }
        scrape_job_progress[progress_job_id].update({'total': len(tracks), 'completed': len(tracks), 'current': len(tracks), 'status': 'complete'})

    except SpotifyDownAPIError as e:
        print(f"[Scrape] Job {progress_job_id} Spotify API error: {e}", flush=True)
        # Same ordering rule as the success path: make the error readable before
        # the poller can observe the terminal status.
        scrape_job_results[progress_job_id] = {'error': f'Spotify API error: {e}'}
        if progress_job_id in scrape_job_progress:
            scrape_job_progress[progress_job_id]['status'] = 'error'
    except Exception as e:
        print(f"[Scrape] Job {progress_job_id} failed: {e}", flush=True)
        import traceback
        traceback.print_exc()
        scrape_job_results[progress_job_id] = {'error': str(e)}
        if progress_job_id in scrape_job_progress:
            scrape_job_progress[progress_job_id]['status'] = 'error'


@routes.route("/api/scrape-result/<job_id>", methods=["GET"])
def get_scrape_result(job_id):
    result = scrape_job_results.get(job_id)
    if result is None:
        return jsonify({"error": "Result not found"}), 404
    return jsonify(result)


@routes.route("/api/scrape-progress/<job_id>", methods=["GET"])
def get_scrape_progress(job_id):
    progress = scrape_job_progress.get(job_id)
    if progress is None:
        return jsonify({"error": "Job not found"}), 404
    return jsonify(progress)


@routes.route("/api/cancel-track/<track_id>", methods=["POST"])
def cancel_track(track_id):
    CANCELLED_TRACKS.add(track_id)
    if track_id in progress_store:
        del progress_store[track_id]
    return jsonify({"status": "cancelled"})


@routes.route("/api/cancel-playlist/<job_id>", methods=["POST"])
def cancel_playlist(job_id):
    job = JOB_STORE.get(job_id)
    if not job:
        return jsonify({"status": "not_found"}), 404

    CANCELLED_PLAYLIST_JOBS.add(job_id)
    job["status"] = "cancelled"
    job["message"] = "Playlist download cancelled"
    return jsonify({"status": "cancelled"})


@routes.route("/api/progress/<track_id>")
def get_progress(track_id):
    if track_id == "all":
        return jsonify(progress_store)
    return jsonify({"progress": progress_store.get(track_id, 0)})


@routes.route("/api/app-version", methods=["GET"])
def app_version():
    """Latest published version, so the app's "Check for updates" can compare.

    Bump APP_VERSION whenever a release ships. The client compares it against
    its own build and reports whether an update is available.
    """
    return jsonify({
        "version": APP_VERSION,
        "label": APP_VERSION_LABEL,
        "notes": "Bug fixes and performance improvements.",
        "url": APP_DOWNLOAD_URL,
    })


@routes.route("/api/search-tracks", methods=["GET", "POST"])
def search_tracks():
    """Search YouTube for songs, used by search-as-you-type clients."""
    data = request.get_json(silent=True) or {}
    query = str(
        data.get("query")
        or data.get("q")
        or request.args.get("q")
        or request.args.get("query")
        or ""
    ).strip()
    if not query:
        return jsonify({"error": "No query provided"}), 400

    try:
        limit = int(data.get("limit") or request.args.get("limit") or 15)
    except (TypeError, ValueError):
        limit = 15
    limit = max(1, min(limit, 30))

    try:
        tracks = search_youtube_tracks(query, limit=limit)
        return jsonify({"tracks": tracks})
    except Exception as e:
        print(f"[Search] '{query}' failed: {e}", flush=True)
        return jsonify({"error": str(e)}), 500


@routes.route("/api/resolve-youtube-url", methods=["POST"])
def resolve_youtube_url():
    try:
        data = request.get_json()
        youtube_url = (data or {}).get("youtubeUrl", "").strip()

        if not youtube_url:
            return jsonify({"error": "No URL provided"}), 400

        if not ("youtube.com" in youtube_url or "youtu.be" in youtube_url):
            return jsonify({"error": "Not a valid YouTube URL"}), 400

        ydl_opts = {
            "quiet": True,
            "noplaylist": True,
            "skip_download": True,
            "extractor_args": _youtube_extractor_args(),
            "remote_components": ["ejs:github"],
            "proxy": _get_proxy_for_ytdlp(),
        }
        info = extract_info(youtube_url, ydl_opts, download=False)

        if not info:
            return jsonify({"error": "Could not resolve URL"}), 400

        live_status = str(info.get("live_status") or "").lower()
        if info.get("is_live") or live_status in ("is_live", "is_upcoming", "post_live"):
            return jsonify({"error": "Live streams are not supported for playback."}), 400

        thumbnails = info.get("thumbnails", [])
        thumbnail = ""
        if thumbnails:
            valid_images = [t for t in thumbnails if any(ext in t.get("url", "").lower() for ext in [".jpg", ".jpeg", ".png", ".webp"])]
            thumbnail = (valid_images[-1].get("url") if valid_images else thumbnails[-1].get("url")) or ""
        if not thumbnail:
            thumbnail = info.get("thumbnail", "")

        return jsonify({
            "title": info.get("title", ""),
            "thumbnail": thumbnail,
            "duration": info.get("duration", 0),
            "videoId": info.get("id", ""),
            "channel": info.get("channel", info.get("uploader", "")),
        })

    except Exception as e:
        print(f"[Resolve] resolve-youtube-url failed: {e}", flush=True)
        return jsonify({"error": str(e)}), 500


@routes.route("/api/stream", methods=["GET", "HEAD"])
def stream_track_get():
    source_url = request.args.get("source_url", "").strip()
    range_header = request.headers.get("Range")

    if not source_url:
        return jsonify({"error": "Provide source_url"}), 400

    print(f"[Stream] {request.method} /api/stream source={source_url[:200]} range={range_header or 'none'}", flush=True)

    resp, err = open_audio_stream(
        source_url,
        range_header=range_header,
        head_only=(request.method == "HEAD"),
    )
    if err:
        print(f"[Stream] {request.method} /api/stream FAILED: {err}", flush=True)
        return jsonify({"error": err}), 404
    return resp


@routes.route("/api/stream-track", methods=["POST"])
def stream_track():
    data = request.get_json()
    source_url = (data or {}).get("sourceUrl", "").strip()
    title = (data or {}).get("title", "").strip()
    artists = (data or {}).get("artists", "").strip()
    range_header = request.headers.get("Range")

    if not source_url and not (title or artists):
        return jsonify({"error": "Provide sourceUrl or title+artists"}), 400

    source = f"ytsearch1:{title} {artists} audio" if (title or artists) else source_url
    print(f"[Stream] POST /api/stream-track source={source[:200]} range={range_header or 'none'}", flush=True)

    resp, err = open_audio_stream(source, range_header=range_header)
    if err and source_url and (title or artists):
        print(f"[Stream] Primary source failed, retrying with ytsearch: {err}", flush=True)
        resp, err = open_audio_stream(f"ytsearch1:{title} {artists} audio", range_header=range_header)
    if err:
        print(f"[Stream] POST /api/stream-track FAILED: {err}", flush=True)
        return jsonify({"error": err}), 404
    return resp


@routes.route("/api/download-track", methods=["POST"])
def download_track():
    try:
        data = request.get_json()
        if not data:
            return jsonify({"event": "error", "message": "No data provided"}), 400

        track_id = data.get("id", "tmp_id")
        progress_store[track_id] = 0.0
        track_title = data.get("title", "Unknown Title")
        artists = data.get("artists", "Unknown Artist")
        album = data.get("album", "")
        release_date = data.get("releaseDate", "")
        cover_url = data.get("cover", "")
        source_url = data.get("sourceUrl", "").strip() or None

        print(f"[Download] Starting single track: {track_title} - {artists}", flush=True)

        temp_dir = tempfile.mkdtemp()

        @after_this_request
        def remove_file(response):
            return response

        final_path = download_track_logic(track_id, track_title, artists, album, release_date, cover_url, temp_dir, source_url=source_url)

        if not final_path or not os.path.exists(final_path):
            progress_store[track_id] = -1.0
            return jsonify({"event": "error", "message": "Download failed - song not found on YouTube"}), 500

        res = send_file(
            final_path,
            as_attachment=True,
            download_name=f"{track_title} - {artists}.mp3",
            mimetype="audio/mpeg"
        )
        return res

    except Exception as e:
        print(f"[Download] Failed: {e}", flush=True)
        return jsonify({"event": "error", "message": str(e)}), 500


@routes.route("/api/download-playlist-zip", methods=["POST"])
def download_playlist_zip():
    try:
        data = request.get_json()
        tracks = data.get("tracks", [])
        playlist_name = data.get("playlistName", "Playlist")

        if not tracks:
            return jsonify({"event": "error", "message": "No tracks provided"}), 400

        for t in tracks:
            tid = t.get("id")
            if tid:
                progress_store[tid] = 0.0

        job_id = str(uuid.uuid4())
        JOB_STORE[job_id] = {"status": "processing", "progress": 0, "path": None, "error": None, "currentTrack": 0, "totalTracks": len(tracks)}

        thread = threading.Thread(target=process_playlist_job, args=(job_id, tracks, playlist_name))
        thread.start()

        return jsonify({"job_id": job_id})

    except Exception as e:
        print(f"[Playlist] Failed to start download job: {e}", flush=True)
        return jsonify({"event": "error", "message": str(e)}), 500


def process_playlist_job(job_id, tracks, playlist_name):
    temp_dir = tempfile.mkdtemp()
    try:
        output_dir = os.path.join(temp_dir, sanitize_filename(playlist_name))
        os.makedirs(output_dir, exist_ok=True)
        total_tracks = len(tracks)
        print(f"[Playlist] Job {job_id} starting download of {total_tracks} tracks", flush=True)

        def process_track_for_zip(track, index, total):
            try:
                track_id = track.get("id", "tmp_id")
                track_title = track.get("title", "Unknown Title")
                artists = track.get("artists", "Unknown Artist")
                album = track.get("album", "")
                release_date = track.get("releaseDate", "")
                cover_url = track.get("cover", "")
                source_url = track.get("sourceUrl", "").strip() or None

                if job_id in CANCELLED_PLAYLIST_JOBS:
                    return

                print(
                    f"[Playlist] Job {job_id} downloading track {index}/{total}: {track_title} - {artists}",
                    flush=True,
                )
                final_path = download_track_logic(track_id, track_title, artists, album, release_date, cover_url, output_dir, job_id=job_id, source_url=source_url)

                if final_path and os.path.exists(final_path):
                    user_friendly_name = os.path.join(output_dir, f"{sanitize_filename(track_title)} - {sanitize_filename(artists)}.mp3")
                    if not final_path == user_friendly_name:
                        shutil.move(final_path, user_friendly_name)
                return track_title
            except Exception as track_e:
                print(
                    f"[Playlist] Job {job_id} track failed ({track.get('title')}): {track_e}",
                    flush=True,
                )
                return track.get("title", "Unknown Title")

        completed_tracks = [0]
        progress_lock = threading.Lock()
        with ThreadPoolExecutor(max_workers=TRACK_WORKERS) as executor:
            futures = {
                executor.submit(process_track_for_zip, track, index, total_tracks): index
                for index, track in enumerate(tracks, start=1)
            }
            for future in as_completed(futures):
                _ = future.result()
                with progress_lock:
                    completed_tracks[0] += 1
                    JOB_STORE[job_id].update({
                        "progress": round((completed_tracks[0] / total_tracks) * 100, 2) if total_tracks else 100,
                        "currentTrack": completed_tracks[0],
                        "totalTracks": total_tracks,
                    })
                    print(
                        f"[Playlist] Job {job_id} progress: {completed_tracks[0]}/{total_tracks} tracks complete",
                        flush=True,
                    )

        if job_id in CANCELLED_PLAYLIST_JOBS:
            print(f"[Playlist] Job {job_id} cancelled", flush=True)
            JOB_STORE[job_id] = {"status": "cancelled", "message": "Playlist download cancelled"}
            return

        if not os.path.exists(output_dir) or not os.listdir(output_dir):
            JOB_STORE[job_id] = {"status": "error", "message": "No tracks found/downloaded"}
            return

        safe_playlist_name = sanitize_filename(playlist_name) or "Spotify_Playlist"
        zip_base_name = os.path.join(temp_dir, safe_playlist_name)
        zip_path = shutil.make_archive(zip_base_name, 'zip', output_dir)

        if os.path.exists(zip_path):
            final_zip_path = os.path.join(COMPLETED_JOBS_DIR, f"{job_id}.zip")
            shutil.move(zip_path, final_zip_path)
            JOB_STORE[job_id] = {"status": "completed", "path": final_zip_path, "filename": f"{safe_playlist_name}.zip"}
            print(f"[Playlist] Job {job_id} completed: {safe_playlist_name}.zip ({total_tracks} tracks)", flush=True)
        else:
            print(f"[Playlist] Job {job_id} failed to create ZIP", flush=True)
            JOB_STORE[job_id] = {"status": "error", "message": "Failed to create ZIP"}

    except Exception as e:
        print(f"[Playlist] Job {job_id} failed: {e}", flush=True)
        JOB_STORE[job_id] = {"status": "error", "message": str(e)}
    finally:
        try:
            shutil.rmtree(temp_dir)
        except:
            pass


@routes.route("/api/job-status/<job_id>")
def job_status(job_id):
    job = JOB_STORE.get(job_id)
    if not job:
        return jsonify({"status": "not_found"}), 404
    return jsonify(job)


@routes.route("/api/download-job/<job_id>")
def download_job(job_id):
    job = JOB_STORE.get(job_id)
    if not job or job.get("status") != "completed":
        return jsonify({"error": "Job not finished or not found"}), 404

    path = job.get("path")
    if not path or not os.path.exists(path):
        return jsonify({"error": "File not found"}), 404

    @after_this_request
    def remove_job(response):
        try:
            if os.path.exists(path):
                os.remove(path)
            if job_id in JOB_STORE:
                del JOB_STORE[job_id]
        except Exception as e:
            print(f"[Playlist] Cleanup error for job {job_id}: {e}", flush=True)
        return response

    print(f"[Playlist] Serving ZIP for job {job_id}", flush=True)
    return send_file(
        path,
        as_attachment=True,
        download_name=job.get("filename", "playlist.zip"),
        mimetype="application/zip"
    )


_LAST_HEALTH_LOG_STATE = None
_LAST_WARP_STATUS_LOG_STATE = None


@routes.route("/api/health")
def health_check():
    global _LAST_HEALTH_LOG_STATE
    status = warp_proxy_status()
    connected = bool(status.get("connected"))
    warp_label = "Connected (WARP proxy)" if connected else "Degraded (WARP proxy unavailable)"
    state = (connected, warp_label)
    if state != _LAST_HEALTH_LOG_STATE:
        print(
            f"[Health] backend online, [WARP Proxy] {warp_label}",
            flush=True,
        )
        _LAST_HEALTH_LOG_STATE = state
    return jsonify({"online": True, "warp": {"connected": connected, "status": warp_label}})


@routes.route("/api/warp-status")
def warp_status():
    global _LAST_WARP_STATUS_LOG_STATE
    status = warp_proxy_status()
    connected = bool(status.get("connected"))
    state = (
        connected,
        bool(status.get("socket")),
        bool(status.get("proxyWorks")),
        bool(status.get("warpOn")),
    )
    if state != _LAST_WARP_STATUS_LOG_STATE:
        print(
            f"[WARP-Status] connected={connected} socket={status.get('socket')} "
            f"proxy_works={status.get('proxyWorks')} warp_on={status.get('warpOn')}",
            flush=True,
        )
        _LAST_WARP_STATUS_LOG_STATE = state
    return jsonify({
        "connected": connected,
        "socket": bool(status.get("socket")),
        "cliConnected": False,
        "proxyWorks": bool(status.get("proxyWorks")),
        "warpOn": bool(status.get("warpOn")),
        "envProxy": True,
    })


@routes.route("/api/scrape-user-playlists", methods=["POST"])
def scrape_user_playlists():
    try:
        data = request.get_json()
        profile_url = data.get("profileUrl", "").strip()

        if not profile_url:
            return jsonify({"error": "No profile URL provided"}), 400

        pattern = r"https://open\.spotify\.com/(?:intl-[a-zA-Z]+/)?user/([a-zA-Z0-9]+)"
        match = re.match(pattern, profile_url)
        if not match:
            return jsonify({"error": "Invalid Spotify user profile URL"}), 400

        user_id = match.group(1)

        session = requests.Session()
        session.trust_env = False
        session.proxies.update(_get_proxy_for_requests())
        session.headers.update({
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/120.0.0.0 Safari/537.36"
            ),
            "Accept-Language": "en-US,en;q=0.9",
        })
        playlists_url = f"https://open.spotify.com/user/{user_id}/playlists"
        response = session.get(playlists_url, timeout=30)

        if response.status_code != 200:
            print(
                f"[ScrapeUser] Spotify profile {user_id} returned HTTP {response.status_code}",
                flush=True,
            )
            return jsonify({"error": "User not found or no public playlists"}), 404

        playlist_ids = set(re.findall(r'/playlist/([a-zA-Z0-9]+)', response.text))

        if not playlist_ids:
            return jsonify({"playlists": []})

        api = SpotifyEmbedAPI()
        results = []
        for pid in playlist_ids:
            try:
                metadata = api.get_playlist_metadata(pid)
                results.append({
                    "id": pid,
                    "name": metadata.name,
                    "owner": metadata.owner or "",
                    "trackCount": metadata.track_count or 0,
                })
            except Exception:
                continue

        print(f"[ScrapeUser] Fetched {len(results)} playlists for Spotify user {user_id}", flush=True)
        return jsonify({"playlists": results})

    except requests.RequestException as e:
        print(f"[ScrapeUser] Failed to fetch user playlists: {e}", flush=True)
        return jsonify({"error": "Failed to fetch user playlists"}), 502
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@routes.route("/")
def index():
    return jsonify({"online": True})
