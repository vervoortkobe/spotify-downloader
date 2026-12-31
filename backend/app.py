from __future__ import annotations

import os
import sys
from pathlib import Path

from flask import Flask
from flask_cors import CORS
from dotenv import load_dotenv

load_dotenv()

ROOT = Path(__file__).resolve().parent.parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _log_warp_startup():
    """Log initial WARP proxy status once using a real proxied request.

    We intentionally do not call `warp-cli status` or open bare TCP probes
    here: those produced noisy WARP daemon warnings and are unnecessary
    because every outbound request is forced through the proxy URL anyway.
    """
    try:
        from utils import _get_proxy_url, warp_proxy_status

        proxy = _get_proxy_url()
        status = warp_proxy_status(force=True)
        if status.get("connected"):
            print(
                f"[WARP Proxy] Connected - all traffic via WARP at {proxy}",
                flush=True,
            )
        else:
            print(
                f"[WARP Proxy] Degraded - WARP proxy check failed at {proxy} "
                f"(proxy_works={status.get('proxyWorks')} warp_on={status.get('warpOn')}); "
                "no direct fallback",
                flush=True,
            )
    except Exception as exc:
        proxy = os.environ.get("WARP_PROXY_URL") or "http://127.0.0.1:4000"
        print(
            f"[WARP Proxy] Status check error for {proxy}: {exc} (no direct fallback)",
            flush=True,
        )


def create_app():
    app = Flask(__name__)

    frontend_urls = os.environ.get(
        "FRONTEND_URL",
        "http://localhost:3000,http://localhost:3001,http://127.0.0.1:3000,http://127.0.0.1:3001,http://192.168.1.5:3000,http://192.168.1.5:3001",
    )
    allowed_origins = [url.strip() for url in frontend_urls.split(",") if url.strip()]
    CORS(app, origins=allowed_origins, allow_headers=["Content-Type", "Authorization", "X-Spotterfy-Key", "X-App-Token", "X-Admin-Token"])

    # --- Rate limiting + App-key header (only your apps) ---
    import time as _time
    import threading as _rl_th
    from flask import request as _req, jsonify as _jsonify, g as _g
    # In-memory sliding window: { (ip, endpoint_key): [timestamps] }
    _rl_store: dict[tuple[str, str], list[float]] = {}
    _rl_lock = _rl_th.Lock()
    # Limits per endpoint (requests / 60s) tuned for WARP/Spotify
    # NOTE: order matters - _endpoint_key uses first substring match, so keep
    # "scrape-progress" before "progress" (the latter is a substring of the former).
    # Progress endpoints are cheap in-memory reads polled every 500ms by the
    # frontend/mobile during fetches, so they get generous buckets.
    _RL_LIMITS: dict[str, int] = {
        "scrape-playlist": 6,          # heavy Spotify+YT
        "scrape-progress": 300,        # cheap poll (500ms) during playlist fetch
        "scrape-result": 120,          # cheap, fetched once per completed job
        "progress": 300,               # cheap polls: /api/progress/<id> + /api/progress/all
        "download-track": 20,
        "download-playlist-zip": 6,
        "stream": 30,
        "stream-track": 30,
        "default": 60,
    }
    # Exempt from key/rate
    _EXEMPT_PATHS = {"/api/health", "/"}

    def _client_ip() -> str:
        xf = _req.headers.get("X-Forwarded-For", "")
        if xf:
            return xf.split(",")[0].strip()
        return _req.remote_addr or "unknown"

    def _endpoint_key(path: str) -> str:
        p = path.lower()
        for k in _RL_LIMITS:
            if k in p:
                return k
        return "default"

    @app.before_request
    def _check_app_key_and_rate_limit():
        _g._req_start = _time.time()
        # Browser CORS preflight requests never carry the custom app-key
        # header; let Flask-CORS answer them instead of rejecting with 401.
        if _req.method == "OPTIONS":
            return None
        path = _req.path or ""
        # Only protect /api/* and not exempt
        if not path.startswith("/api/"):
            return None
        if any(path == e or path.startswith(e + "/") or path.startswith(e + "?") for e in _EXEMPT_PATHS):
            # health is exempt from key but still rate-limited lightly
            if path == "/api/health":
                pass
            else:
                # exempt paths bypass
                if path in _EXEMPT_PATHS:
                    return None
        # 1) Mandatory app header if SPOTTERFY_API_KEY is set
        # Stream endpoints are exempt from header (audioplayers UrlSource can't set custom header) but still rate-limited
        _HEADER_EXEMPT = {"/api/health", "/", "/api/stream", "/api/stream-track"}
        required_key = os.environ.get("SPOTTERFY_API_KEY") or os.environ.get("APP_API_KEY") or os.environ.get("API_KEY")
        if required_key:
            got = _req.headers.get("X-Spotterfy-Key") or _req.headers.get("X-App-Token") or ""
            is_header_exempt = any(path == e or path.startswith(e + "?") or path.startswith(e + "/") for e in _HEADER_EXEMPT)
            if not is_header_exempt:
                if got != required_key:
                    return _jsonify({"error": "missing or invalid X-Spotterfy-Key"}), 401
        # 2) Rate limiting (sliding window 60s)
        # Allow disabling via RATE_LIMIT_DISABLE=1
        if os.environ.get("RATE_LIMIT_DISABLE") == "1":
            return None
        ip = _client_ip()
        key = _endpoint_key(path)
        limit = _RL_LIMITS.get(key, _RL_LIMITS["default"])
        now = _time.time()
        window = 60.0
        bucket = (ip, key)
        with _rl_lock:
            lst = _rl_store.get(bucket, [])
            # prune
            lst = [t for t in lst if now - t < window]
            if len(lst) >= limit:
                retry = int(window - (now - lst[0])) + 1
                return _jsonify({"error": "rate_limited", "retry_after": retry, "limit": limit, "window": "60s"}), 429, {"Retry-After": str(retry)}
            lst.append(now)
            _rl_store[bucket] = lst
        # add rate headers
        _g._rl_remaining = limit - len(lst)
        return None

    @app.after_request
    def _add_rate_headers(resp):
        try:
            if hasattr(_g, "_rl_remaining"):
                resp.headers["X-RateLimit-Remaining"] = str(_g._rl_remaining)
        except Exception:
            pass
        return resp

    # One concise line per meaningful API action (search/play/download/scrape).
    # Polling endpoints are skipped so they don't drown the log.
    _LOG_SKIP_SUBSTRINGS = (
        "/api/progress",
        "/api/scrape-progress",
        "/api/health",
        "/api/warp-status",
        "/api/job-status",
        "/api/app-version",
    )

    @app.after_request
    def _log_api_request(resp):
        try:
            path = _req.path or ""
            if _req.method != "OPTIONS" and path.startswith("/api/") and not any(
                s in path for s in _LOG_SKIP_SUBSTRINGS
            ):
                started = getattr(_g, "_req_start", None)
                elapsed_ms = int((_time.time() - started) * 1000) if started else 0
                print(
                    f"[HTTP] {_req.method} {path} -> {resp.status_code} ({elapsed_ms}ms)",
                    flush=True,
                )
        except Exception:
            pass
        return resp

    from routes import routes
    app.register_blueprint(routes)

    _log_warp_startup()

    # Daily discover refresh directly in backend (no GitHub workflow needed)
    if os.environ.get("DISCOVER_REFRESH_DISABLE") != "1":
        import threading as _th

        def _discover_scheduler():
            import time as _t
            import datetime as _dt
            # wait a bit for Flask to be ready, then do initial warm if needed
            _t.sleep(10)
            while True:
                try:
                    from discover_refresh import refresh_all_discover
                    # Run once on startup if discoverCache empty/stale (best-effort)
                    print("[DiscoverScheduler] Running daily refresh...", flush=True)
                    refresh_all_discover()
                except Exception as e:
                    print(f"[DiscoverScheduler] refresh failed: {e}", flush=True)
                # Sleep until the next refresh hour.
                #
                # This deliberately is NOT 00:00: the daily refresh walks ~30
                # playlists with a thread pool of yt-dlp extractions, and
                # midnight is exactly when the app is busiest. Running the two
                # at the same moment is what made pressing play crawl for
                # minutes - the play request was queued behind a saturated box
                # and had to redo its own cold extraction. 04:00 UTC is quiet.
                # Override with DISCOVER_REFRESH_HOUR (0-23).
                try:
                    hour = int(os.environ.get("DISCOVER_REFRESH_HOUR", "4"))
                    hour = max(0, min(23, hour))
                    now = _dt.datetime.utcnow()
                    nxt = now.replace(hour=hour, minute=0, second=0, microsecond=0)
                    if nxt <= now:
                        nxt += _dt.timedelta(days=1)
                    secs = (nxt - now).total_seconds()
                    print(f"[DiscoverScheduler] next run at {nxt.isoformat()}Z in {int(secs)}s", flush=True)
                    _t.sleep(secs)
                except Exception:
                    _t.sleep(24 * 3600)
        _th.Thread(target=_discover_scheduler, daemon=True).start()
        print(
            f"[DiscoverScheduler] enabled (daily {os.environ.get('DISCOVER_REFRESH_HOUR', '4')}:00 UTC, "
            "disable with DISCOVER_REFRESH_DISABLE=1)",
            flush=True,
        )

    return app


app = create_app()

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    try:
        from waitress import serve
        threads = max(1, int(os.environ.get("THREADS", "6")))
        print(f"[Server] Starting production server (waitress) on 0.0.0.0:{port} with {threads} threads", flush=True)
        serve(app, host="0.0.0.0", port=port, threads=threads)
    except ImportError:
        print("[Server] waitress not installed, falling back to Flask dev server", flush=True)
        app.run(host="0.0.0.0", port=port, debug=False)
