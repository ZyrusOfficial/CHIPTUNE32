// Psychoacoustic & Hardware-Safe Register Placement:
//   - Keeps melodies in Huron's high-toneness vocal/lead register while preventing upward +12 shifts
//     into the 2.0-2.7 kHz passive-buzzer resonance screech zone (> E6 / MIDI 88).
//   - Aligns multi-track Lead Relay instrument handoffs per source-track segment so low brass/cello
//     verse leads step smoothly into the lead register alongside synth/piano chorus leads.
//   - Preserves melodic contour and checks interval direction integrity.

import { Note } from './types';

export const PLAYABLE_LO = 40;  // E2  ~ 82.4 Hz (ESP32 LEDC driver floor: 80 Hz)
export const PLAYABLE_HI = 126; // F#9 ~ 11.8 kHz (ESP32 LEDC driver ceiling: 12 kHz)

const SHIFTS = [-36, -24, -12, 0, 12, 24, 36];
const PHRASE_REST = 0.45;

function softBounds([lo, hi]: [number, number], isLead: boolean, playable: [number, number] = [PLAYABLE_LO, PLAYABLE_HI]): [number, number] {
  // Bass lines written down to E2 (40) are 100% playable on ESP32 and leave rich harmonic room above the bass!
  if (!isLead) return [Math.max(playable[0], lo - 5), Math.min(playable[1], hi + 4)];
  return [Math.max(playable[0], lo - 8), Math.min(playable[1], hi + 12)];
}

export function foldInto(midi: number, [lo, hi]: [number, number], playable: [number, number] = [PLAYABLE_LO, PLAYABLE_HI]): { midi: number; moved: boolean } {
  let m = midi;
  let moved = false;
  while (m < lo && m + 12 <= hi) {
    m += 12;
    moved = true;
  }
  while (m > hi && m - 12 >= lo) {
    m -= 12;
    moved = true;
  }
  const clamped = Math.max(playable[0], Math.min(playable[1], m));
  if (clamped !== m) moved = true;
  return { midi: clamped, moved };
}

function lookupResponse(response: Record<string, number> | undefined, midi: number): number {
  if (!response) return 0;
  const v = response[String(midi)] ?? (response as Record<number, number>)[midi];
  return typeof v === 'number' ? v : 0.0;
}

function bestShift(
  notes: Note[],
  target: [number, number],
  bounds: [number, number],
  isLead: boolean,
  response?: Record<string, number>,
  neighborPitch?: number,
): number {
  if (notes.length === 0) return 0;
  const [tLo, tHi] = target;
  const [bLo, bHi] = bounds;
  const comfortCenter = isLead ? Math.min((tLo + tHi) / 2, tLo + 13) : (tLo + tHi) / 2;

  const scoreShift = (s: number) => {
    let outHard = 0;
    let screech = 0;
    let sum = 0;
    let respSum = 0;
    for (const n of notes) {
      const m = n.midi + s;
      if (m < bLo || m > bHi) outHard++;
      // Penalize upward octave shifts (s > 0) that push notes into > E6 (88, >1.3-2.5 kHz buzzer resonance peak!)
      if (isLead && s > 0 && m > 88) {
        screech += (m - 88) * 0.35;
      }
      sum += m;
      if (response) respSum += lookupResponse(response, m);
    }
    const avg = sum / notes.length;
    const dist = s === 0 && neighborPitch === undefined ? 0 : Math.abs(avg - comfortCenter) / 12;
    const seamDist = neighborPitch !== undefined ? Math.abs(avg - neighborPitch) / 18 : 0;
    const resp = response ? respSum / notes.length : 0;
    return { s, outHard, screech, resp, cost: dist + seamDist + screech * 0.25 };
  };

  const candidates = SHIFTS.map(scoreShift).sort(
    (a, b) =>
      a.outHard - b.outHard ||
      (Math.abs(a.screech - b.screech) > 0.8 ? a.screech - b.screech : 0) ||
      (Math.abs(b.resp - a.resp) > 0.02 ? b.resp - a.resp : 0) ||
      a.cost - b.cost ||
      Math.abs(a.s) - Math.abs(b.s),
  );
  return candidates[0].s;
}

function splitPhrases(notes: Note[], restSec = PHRASE_REST): Note[][] {
  if (notes.length === 0) return [];
  const out: Note[][] = [[notes[0]]];
  for (let i = 1; i < notes.length; i++) {
    if (notes[i].start - notes[i - 1].end >= restSec) out.push([]);
    out[out.length - 1].push(notes[i]);
  }
  return out;
}

export interface PlacedResult {
  notes: Note[];
  shift: number;
  phrasesShifted: number;
  outliersMoved: number;
}

export function placeLine(
  notes: Note[],
  range: [number, number],
  isLead: boolean,
  response?: Record<string, number>,
  playable: [number, number] = [PLAYABLE_LO, PLAYABLE_HI],
): PlacedResult {
  if (notes.length === 0) return { notes: [], shift: 0, phrasesShifted: 0, outliersMoved: 0 };
  const bounds = softBounds(range, isLead, playable);
  const wholeShift = bestShift(notes, range, bounds, isLead, response);

  const countHardOut = (ns: Note[], s: number) =>
    ns.filter((n) => n.midi + s < bounds[0] || n.midi + s > bounds[1]).length;

  const shifted: Note[] = [];
  let phrasesShifted = 0;
  let outliersMoved = 0;

  if (countHardOut(notes, wholeShift) === 0) {
    for (const n of notes) {
      const f = foldInto(n.midi + wholeShift, bounds, playable);
      if (f.moved) outliersMoved++;
      shifted.push({ ...n, midi: f.midi });
    }
  } else {
    const phrases = splitPhrases(notes);
    let prevShift = wholeShift;
    for (const ph of phrases) {
      const s = countHardOut(ph, prevShift) === 0 ? prevShift : bestShift(ph, range, bounds, isLead, response);
      if (s !== wholeShift) phrasesShifted++;
      prevShift = s;
      for (const n of ph) {
        const f = foldInto(n.midi + s, bounds, playable);
        if (f.moved) outliersMoved++;
        shifted.push({ ...n, midi: f.midi });
      }
    }
  }
  return { notes: shifted, shift: wholeShift, phrasesShifted, outliersMoved };
}

export function placeMelodyRelay(
  notes: Note[],
  range: [number, number],
  response?: Record<string, number>,
  playable: [number, number] = [PLAYABLE_LO, PLAYABLE_HI],
): PlacedResult {
  if (notes.length === 0) return { notes: [], shift: 0, phrasesShifted: 0, outliersMoved: 0 };
  const trackIds = new Set(notes.map((n) => n.sourceTrack ?? -1));
  if (trackIds.size <= 1) {
    return placeLine(notes, range, true, response, playable);
  }

  const runs: Note[][] = [[notes[0]]];
  for (let i = 1; i < notes.length; i++) {
    if ((notes[i].sourceTrack ?? -1) !== (notes[i - 1].sourceTrack ?? -1)) runs.push([]);
    runs[runs.length - 1].push(notes[i]);
  }

  const countByTrack = new Map<number, Note[]>();
  for (const n of notes) {
    const tid = n.sourceTrack ?? -1;
    if (!countByTrack.has(tid)) countByTrack.set(tid, []);
    countByTrack.get(tid)!.push(n);
  }
  const primaryEntry = [...countByTrack.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  const primaryPlaced = placeLine(primaryEntry[1], range, true, response, playable);
  const anchorAvg =
    primaryPlaced.notes.reduce((s, n) => s + n.midi, 0) / Math.max(1, primaryPlaced.notes.length);

  const bounds = softBounds(range, true, playable);
  const out: Note[] = [];
  let phrasesShifted = 0;
  let outliersMoved = 0;

  for (const run of runs) {
    if ((run[0].sourceTrack ?? -1) === primaryEntry[0]) {
      const s = primaryPlaced.shift;
      for (const n of run) {
        const f = foldInto(n.midi + s, bounds, playable);
        if (f.moved) outliersMoved++;
        out.push({ ...n, midi: f.midi });
      }
    } else {
      // Split relay run by phrase rests too so a low intro lick vs high chorus fill on the same track each land cleanly
      const subPhrases = splitPhrases(run);
      for (const sp of subPhrases) {
        const s = bestShift(sp, range, bounds, true, response, anchorAvg);
        if (s !== primaryPlaced.shift) phrasesShifted++;
        for (const n of sp) {
          const f = foldInto(n.midi + s, bounds, playable);
          if (f.moved) outliersMoved++;
          out.push({ ...n, midi: f.midi });
        }
      }
    }
  }
  return { notes: out, shift: primaryPlaced.shift, phrasesShifted, outliersMoved };
}

export function checkContour(
  before: Note[],
  after: Note[],
): { checks: number; matches: number; mismatches: number; addedLeaps: number } {
  const n = Math.min(before.length, after.length);
  let checks = 0;
  let matches = 0;
  let mismatches = 0;
  let addedLeaps = 0;
  for (let i = 1; i < n; i++) {
    if (
      before[i].sourceTrack !== undefined &&
      before[i - 1].sourceTrack !== undefined &&
      before[i].sourceTrack !== before[i - 1].sourceTrack
    ) {
      continue;
    }
    if (before[i].start - before[i - 1].end >= PHRASE_REST) continue;
    const d0 = before[i].midi - before[i - 1].midi;
    const d1 = after[i].midi - after[i - 1].midi;
    checks++;
    if (Math.sign(d0) === Math.sign(d1)) matches++;
    else mismatches++;
    if (Math.abs(d0) < 12 && Math.abs(d1) >= 12) addedLeaps++;
  }
  return { checks, matches, mismatches, addedLeaps };
}
