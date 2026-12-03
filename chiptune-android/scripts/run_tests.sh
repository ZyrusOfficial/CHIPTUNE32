#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

JAVA_HOME="${JAVA_HOME:-/tmp/android-sdk/jdk/jdk-17.0.20.1+1}"
export PATH="$JAVA_HOME/bin:$PATH"

echo "[1/4] Running Java Core & Mock Cloudflare Pages E2E Test Suite..."
rm -rf /tmp/chiptune-android-tests
mkdir -p /tmp/chiptune-android-tests
"$JAVA_HOME/bin/javac" -encoding UTF-8 --release 11 \
  -d /tmp/chiptune-android-tests \
  "$ANDROID_DIR/app/src/main/java/com/chiptune32/studio/Blake3.java" \
  "$ANDROID_DIR/app/src/main/java/com/chiptune32/studio/Crc32Util.java" \
  "$ANDROID_DIR/app/src/main/java/com/chiptune32/studio/MiniJson.java" \
  "$ANDROID_DIR/app/src/main/java/com/chiptune32/studio/CatalogStore.java" \
  "$ANDROID_DIR/app/src/main/java/com/chiptune32/studio/CloudflareClient.java" \
  "$ANDROID_DIR/tests/JavaCoreTests.java"

MOCK_LOG="/tmp/chiptune-android-tests/mock_cf.log"
node "$ANDROID_DIR/tests/mock_cloudflare_server.mjs" >"$MOCK_LOG" 2>&1 &
MOCK_PID=$!
trap 'kill "$MOCK_PID" >/dev/null 2>&1 || true' EXIT

for _ in $(seq 1 30); do
  if grep -q '^MOCK_CF_PORT=' "$MOCK_LOG"; then
    break
  fi
  sleep 0.1
done
MOCK_PORT="$(sed -n 's/^MOCK_CF_PORT=//p' "$MOCK_LOG" | head -n 1)"
"$JAVA_HOME/bin/java" -cp /tmp/chiptune-android-tests JavaCoreTests "$MOCK_PORT"
kill "$MOCK_PID" >/dev/null 2>&1 || true
trap - EXIT

echo "[2/4] Running Android 14 (API 34) MainActivity Launch & Lifecycle Smoke Test..."
node "$ANDROID_DIR/tests/run_launch_smoke.mjs"

echo "[3/4] Running Engine 4 WebView Bundle Parity & UI Contract Tests..."
node "$ANDROID_DIR/tests/test_web_bundle.mjs"

echo "[4/4] Building & Verifying Signed Android APK (API 26..34)..."
"$ANDROID_DIR/scripts/build_apk.sh"

echo "ALL CHIPTUNE32 ANDROID TESTS & APK VERIFICATION SUCCEEDED!"
