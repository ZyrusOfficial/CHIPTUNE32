// Finding the melody, the bass and the other lines in a MIDI file.
//
// 1. Every track gets a "melody score" from simple measurable things: how single-note it is, how high it sits,
//    how many notes it has, how smoothly it moves, and hints in its name. The best track is the lead.
// 2. A track that holds chords (a piano) is split into lines with a Viterbi search: for every group of notes
//    that start together, pick one note (or none) so that the chosen notes form a smooth, high line.
//    Pitch proximity and "melody lives on top" are scored, as in published voice-separation work.
// 3. Bass tracks keep their lowest notes. In a single piano track the low left-hand notes become the bass.

import type { InTrack, Item, Options, Role } from './types';

export interface TrackInfo {
  index: number;
  name: string;
  channel: number;
  count: number;
  avg: number;
  min: number;
  max: number;
  poly: number; // fraction of notes that sound together with another note of the same track
  avgDurSec: number;
  perSec: number;
  step: number; // mean size of the jump between consecutive top notes, in semitones
  hint: 'melody' | 'bass' | 'harmony' | 'drums' | 'none';
  isDrums: boolean;
  score: number; // melody score
  kind: 'drums' | 'lead' | 'bass' | 'other' | 'empty' | 'duplicate';
  dupOf?: number; // for duplicates: the track that already plays the same notes
}

const RE_MELODY = /melod|lead|vocal|voice|vox|sing|solo|main|theme|tune|flute|violin|oboe|clarinet|sax|trumpet|whistle/i;
const RE_BASS = /bass|tuba|cello/i;
const RE_HARMONY = /pad|string|chord|harmon|accomp|rhythm|comp\b|arp|organ|choir|backing|ensemble/i;
const RE_DRUMS = /drum|perc|kit|hihat|hi-hat|snare|kick|cymbal/i;

// General MIDI instrument number -> what that instrument usually does in a band arrangement.
function programHint(p: number | undefined, avgPitch: number): TrackInfo['hint'] {
  if (p === undefined) return 'none';
  // an instrument number is only trusted for a bass when the notes really are low (files often use a patch for something else)
  if ((p >= 32 && p <= 39) || p === 43) return avgPitch < 60 ? 'bass' : 'none'; // bass guitars, synth basses, contrabass
  if (p >= 80 && p <= 87) return 'melody'; // synth leads
  if (p === 40 || p === 41 || p === 42) return 'melody'; // violin, viola, cello (solo voices)
  if (p >= 52 && p <= 54) return 'melody'; // choir and voice
  if (p >= 64 && p <= 79) return 'melody'; // saxes, oboe, clarinet, piccolo, flute, recorder, ocarina...
  if (p === 56 || p === 59 || p === 60 || p === 61) return 'harmony'; // brass section sounds
  if (p >= 88 && p <= 95) return 'harmony'; // pads
  if (p >= 48 && p <= 51) return 'harmony'; // string ensembles
  if (p >= 16 && p <= 20) return 'harmony'; // organs
  return 'none';
}

let nextId = 1;
export function newId(): number {
  return nextId++;
}

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

export function toItems(track: InTrack, trackIndex: number, minNoteMs: number): Item[] {
  // identical notes (same pitch, same millisecond) are collapsed, keeping the longest
  const seen = new Map<string, Item>();
  for (const n of track.notes) {
    if (!(n.duration > 0)) continue;
    const s = Math.round(n.time * 1000);
    const e = Math.max(Math.round((n.time + n.duration) * 1000), s + 1);
    const key = `${s}:${n.midi}`;
    const old = seen.get(key);
    if (old && old.end >= e) continue;
    const id = newId();
    seen.set(key, { id, origId: id, start: s, end: e, midi: n.midi, origMidi: n.midi, vel: n.velocity, role: 'inner', weight: 0, track: trackIndex, line: -1 });
  }
  const items = [...seen.values()].sort((a, b) => a.start - b.start || a.midi - b.midi);
  void minNoteMs;
  return items;
}

export function analyzeTrack(track: InTrack, index: number): TrackInfo {
  const items = toItems(track, index, 0);
  const n = items.length;
  const isDrums = track.channel === 9 || track.percussion === true;
  const info: TrackInfo = {
    index,
    name: track.name || '',
    channel: track.channel,
    count: n,
    avg: 0,
    min: 0,
    max: 0,
    poly: 0,
    avgDurSec: 0,
    perSec: 0,
    step: 0,
    hint: 'none',
    isDrums,
    score: 0,
    kind: n === 0 ? 'empty' : isDrums ? 'drums' : 'other',
  };
  if (!n) return info;
  let sum = 0;
  let mn = 127;
  let mx = 0;
  let dur = 0;
  for (const it of items) {
    sum += it.midi;
    mn = Math.min(mn, it.midi);
    mx = Math.max(mx, it.midi);
    dur += it.end - it.start;
  }
  info.avg = sum / n;
  info.min = mn;
  info.max = mx;
  info.avgDurSec = dur / n / 1000;
  const span = (items[n - 1].end - items[0].start) / 1000;
  info.perSec = span > 0 ? n / span : 0;
  // polyphony: notes that overlap another note by more than 30 ms
  const poly = new Set<number>();
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n && items[j].start < items[i].end - 30; j++) {
      if (Math.min(items[i].end, items[j].end) - items[j].start > 30) {
        poly.add(i);
        poly.add(j);
      }
    }
  }
  info.poly = poly.size / n;
  // smoothness of the top line
  const top: number[] = [];
  let k = 0;
  while (k < n) {
    let m = k;
    let best = items[k].midi;
    while (m + 1 < n && items[m + 1].start - items[k].start <= 25) {
      m++;
      best = Math.max(best, items[m].midi);
    }
    top.push(best);
    k = m + 1;
  }
  let st = 0;
  for (let i = 1; i < top.length; i++) st += Math.abs(top[i] - top[i - 1]);
  info.step = top.length > 1 ? st / (top.length - 1) : 0;
  const nm = track.name || '';
  const byName: TrackInfo['hint'] = RE_DRUMS.test(nm) && isDrums ? 'drums' : RE_BASS.test(nm) ? 'bass' : RE_MELODY.test(nm) ? 'melody' : RE_HARMONY.test(nm) ? 'harmony' : 'none';
  info.hint = byName !== 'none' ? byName : programHint(track.program, info.avg); // the track name wins, then the instrument number
  return info;
}

export function scoreTracks(infos: TrackInfo[]): void {
  const maxCount = Math.max(1, ...infos.filter((i) => !i.isDrums).map((i) => i.count));
  for (const t of infos) {
    if (t.kind === 'empty' || t.isDrums) continue;
    let s = 0;
    s += 3 * (1 - t.poly); // single-note lines are melodic
    s += 2 * clamp((t.avg - 48) / 24, 0, 1.2); // higher register
    s += 1.5 * Math.min(1, t.count / (maxCount * 0.6)); // has plenty of notes
    s += 1 * clamp(1 - (t.step - 4) / 5, 0, 1); // moves by small steps
    if (t.hint === 'melody') s += 3;
    if (t.hint === 'bass') s -= 4;
    if (t.hint === 'harmony') s -= 1.5;
    if (t.avg < 50) s -= 2;
    if (t.count < 8) s -= 2;
    t.score = s;
  }
}

// Tracks that play the same notes as a better track (layered instruments, doubled lines, octave copies) are not used twice.
// Two tracks are the same when almost all notes start together (within 30 ms) on the same note name, in any octave.
export function markDuplicateTracks(tracks: InTrack[], infos: TrackInfo[]): void {
  const keyOf = (n: { time: number; midi: number }) => Math.floor((n.time * 1000) / 30) * 12 + (n.midi % 12);
  const order = infos.filter((t) => t.kind !== 'empty' && !t.isDrums).sort((a, b) => b.score - a.score || b.count - a.count || a.index - b.index);
  const kept: { index: number; keys: Set<number> }[] = [];
  for (const t of order) {
    const notes = tracks[t.index].notes.filter((n) => n.duration > 0);
    let dupOf = -1;
    for (const k of kept) {
      let hit = 0;
      for (const n of notes) {
        const b = Math.floor((n.time * 1000) / 30);
        const pc = n.midi % 12;
        if (k.keys.has(b * 12 + pc) || k.keys.has((b - 1) * 12 + pc) || k.keys.has((b + 1) * 12 + pc)) hit++;
      }
      if (notes.length && hit / notes.length >= 0.9) {
        dupOf = k.index;
        break;
      }
    }
    if (dupOf >= 0) {
      t.kind = 'duplicate';
      t.dupOf = dupOf;
    } else {
      kept.push({ index: t.index, keys: new Set(notes.map(keyOf)) });
    }
  }
}

export interface RoleSplit {
  warnings: string[];
  lead: number | null;
  bass: number[];
  others: number[];
  drums: number[];
}

export function assignRoles(infos: TrackInfo[], opt: Options): RoleSplit {
  const music = infos.filter((t) => t.kind !== 'empty' && t.kind !== 'duplicate' && !t.isDrums);
  const drums = infos.filter((t) => t.isDrums && t.kind !== 'empty').map((t) => t.index);
  let lead: number | null = null;
  const warnings: string[] = [];
  if (opt.lead !== undefined && !music.some((t) => t.index === opt.lead)) {
    warnings.push(`--lead ${opt.lead}: track ${opt.lead} does not exist or has no melodic notes (see the Tracks list); choosing the lead automatically`);
  }
  if (opt.lead !== undefined && music.some((t) => t.index === opt.lead)) lead = opt.lead;
  else if (music.length) {
    // never pick a bass-like track as the lead while another track exists
    const cands = music.filter((t) => t.hint !== 'bass' && !(t.avg < 50 && music.length > 1));
    const pool = cands.length ? cands : music;
    lead = pool.reduce((a, b) => (b.score > a.score ? b : a)).index;
  }
  const isBassLike = (t: TrackInfo) => t.hint === 'bass' || t.avg < 52 || t.max < 55;
  let bass: number[];
  if (opt.bass) bass = opt.bass.filter((i) => music.some((t) => t.index === i) && i !== lead);
  else bass = music.filter((t) => t.index !== lead && isBassLike(t) && t.poly < 0.6).map((t) => t.index);
  const others = music.filter((t) => t.index !== lead && !bass.includes(t.index)).map((t) => t.index);
  for (const t of infos) {
    if (t.kind === 'empty' || t.kind === 'duplicate') continue;
    t.kind = t.isDrums ? 'drums' : t.index === lead ? 'lead' : bass.includes(t.index) ? 'bass' : 'other';
  }
  return { warnings, lead, bass, others, drums };
}

// ---- lines ---------------------------------------------------------------------------------------------

export function clusterByStart(notes: Item[], tolMs: number): Item[][] {
  const s = [...notes].sort((a, b) => a.start - b.start || b.midi - a.midi);
  const out: Item[][] = [];
  for (const n of s) {
    const g = out[out.length - 1];
    if (g && n.start - g[0].start <= tolMs) g.push(n);
    else out.push([n]);
  }
  return out;
}

interface State {
  score: number;
  note: Item | null; // null = skipped (no note of this line here)
  lastPitch: number | null;
  lastTime: number;
  back: number;
}

// Settings of the line search (exported so they can be measured and tuned).
export const LINE_PARAMS = {
  skip: 0.9, // cost of leaving a group of notes out of the line
  topW: 1.5, // cost per octave for taking a note below the highest note of its group (skyline prior)
  topCap: 12, // semitones: a note further below the top than this costs no more (a lone high ornament should not sink the melody)
  topBonus: 0.8, // small bonus for the highest note of a group
  leapW: 1.0, // scale of the cost of jumping between consecutive chosen notes
  underPen: 3, // cost of a note that starts under a clearly higher note that is still sounding
  lowReg: 2.5, // cost of a note far below the register of the upper voice (it is accompaniment, not melody)
  lowBelow: 15, // semitones below that register
};

// Choose at most one note per cluster so that the chosen notes make a smooth line on top.
// Returns the chosen notes (monophonic, trimmed so a note ends where the next begins).
export function extractTopLine(clusters: Item[][], useRegister = true): Item[] {
  if (!clusters.length) return [];
  const P = LINE_PARAMS;
  const SKIP = P.skip;
  // A note that begins while a clearly higher note (started earlier) is still sounding is accompaniment, not the top line:
  // the left hand of a piano sits under a held melody note. The highest note of a chord is the default choice (skyline prior);
  // the further a note lies below the top of its group, the more it costs, so the line only dips when that is much smoother.
  const all = clusters.flat().sort((a, b) => a.start - b.start);
  const under = new Map<Item, number>();
  const active: Item[] = [];
  for (const n of all) {
    for (let i = active.length - 1; i >= 0; i--) if (active[i].end <= n.start + 60) active.splice(i, 1);
    let above = 0;
    for (const a of active) if (a.start <= n.start - 40 && a.midi > n.midi) above = Math.max(above, a.midi - n.midi);
    under.set(n, above);
    active.push(n);
  }
  const clusterTop = new Map<Item, number>();
  for (const cl of clusters) {
    const top = cl.reduce((a, b) => (b.midi > a.midi ? b : a));
    for (const n of cl) clusterTop.set(n, top.midi);
  }
  // The register of the upper voice: the 70th percentile of the highest notes of all note groups. A note far below it is accompaniment
  // (the left hand) unless the melody dips into it from above: a single note that follows a note in the register within 0.6 s and 9 semitones.
  const tops = [...clusterTop.values()].sort((a, b) => a - b);
  const register = tops.length && useRegister ? tops[Math.floor(tops.length * 0.7)] : 0; // 0 = rule off (a single-note track has no left hand)
  const sal = (n: Item) => {
    const top = clusterTop.get(n) ?? n.midi;
    return (
      2.0 * clamp((n.midi - 36) / 60, 0, 1.2) +
      0.7 * (n.vel / 127) +
      0.5 * Math.min(1, (n.end - n.start) / 1000) +
      (n.midi === top ? P.topBonus : 0) -
      P.topW * (Math.min(P.topCap, top - n.midi) / 12) -
      ((under.get(n) ?? 0) > 9 ? P.underPen : 0) -
      (n.midi < register - P.lowBelow ? P.lowReg : 0)
    );
  };
  const trans = (last: number | null, lastT: number, n: Item) => {
    if (last === null) return 0;
    const d = Math.abs(n.midi - last);
    const gapSec = Math.max(0, n.start - lastT) / 1000;
    const k = gapSec > 2 ? 0.25 : 1; // after a long rest a new phrase may start anywhere
    const pen = d <= 12 ? (d / 12) * 2.0 : 2.0 + ((d - 12) / 12) * 4.0;
    let t = -pen * k * P.leapW;
    // a dip of the melody below the register: only the first note after a note inside the register is forgiven
    if (n.midi < register - P.lowBelow && last >= register - P.lowBelow && gapSec <= 0.6 && d <= 9) t += P.lowReg;
    return t;
  };
  const layers: State[][] = [];
  for (let j = 0; j < clusters.length; j++) {
    const cl = clusters[j];
    const prev = j > 0 ? layers[j - 1] : null;
    const cur: State[] = [];
    for (let i = 0; i <= cl.length; i++) {
      const note = i < cl.length ? cl[i] : null;
      let best = -Infinity;
      let bi = -1;
      let bLast: number | null = null;
      let bTime = 0;
      if (!prev) {
        best = note ? sal(note) : -SKIP;
        bLast = note ? note.midi : null;
        bTime = note ? note.end : 0;
      } else {
        for (let p = 0; p < prev.length; p++) {
          const ps = prev[p];
          const s = ps.score + (note ? sal(note) + trans(ps.lastPitch, ps.lastTime, note) : -SKIP);
          if (s > best) {
            best = s;
            bi = p;
            bLast = note ? note.midi : ps.lastPitch;
            bTime = note ? note.end : ps.lastTime;
          }
        }
      }
      cur.push({ score: best, note, lastPitch: bLast, lastTime: bTime, back: bi });
    }
    layers.push(cur);
  }
  let bi = 0;
  const last = layers[layers.length - 1];
  for (let i = 1; i < last.length; i++) if (last[i].score > last[bi].score) bi = i;
  const out: Item[] = [];
  for (let j = layers.length - 1; j >= 0; j--) {
    const st = layers[j][bi];
    if (st.note) out.push(st.note);
    bi = st.back;
    if (bi < 0 && j > 0) break;
  }
  return out.reverse();
}

// A note far below the notes around it is not part of the tune (a left-hand note that became the "top" because the right hand rested).
// Such notes are handed back to the accompaniment instead of being folded up an octave, which would add a jump to the melody.
export function splitLowOutliers(line: Item[], below = 14, half = 10): { keep: Item[]; demoted: Item[] } {
  const s = [...line].sort((a, b) => a.start - b.start);
  const keep: Item[] = [];
  const demoted: Item[] = [];
  for (let i = 0; i < s.length; i++) {
    const w = s.slice(Math.max(0, i - half), Math.min(s.length, i + half + 1)).map((n) => n.midi).sort((a, b) => a - b);
    const median = w[Math.floor(w.length / 2)];
    if (s[i].midi < median - below) demoted.push(s[i]);
    else keep.push(s[i]);
  }
  return { keep, demoted };
}

// Make a line monophonic: a note ends where the next one begins.
export function trimLine(line: Item[]): Item[] {
  const s = [...line].sort((a, b) => a.start - b.start);
  for (let i = 0; i + 1 < s.length; i++) if (s[i].end > s[i + 1].start) s[i].end = s[i + 1].start;
  return s.filter((n) => n.end > n.start);
}

export interface Lines {
  doublesDropped: number; // counter-line and chord notes left out because melody or bass already plays that note
  melody: Item[];
  bass: Item[];
  counter: Item[]; // top line of each other track
  inner: Item[]; // everything else
  info: TrackInfo[];
  split: RoleSplit;
  singleTrackSplit: boolean;
}

function lowestPerCluster(notes: Item[], maxPitch: number): { bass: Item[]; rest: Item[] } {
  const bass: Item[] = [];
  const rest: Item[] = [];
  for (const cl of clusterByStart(notes, 25)) {
    const low = cl.reduce((a, b) => (b.midi < a.midi ? b : a));
    if (low.midi <= maxPitch) bass.push(low);
    for (const n of cl) if (n !== low || low.midi > maxPitch) rest.push(n);
  }
  return { bass, rest };
}

export function buildLines(tracks: InTrack[], opt: Options): Lines {
  const info = tracks.map((t, i) => analyzeTrack(t, i));
  scoreTracks(info);
  markDuplicateTracks(tracks, info);
  const split = assignRoles(info, opt);
  const melody: Item[] = [];
  const bass: Item[] = [];
  const counter: Item[] = [];
  const inner: Item[] = [];
  let singleTrackSplit = false;

  const tag = (items: Item[], role: Role, line: number) => {
    for (const it of items) {
      it.role = role;
      it.line = line;
    }
  };

  if (split.lead !== null) {
    const all = toItems(tracks[split.lead], split.lead, opt.minNoteMs);
    const li = info[split.lead];
    const picked = trimLine(extractTopLine(clusterByStart(all, 25), li.poly > 0.15));
    const { keep: chosen } = splitLowOutliers(picked);
    const chosenSet = new Set(chosen);
    tag(chosen, 'melody', split.lead);
    melody.push(...chosen);
    const rest = all.filter((n) => !chosenSet.has(n));
    if (rest.length) {
      // a lead track that held chords: its low notes are the bass when no bass track exists
      const noBassTrack = split.bass.length === 0;
      if (noBassTrack && li.poly > 0.15) {
        singleTrackSplit = true;
        const { bass: b, rest: r } = lowestPerCluster(rest, 59);
        const bl = trimLine(b);
        tag(bl, 'bass', split.lead);
        bass.push(...bl);
        const blSet = new Set(bl);
        const keep = r.concat(b.filter((x) => !blSet.has(x)));
        tag(keep, 'inner', -1);
        inner.push(...keep);
      } else {
        tag(rest, 'inner', -1);
        inner.push(...rest);
      }
    }
  }

  if (split.bass.length) {
    // all bass tracks together make one line: the lowest note wherever notes start together
    const all = split.bass.flatMap((bi) => toItems(tracks[bi], bi, opt.minNoteMs));
    const lineId = split.bass[0];
    if (split.bass.length > 1 || split.bass.some((bi) => info[bi].poly > 0.3)) {
      const { bass: b, rest: r } = lowestPerCluster(all, 127);
      const bl = trimLine(b);
      tag(bl, 'bass', lineId);
      bass.push(...bl);
      const blSet = new Set(bl);
      const keep = r.concat(b.filter((x) => !blSet.has(x)));
      tag(keep, 'inner', -1);
      inner.push(...keep);
    } else {
      const bl = trimLine(all);
      tag(bl, 'bass', lineId);
      bass.push(...bl);
    }
  }

  for (const oi of split.others) {
    const all = toItems(tracks[oi], oi, opt.minNoteMs);
    const { keep: chosen } = splitLowOutliers(trimLine(extractTopLine(clusterByStart(all, 25), info[oi].poly > 0.15)));
    const chosenSet = new Set(chosen);
    tag(chosen, 'counter', oi);
    counter.push(...chosen);
    const rest = all.filter((n) => !chosenSet.has(n));
    tag(rest, 'inner', -1);
    inner.push(...rest);
  }

  // drop very short notes of the melodic lines (ornaments); drums are handled elsewhere
  const long = (n: Item) => n.end - n.start >= opt.minNoteMs;
  // a counter-line or chord note that is the same note name as the melody or bass starting at the same moment adds nothing
  // (octave doubling, layered instruments): it would only take a buzzer
  const key = (n: Item) => Math.floor(n.start / 30) * 12 + (n.origMidi % 12);
  const taken = new Set<number>();
  for (const n of [...melody, ...bass]) taken.add(key(n));
  const doubled = (n: Item) => {
    const k = key(n);
    return taken.has(k) || taken.has(k - 12) || taken.has(k + 12); // same 30 ms slot or a neighbour, same note name
  };
  const counterKept = counter.filter(long).filter((n) => !doubled(n));
  const innerKept = inner.filter(long).filter((n) => !doubled(n));
  const doublesDropped = counter.filter(long).length - counterKept.length + inner.filter(long).length - innerKept.length;
  return {
    doublesDropped,
    melody: melody.filter(long),
    bass: bass.filter(long),
    counter: counterKept,
    inner: innerKept,
    info,
    split,
    singleTrackSplit,
  };
}
