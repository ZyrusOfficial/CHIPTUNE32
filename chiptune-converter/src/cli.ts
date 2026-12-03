#!/usr/bin/env node
// Usage: node dist/cli.js song.mid out_dir [options]   (see README.md or run without arguments)

import * as fs from 'fs';
import * as path from 'path';
import { Midi } from '@tonejs/midi';
import { arrange, DEFAULTS, type InTrack, type Options } from './arrange';
import { buildEvents, encodeBin, loadStats } from './encode';
import { cleanTitle, chooseSongSlug, encodeText, ESP32_MAX_NOTE, ESP32_MIN_NOTE, limitWarnings, needsFourBuzzerFirmware, rebuildCatalog } from './text';
import { publishFolder } from './publish';

const USAGE = `Usage: node dist/cli.js song.mid out_dir [options]
  --name "Title"            title shown on the player (default: the file name)
  --buzzers 3|4             3 = original firmware (drums on buzzer 4, default); 4 = new firmware (all four buzzers share notes and drums)
  --lead N                  use MIDI track N as the melody (numbers are printed in the Tracks list)
  --bass N[,N]              use MIDI track(s) N as the bass
  --lead-range 60-96        notes of the melody are moved by whole octaves into this MIDI range
  --bass-range 45-64        same for the bass
  --other-range 55-91       same for other lines and chords
  --min-note-ms 30          drop melodic notes shorter than this
  --gap-ms 6                silence between repeated notes
  --no-chords               turn off the chord analysis (calm bass, chord voicing, arpeggios from the chord's notes)
  --bass-busy 4             bass notes per second above which the bass is thinned to one note per beat
  --arp-pattern updown      order of the notes in an arpeggio: up or updown
  --no-arp                  never turn chords into arpeggios
  --arp-step-ms 33          time between arpeggio notes
  --arp-notes 3             chord tones used in one arpeggio
  --no-drums                leave the drums out
  --mix 15,12,9,7           loudness 1-15 of melody, bass, counter-lines, chords (the melody should be loudest)
  --shapes                  write hardware note-envelope shapes (~a accent, ~p pluck, ~s sustain; needs updated firmware)
  --vibrato                 enable delayed vibrato (~v) on long melody notes (implies --shapes)
  --quantize N              snap note starts to a 1/N note grid (for example 16); off by default
  --response file.json      loudness of each note on your buzzers, from the sweep test: {"notes": {"60": 1, "61": 0.8, ...}}
  --settings file.json      options for this song (also read automatically from <song>.chip.json)
  --json  --bin             also write a readable .json / the old binary format
  --publish                 upload the out folder to Cloudflare Pages when done
  --quiet                   print nothing`;

function usage(): never {
  console.error(USAGE);
  process.exit(1);
}
function fail(msg: string): never {
  console.error('Error: ' + msg);
  process.exit(1);
}

const args = process.argv.slice(2);
const pos: string[] = [];
const cli: Partial<Omit<Options, 'response'>> & { title?: string; quantize?: number; settings?: string; response?: string } = {};
let quiet = false;
let writeJson = false;
let writeBin = false;
let publishAfter = false;
const range = (s: string): [number, number] => {
  const m = /^(\d+)-(\d+)$/.exec(s ?? '');
  if (!m) usage();
  return [Number(m[1]), Number(m[2])];
};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const num = () => {
    const v = Number(args[++i]);
    if (!Number.isFinite(v)) usage();
    return v;
  };
  if (a === '--name') cli.title = args[++i] ?? usage();
  else if (a === '--buzzers') {
    const v = num();
    if (v !== 3 && v !== 4) usage();
    cli.buzzers = v;
  } else if (a === '--lead') cli.lead = num();
  else if (a === '--bass') cli.bass = (args[++i] ?? usage()).split(',').map(Number);
  else if (a === '--lead-range') cli.leadRange = range(args[++i]);
  else if (a === '--bass-range') cli.bassRange = range(args[++i]);
  else if (a === '--other-range') cli.otherRange = range(args[++i]);
  else if (a === '--min-note-ms') cli.minNoteMs = num();
  else if (a === '--gap-ms') cli.gapMs = num();
  else if (a === '--no-arp') cli.arp = false;
  else if (a === '--no-chords') cli.chords = false;
  else if (a === '--bass-busy') cli.bassBusy = num();
  else if (a === '--arp-pattern') {
    const v = args[++i];
    if (v !== 'up' && v !== 'updown') usage();
    cli.arpPattern = v;
  }
  else if (a === '--arp-step-ms') cli.arpStepMs = num();
  else if (a === '--arp-notes') cli.arpMaxNotes = num();
  else if (a === '--no-drums') cli.drums = false;
  else if (a === '--shapes') cli.shapes = true;
  else if (a === '--no-shapes') cli.shapes = false;
  else if (a === '--vibrato') { cli.vibrato = true; cli.shapes = true; }
  else if (a === '--mix') {
    const m = (args[++i] ?? usage()).split(',').map(Number);
    if (m.length !== 4 || m.some((x) => !Number.isInteger(x) || x < 1 || x > 15)) fail('--mix needs four whole numbers from 1 to 15, for example 15,12,9,7');
    cli.mix = m as [number, number, number, number];
  }
  else if (a === '--quantize') cli.quantize = num();
  else if (a === '--response') cli.response = args[++i] ?? usage();
  else if (a === '--settings') cli.settings = args[++i] ?? usage();
  else if (a === '--json') writeJson = true;
  else if (a === '--bin') writeBin = true;
  else if (a === '--publish') publishAfter = true;
  else if (a === '--quiet') quiet = true;
  else if (a.startsWith('--')) usage();
  else pos.push(a);
}
if (pos.length !== 2) usage();
const [input, outDir] = pos;

// settings: defaults < <song>.chip.json (or --settings) < command line
let sidecar: Record<string, unknown> = {};
const sidecarPath = cli.settings ?? input.replace(/\.[^.\\/]+$/, '') + '.chip.json';
if (fs.existsSync(sidecarPath)) {
  try {
    sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    if (!quiet) console.log(`Using settings from ${sidecarPath}`);
  } catch (e) {
    fail(`cannot read settings file "${sidecarPath}" (${e instanceof Error ? e.message : String(e)})`);
  }
} else if (cli.settings) fail(`settings file "${cli.settings}" does not exist`);

const merged: Record<string, unknown> = { ...DEFAULTS, ...sidecar };
for (const [k, v] of Object.entries(cli)) if (v !== undefined) merged[k] = v;
const opt = merged as unknown as Options & { title?: string; quantize?: number; response?: string | Record<string, number> };

let responseTable: Record<string, number> | undefined;
if (typeof opt.response === 'string') {
  try {
    const j = JSON.parse(fs.readFileSync(opt.response, 'utf8'));
    responseTable = (j.notes ?? j) as Record<string, number>;
  } catch (e) {
    fail(`cannot read response file "${opt.response}" (${e instanceof Error ? e.message : String(e)})`);
  }
} else responseTable = opt.response;
opt.response = responseTable as never;

const okRange = (r: [number, number], what: string) => {
  if (!Array.isArray(r) || r.length !== 2 || !Number.isInteger(r[0]) || !Number.isInteger(r[1]) || r[1] - r[0] < 11) fail(`${what} must be two whole MIDI notes at least 11 apart`);
  if (r[0] < ESP32_MIN_NOTE || r[1] > ESP32_MAX_NOTE) fail(`${what} must stay between ${ESP32_MIN_NOTE} (82 Hz) and ${ESP32_MAX_NOTE} (11.8 kHz): the ESP32 cannot play pitches outside that`);
};
okRange(opt.leadRange, '--lead-range');
okRange(opt.bassRange, '--bass-range');
okRange(opt.otherRange, '--other-range');
if (opt.arpStepMs < 8) fail('--arp-step-ms must be at least 8');
if (opt.arpMaxNotes < 2 || opt.arpMaxNotes > 6) fail('--arp-notes must be between 2 and 6');
if (opt.minNoteMs < 0 || opt.gapMs < 0) fail('--min-note-ms and --gap-ms cannot be negative');
if (opt.quantize !== undefined && (!Number.isInteger(opt.quantize) || opt.quantize < 0 || opt.quantize > 64)) fail('--quantize must be a whole number from 0 to 64');

let midi: Midi;
try {
  const buf = fs.readFileSync(input);
  midi = new Midi(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
} catch (e) {
  const why = e instanceof Error && e.message ? e.message : typeof e === 'string' && e ? e : 'not a valid MIDI file';
  fail(`cannot read "${input}" as a MIDI file (${why})`);
}

// beat strength from the file's own time signature, for the importance of notes on strong beats
const ppq = midi.header.ppq;
const sigs = midi.header.timeSignatures.length ? midi.header.timeSignatures : [{ ticks: 0, timeSignature: [4, 4] }];
opt.metric = (sec: number) => {
  const ticks = midi.header.secondsToTicks(sec);
  let sig = sigs[0];
  for (const s of sigs) if (s.ticks <= ticks) sig = s;
  const [num, den] = sig.timeSignature;
  const beat = (ppq * 4) / den;
  const pos0 = (ticks - sig.ticks) % (beat * num);
  const eps = ppq / 16;
  const near = (x: number, g: number) => x % g < eps || g - (x % g) < eps;
  if (pos0 < eps || beat * num - pos0 < eps) return 1;
  if (near(pos0, beat)) return 0.6;
  if (near(pos0, beat / 2)) return 0.35;
  return 0.15;
};

// every beat of the song in seconds (follows tempo changes and time signatures)
{
  const endTicks = midi.header.secondsToTicks(midi.duration) + ppq;
  const beats: number[] = [];
  for (let k = 0; k < sigs.length; k++) {
    const from = sigs[k].ticks;
    const to = k + 1 < sigs.length ? sigs[k + 1].ticks : endTicks;
    const beat = (ppq * 4) / sigs[k].timeSignature[1];
    for (let t = from; t < to && beats.length < 200000; t += beat) beats.push(midi.header.ticksToSeconds(t));
  }
  opt.beatTimes = beats;
}

// Extract explicit MIDI key signature meta-events if present
const KEY_NAME_MAP: Record<string, number> = {
  C: 0, 'B#': 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, Fb: 4,
  F: 5, 'E#': 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11,
};
if (midi.header.keySignatures && midi.header.keySignatures.length > 0) {
  opt.keySignatures = midi.header.keySignatures
    .filter((ks) => KEY_NAME_MAP[ks.key] !== undefined)
    .map((ks) => ({
      time: midi.header.ticksToSeconds(ks.ticks),
      tonic: KEY_NAME_MAP[ks.key],
      mode: ks.scale === 'minor' ? ('minor' as const) : ('major' as const),
    }));
}

const grid = opt.quantize ? (ppq * 4) / opt.quantize : 0;
const tracks: InTrack[] = midi.tracks.map((t) => {
  // Reconstruct MIDI CC64 sustain-pedal hold spans
  const cc64 = t.controlChanges?.[64] ?? [];
  const pedals: Array<{ start: number; end: number }> = [];
  let pedStart: number | null = null;
  for (const ev of cc64) {
    if (ev.value >= 0.5 && pedStart === null) {
      pedStart = ev.time;
    } else if (ev.value < 0.5 && pedStart !== null) {
      if (ev.time > pedStart + 0.02) pedals.push({ start: pedStart, end: ev.time });
      pedStart = null;
    }
  }
  if (pedStart !== null && midi.duration > pedStart + 0.02) {
    pedals.push({ start: pedStart, end: midi.duration });
  }

  // Reconstruct MIDI CC7 (Channel Volume) * CC11 (Expression) average channel gain
  const cc7 = t.controlChanges?.[7] ?? [];
  const cc11 = t.controlChanges?.[11] ?? [];
  const avgCc = (arr: Array<{ value: number }>) =>
    arr.length > 0 ? arr.reduce((s, x) => s + x.value, 0) / arr.length : 1.0;
  const channelGain = Math.max(0.15, Math.min(1.0, avgCc(cc7) * avgCc(cc11)));

  return {
    channel: t.channel,
    name: t.name,
    instrument: t.instrument.name,
    percussion: t.instrument.percussion,
    program: t.instrument.number,
    channelGain,
    pedals: pedals.length > 0 ? pedals : undefined,
    notes: t.notes.map((n) => ({
      midi: n.midi,
      time: grid ? midi.header.ticksToSeconds(Math.round(n.ticks / grid) * grid) : n.time,
      duration: n.duration,
      velocity: Math.max(1, Math.round(n.velocity * 127 * channelGain)),
    })),
  };
});

const result = arrange(tracks, opt);
for (const w of result.report.warnings) console.error('Warning: ' + w);
const events = buildEvents(result.voices);
const load = loadStats(events);

const base = path.basename(input).replace(/(?:\.midi?)+$/i, '').replace(/\.[^.]+$/, '');
const songTitle = cleanTitle(opt.title || base);
const slug = chooseSongSlug(outDir, base, songTitle);
const ctName = `${slug}.ct`;

const text = encodeText(events, midi.duration, songTitle);
const bin = encodeBin(events, midi.duration);

try {
  fs.mkdirSync(outDir, { recursive: true });
} catch (e) {
  fail(`cannot create output folder "${outDir}" (${e instanceof Error ? e.message : String(e)})`);
}
const replacing = fs.existsSync(path.join(outDir, ctName));
fs.writeFileSync(path.join(outDir, ctName), text.text);
const midCopyPath = path.join(outDir, `${slug}.mid`);
if (path.resolve(input) !== path.resolve(midCopyPath)) {
  fs.copyFileSync(input, midCopyPath);
}
if (writeBin) fs.writeFileSync(path.join(outDir, `${slug}.bin`), bin.bin);
if (writeJson) {
  const typeName = ['ON', 'OFF', 'DRUM', 'CTRL'];
  fs.writeFileSync(
    path.join(outDir, `${slug}.json`),
    JSON.stringify({
      name: songTitle,
      length_ms: text.lengthMs,
      options: { ...opt, metric: undefined },
      report: result.report,
      voices: result.voices.map((v, i) => ({
        name: `buzzer ${i + 1}`,
        notes: v.map((n) => [Math.round(n.start * 1000), Math.round(n.end * 1000), n.drum !== undefined ? n.drum : n.midi, n.drum !== undefined ? 1 : 0]),
      })),
      events: events.map((e) => [e.t, e.voice, typeName[e.type], e.value]),
    }),
  );
}
const catalog = rebuildCatalog(outDir, ctName);
for (const w of limitWarnings(catalog.length, Buffer.byteLength(text.text))) console.error('Warning: ' + w);

if (!quiet) {
  const r = result.report;
  const relayNote = r.melody.relayTracks.length ? ` + relay #${r.melody.relayTracks.join(',#')}` : '';
  console.log(`\n${input}: ${midi.tracks.length} track(s), ${midi.duration.toFixed(1)} s, ${midi.header.tempos.length} tempo marking(s), key ${r.key} (${r.sections} section(s))`);
  console.log('\nTracks:');
  for (const t of result.tracks) console.log(`  #${t.index} "${t.name}" ch${t.channel} ${t.notes} notes, melody score ${t.score} -> ${t.target}`);
  console.log('\nWhat was kept:');
  console.log(`  melody  ${r.melody.kept}/${r.melody.total} notes${r.melody.track !== null ? ` (track #${r.melody.track}${relayNote})` : ''}, ${r.melody.windowCoveragePct}% section coverage, moved ${r.melody.octaveShift / 12 >= 0 ? '+' : ''}${r.melody.octaveShift / 12} octave(s), ${r.melody.phrasesShifted} phrases shifted on their own, ${r.melody.outliersMoved} single notes folded`);
  console.log(`  bass    ${r.bass.kept}/${r.bass.total} notes, moved ${r.bass.octaveShift / 12 >= 0 ? '+' : ''}${r.bass.octaveShift / 12} octave(s)${r.singleTrackSplit ? ' (split from the same track as the melody)' : ''}`);
  console.log(`  other   ${r.counter.kept}/${r.counter.total} counter-line notes, ${r.inner.keptAsNotes}/${r.inner.total} chord notes as notes, ${r.inner.arpGroups} chords as arpeggios (${r.inner.arpSlices} steps), ${r.inner.doublesDropped} doubled notes left out`);
  console.log(`  drums   ${r.drums.kept}/${r.drums.total} hits${opt.buzzers === 3 ? ' on buzzer 4' : ` on buzzer 4 (${r.drums.duckedNotes} harmony notes ducked)`}`);
  console.log(`  chords  ${r.chords.spans} chord spans${r.chords.first.length ? ' (start: ' + r.chords.first.join(' ') + ')' : ''}, ${r.chords.bassThinned} busy bass notes thinned`);
  console.log(`  voicing ${r.voicing.chordUnderBassPct}% under bass, ${r.voicing.chordAboveMelodyPct}% above melody, ${r.voicing.unisonOctavePct}% octave doubling, ${r.voicing.semitoneClashPct}% semitone clash; stream lock B1=${r.voicing.leadBuzzerPct}% lead, B2=${r.voicing.bassBuzzerPct}% bass; bass ${r.voicing.bassPerSec} notes/s`);
  console.log(`  buzzers sounding: ${r.busyPercent.map((p, i) => `#${i + 1} ${p}%`).join('  ')}`);
  console.log(`  melody check: ${r.melody.addedLeaps} added octave jumps, ${r.melody.contourMismatches} direction changes vs the file (0 is best)`);
  console.log(`\nSong file: ${Buffer.byteLength(text.text)} bytes of text, ${text.eventCount} lines, ${(text.lengthMs / 1000).toFixed(1)} s${needsFourBuzzerFirmware(text.text) ? '  -- needs the 4-buzzer firmware' : ''}`);
  console.log(`Peak load: ${load.maxEventsPerSec} events/s, shortest gap between notes on one buzzer: ${load.minGapBetweenNotesMs} ms`);
  if (r.unplaced) console.log(`WARNING: ${r.unplaced} notes could not be placed on a buzzer (this should not happen)`);
  if (replacing) console.log(`Note: replaced the existing ${ctName}`);
  const slot = catalog.findIndex((c) => c.file === ctName) + 1;
  console.log(`Wrote ${path.join(outDir, ctName)} and updated catalog.txt (${catalog.length} song${catalog.length === 1 ? '' : 's'}, this one is number ${slot})`);
}

if (publishAfter) {
  publishFolder(outDir, {}).then((code) => process.exit(code));
}
