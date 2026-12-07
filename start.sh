#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

PORT="${PORT:-3721}"
URL="http://127.0.0.1:${PORT}"

echo "Starting FLUX beamo II Monitor on ${URL} ..."

# Open browser after a short delay (macOS / Linux)
(
  sleep 1.5
  if command -v open >/dev/null 2>&1; then
    open "$URL"
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$URL" >/dev/null 2>&1 &
  fi
) &

exec node server.mjs
