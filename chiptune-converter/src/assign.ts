// Giving the chosen notes to specific buzzers.
// Any free buzzer would do (an interval set with at most K overlaps can always be coloured greedily by start time),
// so the choice is free to be about sound: the melody stays on one buzzer, the bass stays on one buzzer, and a note
// prefers the buzzer whose last note was closest in pitch.

import type { Item, VNote } from './types';

const ORDER: Record<string, number> = { melody: 0, bass: 1, counter: 2, drum: 3, arp: 4, inner: 5 };

export function assignBuzzers(items: Item[], k: number, toNotes: (it: Item) => VNote[]): { voices: VNote[][]; unplaced: Item[] } {
  const sorted = [...items].sort((a, b) => a.start - b.start || ORDER[a.role] - ORDER[b.role] || b.weight - a.weight);
  const voices: VNote[][] = Array.from({ length: Math.max(4, k) }, () => []);
  const busyUntil = new Array<number>(k).fill(-Infinity);
  const last: (Item | null)[] = new Array(k).fill(null);
  let melodyB = -1;
  let bassB = -1;
  const pieceBuzzer = new Map<number, number>(); // note id -> buzzer that played its earlier piece
  const unplaced: Item[] = [];
  for (const it of sorted) {
    let best = -1;
    let bestCost = Infinity;
    for (let b = 0; b < k; b++) {
      if (busyUntil[b] > it.start) continue;
      let c = 0;
      const l = last[b];
      if (!l) c += 0.5;
      else {
        c += Math.abs(l.midi - it.midi) * 0.06;
        c += l.role === it.role ? -0.8 : 0.6;
      }
      if (pieceBuzzer.get(it.origId) === b && busyUntil[b] <= it.start) c -= 10; // continue a cut note where it was
      if (b === melodyB) c += it.role === "melody" ? -20 : 2.5;
      if (b === bassB) c += it.role === 'bass' ? -6 : 1.0;
      if (it.role === 'drum') {
        c += (b === melodyB ? 4 : 0) + (b === bassB ? 1 : 0);
        c -= Math.min(2, (it.start - (busyUntil[b] === -Infinity ? it.start - 2000 : busyUntil[b])) / 1000);
      }
      if (c < bestCost) {
        bestCost = c;
        best = b;
      }
    }
    if (best < 0) {
      unplaced.push(it);
      continue;
    }
    busyUntil[best] = it.end;
    last[best] = it;
    pieceBuzzer.set(it.origId, best);
    if (it.role === 'melody') melodyB = best;
    if (it.role === 'bass') bassB = best;
    voices[best].push(...toNotes(it));
  }
  for (const v of voices) v.sort((a, b) => a.start - b.start);
  return { voices, unplaced };
}
