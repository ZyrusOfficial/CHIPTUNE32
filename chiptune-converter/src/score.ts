// Score-level timing grid and performance normalization:
//   1. Exact BeatGrid from MIDI beatTimes & metric accents (with automatic beat inference fallback).
//   2. Rolled-chord (arpeggiated chord onset) grouping so pianistic/guitar chord rolls (20-70 ms inter-onset,
//      common sustain/release) are evaluated as unified vertical chords during voice separation instead of
//      chopping 3.6s bass roots to 52ms or leaking low chord tones into the melody.
//   3. Expressive grace-note tagging so short stepwise melodic pickups stay attached to the melody stream.

import { InNote, InPedal, InTrack, Note, Options } from './types';

export interface BarInfo {
  bar: number;
  start: number;
  end: number;
  beats: number;
  beatSec: number;
}

export interface BeatGrid {
  duration: number;
  bars: BarInfo[];
  beatTimes: number[];
  beatSecAt(sec: number): number;
  barIndexAt(sec: number): number;
  metricWeight(sec: number): number;
  quantizeSubdivMs(nominalMs: number, sec: number): number;
}

export function buildBeatGridFromTracks(tracks: InTrack[], opts: Options): BeatGrid {
  let maxEnd = 0;
  for (const t of tracks) {
    for (const n of t.notes) {
      const e = n.time + n.duration;
      if (e > maxEnd) maxEnd = e;
    }
  }
  const duration = Math.max(maxEnd, 0.5);

  // Use exact MIDI beat times if provided by CLI; otherwise synthesize a 120-BPM (0.5s) beat grid.
  let beatTimes: number[] = [];
  if (opts.beatTimes && opts.beatTimes.length >= 2) {
    beatTimes = opts.beatTimes.filter((b) => b <= duration + 2.0);
  }
  if (beatTimes.length < 2) {
    for (let t = 0; t <= duration + 2.0; t += 0.5) beatTimes.push(t);
  }

  // Group beats into bars using opts.metric downbeat peaks (metric(t) >= 0.95) or default 4 beats/bar.
  const bars: BarInfo[] = [];
  let barBeats: number[] = [beatTimes[0]];
  const defaultBpb = opts.beatsPerBar || 4;

  for (let i = 1; i < beatTimes.length; i++) {
    const bt = beatTimes[i];
    const isDownbeat = opts.metric ? opts.metric(bt) >= 0.95 && barBeats.length >= 2 : barBeats.length >= defaultBpb;
    if (isDownbeat || barBeats.length >= 8) {
      const bStart = barBeats[0];
      const bEnd = bt;
      const cnt = Math.max(1, barBeats.length);
      bars.push({
        bar: bars.length,
        start: bStart,
        end: bEnd,
        beats: cnt,
        beatSec: Math.max(0.15, Math.min(1.5, (bEnd - bStart) / cnt)),
      });
      barBeats = [bt];
      if (bStart >= duration) break;
    } else {
      barBeats.push(bt);
    }
  }
  if (barBeats.length > 0 && (bars.length === 0 || barBeats[0] < duration)) {
    const lastBeatSec = bars.length > 0 ? bars[bars.length - 1].beatSec : 0.5;
    const cnt = Math.max(1, barBeats.length);
    const bStart = barBeats[0];
    const bEnd = Math.max(duration, bStart + cnt * lastBeatSec);
    bars.push({ bar: bars.length, start: bStart, end: bEnd, beats: cnt, beatSec: lastBeatSec });
  }
  if (bars.length === 0) {
    bars.push({ bar: 0, start: 0, end: Math.max(2, duration), beats: 4, beatSec: 0.5 });
  }

  const barIndexAt = (sec: number): number => {
    if (sec <= bars[0].start) return 0;
    let lo = 0;
    let hi = bars.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid].start <= sec + 1e-4) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  const beatSecAt = (sec: number): number => bars[barIndexAt(sec)].beatSec;

  const metricWeight = (sec: number): number => {
    if (opts.metric) return opts.metric(sec);
    const b = bars[barIndexAt(sec)];
    const rel = Math.max(0, sec - b.start);
    const beatPos = rel / b.beatSec;
    const nearest = Math.round(beatPos);
    const dist = Math.abs(beatPos - nearest) * b.beatSec;
    if (dist <= 0.035) {
      if (nearest === 0 || nearest >= b.beats) return 1.0;
      if (b.beats >= 4 && nearest * 2 === b.beats) return 0.78;
      return 0.58;
    }
    const eighth = beatPos * 2;
    if (Math.abs(eighth - Math.round(eighth)) * (b.beatSec / 2) <= 0.03) return 0.32;
    return 0.15;
  };

  // Locks arpeggio slice speed to an exact subdivision of the local beat inside [26ms..39ms]
  // (respecting explicit user --arp-step-ms when outside default 33ms!).
  const quantizeSubdivMs = (nominalMs: number, sec: number): number => {
    if (Math.abs(nominalMs - 33) > 4) {
      return Math.max(8, Math.round(nominalMs));
    }
    const beatMs = beatSecAt(sec) * 1000;
    const subdivs = [6, 8, 12, 16, 24];
    let best = 33;
    let bestDiff = Infinity;
    for (const div of subdivs) {
      const cand = Math.round(beatMs / div);
      if (cand < 26 || cand > 39) continue;
      const diff = Math.abs(cand - nominalMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = cand;
      }
    }
    return best;
  };

  return { duration, bars, beatTimes, beatSecAt, barIndexAt, metricWeight, quantizeSubdivMs };
}

/**
 * Computes song-wide reference velocity ceiling (96th percentile across all pitched tracks)
 * so songs mastered at low MIDI velocity ceilings (e.g. vel 12..17 or 2..53 or 9..74) retain
 * both inter-track mix hierarchy AND full intra-song dynamic expression (pp -> ff).
 */
export function computeSongVelocityCeiling(tracks: InTrack[]): number {
  const vels: number[] = [];
  for (const t of tracks) {
    if (t.percussion || t.channel === 9) continue;
    for (const n of t.notes) {
      if (n.duration > 0 && n.velocity > 0) vels.push(n.velocity);
    }
  }
  if (vels.length === 0) return 100;
  vels.sort((a, b) => a - b);
  const p96 = vels[Math.min(vels.length - 1, Math.floor(vels.length * 0.96))];
  return Math.max(18, Math.min(127, p96));
}

/**
 * Normalizes raw notes from a MIDI track:
 *  - Normalizes velocity relative to song dynamic ceiling (`velCeiling`).
 *  - Collapses identical-pitch double triggers / attack+pedal duplicates within 18 ms.
 *  - Applies MIDI CC64 sustain-pedal extension cleanly without blurring stepwise melody lines.
 *  - Drops micro-glitches < minNoteMs unless the entire track is short notes (tiny_notes fixture!).
 *  - Identifies rolled chords (arpeggiated chord onsets sharing common sustain) and tags them with `rollId`.
 *  - Identifies short stepwise ornamental grace notes (`grace = true`).
 */
export function normalizeTrackNotes(
  raw: InNote[],
  trackIdx: number,
  minNoteMs = 25,
  velCeiling = 110,
  pedals?: InPedal[],
): Note[] {
  if (raw.length === 0) return [];
  const ceil = Math.max(18, velCeiling);
  const sorted: Note[] = raw
    .filter((n) => n.duration > 0 && n.midi >= 0 && n.midi <= 127)
    .map((n) => ({
      start: n.time,
      end: n.time + n.duration,
      midi: n.midi,
      vel: Math.max(0.06, Math.min(1, n.velocity / ceil)),
      sourceTrack: trackIdx,
    }))
    .sort((a, b) => a.start - b.start || a.midi - b.midi || b.end - a.end);
  if (sorted.length === 0) return [];

  // 1. Collapse identical-pitch double triggers / pedal-attack duplicates within 18 ms on the same track.
  const deduped: Note[] = [];
  for (const n of sorted) {
    let merged = false;
    for (let k = deduped.length - 1; k >= 0 && n.start - deduped[k].start <= 0.018; k--) {
      if (deduped[k].midi === n.midi) {
        deduped[k].end = Math.max(deduped[k].end, n.end);
        deduped[k].vel = Math.max(deduped[k].vel, n.vel);
        merged = true;
        break;
      }
    }
    if (!merged) deduped.push(n);
  }

  // 1b. Apply MIDI CC64 sustain-pedal extension (capped & anti-blur for stepwise lines).
  if (pedals && pedals.length > 0) {
    let pIdx = 0;
    for (let i = 0; i < deduped.length; i++) {
      const n = deduped[i];
      while (pIdx < pedals.length && pedals[pIdx].end <= n.end) pIdx++;
      if (pIdx >= pedals.length) break;
      const ped = pedals[pIdx];
      // Note was active while damper pedal was depressed
      if (ped.start <= n.end + 0.015 && ped.end > n.end) {
        let limit = Math.min(ped.end, n.start + 1.8);
        for (let j = i + 1; j < deduped.length && deduped[j].start < limit; j++) {
          const m = deduped[j];
          // Stop sustain if same pitch re-strikes OR if a stepwise melodic neighbor (1..2 st) enters right above/below
          if (m.midi === n.midi || (n.midi >= 58 && Math.abs(m.midi - n.midi) <= 2 && m.start > n.start + 0.04)) {
            limit = Math.min(limit, m.start);
            break;
          }
        }
        if (limit > n.end) n.end = limit;
      }
    }
  }

  // 2. Filter sub-minNoteMs glitches ONLY when the track primarily contains normal-length notes.
  const minSec = Math.max(0, minNoteMs) / 1000;
  const normalCount = deduped.filter((n) => n.end - n.start >= minSec).length;
  const clean = normalCount >= deduped.length * 0.35
    ? deduped.filter((n) => n.end - n.start >= Math.min(minSec, 0.018))
    : deduped;

  // 3. Detect rolled chords (arpeggiated chord onsets):
  let nextRollId = 1;
  let i = 0;
  while (i < clean.length) {
    const anchor = clean[i];
    const anchorDur = anchor.end - anchor.start;
    if (anchorDur < 0.22) {
      i++;
      continue;
    }
    const group: Note[] = [anchor];
    let j = i + 1;
    while (j < clean.length && group.length < 8) {
      const cand = clean[j];
      const prev = group[group.length - 1];
      const ioi = cand.start - prev.start;
      const spread = cand.start - anchor.start;
      if (ioi > 0.068 || spread > 0.175) break;
      const candDur = cand.end - cand.start;
      const sharedEnd = Math.min(anchor.end, cand.end);
      const overlap = sharedEnd - cand.start;
      const maxEndDiff = Math.abs(cand.end - anchor.end);
      const sustainsTogether =
        candDur >= 0.20 &&
        overlap >= 0.16 &&
        (maxEndDiff <= 0.18 || overlap >= 0.68 * Math.min(anchorDur, candDur));
      if (sustainsTogether && group.every((g) => Math.abs(g.midi - cand.midi) >= 3)) {
        group.push(cand);
      }
      j++;
    }

    const totalSpread = group[group.length - 1].start - group[0].start;
    const minP = Math.min(...group.map((g) => g.midi));
    const maxP = Math.max(...group.map((g) => g.midi));
    if (group.length >= 2 && totalSpread > 0.020 && maxP - minP >= 5) {
      const rid = nextRollId++;
      const hStart = group[0].start;
      const hEnd = Math.max(...group.map((g) => g.end));
      for (const g of group) {
        g.rollId = rid;
        g.harmonicStart = hStart;
        g.harmonicEnd = hEnd;
      }
      i += group.length;
      continue;
    }
    i++;
  }

  // 4. Tag melodic grace notes: short (18..75 ms) note stepping 1..2 semitones directly into a longer note.
  for (let k = 0; k + 1 < clean.length; k++) {
    const a = clean[k];
    const b = clean[k + 1];
    const durA = a.end - a.start;
    const durB = b.end - b.start;
    if (
      !a.rollId &&
      durA >= 0.018 &&
      durA <= 0.075 &&
      durB >= durA * 2.2 &&
      b.start - a.start >= 0.015 &&
      b.start - a.end <= 0.035 &&
      Math.abs(b.midi - a.midi) >= 1 &&
      Math.abs(b.midi - a.midi) <= 2
    ) {
      a.grace = true;
    }
  }

  return clean;
}
