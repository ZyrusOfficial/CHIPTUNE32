#!/usr/bin/env bash
set -euo pipefail

# Reproducible command-line Android APK builder for CHIPTUNE32 Studio (API 26..34)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$ANDROID_DIR/.." && pwd)"

JAVA_HOME="${JAVA_HOME:-/tmp/android-sdk/jdk/jdk-17.0.20.1+1}"
ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-/tmp/android-sdk/sdk}"
BUILD_TOOLS="${BUILD_TOOLS:-$ANDROID_SDK_ROOT/build-tools/34.0.0}"
PLATFORM_DIR="${PLATFORM_DIR:-$ANDROID_SDK_ROOT/platforms/android-34}"

ANDROID_JAR="$PLATFORM_DIR/android.jar"
CORE_JAR="$PLATFORM_DIR/core-for-system-modules.jar"
AAPT2="$BUILD_TOOLS/aapt2"
D8="$BUILD_TOOLS/d8"
ZIPALIGN="$BUILD_TOOLS/zipalign"
APKSIGNER="$BUILD_TOOLS/apksigner"

export PATH="$JAVA_HOME/bin:$PATH"

echo "[1/6] Bundling Engine 4 TypeScript converter + @tonejs/midi + custom app icons..."
(cd "$REPO_ROOT/chiptune-converter" && npm run build >/dev/null)
node "$ANDROID_DIR/web-src/build_web_assets.mjs"

WORK_DIR="/tmp/chiptune32-apk-build"
rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR/compiled_res" "$WORK_DIR/gen" "$WORK_DIR/classes" "$WORK_DIR/dex"

echo "[2/6] Compiling Android resources & adaptive icons with aapt2..."
"$AAPT2" compile --dir "$ANDROID_DIR/app/src/main/res" -o "$WORK_DIR/compiled_res/res.zip"

"$AAPT2" link \
  -I "$ANDROID_JAR" \
  --manifest "$ANDROID_DIR/app/src/main/AndroidManifest.xml" \
  -A "$ANDROID_DIR/app/src/main/assets" \
  --java "$WORK_DIR/gen" \
  --min-sdk-version 26 \
  --target-sdk-version 34 \
  -o "$WORK_DIR/unaligned.apk" \
  "$WORK_DIR/compiled_res/res.zip"

echo "[3/6] Compiling Java sources (target API 34, zero warnings enforced)..."
BOOT_CP="$ANDROID_JAR"
if [[ -f "$CORE_JAR" ]]; then
  BOOT_CP="$ANDROID_JAR:$CORE_JAR"
fi

"$JAVA_HOME/bin/javac" \
  -encoding UTF-8 \
  -source 8 \
  -target 8 \
  -bootclasspath "$BOOT_CP" \
  -Xlint:all,-options \
  -Werror \
  -d "$WORK_DIR/classes" \
  "$WORK_DIR/gen/com/chiptune32/studio/R.java" \
  "$ANDROID_DIR"/app/src/main/java/com/chiptune32/studio/*.java

echo "[4/6] Dexing bytecode with d8 (--min-api 26)..."
"$D8" \
  --release \
  --lib "$ANDROID_JAR" \
  --min-api 26 \
  --output "$WORK_DIR/dex" \
  "$WORK_DIR"/classes/com/chiptune32/studio/*.class

(cd "$WORK_DIR/dex" && zip -q "$WORK_DIR/unaligned.apk" classes.dex)

echo "[5/6] Aligning APK on 4-byte & page boundaries (zipalign -p -f 4)..."
"$ZIPALIGN" -p -f 4 "$WORK_DIR/unaligned.apk" "$WORK_DIR/aligned.apk"

KEYSTORE="/tmp/android-sdk/chiptune32-signing.jks"
if [[ ! -f "$KEYSTORE" ]]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  "$JAVA_HOME/bin/keytool" -genkeypair \
    -keystore "$KEYSTORE" \
    -storepass chiptune32 \
    -keypass chiptune32 \
    -alias chiptune32 \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -dname "CN=CHIPTUNE32 Studio, OU=Audio, O=CHIPTUNE32, L=Tarlac, ST=Central Luzon, C=PH" >/dev/null 2>&1
fi

OUT_APK="$ANDROID_DIR/CHIPTUNE32-Studio-v2.2.1-android.apk"
echo "[6/6] Signing APK (v1 + v2 + v3 schemes for Android 8..15) and verifying..."
"$APKSIGNER" sign \
  --ks "$KEYSTORE" \
  --ks-key-alias chiptune32 \
  --ks-pass pass:chiptune32 \
  --key-pass pass:chiptune32 \
  --min-sdk-version 21 \
  --v1-signing-enabled true \
  --v2-signing-enabled true \
  --v3-signing-enabled true \
  --out "$OUT_APK" \
  "$WORK_DIR/aligned.apk"
rm -f "${OUT_APK}.idsig"

"$ZIPALIGN" -c -p 4 "$OUT_APK"
"$APKSIGNER" verify --verbose "$OUT_APK" >"$WORK_DIR/apksigner.txt"
head -n 10 "$WORK_DIR/apksigner.txt"
"$AAPT2" dump badging "$OUT_APK" >"$WORK_DIR/badging.txt"
head -n 12 "$WORK_DIR/badging.txt"
ls -lh "$OUT_APK"
echo "APK successfully built & verified: $OUT_APK"
