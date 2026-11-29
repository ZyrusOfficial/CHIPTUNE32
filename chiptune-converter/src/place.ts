// Octave placement and note importance.
//
// Whole lines are moved by whole octaves (never note by note) so the shape of a tune survives:
// listening studies find that tunes with notes scattered over random octaves are hard to recognise,
// while moving a whole melody by octaves keeps it recognisable. Only notes that still fall outside the
// range are moved on their own, to the octave closest to the note before them.

import type { Item, Options } from './types';

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

function resp(opt: Options, midi: number): number {
  const r = opt.response?.[String(Math.round(midi))];
  return r === undefined ? 1 : clamp(r, 0, 1);
}

function dist(p: number, range: [number, number]): number {
  return p < range[0] ? range[0] - p : p > range[1] ? p - range[1] : 0;
}

// The range is a preference: a note may sit a little outside it (a fourth below, an octave above) before it is moved on its own,
// because moving a single note by an octave puts a jump into the tune that was not there.
const TOL_LOW = 5;
const TOL_HIGH = 12;
const wide = (range: [number, number]): [number, number] => [range[0] - TOL_LOW, range[1] + TOL_HIGH];

function costOf(items: Item[], s: number, range: [number, number], opt: Options): number {
  let cost = 0;
  const w = wide(range);
  for (const it of items) {
    const p = it.origMidi + s;
    cost += dist(p, w) + 0.15 * dist(p, range);
    if (p >= opt.playable[0] && p <= opt.playable[1]) cost += 3 * (1 - resp(opt, p));
    else cost += 20;
  }
  return cost;
}

function bestShift(items: Item[], range: [number, number], opt: Options, prefer: number | null): number {
  const N = items.length;
  let bestS = 0;
  let bestCost = Infinity;
  for (let s = -48; s <= 48; s += 12) {
    const cost = costOf(items, s, range, opt) + 0.02 * N * (Math.abs(prefer === null ? s : s - prefer) / 12);
    if (cost < bestCost) {
      bestCost = cost;
      bestS = s;
    }
  }
  return bestS;
}

// Move a line into the range by whole octaves. The whole line gets one shift; a phrase (notes between rests of half a second or more)
// that does not fit with that shift gets its own, so the shape inside every phrase is kept and only the pause between phrases changes octave.
// Notes that still do not fit move on their own to the octave nearest the note before them.
export interface Placement {
  global: number; // the whole-octave shift most of the line got
  phrasesShifted: number; // phrases that needed a different shift
  folded: number; // single notes that still had to move by an octave on their own
}

export function placeLine(items: Item[], range: [number, number], opt: Options): Placement {
  const result: Placement = { global: 0, phrasesShifted: 0, folded: 0 };
  if (!items.length) return result;
  items.sort((a, b) => a.start - b.start);
  const globalS = bestShift(items, range, opt, null);
  result.global = globalS;
  const phrases: Item[][] = [];
  let cur: Item[] = [];
  for (const it of items) {
    const last = cur[cur.length - 1];
    if (last && it.start - last.end >= 500) {
      phrases.push(cur);
      cur = [];
    }
    cur.push(it);
  }
  phrases.push(cur);
  let prev: number | null = null;
  const lo = Math.max(wide(range)[0], opt.playable[0]);
  const hi = Math.min(wide(range)[1], opt.playable[1]);
  const mid = (range[0] + range[1]) / 2;
  for (const ph of phrases) {
    const s = costOf(ph, globalS, range, opt) === 0 ? globalS : bestShift(ph, range, opt, globalS);
    if (s !== globalS) result.phrasesShifted++;
    for (const it of ph) {
      let p = it.origMidi + s;
      if (p < lo || p > hi) {
        // move this one note by whole octaves to the octave nearest the previous note
        const target = prev ?? mid;
        let best = p;
        let bd = Infinity;
        for (let k = -8; k <= 8; k++) {
          const c = p + 12 * k;
          if (c < lo || c > hi) continue;
          const d = Math.abs(c - target);
          if (d < bd) {
            bd = d;
            best = c;
          }
        }
        p = bd === Infinity ? clamp(p, opt.playable[0], opt.playable[1]) : best;
        result.folded++;
      }
      it.midi = clamp(p, opt.playable[0], opt.playable[1]);
      prev = it.midi;
    }
  }
  return result;
}

const BASE: Record<string, number> = { melody: 100, bass: 45, counter: 14, inner: 6 };

// Importance of every note. Melody and bass get weights so large that they are only ever dropped
// when more than the available buzzers would have to sound the melody/bass at once (which cannot happen:
// both are single-note lines). Inner notes go first, which fits the finding that listeners follow
// the highest voice best and keep time by the lowest.
export function assignWeights(all: Item[], trackScore: (track: number) => number, opt: Options): void {
  const metric = opt.metric ?? (() => 0.5);
  for (const it of all) {
    if (it.role === 'drum') continue;
    const dur = (it.end - it.start) / 1000;
    const durF = 0.6 + 0.6 * Math.min(dur, 0.8) / 0.8;
    const velF = 0.7 + 0.3 * (it.vel / 127);
    const metF = 0.85 + 0.3 * metric(it.start / 1000);
    const respF = 0.5 + 0.5 * resp(opt, it.midi);
    let trackF = 1;
    if (it.role === 'counter' || it.role === 'inner') trackF = 0.7 + 0.3 * clamp((trackScore(it.track) + 2) / 8, 0, 1);
    it.weight = BASE[it.role] * durF * velF * metF * respF * trackF;
  }
  // phrase smoothing: notes of one line that follow each other closely share part of their phrase's average,
  // so a phrase tends to be kept or dropped as a whole.
  const byLine = new Map<string, Item[]>();
  for (const it of all) {
    if (it.line < 0 || it.role === 'inner' || it.role === 'drum') continue;
    const k = `${it.role}:${it.line}`;
    const a = byLine.get(k);
    if (a) a.push(it);
    else byLine.set(k, [it]);
  }
  for (const line of byLine.values()) {
    line.sort((a, b) => a.start - b.start);
    let phrase: Item[] = [];
    const flush = () => {
      if (!phrase.length) return;
      const mean = phrase.reduce((s, x) => s + x.weight, 0) / phrase.length;
      for (const x of phrase) x.weight = 0.65 * x.weight + 0.35 * mean;
      phrase = [];
    };
    for (const it of line) {
      const last = phrase[phrase.length - 1];
      if (last && it.start - last.end > 500) flush();
      phrase.push(it);
    }
    flush();
  }
}
