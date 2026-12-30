#!/bin/bash
set -e

echo "[WARP] Initializing system services..."

# Ensure D-Bus system daemon is running for warp-svc IPC
mkdir -p /run/dbus
if [ -f /var/run/dbus/pid ]; then
    rm -f /var/run/dbus/pid
fi
if [ -f /run/dbus/pid ]; then
    rm -f /run/dbus/pid
fi
dbus-daemon --config-file=/usr/share/dbus-1/system.conf --fork 2>/dev/null || true

# Create TUN device if it doesn't exist
if [ ! -c /dev/net/tun ]; then
    mkdir -p /dev/net
    mknod /dev/net/tun c 10 200 2>/dev/null || true
    chmod 600 /dev/net/tun 2>/dev/null || true
fi

echo "[WARP] Starting Cloudflare WARP daemon..."
# WARP_SVC_LOGS toggles the warp-svc daemon output in the container log
# (default off - the daemon is extremely chatty). Set to 1/true/on to stream
# its logs (e.g. when debugging WARP itself).
case "$(printf '%s' "${WARP_SVC_LOGS:-}" | tr '[:upper:]' '[:lower:]')" in
  1|true|on|yes)
    echo "[WARP] Daemon logging enabled"
    warp-svc &
    ;;
  *)
    warp-svc >/dev/null 2>&1 &
    ;;
esac
WARP_PID=$!

# Wait for the daemon to be ready
echo "[WARP] Waiting for WARP daemon to respond..."
for i in {1..20}; do
    if warp-cli --accept-tos status &>/dev/null || warp-cli status &>/dev/null; then
        echo "[WARP] Daemon is ready"
        break
    fi
    sleep 1
done

# Register device with Cloudflare WARP (support both new and old warp-cli flags)
echo "[WARP] Registering device..."
REG_OUTPUT=$(warp-cli --accept-tos registration new 2>&1 || warp-cli registration new 2>&1 || true)
echo "[WARP] Registration output: $REG_OUTPUT"

# Configure proxy mode on port 4000
echo "[WARP] Enabling proxy mode on port 4000..."
MODE_OUTPUT=$(warp-cli --accept-tos mode proxy 2>&1 || warp-cli mode proxy 2>&1 || true)
echo "[WARP] Mode output: $MODE_OUTPUT"

PORT_OUTPUT=$(warp-cli --accept-tos proxy port 4000 2>&1 || warp-cli proxy port 4000 2>&1 || warp-cli --accept-tos set-proxy-port 4000 2>&1 || warp-cli set-proxy-port 4000 2>&1 || true)
echo "[WARP] Port output: $PORT_OUTPUT"

CONNECT_OUTPUT=$(warp-cli --accept-tos connect 2>&1 || warp-cli connect 2>&1 || true)
echo "[WARP] Connect output: $CONNECT_OUTPUT"

# Always force all app traffic through the local WARP proxy. Never fall back
# to direct network connections if the proxy is unavailable.
export WARP_PROXY_URL="${WARP_PROXY_URL:-http://127.0.0.1:4000}"
export HTTP_PROXY="$WARP_PROXY_URL"
export HTTPS_PROXY="$WARP_PROXY_URL"
export ALL_PROXY="$WARP_PROXY_URL"
export http_proxy="$WARP_PROXY_URL"
export https_proxy="$WARP_PROXY_URL"
export all_proxy="$WARP_PROXY_URL"

# Wait for the local WARP proxy port to listen without opening bare TCP
# connections (those trigger "Socks greeting failed" warnings in WARP).
proxy_port_listening() {
    python3 - <<'PY'
import sys
for path in ("/proc/net/tcp", "/proc/net/tcp6"):
    try:
        lines = open(path, encoding="utf-8").read().splitlines()[1:]
    except OSError:
        continue
    for line in lines:
        parts = line.split()
        if len(parts) < 4:
            continue
        if parts[3] != "0A":  # LISTEN
            continue
        try:
            port = int(parts[1].rsplit(":", 1)[1], 16)
        except (ValueError, IndexError):
            continue
        if port == 4000:
            sys.exit(0)
sys.exit(1)
PY
}

echo "[WARP] Waiting for WARP proxy on 127.0.0.1:4000..."
PROXY_READY=false
for i in {1..45}; do
    if proxy_port_listening; then
        # Verify the proxy actually forwards traffic through WARP (warp=on).
        TRACE=$(curl -fsS --max-time 5 -x "$WARP_PROXY_URL" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null || true)
        if echo "$TRACE" | grep -qi '^warp=on'; then
            PROXY_READY=true
            echo "[WARP] Proxy available and verified via WARP at 127.0.0.1:4000"
            break
        fi
    fi
    # Periodically nudge WARP to reconnect while we wait.
    if [ $((i % 10)) -eq 0 ]; then
        warp-cli --accept-tos connect >/dev/null 2>&1 || warp-cli connect >/dev/null 2>&1 || true
    fi
    sleep 1
done

if [ "$PROXY_READY" = false ]; then
    echo "[WARP] ERROR: Local proxy port 4000 is not reachable/working." >&2
    echo "[WARP] Refusing to start without WARP (no direct fallback allowed)." >&2
    # Best-effort diagnostic only; startup still fails closed.
    warp-cli --accept-tos status 2>&1 || warp-cli status 2>&1 || true
    exit 1
fi

# Single diagnostic status check after the proxy is confirmed reachable.
STATUS=$(warp-cli --accept-tos status 2>&1 || warp-cli status 2>&1 || true)
echo "[WARP] Status: $STATUS"

# Execute the main application command
echo "[WARP] Starting main application..."
exec "$@"
