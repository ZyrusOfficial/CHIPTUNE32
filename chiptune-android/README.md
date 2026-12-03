# CHIPTUNE32 Studio for Android (`v2.2.1`)

Standalone Android edition of **CHIPTUNE32 Studio** built for **Android 14 (`API 34`) / vivo Y18** (and compatible with Android 8.0+ / `API 26+` devices).

> **Scope by Design**: Includes **only** Engine 4 MIDI-to-`.ct` conversion, 4-buzzer WebAudio hardware preview + 128&times;32 SSD1306 OLED simulation, song catalog management (`#01..#96`), and **two-way Cloudflare Pages Direct Upload &amp; Cloud Pull sync** (`.ct` + companion `.mid` files). ESP32 USB flashing and `secrets.h` generation are intentionally excluded.

---

## Install on vivo Y18 (Android 14 / Funtouch OS 14)

1. Download **[`CHIPTUNE32-Studio-v2.2.1-android.apk`](./CHIPTUNE32-Studio-v2.2.1-android.apk)** (`271 KB`, signed with APK Signature Schemes v2 + v3).
2. Tap the downloaded `.apk` in Chrome or **Files / File Manager**.
3. If prompted on first install, enable **Allow from this source** (*Settings &rarr; Apps &rarr; Special app access &rarr; Install unknown apps*), then tap **Install**.
4. **Permissions**: Requests **only** `android.permission.INTERNET` (for Cloudflare Pages sync). Picking `.mid` files and exporting `.ct` / `.mid` / `catalog.txt` files use Android's native Storage Access Framework (`ACTION_OPEN_DOCUMENT` / `ACTION_CREATE_DOCUMENT`) with zero storage-permission prompts. You can also tap or **Share** any `.mid` file from another app directly into **CHIPTUNE32 Studio**.

---

## Features Optimized for vivo Y18 (`720x1612` / `20:9` 90 Hz Display)

- **100% Byte-for-Byte Engine 4 Conversion Parity**: Bundles `@tonejs/midi` and all 16 TypeScript Engine 4 modules locally inside the APK — converts `.mid`/`.midi` songs completely offline on your phone with identical `.ct` output to the PC CLI/Studio across all 6 built-in profiles and custom presets.
- **Thumb-Zone 4-Tab Mobile Studio + Docked Mini-Player**:
  - **Convert**: Batch-pick `.mid` files, customize OLED titles, choose from 6 arrangement profiles, or open the Advanced Studio Rack (track overrides, 4-tier channel loudness faders, `~a`/`~p` shapes, `~v` vibrato, drums, overflow arpeggiator, quantize grid, and `response.json` sweep calibration).
  - **Catalog**: Search, reorder (`#01..#96`), rename OLED titles, swap slots with automatic cache-busting filenames, re-apply profiles to synced `.mid` songs, or export `.mid`, `.ct`, and `catalog.txt` directly to phone storage.
  - **Monitor**: Pixel-accurate 128&times;32 SSD1306 5&times;7 OLED display simulator, touch-scrubbable 4-voice Piano Roll, real-time WebAudio 4-buzzer square-wave + noise drum synthesizer, per-buzzer **Mute / Solo** (`M`/`S`) strips, and arrangement quality telemetry.
  - **Cloud**: Native CORS-free Cloudflare Pages **Pull &amp; Merge**, **Mirror Cloud**, and **Direct Upload** (`BLAKE3` content-addressed deduplication) without needing Wrangler or a PC.

---

## Setting Up Cloudflare Pages Sync on Your Phone

### Option A: Pull Songs &amp; Editable `.mid` Files Only (No API Token Needed)
1. Open the **Cloud** tab.
2. Enter your **Pages Project Name** (e.g., `chiptune-natividad-4821`) or `.pages.dev` URL.
3. Tap **&darr; Pull &amp; Merge** — all `.ct` songs, companion `.mid` files, and `studio.manifest` metadata download onto your phone for offline playback and re-arrangement.

### Option B: Direct Upload from Android to Cloudflare Pages
Because an Android phone cannot run Node Wrangler OAuth, Direct Upload uses a scoped **Cloudflare API Token**:
1. Open the **Cloud** tab and tap **Get Token &nearr;** (opens `https://dash.cloudflare.com/profile/api-tokens`).
2. Tap **Create Token** &rarr; **Create Custom Token**.
3. Under **Permissions**, select:
   - **`Account`** &rarr; **`Cloudflare Pages`** &rarr; **`Edit`**
4. Tap **Continue to summary** &rarr; **Create Token**, and copy the token string.
5. Paste the token into **Cloudflare API Token** in the app and tap **Verify**:
   - Your **Account ID** and existing Cloudflare Pages projects are auto-discovered (tap any project chip to select it, or paste your `https://dash.cloudflare.com/<ACCOUNT_ID>/...` URL if your token is scoped to Pages-only).
6. Tap **Save Cloud Settings**, then tap **&#9729; Publish Library to Cloudflare Pages** whenever you want to push new or updated `.ct` + `.mid` songs live to your ESP32 player and PC Studio!

---

## Building &amp; Testing from Source

### Command-Line Build &amp; Full Verification Suite
```bash
# Runs 35 official BLAKE3 test vectors, CatalogStore tests, Mock Cloudflare Pages
# Direct Upload + Pull E2E tests, 18-run byte-for-byte PC CLI parity checks,
# UI/Bridge static contract checks, and builds + verifies the signed APK:
./chiptune-android/scripts/run_tests.sh
```

### Android Studio
Open the `chiptune-android/` folder directly in **Android Studio (Jellyfish / Koala or newer)** with Android SDK `API 34` installed:
1. Run `node chiptune-android/web-src/build_web_assets.mjs` whenever `chiptune-converter/src/` changes to refresh `app/src/main/assets/studio_bundle.js`.
2. Build &amp; Run the `:app` configuration onto your **vivo Y18** over USB/Wi-Fi debugging, or select **Build &rarr; Build Bundle(s) / APK(s) &rarr; Build APK(s)**.
