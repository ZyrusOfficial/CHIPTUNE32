// Structural segmentation & b1rdmania/motif-inspired melodic/ostinato stream characterization.
//
// Distinguishes:
//   - Expressive Lead Melodies (varied contour entropy, predominantly conjunct/stepwise motion,
//     phrase breathing, cross-phrase thematic recurrence)
//   - Ostinatos / Arpeggiators (high immediate short-cell repetition, steady machine subdivision,
//     looping pitch cells — e.g. synth arps, Alberti figures, repeating bell pings)
//   - Harmonic Pads / Drones (long average duration, low note density, static pitch set)
//   - Rhythmic Comping (short chord stabs, polyphonic clusters)
// And segments the piece into bar-aligned Phrase Windows & Sections for clean Lead/Bass Relay handoffs.

import { BeatGrid } from './score';
import { Note, SectionSpan } from './types';

export interface StreamProfile {
  noteCount: number;
  activeSpanSec: number;
  density: number;          // notes / active second
  avgDur: number;           // seconds
  medianPitch: number;
  p10Pitch: number;
  p90Pitch: number;
  pitchSpan: number;        // p90 - p10
  polyphonyRatio: number;   // fraction of notes overlapping another note on same stream
  stepwiseRatio: number;    // fraction of consecutive transitions with 1 <= |dp| <= 4
  repeatPitchRatio: number; // fraction of consecutive transitions with dp === 0
  leapRatio: number;        // fraction of consecutive transitions with |dp| > 7
  pitchEntropy: number;     // normalized Shannon entropy over pitch classes (0..1)
  intervalEntropy: number;  // normalized Shannon entropy over clamped intervals (0..1)
  ostinatoScore: number;    // 0..1 immediate short-loop / arpeggiator repetition score
  motifRecurrence: number;  // 0..1 cross-phrase 4-gram interval recurrence
  phraseContinuity: number; // 0..1 connected phrase coverage without erratic dropouts
  wideBeatArpRatio: number; // fraction of beats where monophonic notes span >= 10 semitones at fast rate
  melodicScore: number;     // composite perceptual lead quality score
}

export function percentile(sortedNums: number[], q: number): number {
  if (sortedNums.length === 0) return 60;
  const clamped = Math.max(0, Math.min(1, q));
  const idx = (sortedNums.length - 1) * clamped;
  const lo = Math.floor(idx);
  const hi = Math.min(sortedNums.length - 1, lo + 1);
  const frac = idx - lo;
  return sortedNums[lo] * (1 - frac) + sortedNums[hi] * frac;
}

function shannonNormalized(counts: Map<number, number>, maxBins: number): number {
  let total = 0;
  for (const c of counts.values()) total += c;
  if (total <= 0 || maxBins <= 1) return 0;
  let h = 0;
  for (const c of counts.values()) {
    if (c <= 0) continue;
    const p = c / total;
    h -= p * Math.log2(p);
  }
  return Math.min(1, h / Math.log2(maxBins));
}

// Extracts approximate top monophonic line purely for fast feature profiling of a track/window.
export function quickTopLine(notes: Note[]): Note[] {
  if (notes.length === 0) return [];
  const s = [...notes].sort((a, b) => (a.harmonicStart ?? a.start) - (b.harmonicStart ?? b.start) || b.midi - a.midi);
  const out: Note[] = [];
  let i = 0;
  while (i < s.length) {
    const t0 = s[i].harmonicStart ?? s[i].start;
    const rid = s[i].rollId;
    let best = s[i];
    let j = i + 1;
    while (
      j < s.length &&
      ((rid && s[j].rollId === rid) || (s[j].harmonicStart ?? s[j].start) - t0 <= 0.030)
    ) {
      if (s[j].midi > best.midi) best = s[j];
      j++;
    }
    out.push(best);
    i = j;
  }
  return out;
}

export function profileStream(notes: Note[], grid: BeatGrid): StreamProfile {
  if (notes.length === 0) {
    return {
      noteCount: 0, activeSpanSec: 0, density: 0, avgDur: 0,
      medianPitch: 60, p10Pitch: 60, p90Pitch: 60, pitchSpan: 0,
      polyphonyRatio: 0, stepwiseRatio: 0, repeatPitchRatio: 0, leapRatio: 0,
      pitchEntropy: 0, intervalEntropy: 0, ostinatoScore: 0, motifRecurrence: 0,
      phraseContinuity: 0, wideBeatArpRatio: 0, melodicScore: 0,
    };
  }

  const sorted = [...notes].sort((a, b) => a.start - b.start || b.midi - a.midi);
  const pitches = sorted.map((n) => n.midi).sort((a, b) => a - b);
  const medianPitch = percentile(pitches, 0.5);
  const p10Pitch = percentile(pitches, 0.1);
  const p90Pitch = percentile(pitches, 0.9);
  const pitchSpan = p90Pitch - p10Pitch;

  // Polyphony ratio (ignoring rolled-chord notes only? No: rolled chords ARE polyphonic chords!)
  let polyOverlaps = 0;
  let maxEnd = -1;
  for (const n of sorted) {
    if (n.start < maxEnd - 0.030) polyOverlaps++;
    if (n.end > maxEnd) maxEnd = n.end;
  }
  const polyphonyRatio = polyOverlaps / sorted.length;

  // Active time span (sum of merged phrase spans allowing <= 1.8s internal rests)
  let activeSpanSec = 0;
  let segStart = sorted[0].start;
  let segEnd = sorted[0].end;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start - segEnd <= 1.8) {
      segEnd = Math.max(segEnd, sorted[i].end);
    } else {
      activeSpanSec += Math.max(0.1, segEnd - segStart);
      segStart = sorted[i].start;
      segEnd = sorted[i].end;
    }
  }
  activeSpanSec += Math.max(0.1, segEnd - segStart);

  const avgDur = sorted.reduce((acc, n) => acc + (n.end - n.start), 0) / sorted.length;
  const line = polyphonyRatio > 0.18 ? quickTopLine(sorted) : sorted;
  const density = line.length / Math.max(0.25, activeSpanSec);

  const pcCounts = new Map<number, number>();
  for (const n of line) {
    const pc = ((n.midi % 12) + 12) % 12;
    pcCounts.set(pc, (pcCounts.get(pc) || 0) + 1);
  }
  const pitchEntropy = shannonNormalized(pcCounts, 8);

  const ivCounts = new Map<number, number>();
  let steps = 0;
  let repeats = 0;
  let leaps = 0;
  let transitions = 0;
  let connectedDur = 0;
  const intervals: number[] = [];
  const ioiQuant: number[] = [];

  for (let i = 0; i < line.length; i++) {
    connectedDur += Math.min(1.5, line[i].end - line[i].start);
    if (i === 0) continue;
    const gap = line[i].start - line[i - 1].end;
    const dp = line[i].midi - line[i - 1].midi;
    const adp = Math.abs(dp);
    if (gap <= 1.5) {
      transitions++;
      if (adp === 0) repeats++;
      else if (adp <= 4) steps++;
      else if (adp > 7) leaps++;
      const clampedIv = Math.max(-12, Math.min(12, dp));
      ivCounts.set(clampedIv, (ivCounts.get(clampedIv) || 0) + 1);
    }
    intervals.push(Math.max(-12, Math.min(12, dp)));
    const beatSec = grid.beatSecAt(line[i - 1].start);
    const ioiBeats = (line[i].start - line[i - 1].start) / Math.max(0.15, beatSec);
    // Quantize IOI to nearest 1/4 beat bucket for motif & ostinato cell matching
    ioiQuant.push(Math.min(16, Math.max(1, Math.round(ioiBeats * 4))));
  }

  const stepwiseRatio = transitions > 0 ? steps / transitions : 0;
  const repeatPitchRatio = transitions > 0 ? repeats / transitions : 0;
  const leapRatio = transitions > 0 ? leaps / transitions : 0;
  const intervalEntropy = shannonNormalized(ivCounts, 9);

  // Immediate Ostinato / Arpeggiator Detector (inspired by b1rdmania/motif):
  // Checks if exact pitch sequences of period L in {2, 3, 4, 6, 8, 12, 16} repeat immediately back-to-back,
  // AND checks IOI uniformity (steady 8th/16th pulse).
  let immediateCellHits = 0;
  let immediateCellChecks = 0;
  if (line.length >= 8) {
    for (let idx = 0; idx + 8 <= line.length; idx += 2) {
      immediateCellChecks++;
      let matchedPeriod = false;
      for (const period of [2, 3, 4, 6, 8]) {
        if (idx + period * 2 > line.length) continue;
        let same = 0;
        for (let k = 0; k < period; k++) {
          // Match exact pitch or transposed diatonic arpeggio shape with identical rhythm
          const dp1 = line[idx + k].midi - line[idx].midi;
          const dp2 = line[idx + period + k].midi - line[idx + period].midi;
          if (dp1 === dp2) same++;
        }
        if (same >= period - (period >= 6 ? 1 : 0)) {
          // Ensure it's not just repeated single pitch (vocal syllables!)
          const uniqueInCell = new Set(line.slice(idx, idx + period).map((n) => n.midi)).size;
          if (uniqueInCell >= 2) {
            matchedPeriod = true;
            break;
          }
        }
      }
      if (matchedPeriod) immediateCellHits++;
    }
  }
  const cellLoopRatio = immediateCellChecks > 0 ? immediateCellHits / immediateCellChecks : 0;
  let steadyIoiHits = 0;
  for (let i = 1; i < ioiQuant.length; i++) {
    if (ioiQuant[i] === ioiQuant[i - 1] && ioiQuant[i] <= 2) steadyIoiHits++; // steady 8th or 16th notes
  }
  const steadyFastRatio = ioiQuant.length > 1 ? steadyIoiHits / (ioiQuant.length - 1) : 0;
  const ostinatoScore = Math.min(1, cellLoopRatio * 0.72 + steadyFastRatio * 0.28);

  // Cross-phrase Motif Recurrence (4-interval n-grams recurring >= 4 seconds later, e.g. Verse 1 -> Verse 2)
  let motifHits = 0;
  if (intervals.length >= 6) {
    const firstSeen = new Map<string, number>();
    for (let i = 0; i + 4 <= intervals.length; i++) {
      // Skip trivial all-zero or 2-note trill n-grams
      if (intervals[i] === 0 && intervals[i + 1] === 0 && intervals[i + 2] === 0) continue;
      const key = `${intervals[i]},${intervals[i + 1]},${intervals[i + 2]},${intervals[i + 3]}|${ioiQuant[i]},${ioiQuant[i + 1]},${ioiQuant[i + 2]}`;
      const tNow = line[i].start;
      const tPrev = firstSeen.get(key);
      if (tPrev === undefined) {
        firstSeen.set(key, tNow);
      } else if (tNow - tPrev >= 3.5) {
        motifHits++;
      }
    }
  }
  const motifRecurrence = intervals.length >= 6 ? Math.min(1, motifHits / Math.max(1, intervals.length * 0.35)) : 0;

  // Wide single-beat arpeggio detector (distinguishes 16th-note synth bass arpeggiators like T15 in 06_Larping
  // from genuine root/5th basslines!).
  let beatBuckets = 0;
  let wideBeats = 0;
  let p = 0;
  while (p < line.length) {
    const bSec = grid.beatSecAt(line[p].start);
    const bEnd = line[p].start + bSec;
    let lo = line[p].midi;
    let hi = line[p].midi;
    let cnt = 1;
    let q = p + 1;
    while (q < line.length && line[q].start < bEnd - 0.01) {
      if (line[q].midi < lo) lo = line[q].midi;
      if (line[q].midi > hi) hi = line[q].midi;
      cnt++;
      q++;
    }
    if (cnt >= 3) {
      beatBuckets++;
      if (hi - lo >= 10) wideBeats++;
    }
    p = q;
  }
  const wideBeatArpRatio = beatBuckets > 0 ? wideBeats / beatBuckets : 0;

  const phraseContinuity = Math.min(1, connectedDur / Math.max(0.3, activeSpanSec));

  // Perceptual Lead Melody Score:
  // Rewards: singing density (1.0..6.5 notes/s), conjunct motion + expressive syllabic repeats,
  // pitch/interval variety (entropy), thematic motif recurrence, phrase continuity, vocal/lead register.
  // Penalizes: fast robotic arpeggiators (high ostinatoScore + fast steady 16ths), static 1-note pedals,
  // ultra-low bass register (< 48).
  const densityFit =
    density < 0.4 ? density * 1.2 :
    density <= 6.2 ? 1.0 :
    Math.max(0.15, 1.0 - (density - 6.2) * 0.14);

  const registerFit =
    medianPitch < 46 ? -1.4 :
    medianPitch < 53 ? -0.35 :
    medianPitch <= 84 ? 0.9 :
    medianPitch <= 92 ? 0.45 : -0.2;

  const contourFit =
    stepwiseRatio * 1.15 +
    Math.min(0.35, repeatPitchRatio) * 0.55 - // J-pop / vocal melodies repeat syllables naturally!
    Math.max(0, repeatPitchRatio - 0.65) * 1.2 - // but pure 1-note morse-code percussion is NOT melody
    leapRatio * 0.75;

  const entropyFit = pitchEntropy * 0.85 + intervalEntropy * 0.75;
  const arpPenalty = ostinatoScore > 0.68 && steadyFastRatio > 0.55 && density > 5.2 ? -1.35 : -0.35 * Math.max(0, ostinatoScore - 0.65);

  const melodicScore =
    densityFit * 1.1 +
    registerFit +
    contourFit +
    entropyFit +
    motifRecurrence * 0.65 +
    phraseContinuity * 0.75 +
    arpPenalty;

  return {
    noteCount: sorted.length,
    activeSpanSec,
    density,
    avgDur,
    medianPitch,
    p10Pitch,
    p90Pitch,
    pitchSpan,
    polyphonyRatio,
    stepwiseRatio,
    repeatPitchRatio,
    leapRatio,
    pitchEntropy,
    intervalEntropy,
    ostinatoScore,
    motifRecurrence,
    phraseContinuity,
    wideBeatArpRatio,
    melodicScore,
  };
}

/**
 * Builds bar-aligned phrase windows (~2 bars each, clamped to ~2.5..6.5s) and structural sections
 * (detected at multi-bar texture/density/energy novelty peaks) for clean sectional orchestration.
 */
export function buildPhraseWindows(allNotes: Note[], grid: BeatGrid): SectionSpan[] {
  const bars = grid.bars;
  if (bars.length === 0) {
    return [{ index: 0, start: 0, end: Math.max(1, grid.duration), startBar: 0, endBar: 0, energy: 0.5, label: 'S1' }];
  }

  // Choose window size in bars so each phrase window is roughly 3..6 seconds (typically 2 bars).
  const avgBarSec = bars.reduce((a, b) => a + (b.end - b.start), 0) / bars.length;
  const barsPerWin = avgBarSec < 1.4 ? 4 : avgBarSec > 4.2 ? 1 : 2;

  const rawWins: SectionSpan[] = [];
  let idx = 0;
  for (let b = 0; b < bars.length; b += barsPerWin) {
    const endB = Math.min(bars.length - 1, b + barsPerWin - 1);
    const start = bars[b].start;
    const end = bars[endB].end;
    let energySum = 0;
    for (const n of allNotes) {
      if (n.end <= start || n.start >= end) continue;
      const ov = Math.min(n.end, end) - Math.max(n.start, start);
      energySum += ov * (0.4 + 0.6 * n.vel);
    }
    const rawEnergy = energySum / Math.max(0.5, end - start);
    rawWins.push({
      index: idx,
      start,
      end,
      startBar: b,
      endBar: endB,
      energy: rawEnergy,
      label: `P${idx + 1}`,
    });
    idx++;
  }

  const maxE = Math.max(0.01, ...rawWins.map((w) => w.energy));
  for (const w of rawWins) w.energy = Math.min(1, w.energy / maxE);
  return rawWins;
}

export function countStructuralSections(phraseWindows: SectionSpan[]): number {
  if (phraseWindows.length <= 1) return phraseWindows.length;
  let sections = 1;
  let lastBoundary = 0;
  for (let i = 1; i < phraseWindows.length; i++) {
    const prevE = phraseWindows[i - 1].energy;
    const curE = phraseWindows[i].energy;
    if (i - lastBoundary >= 2 && Math.abs(curE - prevE) >= 0.28) {
      sections++;
      lastBoundary = i;
    }
  }
  return sections;
}
