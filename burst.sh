#!/usr/bin/env bash
# Usage: ./burst.sh [BASE_URL]
set -euo pipefail
cd "$(dirname "$0")"
node scripts/burst.js "${1:-http://localhost:3000}"
