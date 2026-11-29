// Chord analysis: which chord is sounding at each moment, from the notes of the whole song.
//
// The song is cut into windows of about a beat (from the MIDI file's own tempo and time signature). For every window the length-weighted
// strength of each of the 12 note names is matched against chord templates (major, minor, sevenths, ...), with the lowest note counting
// extra (the bass note says most about the chord). A Viterbi search over the windows keeps a chord from flickering: changing chord costs.
// The result is a list of chord spans. Everything that builds accompaniment (bass thinning, arpeggios, voicing) reads this list.

import type { Item } from './types';

export type ChordRole = 'root' | 'third' | 'fifth' | 'seventh';

export interface ChordSpan {
  start: number; // ms
  end: number; // ms
  root: number; // 0-11, C = 0
  quality: string;
  name: string;
  tones: { pc: number; role: ChordRole }[]; // chord tones, in the order an arpeggio should prefer them
  strength: number; // 0..1, how well the notes fit the chord
}

interface Template {
  q: string;
  iv: number[];
  penalty: number;
}

const TEMPLATES: Template[] = [
  { q: '', iv: [0, 4, 7], penalty: 0 },
  { q: 'm', iv: [0, 3, 7], penalty: 0 },
  { q: 'dim', iv: [0, 3, 6], penalty: 0.06 },
  { q: 'aug', iv: [0, 4, 8], penalty: 0.1 },
  { q: 'sus4', iv: [0, 5, 7], penalty: 0.14 },
  { q: 'sus2', iv: [0, 2, 7], penalty: 0.14 },
  { q: '7', iv: [0, 4, 7, 10], penalty: 0.09 },
  { q: 'maj7', iv: [0, 4, 7, 11], penalty: 0.09 },
  { q: 'm7', iv: [0, 3, 7, 10], penalty: 0.09 },
  { q: 'm7b5', iv: [0, 3, 6, 10], penalty: 0.09 },
  { q: 'dim7', iv: [0, 3, 6, 9], penalty: 0.1 },
  { q: '6', iv: [0, 4, 7, 9], penalty: 0.12 },
  { q: 'm6', iv: [0, 3, 7, 9], penalty: 0.13 },
  { q: '5', iv: [0, 7], penalty: 0.12 }, // two notes only: a power chord
];

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function roleOf(interval: number): ChordRole {
  if (interval === 0) return 'root';
  if (interval <= 5) return 'third'; // minor/major third, and the suspended 2nd/4th that stands in for it
  if (interval <= 8) return 'fifth';
  return 'seventh'; // 6th and 7ths
}

// Order an arpeggio prefers the chord tones: the third and the seventh say what kind of chord it is, the fifth says least.
const PRIORITY: Record<ChordRole, number> = { third: 0, seventh: 1, root: 2, fifth: 3 };

function tonesOf(root: number, t: Template): ChordSpan['tones'] {
  return t.iv
    .map((i) => ({ pc: (root + i) % 12, role: roleOf(i) }))
    .sort((a, b) => PRIORITY[a.role] - PRIORITY[b.role]);
}

interface Cand {
  root: number;
  t: number; // template index, -1 = no chord
  score: number;
}

const ROLE_WEIGHT: Record<string, number> = { bass: 1.6, melody: 0.5, counter: 1.0, inner: 1.0, arp: 1.0, drum: 0 };

// notes: all pitched notes of the song (origMidi is used, so octave placement does not matter). beatsMs: start of every beat.
export function analyzeChords(notes: Item[], beatsMs: number[], fallbackBeatMs = 500): ChordSpan[] {
  if (!notes.length) return [];
  const end = Math.max(...notes.map((n) => n.end));
  let beats = beatsMs.filter((b) => b >= 0).sort((a, b) => a - b);
  if (beats.length < 2) {
    beats = [];
    for (let t = 0; t <= end + fallbackBeatMs; t += fallbackBeatMs) beats.push(t);
  }
  // windows of at least 900 ms (about two beats): an arpeggiated hand needs that long to play all the notes of a chord, and chords seldom change faster
  const MIN_WINDOW = 900;
  const bounds: number[] = [beats[0]];
  for (const b of beats.slice(1)) if (b - bounds[bounds.length - 1] >= MIN_WINDOW) bounds.push(b);
  if (bounds[bounds.length - 1] < end) bounds.push(bounds[bounds.length - 1] + Math.max(MIN_WINDOW, fallbackBeatMs));

  const sorted = [...notes].sort((a, b) => a.start - b.start);
  const W = bounds.length - 1;
  const layers: Cand[][] = [];
  const windowsInfo: { lo: number; hi: number; total: number }[] = [];
  let ni = 0;
  const active: Item[] = [];
  for (let w = 0; w < W; w++) {
    const lo = bounds[w];
    const hi = bounds[w + 1];
    while (ni < sorted.length && sorted[ni].start < hi) active.push(sorted[ni++]);
    for (let i = active.length - 1; i >= 0; i--) if (active[i].end <= lo) active.splice(i, 1);
    const pcw = new Array<number>(12).fill(0);
    let total = 0;
    let lowest: Item | null = null;
    let lowestOverlap = 0;
    for (const n of active) {
      const ov = Math.min(hi, n.end) - Math.max(lo, n.start);
      if (ov <= 0) continue;
      const wgt = ov * (0.5 + n.vel / 254) * (ROLE_WEIGHT[n.role] ?? 1);
      pcw[n.origMidi % 12] += wgt;
      total += wgt;
      if (ov >= 60 && (!lowest || n.origMidi < lowest.origMidi)) {
        lowest = n;
        lowestOverlap = ov;
      }
    }
    windowsInfo.push({ lo, hi, total });
    const cands: Cand[] = [{ root: 0, t: -1, score: -0.05 }];
    if (total > 0) {
      const bassPc = lowest ? lowest.origMidi % 12 : -1;
      void lowestOverlap;
      const found: Cand[] = [];
      for (let r = 0; r < 12; r++) {
        TEMPLATES.forEach((t, ti) => {
          let inC = 0;
          for (const i of t.iv) inC += pcw[(r + i) % 12];
          const out = total - inC;
          let s = (inC - 0.7 * out) / total - t.penalty;
          s += (0.3 * pcw[r]) / total;
          if (bassPc === r) s += 0.25;
          else if (bassPc >= 0 && t.iv.some((i) => (r + i) % 12 === bassPc)) s += 0.08;
          found.push({ root: r, t: ti, score: s });
        });
      }
      found.sort((a, b) => b.score - a.score);
      cands.push(...found.slice(0, 6));
    }
    layers.push(cands);
  }

  // Viterbi: a chord that continues costs nothing, a new chord costs CHANGE
  const CHANGE = 0.4;
  const dp: { s: number; back: number }[][] = [];
  for (let w = 0; w < W; w++) {
    const cur = layers[w].map((c, i) => {
      if (w === 0) return { s: c.score, back: -1 };
      let best = -Infinity;
      let bi = 0;
      layers[w - 1].forEach((p, pi) => {
        const same = p.t === c.t && (p.t < 0 || p.root === c.root);
        const s = dp[w - 1][pi].s + c.score - (same ? 0 : CHANGE);
        if (s > best) {
          best = s;
          bi = pi;
        }
      });
      void i;
      return { s: best, back: bi };
    });
    dp.push(cur);
  }
  if (!dp.length) return [];
  let bi = 0;
  const lastRow = dp[dp.length - 1];
  for (let i = 1; i < lastRow.length; i++) if (lastRow[i].s > lastRow[bi].s) bi = i;
  const picked: Cand[] = new Array(W);
  for (let w = W - 1; w >= 0; w--) {
    picked[w] = layers[w][bi];
    bi = dp[w][bi].back;
  }

  // merge equal chords of neighbouring windows into spans
  const spans: ChordSpan[] = [];
  for (let w = 0; w < W; w++) {
    const c = picked[w];
    if (c.t < 0) continue;
    const t = TEMPLATES[c.t];
    const last = spans[spans.length - 1];
    if (last && last.end === windowsInfo[w].lo && last.root === c.root && last.quality === t.q) {
      last.end = windowsInfo[w].hi;
      last.strength = Math.max(last.strength, Math.min(1, Math.max(0, c.score)));
    } else {
      spans.push({
        start: windowsInfo[w].lo,
        end: windowsInfo[w].hi,
        root: c.root,
        quality: t.q,
        name: NAMES[c.root] + t.q,
        tones: tonesOf(c.root, t),
        strength: Math.min(1, Math.max(0, c.score)),
      });
    }
  }
  return spans;
}

// binary search: the chord span sounding at time t (ms), or null
export function chordAt(spans: ChordSpan[], t: number): ChordSpan | null {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].end <= t) lo = mid + 1;
    else if (spans[mid].start > t) hi = mid - 1;
    else return spans[mid];
  }
  return null;
}
