// Multi-Track Functional Role Identification, Sectional Lead/Bass Relay, and Smart Drum Extraction.

import { BeatGrid, computeSongVelocityCeiling, normalizeTrackNotes } from './score';
import { buildPhraseWindows, profileStream, StreamProfile } from './structure';
import { drumId, DRUM_RANK, DrumHit, InTrack, Note, Options, SubRole } from './types';
import { extractTrackLeadLine, separatePolyphonicTrack, trimMonophonic } from './voices';

export interface TrackSummary {
  index: number;
  name: string;
  channel: number;
  kind: string;
  notes: number;
  score: number;
  target: string;
  subRole: SubRole;
  duplicateOf?: number;
}

export interface ExtractedParts {
  melody: Note[];
  melodyTrack: number | null;
  bass: Note[];
  counter: Note[];
  inner: Note[];
  drums: DrumHit[];
  rawDrumTotal: number;
  tracks: TrackSummary[];
  singleTrackSplit: boolean;
  relayTrackIds: number[];
}

const LEAD_HINT = /vocal|voice|melod|lead|solo|sing|uta|main|soprano|violin|flute|oboe|clarinet|ocarina|whistle|chiff|chant/i;
const BRASS_SOLO_HINT = /trumpet|trombone|sax/i;
const WAVE_LEAD_HINT = /square|saw/i;
const BASS_HINT = /\bbass|contrabass|tuba|sub\b|fretless/i;
const PAD_HINT = /\bpad|string|choir|warm|halo|sweep|atmo|ambient|ensemble|organ/i;
const COMP_HINT = /comp|rhythm|strum|chord|backing|accom/i;
const ARP_HINT = /\barp|ostinato|seq|pluck/i;
const DRUM_HINT = /drum|perc|kit|taiko|cymbal|timpani/i;

function gmLeadBias(program: number): number {
  if (program < 0) return 0;
  if (program >= 80 && program <= 87) return 2.2;
  if (program >= 56 && program <= 79) return 1.45;
  if (program >= 40 && program <= 42) return 1.1;
  if (program >= 24 && program <= 31) return 0.35;
  if (program >= 0 && program <= 7) return 0.45;
  if (program >= 8 && program <= 15) return 0.55;
  if (program >= 88 && program <= 103) return -1.65;
  if (program >= 48 && program <= 55) return -1.15;
  if (program >= 32 && program <= 39) return -2.1;
  return 0;
}

function gmBassBias(program: number): number {
  if (program >= 32 && program <= 39) return 2.8;
  if (program === 43 || program === 58) return 2.1;
  if (program >= 80 && program <= 95) return -1.2;
  return 0;
}

function cleanDrums(rawHits: DrumHit[], grid: BeatGrid): DrumHit[] {
  if (rawHits.length === 0) return [];
  const sorted = [...rawHits].sort((a, b) => a.time - b.time);

  const clustered: DrumHit[] = [];
  let i = 0;
  while (i < sorted.length) {
    let best = sorted[i];
    let j = i + 1;
    while (j < sorted.length && sorted[j].time - sorted[i].time <= 0.025) {
      const rCand = DRUM_RANK[sorted[j].drum];
      const rBest = DRUM_RANK[best.drum];
      if (rCand > rBest || (rCand === rBest && sorted[j].vel > best.vel)) {
        best = sorted[j];
      }
      j++;
    }
    clustered.push({ ...best });
    i = j;
  }

  const out: DrumHit[] = [];
  let lastCrashTime = -10;
  for (const h of clustered) {
    if (out.length > 0 && h.time - out[out.length - 1].time < 0.050) {
      const prev = out[out.length - 1];
      if (DRUM_RANK[h.drum] > DRUM_RANK[prev.drum] + 1) {
        out[out.length - 1] = h;
      }
      continue;
    }
    // Restrict 260ms crash/open-hat (drum 4) to real bar downbeat accents >= 1.8s apart
    if (h.drum === 4) {
      const mw = grid.metricWeight(h.time);
      if (mw >= 0.72 && h.time - lastCrashTime >= 1.8) {
        h.accent = true;
        lastCrashTime = h.time;
      } else {
        h.drum = 2; // crisp 30ms closed hat
      }
    }
    out.push(h);
  }
  return out;
}

interface RawTrack {
  summary: TrackSummary;
  program: number;
  label: string;
  notes: Note[];
  profile: StreamProfile;
  avgVel: number;
  harmonyTwinOf?: number;
}

function countOctaveSyncHits(ref: Note[], cand: Note[]): number {
  let ai = 0;
  let hits = 0;
  for (const nb of cand) {
    while (ai < ref.length && ref[ai].start < nb.start - 0.032) ai++;
    for (let k = ai; k < ref.length && ref[k].start <= nb.start + 0.032; k++) {
      const diff = Math.abs(ref[k].midi - nb.midi);
      if (
        (diff === 0 || diff === 12 || diff === 24) &&
        Math.abs((ref[k].end - ref[k].start) - (nb.end - nb.start)) <= Math.max(0.12, 0.5 * (nb.end - nb.start))
      ) {
        hits++;
        break;
      }
    }
  }
  return hits;
}

function isDuplicateOrOctaveCopy(a: Note[], b: Note[]): boolean {
  if (b.length === 0 || a.length < b.length * 0.72) return false;
  const hits = countOctaveSyncHits(a, b);
  return hits / b.length >= 0.88 && b.length / a.length >= 0.72;
}

function isPartialOctaveOstinatoCopy(longer: RawTrack, shorter: RawTrack): boolean {
  if (shorter.notes.length < 24 || longer.notes.length < shorter.notes.length * 1.15) return false;
  if (longer.profile.ostinatoScore < 0.48 || shorter.profile.ostinatoScore < 0.48) return false;
  if (longer.profile.density < 4.2 || shorter.profile.density < 4.2) return false;
  const hits = countOctaveSyncHits(longer.notes, shorter.notes);
  return hits / shorter.notes.length >= 0.84;
}

function detectHarmonyTwin(master: RawTrack, sub: RawTrack): boolean {
  if (sub.notes.length < 24 || master.notes.length < sub.notes.length * 1.05) return false;
  if (master.notes.length < sub.notes.length * 1.2 && master.avgVel < sub.avgVel * 1.25) return false;
  let ai = 0;
  let syncHits = 0;
  let samePcHits = 0;
  for (const nb of sub.notes) {
    while (ai < master.notes.length && master.notes[ai].start < nb.start - 0.035) ai++;
    for (let k = ai; k < master.notes.length && master.notes[k].start <= nb.start + 0.035; k++) {
      syncHits++;
      if ((((master.notes[k].midi - nb.midi) % 12) + 12) % 12 === 0) samePcHits++;
      break;
    }
  }
  return syncHits / sub.notes.length >= 0.74 && samePcHits / Math.max(1, syncHits) < 0.45;
}

export function extractParts(inTracks: InTrack[], grid: BeatGrid, opts: Options): ExtractedParts {
  const rawDrumHits: DrumHit[] = [];
  const rawTracks: RawTrack[] = [];
  const seenDrumKeys = new Set<string>();
  const velCeiling = computeSongVelocityCeiling(inTracks);

  inTracks.forEach((t, i) => {
    if (!t.notes || t.notes.length === 0) return;
    const prog = t.program ?? -1;
    const label = `${t.name || ''} ${t.instrument || ''}`.trim();
    const isPerc = Boolean(t.percussion) || t.channel === 9 || (DRUM_HINT.test(label) && !LEAD_HINT.test(label) && prog >= 112);

    if (isPerc) {
      for (const n of t.notes) {
        if (!(n.duration > 0)) continue;
        const k = `${Math.round(n.time * 1000)}:${n.midi}`;
        if (seenDrumKeys.has(k)) continue;
        seenDrumKeys.add(k);
        rawDrumHits.push({ time: n.time, drum: drumId(n.midi), vel: Math.max(0.1, Math.min(1, n.velocity / 127)) });
      }
      rawTracks.push({
        summary: {
          index: i,
          name: t.name || `Track ${i + 1}`,
          channel: t.channel,
          kind: 'drums',
          notes: t.notes.length,
          score: 0,
          target: opts.drums ? 'DRUMS' : 'unused (drums off)',
          subRole: opts.drums ? 'drums' : 'unused',
        },
        program: prog,
        label,
        notes: [],
        profile: profileStream([], grid),
        avgVel: 0.8,
      });
      return;
    }

    const norm = normalizeTrackNotes(t.notes, i, opts.minNoteMs, velCeiling, t.pedals);
    if (norm.length === 0) return;
    const prof = profileStream(norm, grid);
    rawTracks.push({
      summary: {
        index: i,
        name: t.name || `Track ${i + 1}`,
        channel: t.channel,
        kind: prof.polyphonyRatio > 0.25 ? 'chords' : 'line',
        notes: norm.length,
        score: Number(prof.melodicScore.toFixed(2)),
        target: 'unused',
        subRole: 'unused',
      },
      program: prog,
      label,
      notes: norm,
      profile: prof,
      avgVel: norm.reduce((s, x) => s + x.vel, 0) / norm.length,
    });
  });

  const pitched = rawTracks.filter((t) => t.summary.kind !== 'drums' && t.notes.length > 0);
  const cleanedDrums = opts.drums ? cleanDrums(rawDrumHits, grid) : [];

  if (pitched.length === 0) {
    return {
      melody: [],
      melodyTrack: null,
      bass: [],
      counter: [],
      inner: [],
      drums: cleanedDrums,
      rawDrumTotal: rawDrumHits.length,
      tracks: rawTracks.map((r) => r.summary),
      singleTrackSplit: false,
      relayTrackIds: [],
    };
  }

  // ---- SINGLE-TRACK POLYPHONIC ARRANGEMENT (Piano / Solo Reduction) ----
  if (pitched.length === 1) {
    const only = pitched[0];
    only.summary.target = 'MELODY (single-track split)';
    only.summary.subRole = 'lead';

    if (only.profile.polyphonyRatio < 0.05) {
      only.summary.target = 'MELODY';
      return {
        melody: trimMonophonic(only.notes, 0.008),
        melodyTrack: only.summary.index,
        bass: [],
        counter: [],
        inner: [],
        drums: cleanedDrums,
        rawDrumTotal: rawDrumHits.length,
        tracks: rawTracks.map((r) => r.summary),
        singleTrackSplit: false,
        relayTrackIds: [],
      };
    }

    const sep = separatePolyphonicTrack(only.notes, grid);
    return {
      melody: sep.melody,
      melodyTrack: only.summary.index,
      bass: sep.bass,
      counter: sep.counter,
      inner: sep.inner,
      drums: cleanedDrums,
      rawDrumTotal: rawDrumHits.length,
      tracks: rawTracks.map((r) => r.summary),
      singleTrackSplit: sep.bass.length > 0 || sep.inner.length > 0,
      relayTrackIds: [],
    };
  }

  // ---- MULTI-TRACK ENSEMBLE ROLE ANALYSIS ----
  const forcedBassSet = new Set(opts.bass || []);
  const layerFitness = (t: RawTrack) =>
    -Math.abs(t.profile.medianPitch - 69) * 0.10 + t.avgVel * 1.6 + Math.min(0.4, t.notes.length * 0.0003);

  for (let i = 0; i < pitched.length; i++) {
    const ti = pitched[i];
    if (ti.summary.duplicateOf !== undefined) continue;
    for (let j = 0; j < i; j++) {
      const tj = pitched[j];
      if (tj.summary.duplicateOf !== undefined) continue;
      const fullCopy = isDuplicateOrOctaveCopy(tj.notes, ti.notes) || isDuplicateOrOctaveCopy(ti.notes, tj.notes);
      const partialArpCopy =
        !fullCopy &&
        (isPartialOctaveOstinatoCopy(tj, ti) || isPartialOctaveOstinatoCopy(ti, tj));
      if (!fullCopy && !partialArpCopy) continue;

      const tiForced = ti.summary.index === opts.lead || forcedBassSet.has(ti.summary.index);
      const tjForced = tj.summary.index === opts.lead || forcedBassSet.has(tj.summary.index);
      if (tiForced && tjForced) continue;

      // Keep the fuller stream for partial arpeggio copies, or significantly louder/brighter lead layer for full octave copies
      const preferLater =
        tiForced ||
        (!tjForced &&
          ((partialArpCopy && ti.notes.length > tj.notes.length) ||
            (fullCopy && layerFitness(ti) > layerFitness(tj) + 0.35)));

      if (preferLater) {
        tj.summary.duplicateOf = ti.summary.index;
        tj.summary.subRole = 'duplicate';
        tj.summary.target = `unused (same notes as track #${ti.summary.index})`;
      } else {
        ti.summary.duplicateOf = tj.summary.index;
        ti.summary.subRole = 'duplicate';
        ti.summary.target = `unused (same notes as track #${tj.summary.index})`;
        break;
      }
    }
  }

  const active = pitched.filter((t) => t.summary.duplicateOf === undefined);
  const songDur = Math.max(1, grid.duration);

  // Score Bass Candidates (rejects high-register synth-bass patches & fast wide 16th-note arpeggiators)
  const scoreBass = (t: RawTrack): number => {
    const p = t.profile;
    if (p.medianPitch > 57 || p.p10Pitch > 55) return -1e6;
    if (p.polyphonyRatio > 0.55) return -1e6;
    const depthBonus = Math.max(0, (55 - p.medianPitch) * 0.28) + Math.max(0, (48 - p.p10Pitch) * 0.20);
    const coverage = Math.min(1, p.activeSpanSec / (songDur * 0.75)) * 2.2;
    const hint = (BASS_HINT.test(t.label) ? 2.6 : 0) + gmBassBias(t.program) - (LEAD_HINT.test(t.label) ? 2.5 : 0);
    const monoBonus = (1 - p.polyphonyRatio) * 1.6;
    const velBonus = t.avgVel * 1.1;
    const arpPen = p.wideBeatArpRatio > 0.35 && p.density > 5.5 ? -4.2 * p.wideBeatArpRatio : 0;
    return depthBonus + coverage + hint + monoBonus + velBonus + arpPen;
  };

  const bassSelected: RawTrack[] = [];
  if (opts.bass && opts.bass.length > 0) {
    for (const bi of opts.bass) {
      const found = active.find((t) => t.summary.index === bi);
      if (found) bassSelected.push(found);
    }
  } else {
    let bestCand: RawTrack | undefined;
    let bestB = -1e5;
    for (const t of active) {
      if (t.summary.index === opts.lead) continue;
      const sc = scoreBass(t);
      if (sc > bestB && sc > 1.5) {
        bestB = sc;
        bestCand = t;
      }
    }
    if (bestCand) bassSelected.push(bestCand);
  }
  for (const bt of bassSelected) {
    bt.summary.target = 'BASS';
    bt.summary.subRole = 'bass';
  }

  // Detect homorhythmic parallel-interval harmony twins (e.g. lower-3rd backing vocal/square twin under main lead!)
  const nonBassActive = active.filter((t) => !bassSelected.includes(t));
  for (const sub of nonBassActive) {
    if (sub.summary.index === opts.lead) continue;
    for (const master of nonBassActive) {
      if (master === sub || master.harmonyTwinOf !== undefined) continue;
      if (detectHarmonyTwin(master, sub)) {
        sub.harmonyTwinOf = master.summary.index;
        break;
      }
    }
  }

  // Score Lead Melody Candidates
  const EXPLICIT_MELODY_TITLE = /main\s*melod|lead\s*melod|\bmelod(y|ies)\b|\bvocal|\bvoice|\buta\b/i;
  const hasLoudForeground = nonBassActive.some((o) => o.profile.medianPitch >= 58 && o.avgVel >= 0.72 && o.notes.length >= 80);

  const scoreLead = (t: RawTrack): number => {
    const p = t.profile;
    if (p.medianPitch < 47 && active.some((o) => o !== t && o.profile.medianPitch >= 55)) return -1e5;
    const rawTitle = t.summary.name || '';
    const explicitMelodyTitle = EXPLICIT_MELODY_TITLE.test(rawTitle) && !ARP_HINT.test(rawTitle);
    const isArpNamed = ARP_HINT.test(rawTitle);
    const isBassNamed = BASS_HINT.test(rawTitle) || (p.medianPitch < 58 && BASS_HINT.test(t.label));
    // Brass/sax are solo leads ONLY when monophonic and foreground-mixed; quiet/polyphonic horns are backing stabs!
    const isBrassSolo = BRASS_SOLO_HINT.test(t.label) && p.polyphonyRatio < 0.15 && t.avgVel >= 0.55;
    const isQuietBacking = hasLoudForeground && t.avgVel < 0.45;
    const hasLeadWord =
      explicitMelodyTitle ||
      LEAD_HINT.test(rawTitle) ||
      isBrassSolo ||
      (!isArpNamed && !isBassNamed && !COMP_HINT.test(t.label) && (LEAD_HINT.test(t.label) || WAVE_LEAD_HINT.test(t.label)));

    const nameHint =
      (explicitMelodyTitle ? 4.8 : hasLeadWord ? 2.4 : 0) -
      (isBassNamed ? 2.4 : 0) -
      (PAD_HINT.test(rawTitle) ? 1.7 : 0) -
      (COMP_HINT.test(rawTitle) ? 1.2 : 0) -
      (isArpNamed ? 2.8 : 0);
    const rawGm = gmLeadBias(t.program);
    // Monophonic foreground polysynth (prog 88..95 with poly < 0.08 and high velocity) is a synth lead, not a chord pad!
    const monoSynthLead = t.program >= 88 && t.program <= 95 && p.polyphonyRatio < 0.08 && t.avgVel >= 0.70;
    const gmHint = isArpNamed
      ? 0
      : explicitMelodyTitle || monoSynthLead
        ? Math.max(0.4, rawGm)
        : BRASS_SOLO_HINT.test(t.label) && !isBrassSolo
          ? -0.5
          : rawGm;
    const coverage = Math.min(1, p.activeSpanSec / (songDur * 0.65)) * 2.4;
    const velScore = t.avgVel * 2.4;
    const regBonus = p.medianPitch >= 58 && p.medianPitch <= 80 ? 0.9 : p.medianPitch < 55 ? -1.4 : 0;
    const backingPen = isQuietBacking ? -3.2 : 0;
    const polyAdjust = p.polyphonyRatio > 0.65 ? -0.65 : (1 - p.polyphonyRatio) * 0.85;
    const twinPen = t.harmonyTwinOf !== undefined ? -4.5 : 0;
    return p.melodicScore * 1.35 + nameHint + gmHint + coverage + velScore + regBonus + backingPen + polyAdjust + twinPen;
  };

  for (const t of active) {
    t.summary.score = Number(scoreLead(t).toFixed(2));
  }

  let leadPrimary: RawTrack | undefined;
  const nonBass = active.filter((t) => !bassSelected.includes(t));
  if (opts.lead !== undefined) {
    leadPrimary = active.find((t) => t.summary.index === opts.lead);
  } else if (nonBass.length > 0) {
    leadPrimary = [...nonBass].sort((a, b) => scoreLead(b) - scoreLead(a))[0];
  } else {
    leadPrimary = active[0];
  }

  if (!leadPrimary) {
    return {
      melody: [], melodyTrack: null, bass: [], counter: [], inner: [],
      drums: cleanedDrums, rawDrumTotal: rawDrumHits.length,
      tracks: rawTracks.map((r) => r.summary), singleTrackSplit: false, relayTrackIds: [],
    };
  }

  leadPrimary.summary.target = 'MELODY';
  leadPrimary.summary.subRole = 'lead';

  const primaryLeadSplit =
    leadPrimary.profile.polyphonyRatio > 0.08
      ? extractTrackLeadLine(leadPrimary.notes)
      : { lead: trimMonophonic(leadPrimary.notes), leftoverInner: [] as Note[] };

  let melodyNotes: Note[] = [...primaryLeadSplit.lead];
  const innerPool = new Map<number, Note[]>();
  if (primaryLeadSplit.leftoverInner.length > 0) {
    innerPool.set(leadPrimary.summary.index, primaryLeadSplit.leftoverInner);
  }

  const others = active.filter((t) => t !== leadPrimary && !bassSelected.includes(t));
  for (const t of others) {
    innerPool.set(t.summary.index, [...t.notes]);
  }

  // Phrase-Aligned Sectional Lead Relay (when --lead is automatic)
  const allEnsembleNotes = active.flatMap((t) => t.notes);
  const phraseWins = buildPhraseWindows(allEnsembleNotes, grid);
  const relayUsed = new Set<number>();

  if (opts.lead === undefined && others.length > 0) {
    let w = 0;
    while (w < phraseWins.length) {
      const hasPrimary = (ws: number, we: number) =>
        primaryLeadSplit.lead.some((n) => Math.min(n.end, we) - Math.max(n.start, ws) >= 0.08);

      if (hasPrimary(phraseWins[w].start, phraseWins[w].end)) {
        w++;
        continue;
      }
      const gapStart = phraseWins[w].start;
      let wEnd = w;
      while (wEnd + 1 < phraseWins.length && !hasPrimary(phraseWins[wEnd + 1].start, phraseWins[wEnd + 1].end)) {
        wEnd++;
      }
      const gapEnd = phraseWins[wEnd].end;

      if (gapEnd - gapStart >= 2.2) {
        const prevPrimary = [...primaryLeadSplit.lead].reverse().find((n) => n.end <= gapStart + 0.15);
        const nextPrimary = primaryLeadSplit.lead.find((n) => n.start >= gapEnd - 0.15);
        const safeStart = prevPrimary ? Math.max(gapStart, prevPrimary.end + 0.03) : gapStart;
        const safeEnd = nextPrimary ? Math.min(gapEnd, nextPrimary.start - 0.03) : gapEnd;

        if (safeEnd - safeStart >= 1.8) {
          const chunkSize = 2;
          for (let cw = w; cw <= wEnd; cw += chunkSize) {
            const cStart = Math.max(safeStart, phraseWins[cw].start);
            const cEnd = Math.min(safeEnd, phraseWins[Math.min(wEnd, cw + chunkSize - 1)].end);
            if (cEnd - cStart < 1.5) continue;

            const pickBestRelay = (minMedianPitch: number): RawTrack | undefined => {
              let best: RawTrack | undefined;
              let bestSc = -1e5;
              for (const cand of others) {
                if (ARP_HINT.test(cand.label) || cand.harmonyTwinOf !== undefined) continue;
                const pool = innerPool.get(cand.summary.index) || [];
                const winNotes = pool.filter((n) => n.start >= cStart - 0.02 && n.start < cEnd - 0.02);
                if (winNotes.length < 3) continue;
                const winProf = profileStream(winNotes, grid);
                if (winProf.medianPitch < minMedianPitch) continue;
                if (winProf.pitchEntropy < 0.22 && winNotes.length >= 4) continue;
                if (winProf.avgDur > 2.2 && winNotes.length < 5) continue;
                if (winProf.ostinatoScore >= 0.68 && winProf.density >= 5.5) continue;

                const sc = winProf.melodicScore * 1.3 + Math.max(-2, scoreLead(cand)) * 0.45;
                if (sc > bestSc && sc > 1.2) {
                  bestSc = sc;
                  best = cand;
                }
              }
              return best;
            };

            // Prefer standard treble/mid lead register (>= 51), falling back to solo baritone/guitar intro riffs (>= 44)
            // when NO treble track is active in this window (e.g. Makeine 0..22s Distortion Guitar intro riff!).
            const bestCand = pickBestRelay(51) ?? pickBestRelay(44);

            if (bestCand) {
              const pool = innerPool.get(bestCand.summary.index) || [];
              const inWin = pool.filter((n) => n.start >= cStart - 0.02 && n.start < cEnd - 0.02);
              const outWin = pool.filter((n) => !(n.start >= cStart - 0.02 && n.start < cEnd - 0.02));
              const extracted = extractTrackLeadLine(inWin);
              if (extracted.lead.length >= 2) {
                for (const ln of extracted.lead) {
                  const clampedEnd = Math.min(ln.end, cEnd);
                  if (clampedEnd - ln.start >= 0.025) {
                    melodyNotes.push({ ...ln, end: clampedEnd, sourceTrack: bestCand.summary.index });
                  }
                }
                innerPool.set(bestCand.summary.index, [...outWin, ...extracted.leftoverInner].sort((a, b) => a.start - b.start));
                relayUsed.add(bestCand.summary.index);
              }
            }
          }
        }
      }
      w = wEnd + 1;
    }

    // Part B: Konzertmeister Foreground Takeover!
    // When two instruments trade lead vs sparse chordal accompaniment across sections (e.g. Imawanokiwa 75..105s & 145..185s
    // where #2 drops to sparse <= 1.6 notes/s backing while #1 Grand Piano plays a blazing 4.5 notes/s foreground melody),
    // hand the lead baton to the true foreground soloist and demote the primary track's sparse chords to innerPool!
    for (let cw = 0; cw < phraseWins.length; cw++) {
      const cStart = phraseWins[cw].start;
      const cEnd = phraseWins[cw].end;
      const spanDur = cEnd - cStart;
      if (spanDur < 3.0) continue;

      const primInSpan = melodyNotes.filter(
        (n) => n.sourceTrack === leadPrimary.summary.index && n.start >= cStart - 0.02 && n.start < cEnd - 0.02,
      );
      if (primInSpan.length === 0) continue; // already handled by silent-gap relay above
      const primDensity = primInSpan.length / spanDur;
      if (primDensity > 1.75) continue; // primary lead is actively singing; never interrupt!

      const primProf = profileStream(primInSpan, grid);
      const primAvgVel = primInSpan.reduce((s, x) => s + x.vel, 0) / primInSpan.length;

      let takeoverCand: RawTrack | undefined;
      let takeoverScore = -1e5;
      for (const cand of others) {
        if (ARP_HINT.test(cand.label) || PAD_HINT.test(cand.label) || cand.harmonyTwinOf !== undefined) continue;
        const pool = innerPool.get(cand.summary.index) || [];
        const candInSpan = pool.filter((n) => n.start >= cStart - 0.02 && n.start < cEnd - 0.02);
        if (candInSpan.length < Math.max(10, primInSpan.length * 2.1)) continue;
        const extracted = extractTrackLeadLine(candInSpan);
        const leadDensity = extracted.lead.length / spanDur;
        if (leadDensity < 2.6 || extracted.lead.length < primInSpan.length * 1.85) continue;
        const candProf = profileStream(extracted.lead, grid);
        const candAvgVel = extracted.lead.reduce((s, x) => s + x.vel, 0) / extracted.lead.length;
        if (candProf.medianPitch < 56 || candProf.ostinatoScore >= 0.62) continue;
        if (candProf.melodicScore < primProf.melodicScore + 0.35) continue;
        if (candAvgVel < primAvgVel * 0.78) continue;

        const sc = candProf.melodicScore * 1.4 + leadDensity * 0.25 + candAvgVel;
        if (sc > takeoverScore) {
          takeoverScore = sc;
          takeoverCand = cand;
        }
      }

      if (takeoverCand) {
        const pool = innerPool.get(takeoverCand.summary.index) || [];
        const inWin = pool.filter((n) => n.start >= cStart - 0.02 && n.start < cEnd - 0.02);
        const outWin = pool.filter((n) => !(n.start >= cStart - 0.02 && n.start < cEnd - 0.02));
        const extracted = extractTrackLeadLine(inWin);

        // Demote primary's sparse accompaniment notes in [cStart, cEnd] to primary's innerPool
        const primKeep: Note[] = [];
        const primDemoted: Note[] = [...(innerPool.get(leadPrimary.summary.index) || [])];
        for (const mn of melodyNotes) {
          if (mn.sourceTrack === leadPrimary.summary.index && mn.start >= cStart - 0.02 && mn.start < cEnd - 0.02) {
            primDemoted.push(mn);
          } else {
            primKeep.push(mn);
          }
        }
        melodyNotes = primKeep;
        innerPool.set(leadPrimary.summary.index, primDemoted.sort((a, b) => a.start - b.start));

        for (const ln of extracted.lead) {
          const clampedEnd = Math.min(ln.end, cEnd);
          if (clampedEnd - ln.start >= 0.025) {
            melodyNotes.push({ ...ln, end: clampedEnd, sourceTrack: takeoverCand.summary.index });
          }
        }
        innerPool.set(takeoverCand.summary.index, [...outWin, ...extracted.leftoverInner].sort((a, b) => a.start - b.start));
        relayUsed.add(takeoverCand.summary.index);
      }
    }

    melodyNotes = trimMonophonic(melodyNotes);
  }

  // Build Bass Stream + Polyphonic Left-Hand Bass Relay (preserving upper chord tones of polyphonic bass tracks!)
  const rawBassMerged: Note[] = [];
  for (const bt of bassSelected) {
    if (bt.profile.polyphonyRatio > 0.12) {
      const sep = separatePolyphonicTrack(bt.notes, grid);
      rawBassMerged.push(...sep.bass);
      const upperLeftover = [...sep.inner, ...sep.melody].sort((a, b) => a.start - b.start);
      if (upperLeftover.length > 0) {
        innerPool.set(bt.summary.index, upperLeftover);
        bt.summary.target = 'BASS + CHORDS';
      }
    } else {
      rawBassMerged.push(...bt.notes);
    }
  }
  let bassNotes: Note[] = trimMonophonic(rawBassMerged);

  if (!opts.bass || opts.bass.length === 0) {
    const bassProviders = others
      .filter(
        (t) =>
          t.profile.p10Pitch <= 49 &&
          (t.profile.pitchSpan >= 16 ||
            (t.profile.medianPitch <= 53 && (t.profile.wideBeatArpRatio <= 0.35 || t.profile.density <= 5.5))),
      )
      .sort((a, b) => a.profile.p10Pitch - b.profile.p10Pitch || b.avgVel - a.avgVel);

    for (const provider of bassProviders) {
      const pool = innerPool.get(provider.summary.index) || [];
      const candBass =
        provider.profile.polyphonyRatio <= 0.12
          ? pool.filter((n) => n.midi <= 55)
          : separatePolyphonicTrack(pool, grid).bass.filter((n) => n.midi <= 53);

      if (candBass.length > 0) {
        const relayedBass: Note[] = [...bassNotes];
        const consumedStarts = new Set<Note>();

        for (const cb of candBass) {
          const overlappingPrimary = relayedBass.filter((bn) => Math.min(bn.end, cb.end) - Math.max(bn.start, cb.start) > 0.04);
          if (overlappingPrimary.length === 0) {
            relayedBass.push(cb);
            consumedStarts.add(cb);
          } else if (
            cb.midi <= 45 &&
            cb.vel >= 0.5 &&
            overlappingPrimary.every((bn) => bn.midi >= 50 && bn.vel < 0.38)
          ) {
            for (const weak of overlappingPrimary) {
              const idx = relayedBass.indexOf(weak);
              if (idx >= 0) relayedBass.splice(idx, 1);
            }
            relayedBass.push(cb);
            consumedStarts.add(cb);
          }
        }

        if (consumedStarts.size > 0) {
          bassNotes = trimMonophonic(relayedBass);
          const remainingPool = pool.filter(
            (n) => !candBass.some((cb) => consumedStarts.has(cb) && Math.abs(n.start - cb.start) <= 0.015 && (n.midi === cb.midi || n.midi === cb.midi + 12)),
          );
          innerPool.set(provider.summary.index, remainingPool);
        }
      }
    }
  }

  // Classify Counter-Melody / Ostinato vs Inner Harmony
  let counterTrack: RawTrack | undefined;
  let bestCounterScore = -1e5;
  for (const t of others) {
    const rem = innerPool.get(t.summary.index) || [];
    if (rem.length === 0) {
      if (relayUsed.has(t.summary.index)) {
        t.summary.target = 'MELODY RELAY';
        t.summary.subRole = 'lead_relay';
      }
      continue;
    }
    const p = profileStream(rem, grid);
    let sub: SubRole = 'pad';
    if (t.harmonyTwinOf !== undefined) sub = 'harmony_twin';
    else if (p.ostinatoScore >= 0.58 && p.polyphonyRatio < 0.25) sub = 'ostinato';
    else if (p.polyphonyRatio < 0.28 && p.melodicScore > 1.4) sub = 'counter';
    else if (p.avgDur < 0.28 || COMP_HINT.test(t.label)) sub = 'rhythmic_comp';

    t.summary.subRole = relayUsed.has(t.summary.index) ? 'lead_relay' : sub;
    t.summary.target = relayUsed.has(t.summary.index)
      ? 'CHORDS + MELODY RELAY'
      : t.harmonyTwinOf !== undefined
        ? `HARMONY TWIN (track #${t.harmonyTwinOf})`
        : 'CHORDS';

    if (p.polyphonyRatio <= 0.35 && p.medianPitch >= 48 && p.medianPitch <= 86) {
      const sc =
        p.melodicScore * 0.9 +
        p.ostinatoScore * 0.8 +
        (1 - p.polyphonyRatio) * 1.2 +
        Math.min(1, p.activeSpanSec / (songDur * 0.5)) * 1.3 -
        (PAD_HINT.test(t.label) ? 1.2 : 0);
      if (sc > bestCounterScore && sc > 1.6) {
        bestCounterScore = sc;
        counterTrack = t;
      }
    }
  }

  let counterNotes: Note[] = [];
  if (counterTrack) {
    const cPool = innerPool.get(counterTrack.summary.index) || [];
    const cSplit = extractTrackLeadLine(cPool);
    counterNotes = trimMonophonic(cSplit.lead);
    innerPool.set(counterTrack.summary.index, cSplit.leftoverInner);
    counterTrack.summary.target = relayUsed.has(counterTrack.summary.index)
      ? 'COUNTER + MELODY RELAY'
      : counterTrack.summary.subRole === 'ostinato'
        ? 'OSTINATO / COUNTER'
        : 'COUNTER-MELODY';
  }

  const innerNotes: Note[] = [];
  for (const list of innerPool.values()) {
    for (const n of list) innerNotes.push(n);
  }
  innerNotes.sort((a, b) => a.start - b.start || a.midi - b.midi);

  return {
    melody: melodyNotes,
    melodyTrack: leadPrimary.summary.index,
    bass: bassNotes,
    counter: counterNotes,
    inner: innerNotes,
    drums: cleanedDrums,
    rawDrumTotal: rawDrumHits.length,
    tracks: rawTracks.map((r) => r.summary),
    singleTrackSplit: false,
    relayTrackIds: [...relayUsed].sort((a, b) => a - b),
  };
}

function buildPolyLowestLine(notes: Note[]): Note[] {
  const sorted = [...notes].sort((a, b) => (a.harmonicStart ?? a.start) - (b.harmonicStart ?? b.start) || a.midi - b.midi);
  const out: Note[] = [];
  let i = 0;
  while (i < sorted.length) {
    const t0 = sorted[i].harmonicStart ?? sorted[i].start;
    const rid = sorted[i].rollId;
    out.push(sorted[i]);
    let j = i + 1;
    while (j < sorted.length && ((rid && sorted[j].rollId === rid) || (sorted[j].harmonicStart ?? sorted[j].start) - t0 <= 0.030)) {
      j++;
    }
    i = j;
  }
  return out;
}
