# HANDOFF: ESP32 Chiptune Player (converter engine 3 + 4-buzzer firmware)

Updated with Engine 3 architecture and real-MIDI corpus verification. Read this first, then `chiptune-converter/README.md` and `esp32-player/README.md`.
An older hand-off (`ESP32_Chiptune_Player_Full_Hand-off.md`, written by a previous AI) may also be uploaded: it is still right about the hardware, the
Cloudflare setup, the catalog and the user, but wrong about everything that changed since (see section 5).

## 1. The owner and how to talk to them
- A student and independent developer in Capas, Tarlac, Philippines. Windows 11 + PowerShell, Arduino IDE, Node 24, a phone for chat. Not a music-theory or
  electronics expert: **plain words, short answers, no jargon, explain what a choice means and give a recommended pick.** When they said "i dont understand any of
  this question", the fix was to restate the question in plain words with a default.
- They want a plan reported **in chat before** any building ("report here first"), then they say "go". Do not build before they agree.
- They value honesty about what is **untested** (nothing here has run on real buzzers yet; every test is on a PC). Never claim a sound improvement you cannot hear; say what was measured.
- They keep three guides as Claude Docs (converter how-to, wiring guide, publish-and-flash guide) and prefer them **edited in place**, not recreated. These are now outdated (section 9).
- Their MIDI files are in `G:\MIDI`; copies of the 11 files they uploaded as examples are in `chiptune-converter/midi_examples/` (numbered 01-11; README maps them to the original names; 01 and 02 are identical; 10 different songs = 7 single-track piano covers + 3 band arrangements). They paste a long PowerShell loop to convert all their files (section 3).
- Sandbox limits in this environment: one tool call can run about 300 s; the web tools exist; no real audio.

## 2. Hardware and accounts (unchanged)
- Classic ESP32 dev board. Four **passive** buzzers on GPIO 25, 26, 27, 32, each: GPIO -> 1 k -> 2N3904 base; emitter GND; collector -> buzzer; buzzer + side -> 100 ohm -> 5V; a diode across the buzzer (stripe to the 5V side).
- Four buttons GPIO 13 (UP), 14 (DOWN), 18 (CONFIRM), 19 (BACK) to GND (internal pull-ups). 0.91 inch 128x32 SSD1306 I2C: SDA 21, SCL 22, 3V3.
- Songs are published to Cloudflare Pages: `https://chiptune-natividad-4821.pages.dev/` (project `chiptune-natividad-4821`). The ESP32 downloads `catalog.txt`, then the chosen `.ct`.
- Wi-Fi name/password and that URL are already in `esp32-player/esp32_player/secrets.h` inside the firmware zip (do not copy the password into chat or docs). 2.4 GHz only.
- `publish.config.json` in the converter folder holds the Cloudflare project name; if missing: `node dist/publish.js --setup chiptune-natividad-4821 --existing --url https://chiptune-natividad-4821.pages.dev/`.

## 3. What the user runs (keep these working)
Convert + publish every MIDI in `G:\MIDI` in four-buzzer mode (paste in PowerShell after `cd` to the converter folder):

    Remove-Item out -Recurse -Force -ErrorAction SilentlyContinue; Get-ChildItem "G:\MIDI" -Filter *.mid | ForEach-Object { $t = ($_.BaseName -replace '\.mid$','' -replace '[^\x20-\x7E]','' -replace '\(\s*\)','' -replace '\s+',' ').Trim(); if (-not $t) { $t = 'Song' }; node dist/cli.js $_.FullName out --name $t --buzzers 4 }; node dist/publish.js out

One song: `node dist/cli.js "G:\MIDI\song.mid" out --buzzers 4` (prints a Tracks list and a "What was kept" report; `--lead N` overrides the melody track).
The upload replaces the whole site, so every run must convert all songs into `out`. On the player: BACK (idle) refreshes the list; UP/DOWN pick; CONFIRM plays/pauses; BACK stops.
`--buzzers 3` makes songs for the original firmware (notes on buzzers 1-3, drums on 4); `--buzzers 4` needs the new firmware.

## 4. The two zips
**chiptune-converter.zip** (Node/TypeScript; `dist/` is built; `node_modules/` is included; no install needed)
- `src/` TypeScript source. Rebuild with `npx tsc` (needs `typescript` and `@types/node`, which are NOT in the zip: install them temporarily, e.g. `npm i --no-save typescript @types/node`, or use `--typeRoots` as this conversation did).
  After editing `src/`, always rebuild `dist/` and re-zip, because the user runs `dist/`.
- `midi_examples/` the user's 11 example MIDI files with a README (numbers 01-11 match this document). `python3 tools/measure_examples.py [--no-chords ...]` converts them all and prints the table of section 7.
- `tests/` (`sh tests/run_tests.sh`, about 1-3 minutes, needs python3): fixtures, brute-force check of the note chooser, melody recovery, real-world cases, theory cases, rules, publish, limits.
- `tools/verify.py` (independent song-file decoder), `tools/analysis/` (scripts to study real MIDI files; see its README).
- `HANDOFF.md` (this file).
**esp32-player.zip** (Arduino sketch + PC tests)
- `esp32_player/` the sketch (`.ino` + headers). `secrets.h` is pre-filled. `ESP32_Buzzer_Sweep/` is a separate sketch (rate each buzzer's loudness per pitch, click test).
- `sample_songs/` (old-format songs), `sample_songs_v2_3buzzer/`, `sample_songs_v2_4buzzer/` (made by this converter).
- `tests/run_all_tests.sh` (about 15 s): unit tests (about 10,200 checks), playback of every sample song against an independent reader, sketch compile against stand-ins, a simulated-hardware run (603 checks).
Everything is also bundled in one file, `chiptune-project-all.zip` (both folders + this file + the starter prompt). Current state at hand-off: **all tests in both zips pass**.

## 5. What changed since the old hand-off
- Old engine (motif-based, fixed roles: V1 lead, V2 harmony at 25% pulse, V3 bass, V4 drums) is **gone**. New engine written from scratch, no vendored code.
- Four buzzers are equal; roles are only preferences. In `--buzzers 4` songs notes may use buzzer 4 and a drum borrows any free buzzer.
- Song format CT1 text, extended (backward compatible): `A B C F` note on buzzer 1-4, `a b c f` silence, `D G H I` drum on buzzer 4,1,2,3, `E` end; `.x` loudness 1-15 (sticky per buzzer).
  Old firmware cannot play songs that use `F f G H I` (it shows an error).
- Firmware: loudness 1-15 now maps to pulse widths 80..500 (1/1000) so the loudness of the main tone rises evenly from 1/4 to full (table in `player_core.h`, `pulseWidth()`); all four buzzers use a 50% base width.
  Drums borrow the buzzer named by their code; a note starting on a drum's buzzer cancels the drum; a new drum on another buzzer silences the old one.
- Converter flags removed: `--low-note --high-note --arp-gap`. New: `--buzzers --lead --bass --lead-range --bass-range --other-range --mix --no-chords --bass-busy --arp-pattern --arp-step-ms(33) --arp-notes --response --settings --quantize` (see its README). Per-song settings: `<song>.chip.json`.
- The runner `tests/run_all_tests.sh` used to hide failures behind `| tail`; fixed (logs to /tmp, checks exit codes). Never pipe a test into `tail` and trust the exit code.

## 6. Converter pipeline (Engine 3 `src/`, in order)
1. `score.ts` (`normalizeScore`, `buildBeatGrid`): exact variable-tempo / time-signature beat grid, ghost-noise filtering, and rolled-chord consolidation (`rollId` / `harmonicStart` up to ~65 ms spread so rolled piano `Amaj7` chords voice as simultaneous 4-part chords rather than 30 Hz arpeggios).
2. `tonality.ts` & `structure.ts`: Krumhansl–Schmuckler key/mode estimation, bar-aligned phrase/section segmentation, and `motif`-inspired stream profiling (`ostinatoScore`, `melodicScore`, `wideBeatArpRatio`).
3. `voices.ts` (`separatePolyphonicTrack`): two-stage polyphonic voice & hand separation:
   - Stage 1 (`splitHandsViterbi`): smooth left/right-hand split boundary `S(t)` with anatomical `<= 14`-semitone 1-hand span guard, left-hand bass-octave unity, and compact staccato `"oom-pah"` stride chord unity.
   - Stage 2 (`extractUpperVoices`): Huron pitch-proximity + skyline Viterbi right-hand lead recovery, parallel-octave shadow suppression, and high bell-ping rejection.
   - Stage 3 (`extractLowerVoices`): separates deep root/walking bass notes from off-beat `"pah"` chords.
4. `roles.ts` & `melody.ts`: duplicate/octave-copy track removal, ensemble role scoring, section-aware **Lead Relay** (automatically promotes solo/verse instruments like Trombone or Piano during primary lead rests while blocking arpeggiators) and **Bass Relay** (relays secondary/piano bass lines during primary bass rests).
5. `chords.ts` (`analyzeChords`): 14 chord qualities (`maj, m, 7, maj7, m7, dim, dim7, m7b5, aug, sus2, sus4, 7sus4, 6, 5`) with Viterbi smoothing and tones ordered `3rd -> 7th -> root -> 5th`.
6. `place.ts`: whole-octave line & phrase placement with passive-buzzer `2–3 kHz` resonance avoidance and optional `--response` calibration.
7. `accomp.ts` & `voicelead.ts`: gate-aware `thinBass` (calms legato 16th-note Alberti bass while preserving staccato polka bounce), strict `bass + 3 .. melody - 2` guide-tone voicing on Buzzers 3 & 4 with zero simultaneous pitch-class duplication on 4 buzzers, and continuous 30 Hz chord arpeggios on 3 buzzers.
8. `flow.ts`, `assign.ts`, `arrange.ts`: exact Arkin–Silverberg min-cost flow `selectBest`, channel-locked Buzzer 1 Lead (`100%`) & Buzzer 2 Bass (`97–100%`), transient drum ducking (`+2 ms` guard) on Buzzer 4, and `~18–24 ms` repeated vocal syllable breaths.
9. `encode.ts`, `text.ts`, `publish.ts`, `cli.ts`: CT1 & binary encoding, automatic `.mid.mid` stripping, fullwidth/diacritic/CJK-to-ASCII `cleanTitle` normalization for the 5x7 OLED font, CRC-32 catalog generation, and Cloudflare Pages publishing.

## 7. Findings from the user's real files (Engine 3 measurements; 4-buzzer mode)
| file | key | melody notes (coverage) | added octave jumps | chord under bass | chord above melody | stream lock (B1 / B2) | bass notes/s | chord spans |
|---|---|---|---|---|---|---|---|---|
| 01/02 (`in the pool` piano) | E major | 502 (97%) | 0 | 0% | 0% | 100% / 97% | 1.1 | 77 |
| 03 (`Dawn And Fireflies` piano) | G major | 786 (100%) | 0 | 0% | 0% | 100% / 100% | 2.04 | 308 |
| 04 (`Makeine LOVE 2000` band) | C# major | 423 (88%, relay #0,#6) | 0 | 0% | 0% | 100% / 100% | 2.98 | 203 |
| 05 (`Imawanokiwa` band) | A minor | 969 (98%, relay #1) | 0 | 0% | 0% | 100% / 100% | 2.70 | 208 |
| 06 (`Larping Tombstone` 45-tr) | G# major | 279 (83%, relay #1,#5,#17,#19) | 0 | 0% | 0% | 100% / 99% | 2.59 | 132 |
| 07 (`Shibetsu` ragtime piano) | G major | 500 (100%) | 0 | 0% | 0% | 100% / 100% | 1.66 | 130 |
| 08 (`TETORIS` polka piano) | F# minor | 1205 (100%) | 0 | 0% | 0% | 100% / 100% | 3.44 | 130 |
| 09 (`Matasaburo` piano) | G major | 806 (100%) | 0 | 0% | 0% | 100% / 100% | 2.58 | 195 |
| 10 (`Hitchcock` piano) | C# major | 904 (100%) | 0 | 0% | 0% | 100% / 99% | 3.08 | 190 |
| 11 (`Senbonsakura` piano) | D minor | 1172 (100%) | 0 | 0% | 0% | 100% / 100% | 2.57 | 220 |
Before the work: added octave jumps 2-63 per song; chord notes under the bass up to 94% (07) and 54% (08); chord notes above the melody 62% (11); bass up to 7.9 notes/s (08); same note on two buzzers in 5-14% of band-file notes (now ~1%).
Files 01 and 02 are byte-identical. None of the files has sustain-pedal data (so no pedal logic). 06 has layered duplicate tracks and a "synth bass" program on high notes (handled).
Real-file chord output looks musical (07: Gm7 C7 F A7 Dm7 ... a ii-V-I loop). Chord names can differ from a musician's (C6 = Am7); the notes used are still real.

## 8. Research summary (what chiptune arrangers do) and where the engine stands
Sources read: LANDR "chiptune in 7 steps", Chiptuna guide, the Ludomusicology paper on limited-polyphony chips (Famichord = seventh chord without its fifth; arpeggio as harmonic compression; channel sharing),
composer interviews (Matsumae, Kaufman: melody and bass are indispensable; chords as very fast notes or big bass leaps), composercode (the fifth is the most expendable chord tone),
nesdev threads (arpeggio every 2 frames sounds smoother than every frame; detached/staccato cut and accent at note start keep notes distinct), Disasterpeace (notes are not constant volume; silences used as echo),
8beety/chiproll/Arcadia (converters: detect key+chords, split lead/chords/bass, quantize to a grid), melody-extraction and voice-separation papers, a phrase-stealing paper, an octave-scrambling recognition study (move whole lines by octaves, never single notes).
Implemented: melody-first, whole-line octaves, exact note selection, chord detection, calm bass, chord voicing between bass and melody, chord-tone arpeggios (third first, fifth last), mix by role, drums as short borrowed buzzers.
**Not implemented (designed in section 10):** note envelopes (accent/pluck/decay), vibrato, detached cut, echo on idle buzzers, optional harmony fill, automatic per-song setting trials, quantization by default (option exists, off).

## 9. Known issues / limits
- Sparse piano songs leave buzzers idle: in 07 and 09 buzzers 3 and 4 sound only 7-13% of the time (the music has just melody + bass): candidates for the echo and harmony-fill options.
- Nothing has been heard on real hardware; the user reported the first engine-2 build "got better but mostly unnoticeable", then asked for music theory work (this conversation's chord stage). Their reaction to this stage is **unknown**.
- Weights, ranges (lead 60-96, bass 45-64, other 55-91), `CHANGE` 0.4, window 900 ms, `bassBusy` 4 are untuned guesses. Buzzers are weak at low pitch: the sweep sketch + `--response` is the way to tune.
- When bass and melody are close (< ~5 semitones apart) chord notes may sit just above the melody (06: 26%).
- Melody = top line found by a heuristic; where the tune is an inner voice under busy decoration it can pick the decoration (`--lead` only picks a track, not a voice within a piano track).
- `ledc_set_freq` may click on every pitch change (forum report, unverified); relevant to fast arpeggios and especially to vibrato. The click test in the sweep sketch checks it. Wi-Fi current spikes can also cause clicks (capacitor on 5V, or `WIFI_OFF_WHILE_PLAYING` in `config.h`).
- Firmware first flash with the new code is still pending hardware feedback (README of the player says it was only tested on a PC).
- The three Claude Docs guides and the old hand-off are out of date (flags, voice roles, new codes, loudness mapping, new zips). Update them **in place** when the user agrees.

## 10. What to do next (in this order; report the plan in chat and wait for "go" before building)
**A. Ask for listening feedback** (plain questions): which songs, and what is wrong: melody missing / too busy / chords wrong / too quiet / harsh. Ask them to convert one song twice, with and without `--no-chords`, and say which sounds better.
 Use the numbers in the report to tune: e.g. chords flicker -> raise `CHANGE`/window in `chords.ts`; bass too busy/too sparse -> `--bass-busy`; accompaniment too loud -> `--mix`.
**B. Note shaping (needs a firmware change; user already agreed; they will reflash).**
 - Format: optional shape after loudness, `A60.e~a` (sticky per buzzer, only written on change): `s` sustain (default), `a` accent (first ~35 ms louder then settle), `p` pluck (decays to ~40% over ~300 ms), `v` sustain + vibrato after ~250 ms (+-1.5% at ~6 Hz).
 - Converter: add `shape` to `Ev` (`encode.ts`) and `VNote`; `text.ts` writes `~x` on change; `arrange.ts` sets shapes by role (melody `a`, bass `p`, chords/counter `s`; `v` only with new `--vibrato` for melody notes >= 400 ms); `--no-shape` writes none;
   detached cut: end of a melody note >= 100 ms shortened by `--detach-ms` (default 12) when the next note follows within 5 ms. `tools/verify.py` must parse `~x`.
 - Firmware: `ct_format.h` parse `~x` (sticky shape per voice, like `vel_`); `player_core.h`: keep per-voice note start tick, shape, base amplitude; every ~8 ms recompute amplitude (loudness table inverse: width = asin(A)/pi*1000, floor ~40) and call `out_->tone(...)` with the same pitch (duty-only changes do not reset the LEDC timer); vibrato changes the pitch every ~12 ms via the same call (config `VIBRATO_ENABLED`, default false in converter output unless `--vibrato`).
   Pause/resume restarts the envelope. Drums unchanged. Keep `held_` logic.
 - Tests to update: `tests/host/test_core.cpp` (new unit tests for envelope values and parse), `tests/check_firmware.py` (ignore extra same-pitch duty updates inside a note when comparing note commands; check envelope separately), `tests/sim/sim_main.cpp` (expected duty only checks note starts with shape `s`), regenerate `sample_songs_v2_*`.
**C. Echo option** `--echo` (off by default): for melody notes >= 250 ms, if a buzzer is free during [start+delay, end+delay] (delay about half a beat, 120-300 ms) add a copy at ~40% loudness. Post-pass after assignment in `arrange.ts`; never overlap notes on a buzzer.
**D. Harmony fill** `--fill` (off by default): in chord spans with no accompaniment and free buzzers add a low-weight chord arpeggio (the machinery `chordMembers` + low weight 5 so it never displaces real notes).
**E. Documentation:** update the converter README, the three Claude Docs guides (in place) and this hand-off. Offer the user a plain-language "how to use" page with the commands in section 3.
**F. Hardware loop:** after the user flashes, ask for the Serial Monitor text if anything fails; use the sweep sketch (`s`, `j`) to build `response.json`; use the click test (`c`).

## 11. Lessons / pitfalls from this conversation
- Back up before bulk edits: a clean-up once deleted `splitForDrums` along with a neighbouring helper (restored from the packaged copy). Re-run `npx tsc` and the tests after every edit.
- Real data beat synthetic tests: the melody finder passed all synthetic tests while locking onto the wrong line in real piano files. Use `python3 tools/measure_examples.py` and `tools/analysis/` on `midi_examples/` after every change to melody/chord/placement code (compare the table in section 7).
- Do not build tools specific to these MIDI files; use them as examples and fix general causes.
- Keep drum lengths in `src/types.ts` (`DRUM_MS`) equal to the table in `esp32_player/player_core.h`; keep `pulseWidth()` table identical in `tests/check_firmware.py`.
- `tests/check_firmware.py` on very long songs is slow (a 700 s song took ~150 s); keep sample songs short.
- Sandbox: a single command must finish in ~300 s; run long tests separately with `timeout`; `/usr/bin/time` is missing.
- Final answer style for the user: what was done, what was measured, what is unknown, what they must do (numbered steps with commands).
