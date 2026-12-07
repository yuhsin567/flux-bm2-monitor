#!/usr/bin/env bash
set -e

echo "Stopping FLUX beamo II Monitor..."
pkill -f "node.*server\.mjs" 2>/dev/null && echo "Stopped." || echo "No running monitor process found."
