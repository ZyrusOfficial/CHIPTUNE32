// Key signature, modulation tracking, and functional diatonic harmony priors.
// Combines Temperley (2001) & Krumhansl-Kessler pitch-class profiles with a low-switching-cost
// Viterbi decoder over 4-bar windows so J-pop / anime / classical key modulations (e.g. final-chorus
// +1/+2 semitone shifts or relative minor <-> major shifts) are tracked accurately.

import { BeatGrid } from './score';
import { InKeySig, KeySignature, KeySpan, Note, NOTE_NAMES } from './types';

// Temperley / Krumhansl hybrid profiles (normalized internally) — strong tonic/dominant/mediant separation.
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]; // harmonic + natural minor blend

const MAJOR_SCALE_MASK = [1, 0, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1]; // 0,2,4,5,7,9,11
const MINOR_SCALE_MASK = [1, 0, 1, 1, 0, 1, 0, 1, 1, 0, 1, 1]; // natural + leading-tone 11

function pearson(hist: number[], prof: number[], tonic: number): number {
  let meanH = 0;
  let meanP = 0;
  for (let i = 0; i < 12; i++) {
    meanH += hist[i];
    meanP += prof[i];
  }
  meanH /= 12;
  meanP /= 12;
  let num = 0;
  let denH = 0;
  let denP = 0;
  for (let i = 0; i < 12; i++) {
    const dh = hist[(i + tonic) % 12] - meanH;
    const dp = prof[i] - meanP;
    num += dh * dp;
    denH += dh * dh;
    denP += dp * dp;
  }
  const den = Math.sqrt(denH * denP);
  return den > 1e-9 ? num / den : 0;
}

function makeKey(stateIdx: number, confidence: number): KeySignature {
  const tonic = stateIdx % 12;
  const mode: 'major' | 'minor' = stateIdx < 12 ? 'major' : 'minor';
  return {
    tonic,
    mode,
    name: `${NOTE_NAMES[tonic]} ${mode}`,
    confidence: Math.max(0, Math.min(1, confidence)),
  };
}

export interface TonalityModel {
  primary: KeySignature;
  summary: string;
  spans: KeySpan[];
  keyAt(sec: number): KeySignature;
  isScaleTone(pc: number, sec: number): boolean;
  diatonicChordBonus(rootPc: number, intervals: number[], sec: number): number;
}

export function analyzeTonality(notes: Note[], grid: BeatGrid, midiKeySigs?: InKeySig[]): TonalityModel {
  if (notes.length === 0) {
    const fallback = makeKey(0, 0);
    return {
      primary: fallback,
      summary: fallback.name,
      spans: [{ ...fallback, start: 0, end: grid.duration }],
      keyAt: () => fallback,
      isScaleTone: (pc) => MAJOR_SCALE_MASK[((pc % 12) + 12) % 12] === 1,
      diatonicChordBonus: () => 0,
    };
  }

  // Group bars into ~4-bar tonal windows (min 2s).
  const windows: Array<{ start: number; end: number; hist: number[] }> = [];
  const stepBars = 4;
  for (let b = 0; b < grid.bars.length; b += stepBars) {
    const start = grid.bars[b].start;
    const end = grid.bars[Math.min(grid.bars.length - 1, b + stepBars - 1)].end;
    windows.push({ start, end: Math.max(end, start + 0.5), hist: new Array(12).fill(0) });
  }
  if (windows.length === 0) {
    windows.push({ start: 0, end: Math.max(1, grid.duration), hist: new Array(12).fill(0) });
  }

  const globalHist = new Array(12).fill(0);
  for (const n of notes) {
    const pc = ((n.midi % 12) + 12) % 12;
    const dur = Math.min(4.0, Math.max(0.03, n.end - n.start));
    const bassBoost = n.midi < 52 ? 1.55 : n.midi < 60 ? 1.2 : 1.0;
    const mw = 0.75 + 0.35 * grid.metricWeight(n.harmonicStart ?? n.start);
    const w = dur * (0.55 + 0.45 * n.vel) * bassBoost * mw;
    globalHist[pc] += w;

    // Add to overlapping tonal window(s).
    for (const win of windows) {
      if (n.end <= win.start) break;
      if (n.start >= win.end) continue;
      const ov = Math.min(n.end, win.end) - Math.max(n.start, win.start);
      if (ov > 0) win.hist[pc] += (ov / Math.max(0.03, n.end - n.start)) * w;
    }
  }

  // Global key score across all 24 keys (0..11 major, 12..23 minor).
  const globalScore = new Array(24).fill(0);
  for (let k = 0; k < 24; k++) {
    const prof = k < 12 ? MAJOR_PROFILE : MINOR_PROFILE;
    globalScore[k] = pearson(globalHist, prof, k % 12);
  }
  let bestGlobal = 0;
  for (let k = 1; k < 24; k++) if (globalScore[k] > globalScore[bestGlobal]) bestGlobal = k;
  const primary = makeKey(bestGlobal, globalScore[bestGlobal]);

  // Viterbi over windows to allow genuine modulations while resisting single-bar chromaticism.
  const W = windows.length;
  const dp: number[][] = Array.from({ length: W }, () => new Array(24).fill(-1e9));
  const back: number[][] = Array.from({ length: W }, () => new Array(24).fill(0));

  for (let w = 0; w < W; w++) {
    const totalW = windows[w].hist.reduce((a, b) => a + b, 0);
    const midT = 0.5 * (windows[w].start + windows[w].end);
    let activeKs: InKeySig | undefined;
    if (midiKeySigs && midiKeySigs.length > 0) {
      activeKs = midiKeySigs[0];
      for (const ks of midiKeySigs) if (ks.time <= midT + 0.05) activeKs = ks;
    }
    for (let k = 0; k < 24; k++) {
      const prof = k < 12 ? MAJOR_PROFILE : MINOR_PROFILE;
      const emit = totalW > 0.05 ? pearson(windows[w].hist, prof, k % 12) : globalScore[k] * 0.5;
      let ksBonus = 0;
      if (activeKs) {
        const exactMatch = (k % 12) === activeKs.tonic && (k < 12 ? 'major' : 'minor') === activeKs.mode;
        const relMatch =
          (activeKs.mode === 'major' && k >= 12 && (activeKs.tonic + 9) % 12 === k % 12) ||
          (activeKs.mode === 'minor' && k < 12 && (k + 9) % 12 === activeKs.tonic);
        if (exactMatch) ksBonus = 0.14;
        else if (relMatch) ksBonus = 0.10;
      }
      // Subtle global anchor while letting genuine modulations win cleanly on bar 1 of a key shift
      const score = emit + 0.06 * globalScore[k] + ksBonus;
      if (w === 0) {
        dp[0][k] = score;
      } else {
        let bestPrev = -1e9;
        let bestIdx = k;
        for (let p = 0; p < 24; p++) {
          let trans = 0;
          if (p !== k) {
            const relMajorMinor =
              (p < 12 && k >= 12 && (p + 9) % 12 === k % 12) ||
              (p >= 12 && k < 12 && (k + 9) % 12 === p % 12);
            const sameModeStep = (p < 12) === (k < 12) && [1, 2, 5, 7, 10, 11].includes((k - p + 12) % 12);
            trans = relMajorMinor ? -0.20 : sameModeStep ? -0.30 : -0.48;
          }
          const cand = dp[w - 1][p] + trans + score;
          if (cand > bestPrev) {
            bestPrev = cand;
            bestIdx = p;
          }
        }
        dp[w][k] = bestPrev;
        back[w][k] = bestIdx;
      }
    }
  }

  const states = new Array<number>(W);
  let lastBest = 0;
  for (let k = 1; k < 24; k++) if (dp[W - 1][k] > dp[W - 1][lastBest]) lastBest = k;
  states[W - 1] = lastBest;
  for (let w = W - 1; w > 0; w--) states[w - 1] = back[w][states[w]];

  const spans: KeySpan[] = [];
  for (let w = 0; w < W; w++) {
    const k = states[w];
    const conf = pearson(windows[w].hist, k < 12 ? MAJOR_PROFILE : MINOR_PROFILE, k % 12);
    const prev = spans.length > 0 ? spans[spans.length - 1] : undefined;
    if (prev && prev.tonic === k % 12 && prev.mode === (k < 12 ? 'major' : 'minor')) {
      prev.end = windows[w].end;
      prev.confidence = Math.max(prev.confidence, conf);
    } else {
      spans.push({ ...makeKey(k, conf), start: windows[w].start, end: windows[w].end });
    }
  }

  const keyAt = (sec: number): KeySignature => {
    for (const s of spans) {
      if (sec >= s.start && sec < s.end) return s;
    }
    return spans[spans.length - 1] || primary;
  };

  const isScaleTone = (pc: number, sec: number): boolean => {
    const k = keyAt(sec);
    const deg = (((pc - k.tonic) % 12) + 12) % 12;
    return (k.mode === 'major' ? MAJOR_SCALE_MASK : MINOR_SCALE_MASK)[deg] === 1;
  };

  // Rewards diatonic chords & common J-pop/classical functional borrowed chords (V/vi = III7, bVII, IVm)
  // so harmonic analysis chooses musically literate chords instead of accidental passing-tone labels.
  const diatonicChordBonus = (rootPc: number, intervals: number[], sec: number): number => {
    const k = keyAt(sec);
    const deg = (((rootPc - k.tonic) % 12) + 12) % 12;
    const hasMaj3 = intervals.includes(4);
    const hasMin3 = intervals.includes(3);
    const hasDim5 = intervals.includes(6);

    if (k.mode === 'major') {
      if ((deg === 0 || deg === 5 || deg === 7) && hasMaj3 && !hasDim5) return 0.14; // I, IV, V
      if ((deg === 2 || deg === 4 || deg === 9) && hasMin3 && !hasDim5) return 0.13; // ii, iii, vi
      if (deg === 11 && hasMin3 && hasDim5) return 0.08;                             // vii°
      if (deg === 4 && hasMaj3) return 0.09;                                         // III / V of vi (huge in J-pop!)
      if (deg === 2 && hasMaj3) return 0.06;                                         // II / V of V
      if (deg === 5 && hasMin3) return 0.06;                                         // iv borrowed
      if (deg === 10 && hasMaj3) return 0.06;                                        // bVII
    } else {
      if ((deg === 0 || deg === 5) && hasMin3 && !hasDim5) return 0.14;              // i, iv
      if ((deg === 3 || deg === 8 || deg === 10) && hasMaj3 && !hasDim5) return 0.13;// bIII, bVI, bVII
      if (deg === 7 && (hasMaj3 || hasMin3) && !hasDim5) return 0.14;                // V (harmonic) or v (natural)
      if (deg === 2 && hasMin3 && hasDim5) return 0.08;                              // ii°
      if (deg === 11 && hasMin3 && hasDim5) return 0.07;                             // vii°
      if (deg === 5 && hasMaj3) return 0.07;                                         // IV Dorian
    }
    // Check if all chord tones belong to the active scale
    const allInScale = intervals.every((iv) => isScaleTone(rootPc + iv, sec));
    return allInScale ? 0.05 : -0.04;
  };

  // Build concise human-readable key summary highlighting genuine key-center modulations (non-relative >= 12s spans)
  const majorKeyCenter = (s: KeySpan) => (s.mode === 'major' ? s.tonic : (s.tonic + 3) % 12);
  const sigSpans = spans.filter((s) => s.end - s.start >= 12.0);
  const distinctNames: string[] = [];
  let prevCenter = -1;
  for (const s of sigSpans) {
    const c = majorKeyCenter(s);
    if (c !== prevCenter) {
      if (distinctNames[distinctNames.length - 1] !== s.name) distinctNames.push(s.name);
      prevCenter = c;
    }
  }
  const summary = distinctNames.length >= 2 ? distinctNames.slice(0, 4).join(' -> ') : primary.name;

  return { primary, summary, spans, keyAt, isScaleTone, diatonicChordBonus };
}
