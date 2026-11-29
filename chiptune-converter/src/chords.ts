// Key-Aware Beat-Aligned Functional Chord Analysis.
// Combines bass-root salience, metric downbeat weights, TonalityModel diatonic priors,
// and functional root-progression smoothness (circle-of-fifths / diatonic steps) via Viterbi.

import { BeatGrid } from './score';
import { TonalityModel } from './tonality';
import { Note, NOTE_NAMES } from './types';

export interface ChordQuality {
  suffix: string;
  intervals: number[]; // semitones above root; guide tones (3rd, 7th) included when 7th chords match
  penalty: number;
}

export const CHORD_QUALITIES: ChordQuality[] = [
  { suffix: '',     intervals: [0, 4, 7],     penalty: 0.00 }, // Major triad
  { suffix: 'm',    intervals: [0, 3, 7],     penalty: 0.00 }, // Minor triad
  { suffix: '7',    intervals: [0, 4, 7, 10], penalty: 0.14 }, // Dominant 7th
  { suffix: 'm7',   intervals: [0, 3, 7, 10], penalty: 0.15 }, // Minor 7th
  { suffix: 'maj7', intervals: [0, 4, 7, 11], penalty: 0.16 }, // Major 7th
  { suffix: 'sus4', intervals: [0, 5, 7],     penalty: 0.13 }, // Suspended 4th
  { suffix: 'sus2', intervals: [0, 2, 7],     penalty: 0.14 }, // Suspended 2nd
  { suffix: 'dim',  intervals: [0, 3, 6],     penalty: 0.19 }, // Diminished triad
  { suffix: 'm7b5', intervals: [0, 3, 6, 10], penalty: 0.19 }, // Half-diminished 7th (iiø7)
  { suffix: 'dim7', intervals: [0, 3, 6, 9],  penalty: 0.21 }, // Fully diminished 7th (vii°7)
  { suffix: 'aug',  intervals: [0, 4, 8],     penalty: 0.21 }, // Augmented triad (III+)
];

export interface ChordSpan {
  start: number;
  end: number;
  root: number;        // 0..11
  quality: number;     // index into CHORD_QUALITIES
  name: string;        // e.g. "C", "Am", "G7", "F#m"
  intervals: number[]; // e.g. [0, 4, 7] or [0, 4, 7, 10]
}

export function chordAt(chords: ChordSpan[], t: number): ChordSpan | undefined {
  if (chords.length === 0) return undefined;
  let lo = 0;
  let hi = chords.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (chords[mid].end <= t) lo = mid + 1;
    else if (chords[mid].start > t) hi = mid - 1;
    else return chords[mid];
  }
  return chords[Math.min(chords.length - 1, Math.max(0, lo))];
}

export function chordPitchClasses(c: ChordSpan): number[] {
  return c.intervals.map((iv) => (c.root + iv) % 12);
}

// Guide-tone priority order for voicing: 3rd first, then 7th (if 7th chord), then 5th, then root.
export function orderedHarmonyPitchClasses(c: ChordSpan): number[] {
  const ivs = c.intervals;
  const third = ivs.find((x) => x === 3 || x === 4 || x === 5 || x === 2);
  const seventh = ivs.find((x) => x === 10 || x === 11 || x === 9);
  const fifth = ivs.find((x) => x === 6 || x === 8 || x === 7);
  const out: number[] = [];
  if (third !== undefined) out.push((c.root + third) % 12);
  if (seventh !== undefined) out.push((c.root + seventh) % 12);
  if (fifth !== undefined) out.push((c.root + fifth) % 12);
  out.push(c.root);
  return out;
}

export function detectChords(
  allNotes: Note[],
  bassNotes: Note[],
  grid: BeatGrid,
  tonality: TonalityModel,
): ChordSpan[] {
  if (allNotes.length === 0 || grid.duration <= 0) return [];

  // Build harmonic analysis windows of 2 beats (half-bar in 4/4, full bar in 2/4) aligned to BeatGrid!
  const windows: Array<{ start: number; end: number }> = [];
  for (const b of grid.bars) {
    const stepBeats = b.beats >= 4 ? 2 : b.beats;
    const stepSec = stepBeats * b.beatSec;
    let t = b.start;
    while (t < b.end - 0.04) {
      const tEnd = Math.min(b.end, t + stepSec);
      if (tEnd > grid.duration + 0.05 && windows.length > 0) break;
      windows.push({ start: t, end: tEnd });
      t = tEnd;
    }
  }
  if (windows.length === 0) {
    windows.push({ start: 0, end: grid.duration });
  }

  const S = 12 * CHORD_QUALITIES.length; // 84 chord states
  const emit: Float64Array[] = windows.map(() => new Float64Array(S));
  const emptyWin = new Uint8Array(windows.length);

  for (let w = 0; w < windows.length; w++) {
    const { start: t0, end: t1 } = windows[w];
    const pcWeight = new Float64Array(12);
    const bassPcWeight = new Float64Array(12);
    let firstBassPc = -1;
    let earliestBassT = Infinity;

    for (const n of allNotes) {
      if (n.end <= t0 || n.start >= t1) continue;
      const ov = Math.min(n.end, t1) - Math.max(n.start, t0);
      if (ov <= 0) continue;
      const pc = ((n.midi % 12) + 12) % 12;
      const mw = 0.8 + 0.3 * grid.metricWeight(n.harmonicStart ?? n.start);
      pcWeight[pc] += ov * (0.5 + 0.5 * n.vel) * mw;
    }

    for (const b of bassNotes) {
      if (b.end <= t0 || b.start >= t1) continue;
      const ov = Math.min(b.end, t1) - Math.max(b.start, t0);
      if (ov <= 0) continue;
      const pc = ((b.midi % 12) + 12) % 12;
      const downbeatBoost = Math.abs((b.harmonicStart ?? b.start) - t0) <= 0.06 ? 1.5 : 1.0;
      bassPcWeight[pc] += ov * downbeatBoost;
      if ((b.harmonicStart ?? b.start) < earliestBassT) {
        earliestBassT = b.harmonicStart ?? b.start;
        firstBassPc = pc;
      }
    }

    let totalW = 0;
    let totalBass = 0;
    for (let p = 0; p < 12; p++) {
      totalW += pcWeight[p];
      totalBass += bassPcWeight[p];
    }
    if (totalW < 1e-4 && totalBass < 1e-4) {
      emptyWin[w] = 1;
      continue;
    }
    const norm = Math.max(1e-4, totalW);
    const bNorm = Math.max(1e-4, totalBass);
    const midSec = 0.5 * (t0 + t1);

    for (let root = 0; root < 12; root++) {
      for (let qi = 0; qi < CHORD_QUALITIES.length; qi++) {
        const q = CHORD_QUALITIES[qi];
        let inChord = 0;
        let missingTonePen = 0;
        for (const iv of q.intervals) {
          const wgt = pcWeight[(root + iv) % 12] / norm;
          inChord += wgt;
          // 7th chords must actually have audible 7th pitch-class presence in the score!
          if ((iv === 9 || iv === 10 || iv === 11) && wgt < 0.11) missingTonePen += 0.30;
          if ((iv === 2 || iv === 3 || iv === 4 || iv === 5) && wgt < 0.04) missingTonePen += 0.06;
          if ((iv === 6 || iv === 8) && wgt < 0.08) missingTonePen += 0.22;
        }
        const bassRootMatch = totalBass > 0 ? (bassPcWeight[root] / bNorm) * 0.48 : 0;
        const downbeatRoot = firstBassPc === root ? 0.16 : 0;
        const keyPrior = tonality.diatonicChordBonus(root, q.intervals, midSec);

        emit[w][root * CHORD_QUALITIES.length + qi] =
          inChord + bassRootMatch + downbeatRoot + keyPrior - q.penalty - missingTonePen;
      }
    }
  }

  // Viterbi decoding with functional harmonic progression transitions:
  // Staying on the same chord across half-bars is smooth (+0.20); moving by 4th/5th (+0.05) is stronger than chromatic jumps.
  const W = windows.length;
  const dp: Float64Array[] = windows.map(() => new Float64Array(S).fill(-1e9));
  const back: Int16Array[] = windows.map(() => new Int16Array(S));

  for (let s = 0; s < S; s++) dp[0][s] = emit[0][s];

  for (let w = 1; w < W; w++) {
    const isBarStart = grid.metricWeight(windows[w].start) >= 0.95;
    for (let s = 0; s < S; s++) {
      const rCur = Math.floor(s / CHORD_QUALITIES.length);
      let best = -1e9;
      let bestP = s;
      for (let p = 0; p < S; p++) {
        let trans = 0;
        if (p === s) {
          trans = emptyWin[w] ? 0.45 : isBarStart ? 0.12 : 0.24; // chords prefer changing on bar lines over mid-bar
        } else {
          const rPrev = Math.floor(p / CHORD_QUALITIES.length);
          const qPrev = CHORD_QUALITIES[p % CHORD_QUALITIES.length].suffix;
          const rootStep = (rCur - rPrev + 12) % 12;
          if (rootStep === 5) {
            // Descending 5th / ascending 4th (V/V7 -> I/i, ii/iiø7 -> V, secondary dominants V/x -> x!)
            trans = qPrev === '7' ? 0.11 : qPrev === '' || qPrev === 'm7' || qPrev === 'm7b5' ? 0.08 : 0.06;
          } else if (rootStep === 1 && (qPrev === 'dim' || qPrev === 'dim7')) {
            // Leading-tone vii° / vii°7 resolving up by semitone!
            trans = 0.11;
          } else if (rootStep === 0 && qPrev === 'sus4') {
            // 4-3 suspension resolving on the same root!
            trans = 0.09;
          } else if (rootStep === 7) {
            trans = 0.05; // I -> V, IV -> I plagal
          } else if (rootStep === 2 || rootStep === 9 || rootStep === 10) {
            trans = 0.03; // IV -> V, I -> vi, bVII -> I
          } else {
            trans = -0.04;
          }
        }
        const cand = dp[w - 1][p] + trans + emit[w][s];
        if (cand > best) {
          best = cand;
          bestP = p;
        }
      }
      dp[w][s] = best;
      back[w][s] = bestP;
    }
  }

  const chosen = new Array<number>(W);
  let last = 0;
  for (let s = 1; s < S; s++) if (dp[W - 1][s] > dp[W - 1][last]) last = s;
  chosen[W - 1] = last;
  for (let w = W - 1; w > 0; w--) chosen[w - 1] = back[w][chosen[w]];

  const spans: ChordSpan[] = [];
  for (let w = 0; w < W; w++) {
    const s = chosen[w];
    const root = Math.floor(s / CHORD_QUALITIES.length);
    const qi = s % CHORD_QUALITIES.length;
    const q = CHORD_QUALITIES[qi];
    const name = NOTE_NAMES[root] + q.suffix;
    const prev = spans.length > 0 ? spans[spans.length - 1] : undefined;
    if (prev && prev.root === root && prev.quality === qi) {
      prev.end = windows[w].end;
    } else {
      spans.push({
        start: windows[w].start,
        end: windows[w].end,
        root,
        quality: qi,
        name,
        intervals: q.intervals,
      });
    }
  }
  return spans;
}
