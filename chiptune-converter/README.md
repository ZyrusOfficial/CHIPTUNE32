# chiptune-converter (engine 4)

Turns any MIDI file (single-track piano covers, multi-track band/anime arrangements, game OSTs) into a clean, expressive song file for the 4-buzzer ESP32 player, and can publish your song folder straight to Cloudflare Pages.

Needs Node 18 or newer. `dist/` is already built and `node_modules/` is included inside `chiptune-converter.zip`, so there is nothing to install when using the zip.

    node dist/cli.js song.mid out_dir --buzzers 4                    # converts (compatible with both original & updated 4-buzzer firmware)
    node dist/cli.js song.mid out_dir --buzzers 4 --shapes --vibrato # adds hardware ~a accent, ~p pluck decay & ~v delayed vibrato (updated firmware)
    node dist/cli.js song.mid out_dir --buzzers 4 --publish          # ...and uploads the whole out_dir
    node dist/publish.js --setup my-project-name                     # one time: creates the Cloudflare Pages project (run `npx wrangler login` first)
    node dist/publish.js out_dir                                     # upload an existing folder

Run `node dist/cli.js` without arguments for all options. The tool prints a **Tracks** list (which MIDI track became melody, relay, bass, counter-melody, chords, drums) and a **What was kept** report. Read them: if you want a different melody track, convert again with `--lead N`.

## Two modes

| | `--buzzers 3` (default) | `--buzzers 4` (recommended) |
|---|---|---|
| Melodic/harmonic voices | buzzers 1–3 (chords arpeggiated on buzzer 3) | all four buzzers (real 4-part guide-tone harmony + counter-melody) |
| Drums | buzzer 4 (`D`) | buzzer 4 (`D`) with transient ducking so chords and percussion coexist cleanly |
| Needs | original or 4-buzzer firmware | 4-buzzer firmware in `esp32-player` |

## What Engine 3 does (in order)

1. **Score normalization & rolled-chord consolidation (`src/score.ts`).** Builds an exact tempo/time-signature beat grid, filters ghost noise, and unifies harp-style rolled chords (up to ~65 ms spread, like jazz `Amaj7` piano rolls) into clean harmonic slices while keeping their gentle staggered entry.
2. **Key & phrase/section segmentation (`src/tonality.ts`, `src/structure.ts`).** Estimates key/mode via Krumhansl–Schmuckler profiles and segments the song into bar-aligned phrase windows and sections, scoring streams for expressive conjunct melody vs ostinato/arpeggiator loops vs pads.
3. **Two-stage polyphonic voice & hand separation (`src/voices.ts`).**
   - *Stage 1 (Staff/Hand Viterbi):* Tracks a smooth left/right-hand split boundary `S(t)` using bimodal gap geometry, anatomical 1-hand span limits (`<= 14` semitones), left-hand bass-octave unity, and compact staccato `"oom-pah"` stride chord detection so right-hand rests never pull left-hand accompaniment into the melody and vocal verse dips (like `A3`) stay intact in the melody.
   - *Stage 2 (Huron Perceptual Right-Hand Stream):* Recovers the principal vocal/piano lead via Viterbi pitch-proximity + skyline salience, consolidates true parallel-octave melody doublings, and rejects static high decorative bell pings.
   - *Stage 3 (Bass vs Off-Beat Stride/Polka Separation):* Separates deep root/walking bass anchors from off-beat `"pah"` chords so Buzzer 2 plays a rock-solid bass groove while Buzzers 3 & 4 play the off-beat chord stabs.
4. **Section-aware multi-track Lead Relay & Bass Relay (`src/roles.ts`, `src/melody.ts`).** Detects duplicate/octave-copy tracks, identifies primary lead, bass, counter-melody, chord comping, and drums, and automatically relays the lead melody (or bass) to solo/verse instruments during multi-bar rests of the primary track while blocking arpeggiators from hijacking the lead.
5. **Passive-buzzer-aware register placement (`src/place.ts`).** Moves lines/phrases by whole octaves (never scrambling individual notes), avoids pushing wide vocal/piano melodies into the harsh `2–3 kHz` piezo/magnetic buzzer resonance peak, and keeps bass grounded in `E2..E4`. Supports custom buzzer calibration via `--response`.
6. **14-quality functional harmony & guide-tone voice-leading (`src/chords.ts`, `src/accomp.ts`, `src/voicelead.ts`).**
   - Viterbi chord recognition across beat windows (`maj, m, 7, maj7, m7, dim, dim7, m7b5, aug, sus2, sus4, 7sus4, 6, 5`).
   - Gate-aware bass thinning: calms overly busy continuous 16th-note Alberti/arpeggio bass lines while preserving crisp staccato polka/rock grooves.
   - Voices Buzzers 3 & 4 strictly between `bass + 3` and `melody - 2` using **3rd & 7th guide-tone priority**, zero pitch-class duplication against simultaneous melody/bass, common-tone retention, and Huron minimum-motion voice leading (falling back to smooth 30 Hz chord arpeggios in `--buzzers 3` mode).
7. **Exact min-cost flow selection & channel-locked stream assignment (`src/flow.ts`, `src/assign.ts`, `src/arrange.ts`).**
   - Exact Arkin–Silverberg min-cost flow (`selectBest`) guarantees maximum-weight polyphonic selection (`0` unplaced notes).
   - Locks Lead Melody onto Buzzer 1 (`100%` stream purity) and Bass onto Buzzer 2 (`97–100%` stream purity) so listeners follow two rock-steady outer voices.
   - Transient drum ducking on Buzzer 4 carves clean millisecond gaps (`drum_ms + 2 ms`) out of sustained 4th-voice chord notes so percussion and 4-part harmony coexist without dropping either.
   - Adds crisp `~18–24 ms` syllable re-attack breaths on repeated legato vocal notes so lyrics never blur into flat drones.
8. **OLED-clean titles & CT1 output (`src/text.ts`, `src/encode.ts`, `src/publish.ts`).** Normalizes fullwidth punctuation (`：`, `｜`, `！`), strips Latin accents (`Café` -> `Cafe`), removes redundant CJK duplicates when a readable ASCII title is present (e.g. `千本桜(Senbonsakura)` -> `Senbonsakura`), and strips repeated `.mid.mid` extensions so titles render cleanly on the 128x32 SSD1306 OLED without `???` blocks.

## Options worth knowing
`--name "Title"`, `--buzzers 3|4`, `--shapes` (`~a` attack accent, `~p` piano/bass pluck decay, `~s` sustain), `--vibrato` (delayed 6.25 Hz `~v` vibrato on long melody notes; implies `--shapes`), `--lead N`, `--bass N[,N]`, `--lead-range 60-96`, `--bass-range 45-64`, `--other-range 55-91`, `--min-note-ms 30`,
`--gap-ms 6`, `--mix 15,12,9,7`, `--no-chords`, `--bass-busy 4`, `--arp-pattern updown`, `--no-arp`, `--arp-step-ms 33`, `--arp-notes 3`, `--no-drums`, `--quantize 16`,
`--response file.json`, `--settings file.json`, `--json`, `--bin`, `--publish`, `--quiet`.

## Measured across all 10 real songs in `MIDI/` (`--buzzers 4`)
- **Added octave jumps / contour mismatches in melody:** `0` across all 10 songs (`0/10`).
- **Voicing bounds:** `0%` chord notes under bass across all 10 songs (`0/10`) and `0%` chord notes above melody across all 10 songs (`0/10`).
- **Channel stream lock:** `B1 = 100%` lead melody across all 10 songs; `B2 = 99–100%` bass across all 10 songs.
- **Section melody coverage:** `97–100%` across all 10 songs (including solo guitar intros, brass bridges, and overlapping two-piano foreground takeovers).
- **Modulating tonality & counterpoint:** Tracks mid-song key modulations (`G major -> G# major`, `F major -> G major`, `D minor -> ...`), blooms wide broken-chord left-hand arpeggios onto Buzzers 3 & 4, and enforces Huron's acoustic low-interval limit and parallel-5th/8ve prohibition.

## Tests
`bash tests/run_tests.sh` runs all converter verification suites:
- 24 fixture builds (`--buzzers 3` and `--buzzers 4`) verified by independent decoder `tools/verify.py`
- `tests/check_flow.js`: 400 random min-cost flow cases compared against brute force + 20,000-note benchmark
- `tests/check_melody.py`, `tests/check_response.py`, `tests/check_real_world.py`, `tests/check_theory.py`, `tests/check_rules.py`, `tests/check_publish.py`, `tests/check_limits.py`
- `tests/check_engine3.py`: multi-track lead/bass relay, rolled `Amaj7` 4-part guide-tone voicing, ragtime `"oom-pah"` separation, transient drum ducking, repeated vocal syllable breaths, OLED title normalization, and full real-MIDI corpus quality gate.
