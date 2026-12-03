# CHIPTUNE32

4-voice passive-buzzer chiptune system for Classic ESP32 + 128x32 SSD1306 OLED + Cloudflare Pages OTA catalog.

## Repository Layout

- **`chiptune-converter/`** — **Engine 4** MIDI-to-CT1 chiptune arranger & Cloudflare Pages publisher (TypeScript / Node 18+).
  - Full MIDI ingestion (`CC64` damper pedal, `CC7 × CC11` channel gain, song-relative `[p96]` velocity normalization, MIDI key signatures, duplicate-trigger collapse) (`src/cli.ts`, `src/score.ts`)
  - Three-stage polyphonic piano hand & Huron perceptual voice separation + windowed anti-pedal filter + wide broken-chord LH arpeggio bloom (`src/voices.ts`)
  - Homorhythmic harmony-twin separation, explicit title/treble octave-layer preference, solo guitar/baritone intro relay, and Konzertmeister foreground solo takeover (`src/roles.ts`)
  - Modulating Viterbi key-center tracking (`Dm -> Em`, `G -> G#`) & functional cadence grammar (`ii/iiø7 -> V7 -> I`, `vii°7 -> i`, secondary dominants) (`src/tonality.ts`, `src/chords.ts`)
  - Joint 4-part Huron contrapuntal solver (parallel 5th/8ve prohibition, direct/hidden perfect-interval penalty, leading-tone & chordal-7th resolution, acoustic low-interval limit) (`src/voicelead.ts`)
  - Exact Arkin–Silverberg min-cost flow voice selection, channel-locked Buzzer 1 Lead / Buzzer 2 Bass, transient drum ducking, phrase-arch dynamics, and optional `--shapes` / `--vibrato` hardware note shaping (`~s`, `~a`, `~p`, `~v`) (`src/flow.ts`, `src/assign.ts`, `src/arrange.ts`, `src/text.ts`)
- **`esp32-player/`** — 4-buzzer ESP32 Arduino firmware (`esp32_player/`) with click-free phase-continuous LEDC PWM, real-time `~s`/`~a`/`~p`/`~v` hardware note envelopes & delayed 6.25 Hz vibrato, buzzer frequency-response calibration sketch (`ESP32_Buzzer_Sweep/`), sample songs, and host C++ unit & hardware simulation test suite (`tests/run_all_tests.sh`).
- **`chiptune-android/`** — **CHIPTUNE32 Studio for Android (`CHIPTUNE32-Studio-v2.2.0-android.apk`)** targeting **Android 14 (`API 34`) / vivo Y18** (compatible with Android 8.0+): offline Engine 4 MIDI-to-`.ct` conversion, 4-buzzer WebAudio synth + 128×32 OLED & touch-scrubbable Piano Roll monitor, `#01..#96` catalog manager, and native `BLAKE3` Cloudflare Pages Direct Upload + two-way `.mid`/`.ct` Cloud Pull sync (intentionally excluding ESP32 flashing / `secrets.h`).
- **`MIDI/`** — 10 real-world piano & multi-track test MIDI files.
- **`ESP32_Chiptune_Wiring_QuickRef.pdf`** — Hardware wiring reference (GPIO 25/26/27/32 -> 1k -> 2N3904 -> passive buzzer + 100 ohm to 5V + flyback diode; buttons GPIO 13/14/18/19; OLED SDA 21 / SCL 22).
- **`CHIPTUNE32-all-in-one.zip`** — Complete all-in-one turnkey bundle containing both `chiptune-converter/` (with prebuilt `dist/` and runtime `node_modules/`) and `esp32-player/` (4-buzzer + note-shaping firmware, calibration sweep sketch, and tests), plus `MIDI/`, `ESP32_Chiptune_Wiring_QuickRef.pdf`, and `README.md`.
- **`chiptune-converter.zip` & `esp32-player.zip`** — Individual standalone archives (`chiptune-converter.zip` includes prebuilt `dist/` and runtime `node_modules/`).

## CHIPTUNE32 Studio (GUI Song Manager & 4-Buzzer Previewer)

Add, preview, reorder, swap, and publish songs without touching the command line:

- **Windows**: Double-click **`Start CHIPTUNE32 Studio.bat`**
- **macOS / Linux**: Run `./start-studio.sh` (or `cd chiptune-converter && npm run studio`)

Features inside **CHIPTUNE32 Studio**:
- **Drag-and-Drop MIDI Queue & `MIDI/` Folder Scanner** — Convert single or batch `.mid` / `.midi` files with 6 curated conversion profiles (*ESP32 Studio 4-Buzzer*, *Solo Piano & Ballad*, *J-Rock / Anime Band*, *Retro 8-Bit Shimmer*, *Clean Sustained Voices*, *Legacy 3-Buzzer Board*) plus custom user presets.
- **Real-Time 4-Buzzer WebAudio Hardware Synth & Piano Roll** — Audition exact `CT1` output with hardware-accurate `~a` attack, `~p` pluck decay, delayed 6.25 Hz `~v` vibrato, pitch-swept drums, and per-buzzer **Mute / Solo** (`M`/`S`) buttons before uploading.
- **Pixel-Exact 128×32 SSD1306 5×7 OLED Simulator** — Preview exact title scrolling, `#slot` numbering, and playhead progress as rendered on the physical ESP32 screen.
- **Full Catalog Management (`#01..#96`)** — Reorder ESP32 Prev/Next button order, inline rename titles, bulk delete, or **Swap** any song slot in-place with automatic cache-busting filenames.
- **1-Click Cloudflare Pages Publish & BOM-Free `secrets.h` Writer** — Deploy directly to Cloudflare Pages and write guaranteed pure-ASCII `esp32-player/esp32_player/secrets.h`.

## Quick CLI Commands

Convert all MIDIs in a folder (4-buzzer mode) and publish to Cloudflare Pages:

```powershell
cd chiptune-converter
Remove-Item out -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem "..\MIDI" -Filter *.mid | ForEach-Object { node dist/cli.js $_.FullName out --buzzers 4 --shapes --vibrato }
node dist/publish.js out
```

Run all automated tests:

```bash
cd chiptune-converter && npm run build && bash tests/run_tests.sh
cd ../esp32-player && bash tests/run_all_tests.sh
```
