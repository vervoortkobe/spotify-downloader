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
    CORS(app, origins=allowed_origins)

    from routes import routes
    app.register_blueprint(routes)

    _log_warp_startup()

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
