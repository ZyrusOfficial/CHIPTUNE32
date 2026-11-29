# chiptune-converter (engine 2)

Turns a MIDI file into a small song file for the ESP32 buzzer player, and can publish it to Cloudflare Pages.
Needs Node 18 or newer. `dist/` is already built and `node_modules/` is included, so there is nothing to install.

    node dist/cli.js song.mid out_dir                     # converts, writes out_dir/song.ct and out_dir/catalog.txt
    node dist/cli.js song.mid out_dir --publish           # ...and uploads the whole out_dir
    node dist/publish.js --setup my-project-name          # one time: creates the Cloudflare Pages project (run `npx wrangler login` first)
    node dist/publish.js out_dir                          # upload an existing folder

Run `node dist/cli.js` without arguments for all options. The tool prints a **Tracks** list (which MIDI track became melody,
bass, ...) and a **What was kept** report. Read them: if the melody track is wrong, convert again with `--lead N`.

## Two modes

| | `--buzzers 3` (default) | `--buzzers 4` |
|---|---|---|
| Notes | buzzers 1-3 | all four buzzers |
| Drums | buzzer 4 | borrow whichever buzzer is free for a few milliseconds |
| Needs | the original firmware | the new firmware in `esp32-player` (old songs still play on it) |

Use `--buzzers 3` to hear the new engine on the firmware you already have. Use `--buzzers 4` after you flash the new firmware.

## What the engine does (in order)
1. **Finds the melody.** Tracks that play the same notes (layered instruments, octave copies) are used once. Every other track gets a melody score
   (how single-note it is, how high it sits, how many notes, how smoothly it moves, hints from the track name and from the General MIDI instrument:
   lead synths and solo instruments up, pads and strings down, a bass patch only counts on low notes). The best track is the lead (`--lead N` overrides).
   A track that holds chords (a piano) is split into lines with a Viterbi search: for every group of notes that start together it picks one note (or none)
   so the chosen notes make a smooth line that stays on top (the further a note is below the highest note of its group, the more it costs). Notes far below
   the register of the upper voice are accompaniment: a line cannot start on them, so the left hand does not become melody when the right hand rests.
   A note that starts while a clearly higher note is still sounding is accompaniment too. Low left-hand notes become the bass when there is no bass track;
   several bass tracks are merged into one line. Counter-line and chord notes that repeat the melody or bass note are left out.
2. **Moves each line by whole octaves** into the range the buzzers play well (`--lead-range`, `--bass-range`, `--other-range`). Never note by note:
   tunes with notes scattered over random octaves are hard to recognise. A phrase (notes between rests of half a second or more) that does not fit with
   the line's shift gets its own, so the shape inside every phrase is kept. A note may sit a fourth below or an octave above the range before it is
   moved on its own. With `--response` the loudness of your buzzers at each pitch is taken into account.
3. **Works out the chords.** The song is cut into windows of at least 0.9 s (about two beats, from the file's own tempo and time signature); every window is
   matched against 14 chord shapes (triads, sevenths, sus, 6ths, power chords) with the lowest note counting extra, and a Viterbi search keeps the chord from
   flickering. Then (all switched off by `--no-chords`): a **busy bass** (more than `--bass-busy` notes a second) is thinned to the first note of each beat, a calm
   bass is left alone; **chord notes are moved by octaves into the space between the bass and the melody**; **arpeggios use the notes of the chord that is really
   sounding** (third first, then seventh, root, fifth last), go on for the whole chord and play up-and-down (`--arp-pattern`); a left hand that plays a chord one note
   after another (so no two notes start together) is replaced by such an arpeggio.
4. **Gives every note an importance weight** (melody and bass far above everything else; longer, louder and strong-beat notes count more;
   notes of one phrase share part of their phrase's average).
5. **Chooses the best set of notes exactly.** Picking the most valuable notes with at most 3 (or 4) sounding at once is solved with a minimum-cost flow,
   not a rule of thumb (`src/flow.ts`; `tests/check_flow.js` compares it with brute force). Drum hits compete in the same step (4-buzzer mode); accompaniment
   notes are cut where a drum sounds and joined again afterwards.
6. **Chords that do not fit as real chords become arpeggios** (at most `--arp-notes` tones, one step every `--arp-step-ms`, default 33 ms = about 2 video frames,
   which sounds smoother than 1) and the choice is made again.
7. **Mixes.** Loudness comes from the role: melody 15, bass 12, counter-lines 9, chords 7 (`--mix`), with a little of the dynamics of the file. The
   new firmware turns loudness into pulse width, so chords really are quieter than the melody.
8. **Hands notes to buzzers.** The melody stays on one buzzer, the bass on one buzzer; other notes prefer the buzzer whose last note was closest in pitch.
9. **Leaves a short gap** (`--gap-ms`) between repeated notes.

## Options worth knowing
`--name "Title"`, `--buzzers 3|4`, `--lead N`, `--bass N[,N]`, `--lead-range 60-96`, `--bass-range 45-64`, `--other-range 55-91`, `--min-note-ms 30`,
`--gap-ms 6`, `--mix 15,12,9,7`, `--no-chords`, `--bass-busy 4`, `--arp-pattern updown`, `--no-arp`, `--arp-step-ms 33`, `--arp-notes 3`, `--no-drums`, `--quantize 16` (snap note starts to a 1/16 grid; off by default because it changes the feel),
`--response file.json`, `--settings file.json`, `--json`, `--bin`, `--publish`, `--quiet`.

Per-song settings: put a file next to the MIDI with the same name and `.chip.json` (for example `song.chip.json`), or pass `--settings`:
`{"title": "My Song", "lead": 2, "bass": [3], "leadRange": [64, 100], "arpStepMs": 50, "buzzers": 4}`. Command-line options win over the file.

Your buzzers' loudness: run the `ESP32_Buzzer_Sweep` sketch (in the esp32-player zip), rate each pitch, print the table with `j`, save it as `response.json`, then
add `--response response.json`.

## Song file format (CT1 text)
Line 1: `CT1 <length_ms> <line_count> <title>`. Then one event per line: optional time step in ms since the previous event, a code, a value.
`A B C F` = note on buzzer 1, 2, 3, 4 (value = MIDI note, optional `.v` loudness 1-f); `a b c f` = silence that buzzer;
`D G H I` = drum hit on buzzer 4, 1, 2, 3 (value 0 kick, 1 snare, 2 hat, 3 tom, 4 cymbal, 5 other); `E` = end.
`F f G H I` only appear in `--buzzers 4` songs. The drum lengths in `src/types.ts` must equal the table in the firmware (`player_core.h`).
`catalog.txt` lists every song with size, CRC32, length and title; it is rebuilt from the `.ct` files in the folder each run.

## What real files taught us
Tested on 11 real MIDI files (7 single-track piano covers, 3 band arrangements). Findings that shaped the engine: the melody search used to lock onto a line
an octave or more below the top note (fixed by the top-note cost); left-hand notes became melody when the right hand rested (register rule); those notes were
then folded by octave and put jumps into the tune (soft range margin and per-phrase placement: added octave jumps in the piano files went from 2-63 per song to 0-8);
band files carry the same line on several tracks and a "synth bass" patch on high notes (duplicate-track detection and the bass-patch rule: the same note sounding on
two buzzers fell from 5-14% of notes to about 1%); and the first loudness mapping allowed only 3 dB between soft and loud (new mapping, see the firmware README).

## Measured on 10 real files (4-buzzer mode)
Added octave jumps in the melody 0-3 per song; chord notes under the bass 0-5% (before the chord work: up to 94%); chord notes above the melody 0-5% (06: 26%);
bass 0.6-3.2 notes/s (before: up to 7.9). `tools/analysis/` has the scripts that produced these numbers.

## Limits and honest notes
- Melody finding is a heuristic. It recovers a known tune from a single-track piano file in the tests, but real files vary: check the Tracks list.
- Not done yet: note envelopes and vibrato (need a firmware and song-format change, designed in HANDOFF.md), echo on idle buzzers, optional harmony fill, automatic trying of several settings per song.
- Chord detection can name a chord differently from a musician (C6 and Am7 are the same notes) or miss unusual chords; the notes it uses are still the notes that were sounding.
- The melody of a piano file is the top line the search finds; where the real tune is an inner voice under busy right-hand decoration it can pick the decoration. Check the Tracks list and the result by ear.
- Pitch is exact (A4 = 440 Hz); how a buzzer sounds is up to the buzzer. Tested on a PC only, not with real buzzers.

## Tests
`sh tests/run_tests.sh` (needs python3): converts 12 edge-case MIDI files in both modes and checks them with an independent decoder, the note
chooser against brute force, melody recovery from a known piano tune, small cases built from the real-file problems (left hand while the right hand rests, duplicate tracks,
loudness mix, instrument hints), a known chord progression (C Am F G) found from a plain left hand, voicing, bass thinning and arpeggio notes (`check_theory.py`), the loudness table, the catalog, publishing and limits.
`tools/verify.py song.ct` checks one song file.
