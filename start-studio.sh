#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/chiptune-converter"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 18+ is required. Install from https://nodejs.org/" >&2
  exit 1
fi

if [ ! -f "node_modules/@tonejs/midi/build/Midi.js" ]; then
  npm install --no-audit --no-fund
fi

if [ ! -f "dist/studio.js" ]; then
  npm run build
fi

exec node dist/studio.js --open "$@"
