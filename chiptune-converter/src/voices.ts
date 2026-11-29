// Two-Stage Polyphonic Voice & Piano Hand Separation:
//   Stage 1 (Shibata / Nakamura HMM Staff Split): Dynamically tracks the Left-Hand / Right-Hand
//     boundary S(t) using bimodal gap geometry, anatomical 1-hand span limits (<= 14 semitones),
//     and recent LH/RH stream proximity so right-hand rests never pull left-hand Alberti patterns
//     into the melody AND low vocal verse dips (e.g. A3) never fall into the bass.
//   Stage 2 (Huron Perceptual Right-Hand Stream Tracker): Extracts the principal melody via
//     Viterbi pitch-proximity + skyline salience, consolidates pianistic RH octave doublings
//     (removing redundant octave clones from inner harmony), and rejects isolated high bell pings.
//   Stage 3 (Compound Left-Hand Bass / Stride / Oom-Pah Separator): Consolidates LH bass octaves
//     and separates sustained/root bass anchors from off-beat stride/polka thumb chords.

import { BeatGrid } from './score';
import { percentile } from './structure';
import { Note } from './types';

interface Slice {
  time: number;
  notes: Note[]; // sorted low -> high
}

export interface SeparatedVoices {
  melody: Note[];
  bass: Note[];
  counter: Note[];
  inner: Note[];
}

// Groups simultaneous onsets AND rolled-chord groups (rollId) into vertical harmonic slices.
export function buildVerticalSlices(notes: Note[], clusterSec = 0.028): Slice[] {
  if (notes.length === 0) return [];
  const sorted = [...notes].sort(
    (a, b) => (a.harmonicStart ?? a.start) - (b.harmonicStart ?? b.start) || a.midi - b.midi || b.end - a.end,
  );
  const slices: Slice[] = [];
  let i = 0;
  while (i < sorted.length) {
    const anchorT = sorted[i].harmonicStart ?? sorted[i].start;
    const rid = sorted[i].rollId;
    const bucket: Note[] = [sorted[i]];
    let j = i + 1;
    while (j < sorted.length) {
      const tj = sorted[j].harmonicStart ?? sorted[j].start;
      const sameRoll = rid !== undefined && rid > 0 && sorted[j].rollId === rid;
      // Do not merge a stepwise melodic grace note with its target melody note!
      if (!sameRoll && (sorted[i].grace || sorted[j].grace) && tj - anchorT > 0.014) break;
      if (sameRoll || tj - anchorT <= clusterSec) {
        bucket.push(sorted[j]);
        j++;
      } else {
        break;
      }
    }
    bucket.sort((a, b) => a.midi - b.midi || b.end - a.end);
    slices.push({ time: anchorT, notes: bucket });
    i = j;
  }
  return slices;
}

export function trimMonophonic(notes: Note[], minDur = 0.018): Note[] {
  if (notes.length === 0) return [];
  const s = [...notes].sort((a, b) => a.start - b.start || b.midi - a.midi);
  const out: Note[] = [];
  for (let i = 0; i < s.length; i++) {
    const cur = { ...s[i] };
    if (i + 1 < s.length && cur.end > s[i + 1].start) {
      cur.end = s[i + 1].start;
    }
    if (cur.end - cur.start >= minDur) out.push(cur);
  }
  return out;
}

/**
 * Stage 1: Dynamic Left-Hand / Right-Hand Staff Split via Viterbi over split pitch S in [46..68].
 * Notes with midi >= S go to Upper Staff (Right Hand); notes with midi < S go to Lower Staff (Left Hand).
 */
function splitHandsViterbi(slices: Slice[]): { upper: Slice[]; lower: Slice[] } {
  const allPitches = slices.flatMap((sl) => sl.notes.map((n) => n.midi)).sort((a, b) => a - b);
  const p08 = percentile(allPitches, 0.08);
  const p75 = percentile(allPitches, 0.75);
  const p92 = percentile(allPitches, 0.92);

  // If the entire track sits in treble/mid register without any bass presence, keep everything in Upper Staff.
  if (p08 >= 57 || (p08 >= 52 && p92 - p08 < 13)) {
    return { upper: slices, lower: [] };
  }

  // In full-range piano arrangements (p75 >= 66), right-hand melodies do not drop below F3 (53);
  // keeping MIN_S >= 53 prevents left-hand bass-octave thumbs (C3..E3 = 48..52) from invading the melody!
  const MIN_S = p75 >= 66 ? 53 : 48;
  const MAX_S = 68; // G#4
  const NUM_S = MAX_S - MIN_S + 1;
  const N = slices.length;

  // Estimate global natural split prior from bimodal gap between low half and high half.
  const med = percentile(allPitches, 0.5);
  const priorS = Math.max(52, Math.min(64, Math.round(med)));

  const dp: Float64Array[] = Array.from({ length: N }, () => new Float64Array(NUM_S).fill(-1e12));
  const back: Int16Array[] = Array.from({ length: N }, () => new Int16Array(NUM_S));

  // Track running exponential anchors of LH top and RH bottom per split state to capture stream proximity!
  let prevRhAnchor = new Float64Array(NUM_S).fill(Math.max(priorS + 6, percentile(allPitches, 0.72)));
  let prevLhAnchor = new Float64Array(NUM_S).fill(Math.min(priorS - 6, percentile(allPitches, 0.25)));
  let prevRhTime = new Float64Array(NUM_S).fill(-10);
  let prevLhTime = new Float64Array(NUM_S).fill(-10);

  for (let i = 0; i < N; i++) {
    const sl = slices[i];
    const nextRhAnchor = new Float64Array(NUM_S);
    const nextLhAnchor = new Float64Array(NUM_S);
    const nextRhTime = new Float64Array(NUM_S);
    const nextLhTime = new Float64Array(NUM_S);

    for (let si = 0; si < NUM_S; si++) {
      const s = MIN_S + si;
      const lh = sl.notes.filter((n) => n.midi < s);
      const rh = sl.notes.filter((n) => n.midi >= s);

      let emit = -0.015 * Math.abs(s - priorS);

      // Anatomical 1-hand span constraint: simultaneous non-rolled span > 14 semitones in one hand is unnatural.
      if (lh.length >= 2) {
        const lhSpan = lh[lh.length - 1].midi - lh[0].midi;
        if (lhSpan > 14) emit -= 4.5 + 0.35 * (lhSpan - 14);
      }
      if (rh.length >= 2) {
        const rhSpan = rh[rh.length - 1].midi - rh[0].midi;
        if (rhSpan > 14) emit -= 4.5 + 0.35 * (rhSpan - 14);
      }

      // Hard register guards: bass below E2..D3 belongs to LH; soprano above E5 belongs to RH.
      if (rh.length > 0 && rh[0].midi < 48) emit -= 5.0;
      if (lh.length > 0 && lh[lh.length - 1].midi >= 67) emit -= 5.0;

      // Bimodal separation reward when both hands play simultaneously:
      // Exception: Never reward splitting a Left-Hand Bass Octave [b, b+12] (b <= 44) across two hands!
      const isLhBassOctaveOnly =
        sl.notes.length === 2 &&
        sl.notes[0].midi <= 44 &&
        sl.notes[1].midi - sl.notes[0].midi === 12;

      const maxSliceDur = Math.max(...sl.notes.map((n) => n.end - n.start));
      const sliceSpan = sl.notes[sl.notes.length - 1].midi - sl.notes[0].midi;
      const isCompactStaccatoComp =
        sl.notes.length >= 2 &&
        maxSliceDur <= 0.14 &&
        sliceSpan <= 9 &&
        sl.notes[sl.notes.length - 1].midi <= 63;

      if (isLhBassOctaveOnly) {
        if (rh.length > 0) emit -= 3.5; // keep both notes of a LH bass octave in Left Hand!
      } else if (isCompactStaccatoComp) {
        // Keep compact staccato stride/waltz "pah" dyads (e.g. [A3, C4] 82ms) unified in Left Hand!
        if (rh.length > 0 && lh.length > 0) emit -= 2.8;
        else if (rh.length === 0) emit += 1.6;
        else emit -= 1.2;
      } else if (lh.length > 0 && rh.length > 0) {
        const gap = rh[0].midi - lh[lh.length - 1].midi;
        if (gap >= 5) {
          const midGap = 0.5 * (rh[0].midi + lh[lh.length - 1].midi);
          emit += 1.8 - 0.12 * Math.abs(s - midGap);
        } else if (gap <= 2 && sl.notes[sl.notes.length - 1].midi - sl.notes[0].midi <= 12) {
          emit -= 1.6;
        }
      }

      if (i === 0) {
        dp[0][si] = emit;
        nextRhAnchor[si] = rh.length > 0 ? rh[0].midi : prevRhAnchor[si];
        nextLhAnchor[si] = lh.length > 0 ? lh[lh.length - 1].midi : prevLhAnchor[si];
        nextRhTime[si] = rh.length > 0 ? sl.time : -10;
        nextLhTime[si] = lh.length > 0 ? sl.time : -10;
      } else {
        let bestVal = -1e12;
        let bestPrev = si;
        for (let pi = 0; pi < NUM_S; pi++) {
          const step = Math.abs(si - pi);
          if (step > 8) continue; // split point moves smoothly
          let trans = -0.32 * step;

          // Stream proximity when only ONE hand is active in this slice:
          // Ensures LH Alberti figures during RH rests stay in LH, AND RH verse dips (e.g. A3 from C4) stay in RH!
          if (lh.length === 0 && rh.length > 0) {
            const loP = rh[0].midi;
            const dRh = Math.abs(loP - prevRhAnchor[pi]);
            const dLh = Math.abs(loP - prevLhAnchor[pi]);
            const rhRecent = sl.time - prevRhTime[pi] <= 1.2;
            const lhRecent = sl.time - prevLhTime[pi] <= 1.2;
            if (rhRecent && dRh <= 5 && dRh + 4 < dLh) trans += 1.4;
            if (lhRecent && dLh <= 5 && dLh + 5 < dRh) trans -= 1.8;
          } else if (rh.length === 0 && lh.length > 0) {
            const hiP = lh[lh.length - 1].midi;
            const dRh = Math.abs(hiP - prevRhAnchor[pi]);
            const dLh = Math.abs(hiP - prevLhAnchor[pi]);
            const rhRecent = sl.time - prevRhTime[pi] <= 1.2;
            const lhRecent = sl.time - prevLhTime[pi] <= 1.2;
            if (lhRecent && dLh <= 7 && dLh + 4 < dRh) trans += 1.4;
            if (rhRecent && dRh <= 4 && dRh + 5 < dLh) trans -= 1.8;
          }

          const cand = dp[i - 1][pi] + trans + emit;
          if (cand > bestVal) {
            bestVal = cand;
            bestPrev = pi;
          }
        }
        dp[i][si] = bestVal;
        back[i][si] = bestPrev;
        nextRhAnchor[si] = rh.length > 0 ? 0.45 * prevRhAnchor[bestPrev] + 0.55 * rh[0].midi : prevRhAnchor[bestPrev];
        nextLhAnchor[si] = lh.length > 0 ? 0.45 * prevLhAnchor[bestPrev] + 0.55 * lh[lh.length - 1].midi : prevLhAnchor[bestPrev];
        nextRhTime[si] = rh.length > 0 ? sl.time : prevRhTime[bestPrev];
        nextLhTime[si] = lh.length > 0 ? sl.time : prevLhTime[bestPrev];
      }
    }
    prevRhAnchor = nextRhAnchor;
    prevLhAnchor = nextLhAnchor;
    prevRhTime = nextRhTime;
    prevLhTime = nextLhTime;
  }

  const splitIdx = new Array<number>(N);
  let bestLast = 0;
  for (let si = 1; si < NUM_S; si++) if (dp[N - 1][si] > dp[N - 1][bestLast]) bestLast = si;
  splitIdx[N - 1] = bestLast;
  for (let i = N - 1; i > 0; i--) splitIdx[i - 1] = back[i][splitIdx[i]];

  const upper: Slice[] = [];
  const lower: Slice[] = [];
  for (let i = 0; i < N; i++) {
    const s = MIN_S + splitIdx[i];
    const rh = slices[i].notes.filter((n) => n.midi >= s);
    const lh = slices[i].notes.filter((n) => n.midi < s);
    if (rh.length > 0) upper.push({ time: slices[i].time, notes: rh });
    if (lh.length > 0) lower.push({ time: slices[i].time, notes: lh });
  }
  return { upper, lower };
}

/**
 * Stage 2: Extracts principal Melody and RH Inner Harmony from Upper-Staff slices.
 *  - Detects sparse static high bell/ostinato pings so they don't hijack the melody.
 *  - Consolidates RH octave-doubled melodies (removing the lower/upper octave clone from inner harmony).
 *  - Runs Huron pitch-proximity + skyline Viterbi for clean, leap-free melodic extraction.
 */
function extractUpperVoices(upper: Slice[]): { melody: Note[]; inner: Note[] } {
  if (upper.length === 0) return { melody: [], inner: [] };

  const allNotes = upper.flatMap((sl) => sl.notes);
  const pitches = allNotes.map((n) => n.midi).sort((a, b) => a - b);
  const p75 = percentile(pitches, 0.75);
  const medVel = percentile(allNotes.map((n) => n.vel).sort((a, b) => a - b), 0.5);

  // 1a. Global high decorative bell / ostinato detector
  const bellCut = Math.max(86, p75 + 10);
  const highNotes = allNotes.filter((n) => n.midi >= bellCut);
  const belowNotes = allNotes.filter((n) => n.midi < bellCut);
  let isHighBellZone = false;
  if (highNotes.length > 0 && belowNotes.length >= highNotes.length * 2.5) {
    const uniqueHigh = new Set(highNotes.map((n) => n.midi)).size;
    const highAvgVel = highNotes.reduce((a, n) => a + n.vel, 0) / highNotes.length;
    const belowP90 = percentile(belowNotes.map((n) => n.midi).sort((a, b) => a - b), 0.9);
    const minHigh = Math.min(...highNotes.map((n) => n.midi));
    if (uniqueHigh <= 2 && minHigh - belowP90 >= 10 && (highNotes.length <= upper.length * 0.4 || highAvgVel < medVel * 0.85)) {
      isHighBellZone = true;
    }
  }

  // 1b. Windowed (4s sliding) high-pedal / static chime detector over an active moving inner RH melody:
  // Catches 2-4 bar passages (e.g. Dawn And Fireflies, Senbonsakura) where a high >= C6 (84) note repeats
  // <= 2 pitches monotonously while >= 4 distinct melody pitches move underneath in 55..81!
  const localHighPedal = new Set<Note>();
  if (upper.length >= 6) {
    const tStartAll = upper[0].time;
    const tEndAll = upper[upper.length - 1].time;
    for (let wt = tStartAll; wt < tEndAll; wt += 2.0) {
      const wEnd = wt + 4.0;
      const wNotes = allNotes.filter((n) => n.start >= wt && n.start < wEnd);
      const wHigh = wNotes.filter((n) => n.midi >= 84);
      const wMid = wNotes.filter((n) => n.midi >= 55 && n.midi <= 81);
      if (wHigh.length >= 3 && wMid.length >= 5) {
        const uniqH = new Set(wHigh.map((n) => n.midi)).size;
        const uniqM = new Set(wMid.map((n) => n.midi)).size;
        const minH = Math.min(...wHigh.map((n) => n.midi));
        const maxM = Math.max(...wMid.map((n) => n.midi));
        if (uniqH <= 2 && uniqM >= 4 && minH - maxM >= 5) {
          for (const hn of wHigh) localHighPedal.add(hn);
        }
      }
    }
  }

  // Build candidate list per slice + record TRUE parallel-octave melody doublings (requires >= 2 consecutive
  // octave-doubled slices so incidental oblique octaves like E4+E5 -> E4+D5 keep their inner chord third!).
  const cands: Note[][] = [];
  const rawPairBySlice: Array<[Note, Note] | null> = [];

  for (const sl of upper) {
    const nonBell = isHighBellZone ? sl.notes.filter((n) => n.midi < bellCut) : sl.notes;
    if (nonBell.length === 0) continue;
    const top = nonBell[nonBell.length - 1];
    let pair: [Note, Note] | null = null;
    for (let k = nonBell.length - 2; k >= 0; k--) {
      const lo = nonBell[k];
      if (top.midi - lo.midi === 12) {
        const durTop = top.end - top.start;
        const durLo = lo.end - lo.start;
        if (Math.abs(durTop - durLo) <= Math.max(0.10, 0.45 * Math.max(durTop, durLo))) {
          pair = [top, lo];
          break;
        }
      }
    }
    rawPairBySlice.push(pair);
    cands.push(sl.notes);
  }

  const octaveTwin = new Map<Note, Note>();
  for (let i = 0; i < rawPairBySlice.length; i++) {
    const pair = rawPairBySlice[i];
    if (!pair) continue;
    const hasNeighborOctave =
      (i > 0 && rawPairBySlice[i - 1] !== null) ||
      (i + 1 < rawPairBySlice.length && rawPairBySlice[i + 1] !== null);
    if (hasNeighborOctave) {
      octaveTwin.set(pair[0], pair[1]);
      octaveTwin.set(pair[1], pair[0]);
    }
  }

  if (cands.length === 0) return { melody: [], inner: allNotes };

  // Viterbi over cands
  const M = cands.length;
  const dp: number[][] = cands.map(( row ) => new Array(row.length).fill(-1e12));
  const back: number[][] = cands.map(( row ) => new Array(row.length).fill(0));

  for (let i = 0; i < M; i++) {
    const row = cands[i];
    // Find highest non-bell / non-static-pedal note index in this slice
    let skyIdx = row.length - 1;
    while (skyIdx > 0 && ((isHighBellZone && row[skyIdx].midi >= bellCut) || localHighPedal.has(row[skyIdx]))) {
      skyIdx--;
    }
    const skyMidi = row[skyIdx].midi;

    for (let j = 0; j < row.length; j++) {
      const n = row[j];
      const dur = Math.min(1.2, n.end - n.start);
      const isBell = isHighBellZone && n.midi >= bellCut;
      const isLocalPedal = localHighPedal.has(n);
      const twin = octaveTwin.get(n);
      const isLowerOctaveOfTop = twin !== undefined && twin.midi === skyMidi && n.midi === skyMidi - 12;

      let emit =
        0.85 * n.vel +
        0.45 * Math.min(1, dur / 0.30) +
        (j === skyIdx ? 1.55 : isLowerOctaveOfTop && skyMidi > 88 ? 1.45 : -0.45 * Math.max(0, skyIdx - j));

      // Gentle preference against piercing > E6 (88) ONLY when an explicit lower octave twin is right there in the hand!
      if (j === skyIdx && skyMidi > 88 && twin && twin.midi >= 60) {
        emit -= 0.25 * ((skyMidi - 88) / 4);
      }
      if (isBell) emit -= 7.0;
      else if (isLocalPedal && row.length >= 2) emit -= 4.5;

      if (i === 0) {
        dp[0][j] = emit;
      } else {
        const prevRow = cands[i - 1];
        let best = -1e12;
        let bestP = 0;
        for (let p = 0; p < prevRow.length; p++) {
          const prev = prevRow[p];
          const gap = n.start - prev.end;
          const adp = Math.abs(n.midi - prev.midi);
          let trans = 0;
          if (gap >= 0.85) {
            // Phrase boundary breath: allow natural phrase reset within reasonable compass
            trans = adp <= 9 ? 0.15 : -0.06 * (adp - 9);
          } else {
            if (adp === 0) trans = 0.28;
            else if (adp <= 2) trans = 0.58;        // Huron conjunct step peak
            else if (adp <= 4) trans = 0.32;        // 3rd
            else if (adp <= 7) trans = -0.12;       // 4th / 5th
            else if (adp <= 11) trans = -0.85;      // 6th / 7th
            else trans = -1.75 - 0.14 * (adp - 12); // >= octave jump penalty
          }
          const score = dp[i - 1][p] + trans + emit;
          if (score > best) {
            best = score;
            bestP = p;
          }
        }
        dp[i][j] = best;
        back[i][j] = bestP;
      }
    }
  }

  const chosen = new Set<Note>();
  const suppressedShadow = new Set<Note>();
  let idx = 0;
  const lastRow = dp[M - 1];
  for (let j = 1; j < lastRow.length; j++) if (lastRow[j] > lastRow[idx]) idx = j;
  for (let i = M - 1; i >= 0; i--) {
    const pick = cands[i][idx];
    chosen.add(pick);
    const twin = octaveTwin.get(pick);
    if (twin) suppressedShadow.add(twin);
    idx = back[i][idx];
  }

  const rawMel: Note[] = [];
  const inner: Note[] = [];
  for (const sl of upper) {
    for (const n of sl.notes) {
      if (chosen.has(n)) {
        rawMel.push(n);
      } else if (!suppressedShadow.has(n) && !(isHighBellZone && n.midi >= bellCut)) {
        inner.push(n);
      }
    }
  }

  return { melody: trimMonophonic(rawMel), inner };
}

/**
 * Stage 3: Separates Lower-Staff (Left Hand) slices into True Bass Anchor vs LH Inner Chords
 * (Stride / Polka / Oom-pah off-beat chords & LH octave shadows).
 */
function extractLowerVoices(lower: Slice[], grid: BeatGrid): { bass: Note[]; inner: Note[] } {
  if (lower.length === 0) return { bass: [], inner: [] };

  // Check if Left Hand is purely monophonic narrow accompaniment (e.g. classic triad Alberti C3-G3-E3-G3, span <= 8 st):
  const multiSliceCount = lower.filter((sl) => sl.notes.length >= 2).length;
  const lhPitches = lower.flatMap((sl) => sl.notes.map((n) => n.midi)).sort((a, b) => a - b);
  const lhP10 = percentile(lhPitches, 0.1);
  const lhP90 = percentile(lhPitches, 0.9);
  const isPureMonophonicNarrow = multiSliceCount <= lower.length * 0.08 && lhP90 - lhP10 <= 8;

  if (isPureMonophonicNarrow) {
    const rawBass = lower.map((sl) => sl.notes[0]);
    return { bass: trimMonophonic(rawBass), inner: [] };
  }

  const rawBass: Note[] = [];
  const inner: Note[] = [];
  let activeBass: Note | null = null;
  let recentLowRootMidi = lhP10;
  let recentLowRootTime = -10;

  for (const sl of lower) {
    const notes = sl.notes;
    const lowest = notes[0];
    const mw = grid.metricWeight(sl.time);

    // Count distinct non-octave-shadow notes above `lowest`
    const octaveShadow = notes.find((n) => n !== lowest && n.midi - lowest.midi === 12);
    const nonOctaveNotes = notes.filter((n) => n !== octaveShadow);

    // Case 1: Active deep bass note is STILL sustaining through this off-beat upper LH thumb figure!
    // (Fixes 07_Shibetsu rolled/sustained F2 while [A3, C4] plays on the off-beat!)
    if (
      activeBass &&
      activeBass.end > sl.time + 0.045 &&
      lowest.midi >= activeBass.midi + 7
    ) {
      for (const n of nonOctaveNotes) inner.push(n);
      continue;
    }

    // Case 2: Polka / Stride / Oom-pah off-beat chord stab!
    // A recent low bass root sounded earlier in the bar/beat (<= 0.8s ago), and now on a weak metric position
    // the left hand jumps >= 9 semitones up into a multi-note chord (>= D3 / 50) OR leaps >= 14 semitones to a high thumb!
    const sinceRoot = sl.time - recentLowRootTime;
    const jumpFromRoot = lowest.midi - recentLowRootMidi;
    const maxDur = Math.max(...notes.map((n) => n.end - n.start));
    const isOffbeatChordStab =
      (sinceRoot <= 0.85 &&
        mw < 0.52 &&
        ((nonOctaveNotes.length >= 2 && jumpFromRoot >= 8 && lowest.midi >= 50) ||
          (jumpFromRoot >= 14 && lowest.midi >= 55))) ||
      (maxDur <= 0.14 &&
        sinceRoot <= 0.55 &&
        ((nonOctaveNotes.length >= 2 && jumpFromRoot >= 7 && lowest.midi >= 54) ||
          (jumpFromRoot >= 12 && lowest.midi >= 56)));

    if (isOffbeatChordStab) {
      for (const n of nonOctaveNotes) inner.push(n);
      continue;
    }

    // Case 3: Wide Broken-Chord Left-Hand Arpeggio Realization (e.g. C3 -> G3 -> C4 -> D3 in Matasaburo / Dawn / Hitchcock)!
    // Measure local 2s LH span so classic narrow triad Alberti stays pure bass, while wide >= 10-semitone broken-chord
    // piano sweeps anchor the low root on Buzzer 2 and bloom the 5th/9th/10th chord tones onto Buzzers 3 & 4!
    let localMin = lowest.midi;
    let localMax = lowest.midi;
    for (let k = Math.max(0, lower.indexOf(sl) - 6); k < Math.min(lower.length, lower.indexOf(sl) + 7); k++) {
      if (Math.abs(lower[k].time - sl.time) <= 1.6) {
        for (const ln of lower[k].notes) {
          if (ln.midi < localMin) localMin = ln.midi;
          if (ln.midi > localMax) localMax = ln.midi;
        }
      }
    }
    const isBrokenChordUpperBloom =
      localMax - localMin >= 10 &&
      nonOctaveNotes.length === 1 &&
      sinceRoot <= 1.25 &&
      recentLowRootMidi <= 53 &&
      mw < 0.78 &&
      jumpFromRoot >= 7 &&
      lowest.midi >= 43 &&
      (((lowest.midi - recentLowRootMidi) % 12) + 12) % 12 !== 0;

    if (isBrokenChordUpperBloom) {
      const bar = grid.bars[grid.barIndexAt(sl.time)];
      const halfBarSec = Math.max(0.4, (bar.beats >= 4 ? 2 : bar.beats) * bar.beatSec);
      const relHalf = Math.floor(Math.max(0, sl.time - bar.start) / halfBarSec);
      const pedalEnd = Math.min(bar.end, bar.start + (relHalf + 1) * halfBarSec) - 0.012;
      if (activeBass && activeBass.midi === recentLowRootMidi) {
        activeBass.end = Math.max(activeBass.end, Math.min(pedalEnd, lowest.end));
      }
      inner.push({
        ...lowest,
        end: Math.max(lowest.end, Math.min(pedalEnd, lowest.start + 0.65)),
      });
      continue;
    }

    // Otherwise, `lowest` IS a genuine bass note!
    rawBass.push(lowest);
    activeBass = lowest;
    if (lowest.midi <= lhP10 + 9 || mw >= 0.55) {
      recentLowRootMidi = lowest.midi;
      recentLowRootTime = sl.time;
    }

    // Remaining notes in this LH slice: suppress exact +12 bass octave double, send 5ths/3rds/7ths to inner!
    for (let k = 1; k < notes.length; k++) {
      if (notes[k] === octaveShadow) continue;
      inner.push(notes[k]);
    }
  }

  return { bass: trimMonophonic(rawBass), inner };
}

/**
 * Full Two-Stage Separation for a single polyphonic piano/guitar/synth track.
 */
export function separatePolyphonicTrack(notes: Note[], grid: BeatGrid): SeparatedVoices {
  if (notes.length === 0) return { melody: [], bass: [], counter: [], inner: [] };
  const slices = buildVerticalSlices(notes);
  const { upper, lower } = splitHandsViterbi(slices);
  const up = extractUpperVoices(upper);
  const lo = extractLowerVoices(lower, grid);
  const inner = [...lo.inner, ...up.inner].sort((a, b) => a.start - b.start || a.midi - b.midi);
  return {
    melody: up.melody,
    bass: lo.bass,
    counter: [],
    inner,
  };
}

/**
 * Extracts ONLY the principal melodic top-line from a multi-track lead/relay track (without splitting off a bass),
 * while consolidating octave doublings and rejecting isolated high bell pings.
 */
export function extractTrackLeadLine(notes: Note[]): { lead: Note[]; leftoverInner: Note[] } {
  if (notes.length === 0) return { lead: [], leftoverInner: [] };
  const slices = buildVerticalSlices(notes);
  const res = extractUpperVoices(slices);
  return { lead: res.melody, leftoverInner: res.inner };
}
