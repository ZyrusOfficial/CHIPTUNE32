// The arrangement engine: MIDI tracks in, notes for the four buzzers out.
//
//  1. find the melody, bass and other lines          (melody.ts)
//  2. move each line into the range the buzzers play well, by whole octaves   (place.ts)
//  3. give every note an importance weight             (place.ts)
//  4. choose the best set of notes that fits on the buzzers (exact, flow.ts)
//     - chords that cannot be sounded as real chords become arpeggios and the choice is made again
//  5. hand the chosen notes to buzzers (assign.ts)
//  6. clean up: a short silence between repeated notes

import { chordMembers, nearestBefore, soundingAt, thinBass, voiceInner } from './accomp';
import { assignBuzzers } from './assign';
import { analyzeChords, chordAt, type ChordSpan } from './chords';
import { selectBest } from './flow';
import { buildLines, clusterByStart, newId, type TrackInfo } from './melody';
import { assignWeights, placeLine } from './place';
import { DRUM_MS, DRUM_RANK, DRUM_WEIGHT, drumId, type InTrack, type Item, type Options, type Role, type VNote } from './types';

export { DEFAULTS, drumId } from './types';
export type { Options, VNote, InTrack } from './types';

export const VOICE_NAMES = ['buzzer 1', 'buzzer 2', 'buzzer 3', 'buzzer 4'];

export interface TrackRow {
  index: number;
  name: string;
  channel: number;
  kind: string;
  notes: number;
  score: number;
  target: string;
}

export interface Report {
  buzzers: number;
  melody: { track: number | null; total: number; kept: number; octaveShift: number; outliersMoved: number; phrasesShifted: number; addedLeaps: number; contourMismatches: number };
  bass: { total: number; kept: number; octaveShift: number };
  counter: { total: number; kept: number };
  inner: { total: number; keptAsNotes: number; arpGroups: number; arpSlices: number; doublesDropped: number };
  drums: { total: number; kept: number };
  busyPercent: number[]; // share of the song each buzzer sounds
  singleTrackSplit: boolean;
  unplaced: number;
  warnings: string[];
  chords: { spans: number; first: string[]; bassThinned: number };
  voicing: { chordUnderBassPct: number; chordAboveMelodyPct: number; bassPerSec: number };
}

export interface Arranged {
  voices: VNote[][];
  tracks: TrackRow[];
  report: Report;
}

const DRUM_LEVEL = 13;

// Loudness (as a 0-127 velocity) from the role of a note: the melody is the loudest, chords the quietest, and the notes keep a
// little of the dynamics of the file. The player turns loudness into pulse width, so this is how the mix is made.
function levelVel(role: Role, midiVel: number, mix: Options['mix']): number {
  const base = role === 'melody' ? mix[0] : role === 'bass' ? mix[1] : role === 'counter' ? mix[2] : role === 'drum' ? DRUM_LEVEL : mix[3];
  const dyn = 0.7 + 0.3 * (Math.max(0, Math.min(127, midiVel)) / 127);
  return Math.round(((base * dyn) / 15) * 127);
}

function toVNote(it: Item, mix: Options['mix']): VNote {
  return { start: it.start / 1000, end: it.end / 1000, midi: it.midi, vel: levelVel(it.role, it.vel, mix), drum: it.drum, orig: it.drum === undefined ? it.origId : undefined };
}

function drumHits(tracks: InTrack[], drumTracks: number[]): { start: number; gm: number; vel: number; id: number }[] {
  const hits: { start: number; gm: number; vel: number; id: number }[] = [];
  const seen = new Set<string>();
  for (const ti of drumTracks) {
    for (const n of tracks[ti].notes) {
      if (!(n.duration > 0)) continue;
      const s = Math.round(n.time * 1000);
      const key = `${s}:${n.midi}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ start: s, gm: n.midi, vel: n.velocity, id: drumId(n.midi) });
    }
  }
  hits.sort((a, b) => a.start - b.start);
  // hits that start together: the most important one wins (kick > snare > tom > cymbal > hat)
  const winners: typeof hits = [];
  let group: typeof hits = [];
  const flush = () => {
    if (!group.length) return;
    let best = group[0];
    for (const h of group) {
      const rh = DRUM_RANK[h.id];
      const rb = DRUM_RANK[best.id];
      if (rh > rb || (rh === rb && h.vel > best.vel)) best = h;
    }
    winners.push(best);
    group = [];
  };
  for (const h of hits) {
    if (group.length && h.start - group[0].start > 20) flush();
    group.push(h);
  }
  flush();
  return winners;
}

export function arrange(tracks: InTrack[], opt: Options): Arranged {
  const K = opt.buzzers;
  const lines = buildLines(tracks, opt);
  const infoOf = (i: number): TrackInfo => lines.info[i];
  const beatsMs = (opt.beatTimes ?? []).map((s) => Math.round(s * 1000));

  // ---- chords and a calmer bass ------------------------------------------------------------------------
  let chordSpans: ChordSpan[] = [];
  let bassThinned = 0;
  if (opt.chords) {
    chordSpans = analyzeChords([...lines.melody, ...lines.bass, ...lines.counter, ...lines.inner], beatsMs);
    const tb = thinBass(lines.bass, beatsMs, opt.bassBusy);
    lines.bass = tb.bass;
    bassThinned = tb.thinned;
  }

  // ---- octave placement --------------------------------------------------------------------------------
  const melodyPlace = placeLine(lines.melody, opt.leadRange, opt);
  const bassPlace = placeLine(lines.bass, opt.bassRange, opt);
  const melodyShift = melodyPlace.global;
  const bassShift = bassPlace.global;
  const counterByTrack = groupBy(lines.counter, (n) => n.track);
  for (const arr of counterByTrack.values()) placeLine(arr, opt.otherRange, opt);
  const innerByTrack = groupBy(lines.inner, (n) => n.track);
  for (const arr of innerByTrack.values()) placeLine(arr, opt.otherRange, opt);
  const bassSorted = [...lines.bass].sort((x, y) => x.start - y.start);
  const melodySorted0 = [...lines.melody].sort((x, y) => x.start - y.start);
  if (opt.chords) voiceInner(lines.inner, bassSorted, melodySorted0, opt); // chord tones go between the bass and the melody

  // ---- drums -------------------------------------------------------------------------------------------
  const hits = opt.drums ? drumHits(tracks, lines.split.drums) : [];
  const drumItems: Item[] = [];
  if (K === 4) {
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      const nextStart = i + 1 < hits.length ? hits[i + 1].start : Infinity;
      const end = Math.max(h.start + 1, Math.min(h.start + DRUM_MS[h.id], nextStart));
      const did = newId();
      drumItems.push({ id: did, origId: did, start: h.start, end, midi: h.gm, origMidi: h.gm, vel: h.vel, role: 'drum', weight: DRUM_WEIGHT[h.id] * (0.7 + 0.3 * (h.vel / 127)), track: -1, line: -1, drum: h.id });
    }
  }

  // ---- importance --------------------------------------------------------------------------------------
  const noteItems: Item[] = [...lines.melody, ...lines.bass, ...lines.counter, ...lines.inner];
  assignWeights(noteItems, (t) => infoOf(t).score, opt);
  // after octave placement two lines can land on the very same note at the same time (a guitar chord tone and a pad, a bass an octave
  // up under a chord): the more important one plays, the other would only take a buzzer
  const samePitch = dropSamePitchOverlaps(noteItems);
  if (samePitch.size) {
    lines.counter = lines.counter.filter((n) => !samePitch.has(n));
    lines.inner = lines.inner.filter((n) => !samePitch.has(n));
    lines.doublesDropped += samePitch.size;
    for (let i = noteItems.length - 1; i >= 0; i--) if (samePitch.has(noteItems[i])) noteItems.splice(i, 1);
  }

  // ---- chord groups (inner notes that start together) -------------------------------------------------
  const groups: Item[][] = [];
  if (opt.arp) {
    for (const cl of clusterByStart(lines.inner, 30)) {
      const byTrack = groupBy(cl, (n) => n.track);
      for (const g of byTrack.values()) if (g.length >= 2) groups.push(g);
    }
  }
  groups.forEach((g, gi) => g.forEach((n) => (n.group = gi)));
  // when a chord is held by an arpeggiating hand (notes one after another, no two together) there are no chord groups at all:
  // the notes of such a chord span are replaced by one arpeggio made of the chord's own notes
  const extraArps: Item[] = [];
  if (opt.arp && opt.chords && chordSpans.length) {
    const inGroup = new Set(groups.flat());
    const removed = new Set<Item>();
    for (const span of chordSpans) {
      if (span.end - span.start < 600) continue;
      const inSpan = lines.inner.filter((n) => n.start >= span.start && n.start < span.end);
      if (inSpan.length < 3 || inSpan.some((n) => inGroup.has(n))) continue;
      const rate = inSpan.length / ((span.end - span.start) / 1000);
      if (rate < 2) continue; // a few slow notes are left as they are
      const vel = Math.round(inSpan.reduce((s, n) => s + n.vel, 0) / inSpan.length);
      const members = chordMembers(span, span.start, vel, inSpan[0].track, bassSorted, melodySorted0, opt);
      if (members.length < 2) continue;
      inSpan.forEach((n) => removed.add(n));
      const aid = newId();
      extraArps.push({ id: aid, origId: aid, start: span.start, end: span.end, midi: members[0].midi, origMidi: members[0].midi, vel, role: 'arp', weight: 14, track: inSpan[0].track, line: -1, members, arpOrigin: span.start });
    }
    if (removed.size) {
      lines.inner = lines.inner.filter((n) => !removed.has(n));
      for (let i = noteItems.length - 1; i >= 0; i--) if (removed.has(noteItems[i])) noteItems.splice(i, 1);
    }
  }
  const nextGroupStart = new Map<Item[], number>();
  {
    const byTrack = groupBy(groups, (g) => g[0].track);
    for (const list of byTrack.values()) {
      list.sort((x, y) => x[0].start - y[0].start);
      list.forEach((g, i) => nextGroupStart.set(g, i + 1 < list.length ? list[i + 1][0].start : Infinity));
    }
  }

  // ---- choose the notes (exact), turn chords that do not fit into arpeggios and choose again -----------
  const toInterval = (it: Item) => ({ start: it.start, end: it.end, weight: it.weight });
  // a drum may borrow a buzzer for its few milliseconds: accompaniment notes are cut where a drum hit sounds,
  // and the pieces are joined again when the drum was not played
  let pool: Item[] = [...splitForDrums(noteItems, drumItems, opt), ...splitForDrums(extraArps, drumItems, opt), ...drumItems];
  let chosen = selectBest(pool.map(toInterval), K);
  let arpGroups = 0;
  if (opt.arp && groups.length) {
    const chosenSet = new Set(pool.filter((_, i) => chosen[i]));
    const replaced = new Set<Item>();
    const arpItems: Item[] = [];
    for (const g of groups) {
      if (g.every((n) => chosenSet.has(n))) continue; // the whole chord fits: real chord
      let top = pickArpNotes(g, opt.arpMaxNotes);
      let spanEnd = 0;
      const span = opt.chords ? chordAt(chordSpans, g[0].start) : null;
      if (span) {
        // the notes of the chord that is really sounding (third first, fifth last) instead of the loudest notes of the group
        const names = new Set(span.tones.map((t) => t.pc));
        const total = g.reduce((s, n) => s + n.weight, 0);
        const fits = g.filter((n) => names.has(n.origMidi % 12)).reduce((s, n) => s + n.weight, 0);
        if (total > 0 && fits / total >= 0.5) {
          const avgW = total / g.length;
          top = chordMembers(span, g[0].start, Math.round(g.reduce((s, n) => s + n.vel, 0) / g.length), g[0].track, bassSorted, melodySorted0, opt);
          top.forEach((m) => (m.weight = avgW));
          spanEnd = Math.min(span.end, nextGroupStart.get(g) ?? Infinity); // the arpeggio goes on as long as the chord does
        }
      }
      if (top.length < 2) continue;
      for (const n of g) replaced.add(n);
      const ends = top.map((n) => n.end).sort((a, b) => a - b);
      const aid = newId();
      arpItems.push({
        id: aid,
        origId: aid,
        start: Math.min(...g.map((n) => n.start)),
        end: Math.max(ends[Math.floor(ends.length / 2)], spanEnd, 0),
        midi: top[0].midi,
        origMidi: top[0].origMidi,
        vel: Math.round(top.reduce((s, n) => s + n.vel, 0) / top.length),
        role: 'arp',
        weight: 0.75 * top.reduce((s, n) => s + n.weight, 0),
        track: top[0].track,
        line: -1,
        members: top,
      });
    }
    arpItems.forEach((a) => {
      if (a.end <= a.start) a.end = a.start + opt.arpStepMs;
      a.arpOrigin = a.start;
    });
    if (arpItems.length) {
      const replacedIds = new Set([...replaced].map((n) => n.origId));
      pool = [...pool.filter((n) => !replacedIds.has(n.origId) || n.role === 'drum'), ...splitForDrums(arpItems, drumItems, opt)];
      chosen = selectBest(pool.map(toInterval), K);
      arpGroups = arpItems.filter((a) => chosen[pool.indexOf(a)]).length;
    }
  }
  const selected = pool.filter((_, i) => chosen[i]);

  // ---- buzzers -----------------------------------------------------------------------------------------
  let arpSlices = 0;
  const expand = (it: Item): VNote[] => {
    if (it.role !== 'arp') return [toVNote(it, opt.mix)];
    const sl = arpSlicesFor(it, opt);
    arpSlices += sl.length;
    return sl;
  };
  const melodicSelected = selected.filter((it) => !(K === 3 && it.role === 'drum'));
  const placed = assignBuzzers(melodicSelected, K, expand);
  const voices = placed.voices;
  if (K === 3) {
    voices[3] = hits.map((h) => ({ start: h.start / 1000, end: h.start / 1000 + 0.05, midi: h.gm, vel: levelVel('drum', h.vel, opt.mix), drum: h.id }));
  }
  for (let v = 0; v < voices.length; v++) {
    voices[v] = joinPieces(voices[v]);
    articulate(voices[v], opt.gapMs / 1000, opt.minNoteMs / 1000);
  }

  // ---- report ------------------------------------------------------------------------------------------
  const selSet = new Set(selected);
  arpGroups += extraArps.filter((x) => selSet.has(x)).length;
  const kept = (arr: Item[]) => arr.filter((n) => selSet.has(n)).length;
  const melodySorted = [...lines.melody].sort((a, b) => a.start - b.start);
  let addedLeaps = 0;
  let contour = 0;
  for (let i = 1; i < melodySorted.length; i++) {
    const o = melodySorted[i].origMidi - melodySorted[i - 1].origMidi;
    const p = melodySorted[i].midi - melodySorted[i - 1].midi;
    if (Math.abs(p - o) >= 12) addedLeaps++;
    if (Math.sign(p) !== Math.sign(o)) contour++;
  }
  const songEnd = Math.max(1, ...voices.flat().map((n) => n.end * 1000));
  const busy = voices.slice(0, 4).map((v) => Math.round((v.reduce((s, n) => s + Math.max(0, n.end - n.start) * 1000, 0) / songEnd) * 100));

  // how well the accompaniment is voiced: chord notes should lie above the bass and under the melody (0 is best)
  const selBass = selected.filter((i) => i.role === 'bass').sort((x, y) => x.start - y.start);
  const selMel = selected.filter((i) => i.role === 'melody').sort((x, y) => x.start - y.start);
  let under = 0;
  let underTot = 0;
  let above = 0;
  let aboveTot = 0;
  const check = (midi: number, t: number) => {
    const b = soundingAt(selBass, t);
    if (b) {
      underTot++;
      if (midi < b.midi) under++;
    }
    const m = soundingAt(selMel, t);
    if (m) {
      aboveTot++;
      if (midi > m.midi) above++;
    }
  };
  for (const it of selected) {
    if (it.role === 'inner') check(it.midi, it.start);
    else if (it.role === 'arp') for (const mem of it.members ?? []) check(mem.midi, it.start);
  }
  const pct = (x: number, tot: number) => (tot ? Math.round((x / tot) * 100) : 0);
  const chordNames: string[] = [];
  for (const sp of chordSpans) {
    if (chordNames.length >= 8) break;
    if (chordNames[chordNames.length - 1] !== sp.name) chordNames.push(sp.name);
  }

  const target = new Map<number, string[]>();
  const addT = (i: number, s: string) => target.set(i, [...(target.get(i) ?? []), s]);
  if (lines.split.lead !== null) addT(lines.split.lead, lines.singleTrackSplit ? 'MELODY (top line) + BASS (low notes) + chords' : 'MELODY');
  for (const b of lines.split.bass) addT(b, 'BASS');
  for (const o of lines.split.others) addT(o, 'counter-line + chords');
  for (const d of lines.split.drums) addT(d, K === 4 ? 'DRUMS (borrow buzzers)' : 'DRUMS (buzzer 4)');
  const rows: TrackRow[] = lines.info
    .filter((t) => t.kind !== 'empty')
    .map((t) => ({
      index: t.index,
      name: t.name,
      channel: t.channel,
      kind: t.kind,
      notes: t.count,
      score: Math.round(t.score * 100) / 100,
      target: t.kind === 'duplicate' ? `same notes as track #${t.dupOf} (not used)` : (target.get(t.index) ?? ['not used']).join(' '),
    }));

  const report: Report = {
    buzzers: K,
    melody: { track: lines.split.lead, total: lines.melody.length, kept: kept(lines.melody), octaveShift: melodyShift, outliersMoved: melodyPlace.folded, phrasesShifted: melodyPlace.phrasesShifted, addedLeaps, contourMismatches: contour },
    bass: { total: lines.bass.length, kept: kept(lines.bass), octaveShift: bassShift },
    counter: { total: lines.counter.length, kept: kept(lines.counter) },
    inner: { total: lines.inner.length, keptAsNotes: kept(lines.inner), arpGroups, arpSlices, doublesDropped: lines.doublesDropped },
    drums: { total: hits.length, kept: K === 4 ? kept(drumItems) : hits.length },
    busyPercent: busy,
    singleTrackSplit: lines.singleTrackSplit,
    unplaced: placed.unplaced.length,
    warnings: lines.split.warnings,
    chords: { spans: chordSpans.length, first: chordNames, bassThinned },
    voicing: { chordUnderBassPct: pct(under, underTot), chordAboveMelodyPct: pct(above, aboveTot), bassPerSec: Math.round((selBass.length / (songEnd / 1000)) * 10) / 10 },
  };
  return { voices, tracks: rows, report };
}

// ---- helpers -------------------------------------------------------------------------------------------

function groupBy<T, K>(arr: T[], key: (x: T) => K): Map<K, T[]> {
  const m = new Map<K, T[]>();
  for (const x of arr) {
    const k = key(x);
    const a = m.get(k);
    if (a) a.push(x);
    else m.set(k, [x]);
  }
  return m;
}

// Cut counter-line, chord and arpeggio items wherever a drum hit would sound, so the choice can give a buzzer
// to the drum for just those milliseconds. The first piece keeps the original item (and its chord group).
function splitForDrums(items: Item[], drums: Item[], opt: Options): Item[] {
  if (!drums.length) return items;
  const ds = [...drums].sort((a, b) => a.start - b.start);
  const out: Item[] = [];
  for (const it of items) {
    if (it.role !== 'counter' && it.role !== 'inner' && it.role !== 'arp') {
      out.push(it);
      continue;
    }
    // first drum that ends after this item starts (drums do not overlap each other)
    let lo = 0;
    let hi = ds.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ds[mid].end > it.start) hi = mid;
      else lo = mid + 1;
    }
    const cuts = new Set<number>();
    for (let i = lo; i < ds.length && ds[i].start < it.end; i++) {
      if (ds[i].start > it.start) cuts.add(ds[i].start);
      if (ds[i].end < it.end) cuts.add(ds[i].end);
    }
    if (!cuts.size) {
      out.push(it);
      continue;
    }
    const bounds = [it.start, ...[...cuts].sort((a, b) => a - b), it.end];
    const total = it.end - it.start;
    const minLen = Math.max(1, opt.minNoteMs);
    let first = true;
    for (let i = 0; i + 1 < bounds.length; i++) {
      const s = bounds[i];
      const e = bounds[i + 1];
      if (e - s < minLen && !(first && i + 2 === bounds.length)) continue;
      const w = it.weight * ((e - s) / total);
      if (first) {
        const keep = { ...it, start: s, end: e, weight: w };
        out.push(keep);
        first = false;
        // the original object stays the "first piece" so chord groups still find it
        it.start = s;
        it.end = e;
        it.weight = w;
        out[out.length - 1] = it;
      } else {
        out.push({ ...it, id: newId(), start: s, end: e, weight: w, group: undefined, members: it.members });
      }
    }
    if (first) out.push(it); // every piece was too short: keep the item whole
  }
  return out;
}

// Counter-line and chord notes that repeat a more important note (same placed pitch, mostly the same time) are dropped. Melody and bass never are.
function dropSamePitchOverlaps(items: Item[]): Set<Item> {
  const accepted = new Map<number, Item[]>();
  const dropped = new Set<Item>();
  for (const it of [...items].sort((a, b) => b.weight - a.weight)) {
    const list = accepted.get(it.midi) ?? [];
    const dup = list.some((o) => {
      const ov = Math.min(o.end, it.end) - Math.max(o.start, it.start);
      return ov > 0 && ov >= 0.6 * Math.min(o.end - o.start, it.end - it.start);
    });
    if (dup && it.role !== 'melody' && it.role !== 'bass') dropped.add(it);
    else {
      list.push(it);
      accepted.set(it.midi, list);
    }
  }
  return dropped;
}

function pickArpNotes(g: Item[], max: number): Item[] {
  const byPitch = new Map<number, Item>();
  for (const n of g) {
    const o = byPitch.get(n.midi);
    if (!o || n.weight > o.weight) byPitch.set(n.midi, n);
  }
  return [...byPitch.values()].sort((a, b) => b.weight - a.weight).slice(0, max).sort((a, b) => a.midi - b.midi);
}

function arpSlicesFor(it: Item, opt: Options): VNote[] {
  const members = (it.members ?? []).slice().sort((x, y) => x.midi - y.midi);
  const out: VNote[] = [];
  const step = opt.arpStepMs;
  const n = members.length;
  // order of the notes: up (C E G C E G ...) or up and down (C E G E C E G E ...), which never jumps back from the top to the bottom
  const seq: number[] = [];
  for (let i = 0; i < n; i++) seq.push(i);
  if (opt.arpPattern === 'updown' && n >= 3) for (let i = n - 2; i >= 1; i--) seq.push(i);
  const origin = it.arpOrigin ?? it.start;
  for (let t = it.start; t < it.end; ) {
    // keep the rhythm of the whole arpeggio: slices end on the same grid even after a piece was cut out
    const idx = Math.floor((t - origin) / step);
    let end = Math.min(origin + (idx + 1) * step, it.end);
    if (it.end - end < step * 0.5) end = it.end; // a short leftover joins the last slice
    const m = members[seq[((idx % seq.length) + seq.length) % seq.length]];
    out.push({ start: t / 1000, end: end / 1000, midi: m.midi, vel: levelVel('inner', m.vel, opt.mix) });
    if (end >= it.end) break;
    t = end;
  }
  return out;
}

// Pieces of one note that were cut for a drum but ended up touching on the same buzzer are one note again.
function joinPieces(notes: VNote[]): VNote[] {
  const out: VNote[] = [];
  for (const n of notes) {
    const p = out[out.length - 1];
    if (p && p.drum === undefined && n.drum === undefined && p.orig !== undefined && p.orig === n.orig && p.midi === n.midi && Math.abs(n.start - p.end) <= 0.0011) p.end = Math.max(p.end, n.end);
    else out.push({ ...n });
  }
  return out;
}

// Leave a short silence between repeated pitches that touch, so the buzzer sounds each one.
function articulate(notes: VNote[], gapSec: number, minNoteSec: number): void {
  for (let i = 0; i + 1 < notes.length; i++) {
    const a = notes[i];
    const b = notes[i + 1];
    if (a.drum !== undefined || b.drum !== undefined) continue;
    if (a.midi === b.midi && b.start - a.end < gapSec) {
      const newEnd = b.start - gapSec;
      if (newEnd - a.start >= minNoteSec) a.end = newEnd;
    }
  }
}
