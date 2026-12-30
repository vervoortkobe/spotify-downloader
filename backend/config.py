from __future__ import annotations

import os
import tempfile

_playlist_client = None

# All outbound traffic (Spotify, YouTube, yt-dlp, cover art, status probes) must
# go through Cloudflare WARP. There is intentionally no "direct" fallback.
WARP_PROXY_URL = (
    os.environ.get("WARP_PROXY_URL")
    or os.environ.get("ALL_PROXY")
    or os.environ.get("HTTPS_PROXY")
    or os.environ.get("HTTP_PROXY")
    or "http://127.0.0.1:4000"
).strip()

JOB_STORE = {}
COMPLETED_JOBS_DIR = os.path.join(tempfile.gettempdir(), "spotify_downloader_jobs")
os.makedirs(COMPLETED_JOBS_DIR, exist_ok=True)

progress_store = {}
scrape_job_progress: dict[str, dict] = {}
scrape_job_results: dict[str, dict] = {}
CANCELLED_TRACKS = set()
CANCELLED_PLAYLIST_JOBS = set()
