// 4-Part SATB Guide-Tone Voice Leading, Anti-Clash Consonance Filter, & Tempo-Synced Chiptune Arpeggiator.

import { ChordSpan, chordAt, chordPitchClasses, orderedHarmonyPitchClasses } from './chords';
import { placeLine } from './place';
import { BeatGrid } from './score';
import { Note, Options } from './types';
import { buildVerticalSlices, trimMonophonic } from './voices';

export interface VoicedHarmony {
  counter: Note[];
  counterShift: number;
  directInner: Note[];
  arpNotes: Note[];
  arpGroups: number;
  doublesDropped: number;
}

function findOverlapping(line: Note[], t0: number, t1: number): Note[] {
  let lo = 0;
  let hi = line.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (line[mid].end <= t0 + 0.005) lo = mid + 1;
    else hi = mid;
  }
  const out: Note[] = [];
  for (let i = lo; i < line.length && line[i].start < t1 - 0.005; i++) {
    out.push(line[i]);
  }
  return out;
}

function isHarshSquareClash(candMidi: number, refMidi: number): boolean {
  const diff = Math.abs(candMidi - refMidi);
  return diff === 0 || diff === 1 || diff === 13;
}

function candidatesForPcInWindow(
  pc: number,
  wLo: number,
  wHi: number,
  melOverlaps: Note[],
  bassOverlaps: Note[],
  dur: number,
): number[] {
  const out: number[] = [];
  const pNorm = ((pc % 12) + 12) % 12;
  let m = wLo + (((pNorm - (wLo % 12)) + 12) % 12);
  while (m <= wHi) {
    const clashesMel = melOverlaps.some(
      (mn) => isHarshSquareClash(m, mn.midi) && Math.min(mn.end, mn.start + dur) - mn.start > 0.035,
    );
    const clashesBass = bassOverlaps.some((bn) => isHarshSquareClash(m, bn.midi));
    if (!clashesMel && !clashesBass) out.push(m);
    m += 12;
  }
  return out;
}

function voiceCounterStream(
  rawCounter: Note[],
  melody: Note[],
  bass: Note[],
  opts: Options,
): { notes: Note[]; shift: number; dropped: number } {
  if (rawCounter.length === 0) return { notes: [], shift: 0, dropped: 0 };
  const [pLo, pHi] = opts.playable;
  const target: [number, number] = [Math.max(pLo + 5, opts.otherRange[0]), Math.min(82, opts.otherRange[1])];
  const placed = placeLine(rawCounter, target, false, opts.response, opts.playable);

  const cleaned: Note[] = [];
  let dropped = 0;
  for (const cn of placed.notes) {
    const dur = cn.end - cn.start;
    const melOv = findOverlapping(melody, cn.start, cn.end);
    const bassOv = findOverlapping(bass, cn.start, cn.end);

    let pcDupDur = 0;
    for (const mn of melOv) {
      if ((((mn.midi - cn.midi) % 12) + 12) % 12 === 0) {
        pcDupDur += Math.min(cn.end, mn.end) - Math.max(cn.start, mn.start);
      }
    }
    if (pcDupDur >= 0.55 * dur) {
      dropped++;
      continue;
    }

    let midi = cn.midi;
    const highestBass = bassOv.length > 0 ? Math.max(...bassOv.map((b) => b.midi)) : -1;
    while (highestBass >= 0 && midi <= highestBass + 2 && midi + 12 <= 84) midi += 12;

    const lowestMel = melOv.length > 0 ? Math.min(...melOv.map((m) => m.midi)) : 127;
    if (midi >= lowestMel && midi - 12 >= Math.max(48, highestBass + 4)) {
      midi -= 12;
    }

    const hasClash =
      melOv.some((mn) => isHarshSquareClash(midi, mn.midi) && Math.min(cn.end, mn.end) - Math.max(cn.start, mn.start) > 0.04) ||
      bassOv.some((bn) => isHarshSquareClash(midi, bn.midi) && Math.min(cn.end, bn.end) - Math.max(cn.start, bn.start) > 0.04);

    if (hasClash) {
      if (
        midi - 12 >= Math.max(48, highestBass + 4) &&
        !melOv.some((mn) => isHarshSquareClash(midi - 12, mn.midi)) &&
        !bassOv.some((bn) => isHarshSquareClash(midi - 12, bn.midi))
      ) {
        midi -= 12;
      } else {
        dropped++;
        continue;
      }
    }

    if (midi >= pLo && midi <= pHi) {
      cleaned.push({ ...cn, midi });
    }
  }

  return { notes: trimMonophonic(cleaned), shift: placed.shift, dropped };
}

function buildArpStream(
  start: number,
  end: number,
  pitches: number[],
  vel: number,
  stepSec: number,
  pattern: 'up' | 'updown',
  maxNotes: number,
): Note[] {
  const uniq = [...new Set(pitches)].sort((a, b) => a - b).slice(0, Math.max(2, maxNotes));
  if (uniq.length === 0 || end - start < stepSec * 1.3) return [];
  const cycle =
    pattern === 'updown' && uniq.length >= 3
      ? [...uniq, ...uniq.slice(1, -1).reverse()]
      : uniq;
  const out: Note[] = [];
  let t = start;
  let k = 0;
  while (t + stepSec * 0.65 < end) {
    const tNext = Math.min(end, t + stepSec);
    if (tNext - t >= 0.014) {
      out.push({ start: t, end: tNext, midi: cycle[k % cycle.length], vel });
    }
    t = tNext;
    k++;
  }
  return out;
}

export function voiceHarmony(
  rawInner: Note[],
  rawCounter: Note[],
  melody: Note[],
  bass: Note[],
  chords: ChordSpan[],
  grid: BeatGrid,
  opts: Options,
  bassWasThinned: boolean,
): VoicedHarmony {
  const [pLo, pHi] = opts.playable;
  const innerLo = Math.max(pLo, Math.min(52, opts.otherRange[0]));
  const innerHi = Math.min(pHi, opts.otherRange[1]);

  const voicedCounter = voiceCounterStream(rawCounter, melody, bass, opts);
  const counter = voicedCounter.notes;
  let doublesDropped = voicedCounter.dropped;

  const slices = buildVerticalSlices(rawInner, 0.030);
  const altoNotes: Note[] = [];
  const tenorNotes: Note[] = [];
  const arpNotes: Note[] = [];
  let arpGroups = 0;

  let prevAlto = 64;
  let prevTenor = 57;
  let active3BuzzerArpChord: ChordSpan | undefined;

  for (let i = 0; i < slices.length; i++) {
    const sl = slices[i];
    const t0 = sl.notes[0].start;
    const nextSliceStart = i + 1 < slices.length ? slices[i + 1].notes[0].start : Infinity;
    const rawMaxEnd = Math.max(...sl.notes.map((n) => n.end));
    const origEnd = Math.min(rawMaxEnd, nextSliceStart);
    const origDur = origEnd - t0;
    if (origDur < 0.020) continue;

    const avgVel = sl.notes.reduce((s, n) => s + n.vel, 0) / sl.notes.length;
    const ch = opts.chords ? chordAt(chords, t0) : undefined;

    const melOv = findOverlapping(melody, t0, origEnd);
    const bassOv = findOverlapping(bass, t0, origEnd);
    const cntOv = findOverlapping(counter, t0, origEnd);

    const highestBass = bassOv.length > 0 ? Math.max(...bassOv.map((b) => b.midi)) : undefined;
    const lowestMel = melOv.length > 0 ? Math.min(...melOv.map((m) => m.midi)) : undefined;

    let wLo = Math.max(
      pLo,
      innerLo,
      highestBass !== undefined ? (highestBass < 49 ? highestBass + 7 : highestBass + 4) : innerLo,
    );
    let wHi = Math.min(
      pHi,
      innerHi,
      lowestMel !== undefined ? lowestMel - 3 : innerHi,
    );

    if (wHi < wLo && highestBass !== undefined && lowestMel !== undefined && lowestMel - highestBass >= 5) {
      wLo = Math.max(pLo, highestBass + 2);
      wHi = Math.min(pHi, lowestMel - 2);
    }
    if (wHi < wLo) {
      if (lowestMel === undefined && highestBass !== undefined) {
        wLo = Math.max(pLo, highestBass + 4);
        wHi = Math.max(wLo, innerHi);
      } else if (highestBass === undefined && lowestMel !== undefined) {
        wLo = innerLo;
        wHi = Math.min(pHi, lowestMel - 3);
      }
    }
    if (wHi < wLo) continue;

    const freeHarmony = opts.buzzers === 3 ? 1 : cntOv.length > 0 ? 1 : 2;

    // ---- SINGLE HARMONY BUZZER MODE (K = 3, or K = 4 while Counter-Melody is active) ----
    if (freeHarmony === 1) {
      // Only synthesize fast 30Hz chord arpeggios in 3-buzzer mode (where 1 buzzer must carry the whole chord!).
      // In 4-buzzer mode when Counter-Melody is already active (so Lead + Bass + Counter are 3 distinct voices!),
      // voicing Buzzer 4 as the single clean missing Guide Tone (3rd or 7th) yields pure 4-part counterpoint without 30Hz clutter!
      const continueChordArp =
        opts.buzzers === 3 &&
        ch !== undefined &&
        active3BuzzerArpChord === ch &&
        sl.notes.length >= 1;
      if (opts.buzzers === 3 && (sl.notes.length >= 2 || continueChordArp) && opts.arp) {
        const arpSpanEnd = opts.buzzers === 3 && ch ? Math.min(ch.end, nextSliceStart) : origEnd;
        const melArpOv = findOverlapping(melody, t0, arpSpanEnd);
        const bassArpOv = findOverlapping(bass, t0, arpSpanEnd);
        const aLo = Math.max(
          pLo,
          bassArpOv.length > 0 ? Math.max(...bassArpOv.map((b) => b.midi)) + 2 : innerLo,
        );
        const aHi = Math.min(
          pHi,
          melArpOv.length > 0 ? Math.min(...melArpOv.map((m) => m.midi)) - 2 : innerHi,
        );
        if (aHi >= aLo) {
          const pcs = ch ? chordPitchClasses(ch) : [...new Set(sl.notes.map((n) => ((n.midi % 12) + 12) % 12))];
          const arpPitches: number[] = [];
          for (const pc of pcs) {
            const cands = candidatesForPcInWindow(pc, Math.max(aLo, innerLo), Math.min(aHi, innerHi), [], [], 0.04);
            if (cands.length > 0) {
              const mid = 0.5 * (aLo + aHi);
              cands.sort((x, y) => Math.abs(x - mid) - Math.abs(y - mid));
              arpPitches.push(cands[0]);
            } else {
              const p = aLo + (((pc - (aLo % 12)) + 12) % 12);
              if (p <= aHi) arpPitches.push(p);
            }
          }
          const stepSec = grid.quantizeSubdivMs(opts.arpStepMs, t0) / 1000;
          const steps = buildArpStream(t0, arpSpanEnd, arpPitches, avgVel, stepSec, opts.arpPattern, opts.arpMaxNotes);
          if (steps.length >= 2) {
            for (const st of steps) arpNotes.push(st);
            arpGroups++;
            if (opts.buzzers === 3 && ch) active3BuzzerArpChord = ch;
            continue;
          }
        }
      }

      const avoidPcs = new Set<number>();
      for (const bn of bassOv) if (Math.min(origEnd, bn.end) - Math.max(t0, bn.start) >= 0.45 * origDur) avoidPcs.add(((bn.midi % 12) + 12) % 12);
      for (const mn of melOv) if (Math.min(origEnd, mn.end) - Math.max(t0, mn.start) >= 0.45 * origDur) avoidPcs.add(((mn.midi % 12) + 12) % 12);
      for (const cn of cntOv) avoidPcs.add(((cn.midi % 12) + 12) % 12);

      const rawPcs = [...new Set(sl.notes.map((n) => ((n.midi % 12) + 12) % 12))];
      const orderedPcs = ch
        ? [...new Set([...orderedHarmonyPitchClasses(ch).filter((pc) => rawPcs.includes(pc)), ...rawPcs])]
        : rawPcs;
      const distinctPcs = orderedPcs.filter((pc) => !avoidPcs.has(pc));
      doublesDropped += Math.max(0, rawPcs.length - distinctPcs.length);
      // On 4 buzzers when Lead + Bass + Counter already sound all chord tones, do not double at the octave!
      if (distinctPcs.length === 0 && opts.buzzers === 4) continue;
      const poolPcs = distinctPcs.length > 0 ? distinctPcs : orderedPcs;

      let bestPitch: number | undefined;
      let bestCost = Infinity;
      for (let idx = 0; idx < poolPcs.length; idx++) {
        const cands = candidatesForPcInWindow(poolPcs[idx], wLo, wHi, melOv, bassOv, origDur);
        for (const p of cands) {
          const cost = Math.abs(p - prevTenor) * 0.25 + idx * 1.2;
          if (cost < bestCost) {
            bestCost = cost;
            bestPitch = p;
          }
        }
      }
      if (bestPitch !== undefined) {
        tenorNotes.push({ start: t0, end: origEnd, midi: bestPitch, vel: avgVel });
        prevTenor = bestPitch;
      }
      continue;
    }

    // ---- TWO HARMONY BUZZERS MODE (K = 4: Voice-Led Alto + Tenor Guide-Tone Counterpoint!) ----
    const avoidPcs = new Set<number>();
    for (const bn of bassOv) {
      if (Math.min(origEnd, bn.end) - Math.max(t0, bn.start) >= 0.45 * origDur) {
        avoidPcs.add(((bn.midi % 12) + 12) % 12);
      }
    }
    for (const mn of melOv) {
      if (Math.min(origEnd, mn.end) - Math.max(t0, mn.start) >= 0.45 * origDur) {
        avoidPcs.add(((mn.midi % 12) + 12) % 12);
      }
    }

    const slicePcs = [...new Set(sl.notes.map((n) => ((n.midi % 12) + 12) % 12))];
    const guideOrder = ch ? orderedHarmonyPitchClasses(ch) : [];
    const rankedPcs = [
      ...guideOrder.filter((pc) => slicePcs.includes(pc) && !avoidPcs.has(pc)),
      ...slicePcs.filter((pc) => !guideOrder.includes(pc) && !avoidPcs.has(pc)),
    ];
    doublesDropped += sl.notes.filter((n) => avoidPcs.has(((n.midi % 12) + 12) % 12)).length;

    if (rankedPcs.length < 2 && sl.notes.length >= 2 && ch) {
      for (const gpc of guideOrder) {
        if (!avoidPcs.has(gpc) && !rankedPcs.includes(gpc)) rankedPcs.push(gpc);
      }
    }

    if (rankedPcs.length === 0) continue;

    if (rankedPcs.length === 1 || sl.notes.length === 1) {
      const cands = candidatesForPcInWindow(rankedPcs[0], wLo, wHi, melOv, bassOv, origDur);
      if (cands.length > 0) {
        cands.sort((a, b) => Math.abs(a - prevAlto) - Math.abs(b - prevAlto));
        altoNotes.push({ start: t0, end: origEnd, midi: cands[0], vel: avgVel });
        prevAlto = cands[0];
      }
      continue;
    }

    const topPcs = rankedPcs.slice(0, 3);
    let bestPair: [number, number] | undefined;
    let bestPairCost = Infinity;

    for (let a = 0; a < topPcs.length; a++) {
      for (let b = a + 1; b < topPcs.length; b++) {
        const candsA = candidatesForPcInWindow(topPcs[a], wLo, wHi, melOv, bassOv, origDur);
        const candsB = candidatesForPcInWindow(topPcs[b], wLo, wHi, melOv, bassOv, origDur);
        for (const p1 of candsA) {
          for (const p2 of candsB) {
            const tenor = Math.min(p1, p2);
            const alto = Math.max(p1, p2);
            const interval = alto - tenor;
            if (interval < 3 || interval === 13 || interval > 16) continue;
            if (tenor < 53 && interval < 4) continue;

            const vlCost =
              Math.abs(alto - prevAlto) * 0.30 +
              Math.abs(tenor - prevTenor) * 0.30 +
              (a + b) * 0.65 +
              (interval === 6 ? 0.4 : 0);
            if (vlCost < bestPairCost) {
              bestPairCost = vlCost;
              bestPair = [tenor, alto];
            }
          }
        }
      }
    }

    if (bestPair) {
      tenorNotes.push({ start: t0, end: origEnd, midi: bestPair[0], vel: avgVel * 0.92 });
      altoNotes.push({ start: t0, end: origEnd, midi: bestPair[1], vel: avgVel });
      prevTenor = bestPair[0];
      prevAlto = bestPair[1];
    } else {
      const cands = candidatesForPcInWindow(topPcs[0], wLo, wHi, melOv, bassOv, origDur);
      if (cands.length > 0) {
        cands.sort((a, b) => Math.abs(a - prevAlto) - Math.abs(b - prevAlto));
        altoNotes.push({ start: t0, end: origEnd, midi: cands[0], vel: avgVel });
        prevAlto = cands[0];
      }
    }
  }

  // Broken-chord accompaniment recovery when busy LH bass was thinned & rawInner was empty
  if (opts.chords && bassWasThinned && rawInner.length === 0 && counter.length === 0 && chords.length > 0) {
    if (opts.buzzers === 3 && opts.arp) {
      for (const ch of chords) {
        const melOv = findOverlapping(melody, ch.start, ch.end);
        const bassOv = findOverlapping(bass, ch.start, ch.end);
        if (melOv.length === 0 && bassOv.length === 0) continue;
        const aLo = Math.max(pLo, bassOv.length > 0 ? Math.max(...bassOv.map((b) => b.midi)) + 3 : innerLo);
        const aHi = Math.min(pHi, melOv.length > 0 ? Math.min(...melOv.map((m) => m.midi)) - 3 : innerHi);
        if (aHi < aLo) continue;
        const pcs = chordPitchClasses(ch);
        const pitches: number[] = [];
        for (const pc of pcs) {
          const p = aLo + (((pc - (aLo % 12)) + 12) % 12);
          if (p <= aHi) pitches.push(p);
        }
        const stepSec = grid.quantizeSubdivMs(opts.arpStepMs, ch.start) / 1000;
        const steps = buildArpStream(ch.start, ch.end, pitches, 0.55, stepSec, opts.arpPattern, opts.arpMaxNotes);
        if (steps.length >= 2) {
          for (const st of steps) arpNotes.push(st);
          arpGroups++;
        }
      }
    } else if (opts.buzzers === 4) {
      for (const ch of chords) {
        const melOv = findOverlapping(melody, ch.start, ch.end);
        const bassOv = findOverlapping(bass, ch.start, ch.end);
        if (melOv.length === 0 && bassOv.length === 0) continue;
        const wLo = Math.max(pLo, innerLo, bassOv.length > 0 ? Math.max(...bassOv.map((b) => b.midi)) + 4 : 52);
        const wHi = Math.min(pHi, innerHi, melOv.length > 0 ? Math.min(...melOv.map((m) => m.midi)) - 3 : 76);
        if (wHi < wLo) continue;
        const guidePcs = orderedHarmonyPitchClasses(ch).filter((pc) => pc !== ch.root);
        if (guidePcs.length >= 1) {
          const c1 = candidatesForPcInWindow(guidePcs[0], wLo, wHi, melOv, bassOv, ch.end - ch.start);
          if (c1.length > 0) {
            c1.sort((a, b) => Math.abs(a - prevAlto) - Math.abs(b - prevAlto));
            altoNotes.push({ start: ch.start, end: ch.end - 0.015, midi: c1[0], vel: 0.52 });
            prevAlto = c1[0];
          }
        }
        if (guidePcs.length >= 2) {
          const c2 = candidatesForPcInWindow(guidePcs[1], wLo, Math.min(wHi, prevAlto - 3), melOv, bassOv, ch.end - ch.start);
          if (c2.length > 0) {
            c2.sort((a, b) => Math.abs(a - prevTenor) - Math.abs(b - prevTenor));
            tenorNotes.push({ start: ch.start, end: ch.end - 0.015, midi: c2[0], vel: 0.48 });
            prevTenor = c2[0];
          }
        }
      }
    }
  }

  const cleanAlto = trimMonophonic(altoNotes);
  const cleanTenor = trimMonophonic(tenorNotes);
  const directInner = [...cleanAlto, ...cleanTenor].sort((a, b) => a.start - b.start || b.midi - a.midi);

  return {
    counter,
    counterShift: voicedCounter.shift,
    directInner,
    arpNotes: trimMonophonic(arpNotes, 0.014),
    arpGroups,
    doublesDropped,
  };
}
