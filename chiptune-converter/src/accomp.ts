// Accompaniment built from the chords: a calmer bass, chord tones placed between the bass and the melody, and arpeggios made of the notes
// that say most about the chord.

import type { ChordSpan } from './chords';
import { newId } from './melody';
import type { Item, Options } from './types';

// ---- helpers ---------------------------------------------------------------------------------------------

// the note of a single-note line (sorted by start) that sounds at time t, if any
export function soundingAt(sorted: Item[], t: number): Item | null {
  let lo = 0;
  let hi = sorted.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].start <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  // lines may have been trimmed, so look back a couple of notes in case of overlaps
  for (let i = found; i >= 0 && i >= found - 3; i--) if (sorted[i].end > t && sorted[i].start <= t) return sorted[i];
  return null;
}

// the line's note sounding at t, or the last one that ended within maxAgeMs
export function nearestBefore(sorted: Item[], t: number, maxAgeMs: number): Item | null {
  const s = soundingAt(sorted, t);
  if (s) return s;
  let lo = 0;
  let hi = sorted.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].start <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found >= 0 && t - sorted[found].end <= maxAgeMs) return sorted[found];
  return null;
}

// ---- bass --------------------------------------------------------------------------------------------------

// A very busy bass (a left hand running in sixteenths) fights the melody. Where the bass plays more than busyRate notes a second, only the
// first note of every beat is kept and it is held until the next one: the bass keeps the real notes and the beat, and loses the figuration.
// A calm bass is left exactly as it is.
export function thinBass(bass: Item[], beatsMs: number[], busyRate: number): { bass: Item[]; thinned: number } {
  const s = [...bass].sort((a, b) => a.start - b.start);
  if (s.length < 8) return { bass: s, thinned: 0 };
  const rate = new Array<number>(s.length).fill(0);
  let a = 0;
  let b = 0;
  for (let i = 0; i < s.length; i++) {
    while (s[a].start < s[i].start - 1000) a++;
    while (b < s.length && s[b].start <= s[i].start + 1000) b++;
    rate[i] = (b - a) / 2;
  }
  const beats = beatsMs.length > 1 ? beatsMs : [];
  const beatIndex = (t: number): number => {
    if (!beats.length) return Math.floor(t / 500);
    let lo = 0;
    let hi = beats.length - 1;
    let f = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (beats[mid] <= t + 40) {
        f = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return f;
  };
  const out: Item[] = [];
  let thinned = 0;
  let lastKeptBeat = -1;
  let lastKept: Item | null = null;
  for (let i = 0; i < s.length; i++) {
    if (rate[i] <= busyRate) {
      out.push(s[i]);
      lastKept = null;
      lastKeptBeat = -1;
      continue;
    }
    const bi = beatIndex(s[i].start);
    if (lastKept && bi === lastKeptBeat) {
      thinned++;
      continue;
    }
    // a new beat: the previous kept busy note is held until here
    if (lastKept) lastKept.end = Math.min(Math.max(lastKept.end, s[i].start), lastKept.start + 2000);
    lastKept = s[i];
    lastKeptBeat = bi;
    out.push(s[i]);
  }
  // the last kept note of a run keeps at least its own length; give every kept busy note a sensible length
  return { bass: out, thinned };
}

// ---- voicing -----------------------------------------------------------------------------------------------

// Window a chord tone may sit in at time t: above the bass (at least a minor third) and below the melody (at least a minor third).
export function voiceWindow(t: number, bass: Item[], melody: Item[], opt: Options): [number, number] {
  const b = soundingAt(bass, t) ?? nearestBefore(bass, t, 400);
  const m = nearestBefore(melody, t, 250);
  const lo = Math.max(b ? b.midi + 3 : opt.otherRange[0], opt.otherRange[0] - 4);
  let hi = m ? m.midi - 3 : lo + 19;
  if (hi - lo < 5) hi = lo + 5; // hardly any room under the melody: stay just above the bass, never far above the melody
  return [lo, Math.min(hi, opt.playable[1])];
}

// Move chord notes (already placed by track) by whole octaves into the window between bass and melody.
export function voiceInner(inner: Item[], bass: Item[], melody: Item[], opt: Options): void {
  for (const n of inner) {
    const [lo, hi] = voiceWindow(n.start, bass, melody, opt);
    if (n.midi >= lo && n.midi <= hi) continue;
    let best = n.midi;
    let bd = Infinity;
    for (let k = -8; k <= 8; k++) {
      const c = n.midi + 12 * k;
      if (c < opt.playable[0] || c > opt.playable[1]) continue;
      const d = c < lo ? lo - c : c > hi ? c - hi : 0;
      const score = d * 100 + Math.abs(c - n.midi);
      if (score < bd) {
        bd = score;
        best = c;
      }
    }
    n.midi = best;
  }
}

// ---- arpeggio notes from a chord ------------------------------------------------------------------------------

// Chord tones for an arpeggio at time t: the third, then the seventh, then the root, then the fifth (the fifth says least), placed just above
// the bass and under the melody, in ascending order.
export function chordMembers(span: ChordSpan, t: number, vel: number, track: number, bass: Item[], melody: Item[], opt: Options): Item[] {
  const [lo, hi] = voiceWindow(t, bass, melody, opt);
  const tones = span.tones.slice(0, Math.max(2, opt.arpMaxNotes));
  const out: Item[] = [];
  for (const tone of tones) {
    let p = lo + ((((tone.pc - lo) % 12) + 12) % 12);
    if (p > hi && p - 12 >= lo) p -= 12;
    p = Math.max(opt.playable[0], Math.min(opt.playable[1], p));
    const id = newId();
    out.push({ id, origId: id, start: t, end: t + 1, midi: p, origMidi: p, vel, role: 'inner', weight: 6, track, line: -1 });
  }
  return out.sort((x, y) => x.midi - y.midi);
}
