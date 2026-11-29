// Groove-Preserving Bass Arrangement:
//   - Distinguishes deliberate staccato 8th-note rock/polka grooves (e.g. 170 BPM 88ms polka bounce,
//     <= 2 pitch classes, gate <= 0.68) from busy legato 16th-note / Alberti figurations.
//   - Preserves original articulation gate ratio when thinning busy figurations to the beat grid.

import { ChordSpan, chordAt } from './chords';
import { BeatGrid } from './score';
import { Note, Options } from './types';

export function arrangeBass(
  notes: Note[],
  chords: ChordSpan[],
  grid: BeatGrid,
  opts: Options,
): { notes: Note[]; thinned: number; bloomedInner: Note[] } {
  if (!opts.chords || notes.length <= 2) return { notes, thinned: 0, bloomedInner: [] };
  const s = [...notes].sort((a, b) => a.start - b.start);

  const out: Note[] = [];
  const bloomedInner: Note[] = [];
  let thinned = 0;
  let wStart = 0;

  while (wStart < s.length) {
    const tWin0 = s[wStart].start;
    let wEnd = wStart;
    while (wEnd < s.length && s[wEnd].start < tWin0 + 2.0) wEnd++;
    const slice = s.slice(wStart, wEnd);
    const span = Math.max(0.4, (wEnd < s.length ? s[wEnd].start : slice[slice.length - 1].end) - tWin0);
    const rate = slice.length / span;
    const uniqPcs = new Set(slice.map((n) => ((n.midi % 12) + 12) % 12)).size;

    let ioiSum = 0;
    let durSum = 0;
    for (let k = 0; k + 1 < slice.length; k++) {
      ioiSum += Math.max(0.04, slice[k + 1].start - slice[k].start);
      durSum += slice[k].end - slice[k].start;
    }
    const avgGate = ioiSum > 0 ? Math.min(0.95, Math.max(0.32, durSum / ioiSum)) : 0.85;

    // Thin when truly 16th-note busy (> max(bassBusy + 1.9, 5.9)) OR when > bassBusy AND legato/multi-chord-tone sweep!
    // Protects crisp staccato 2-note 8th-note polka/rock bounces (gate <= 0.68, uniqPcs <= 2, rate <= 5.9)!
    const busyThresh = opts.bassBusy;
    const isBusyFiguration =
      slice.length >= 6 &&
      (rate > Math.max(busyThresh + 1.9, 5.9) ||
        (rate > busyThresh && (uniqPcs >= 3 || avgGate > 0.72)));

    if (!isBusyFiguration) {
      for (const n of slice) out.push({ ...n });
      wStart = wEnd;
      continue;
    }

    const beatSec = grid.beatSecAt(tWin0);
    let idx = 0;
    while (idx < slice.length) {
      const bIdx = Math.floor((slice[idx].start - tWin0 + 0.02) / beatSec);
      const bStart = tWin0 + bIdx * beatSec;
      const bEnd = bStart + beatSec;
      const group: Note[] = [slice[idx]];
      let j = idx + 1;
      while (j < slice.length && slice[j].start < bEnd - 0.025) {
        group.push(slice[j]);
        j++;
      }

      const ch = chordAt(chords, group[0].start);
      let pick = group[0];
      let bestScore = -1e9;
      for (let gi = 0; gi < group.length; gi++) {
        const g = group[gi];
        const pc = ((g.midi % 12) + 12) % 12;
        const onBeat = gi === 0 ? 1.2 : Math.max(0, 0.5 - (g.start - bStart) * 2);
        const rootBonus = ch && pc === ch.root ? 1.8 : ch && pc === (ch.root + 7) % 12 ? 0.5 : 0;
        const lowBonus = (60 - g.midi) * 0.06;
        const sc = onBeat + rootBonus + lowBonus + g.vel * 0.3;
        if (sc > bestScore) {
          bestScore = sc;
          pick = g;
        }
      }

      const nextBeatStart = j < slice.length ? slice[j].start : Math.max(pick.end, bEnd);
      const targetDur = Math.max(pick.end - pick.start, (nextBeatStart - group[0].start) * avgGate);
      const noteEnd = Math.min(nextBeatStart - 0.010, group[0].start + targetDur);
      out.push({
        ...pick,
        start: group[0].start,
        end: noteEnd,
      });

      // Harvest distinct non-root chord tones from thinned broken-bass figures so Buzzers 3 & 4 can voice them!
      const pickPc = ((pick.midi % 12) + 12) % 12;
      const seenHarmPcs = new Set<number>([pickPc]);
      for (const g of group) {
        if (g === pick) continue;
        const gPc = ((g.midi % 12) + 12) % 12;
        if (seenHarmPcs.has(gPc)) continue;
        seenHarmPcs.add(gPc);
        let hMidi = g.midi;
        while (hMidi < 52) hMidi += 12;
        if (hMidi <= 76 && noteEnd - group[0].start >= 0.08) {
          bloomedInner.push({
            start: group[0].start,
            end: noteEnd,
            midi: hMidi,
            vel: g.vel * 0.85,
            sourceTrack: g.sourceTrack,
          });
        }
        if (seenHarmPcs.size >= 3) break;
      }

      thinned += group.length - 1;
      idx = j;
    }

    wStart = wEnd;
  }

  return { notes: out, thinned, bloomedInner };
}
