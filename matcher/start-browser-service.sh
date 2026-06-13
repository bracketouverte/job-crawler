#!/bin/bash
# Start the browser fetch microservice on the WSL host.
# Docker containers call it via http://host.docker.internal:7654/fetch
#
# Run once: bash matcher/start-browser-service.sh
# Or add to ~/.bashrc / systemd user service for auto-start.

set -e
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="$SCRIPT_DIR/state"
COOKIES="$STATE_DIR/glassdoor-cookies.json"

# Copy cookies from /tmp if not already in state/
if [ ! -f "$COOKIES" ] && [ -f "/tmp/glassdoor-cookies.json" ]; then
  mkdir -p "$STATE_DIR"
  cp /tmp/glassdoor-cookies.json "$COOKIES"
  echo "[start-browser-service] Copied glassdoor cookies to $COOKIES"
fi

echo "[start-browser-service] Starting browser-fetch-service on port 7654..."
export WEB_ENRICHMENT_COOKIES_PATH="$COOKIES"
exec node "$SCRIPT_DIR/browser-fetch-service.cjs"
