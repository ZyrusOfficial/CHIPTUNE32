// Master Chiptune Arrangement Coordinator (Engine 3).

import { arrangeBass } from './accomp';
import {
  assignPitchedChannels,
  SchedItem,
  scheduleDrumsWithDucking,
  selectBestItems,
} from './assign';
import { detectChords } from './chords';
import { extractParts } from './roles';
import { checkContour, placeLine, placeMelodyRelay } from './place';
import { buildBeatGridFromTracks } from './score';
import { buildPhraseWindows, countStructuralSections } from './structure';
import { analyzeTonality } from './tonality';
import { DEFAULTS, drumId, InTrack, Note, NoteShape, Options, Role, VNote } from './types';
import { voiceHarmony } from './voicelead';

export { DEFAULTS, drumId };
export type { Options, VNote, InTrack };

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
  key: string;
  sections: number;
  melody: {
    track: number | null;
    relayTracks: number[];
    windowCoveragePct: number;
    total: number;
    kept: number;
    octaveShift: number;
    outliersMoved: number;
    phrasesShifted: number;
    addedLeaps: number;
    contourMismatches: number;
  };
  bass: { total: number; kept: number; octaveShift: number };
  counter: { total: number; kept: number };
  inner: { total: number; keptAsNotes: number; arpGroups: number; arpSlices: number; doublesDropped: number };
  drums: { total: number; kept: number; duckedNotes: number };
  busyPercent: number[];
  singleTrackSplit: boolean;
  unplaced: number;
  warnings: string[];
  chords: { spans: number; first: string[]; bassThinned: number };
  voicing: {
    chordUnderBassPct: number;
    chordAboveMelodyPct: number;
    bassPerSec: number;
    unisonOctavePct: number;
    semitoneClashPct: number;
    leadBuzzerPct: number;
    bassBuzzerPct: number;
  };
}

export interface Arranged {
  voices: VNote[][];
  tracks: TrackRow[];
  report: Report;
}

function roleToMidiVel(role: Role, noteVel01: number, metricW: number, mix: Options['mix']): number {
  const baseNibble =
    role === 'melody' ? mix[0] :
    role === 'bass' ? mix[1] :
    role === 'counter' ? mix[2] :
    role === 'arp' ? Math.max(5, mix[3] - 1) : mix[3];

  // Expressive phrase-arch & metric dynamics while strictly preserving lead > bass >= counter > inner hierarchy
  let delta = 0;
  if (role === 'melody') {
    if (noteVel01 < 0.18) delta = -2;
    else if (noteVel01 < 0.36) delta = -1;
    if (metricW >= 0.90 && delta < 0) delta += 1;
  } else {
    if (noteVel01 < 0.20) delta = -2;
    else if (noteVel01 < 0.42) delta = -1;
    if (metricW >= 0.92 && noteVel01 >= 0.72 && delta < 0) delta += 1;
  }
  const minFloor = role === 'melody' ? Math.min(baseNibble, 12) : role === 'bass' ? Math.min(baseNibble, 8) : 4;
  const nibble = Math.max(minFloor, Math.min(baseNibble, baseNibble + delta));
  return Math.max(1, Math.min(127, Math.round((nibble / 15) * 127)));
}

function chooseNoteShape(role: Role, n: Note, metricW: number, opts: Options): NoteShape | undefined {
  if (!opts.shapes) return undefined;
  const dur = n.end - n.start;
  if (role === 'melody') {
    if (opts.vibrato && dur >= 0.42) return 'v';
    if (dur >= 0.085 && (metricW >= 0.55 || n.vel >= 0.65)) return 'a';
    return 's';
  }
  if (role === 'bass') {
    return dur >= 0.14 ? 'p' : 's';
  }
  if (role === 'counter') {
    return dur >= 0.16 && metricW >= 0.50 ? 'a' : 's';
  }
  if (role === 'inner') {
    return dur >= 0.22 ? 'p' : 's';
  }
  return 's';
}

function articulateStream(
  notes: Note[],
  role: 'melody' | 'bass' | 'counter' | 'inner',
  minGapMs: number,
): Note[] {
  if (notes.length === 0) return [];
  const out = notes.map((n) => ({ ...n }));
  const samePitchTargetSec = Math.max(minGapMs / 1000, role === 'melody' ? 0.020 : 0.016);

  for (let i = 0; i + 1 < out.length; i++) {
    const a = out[i];
    const b = out[i + 1];
    if (b.start < a.end - 0.004) continue;
    const durA = a.end - a.start;
    const naturalGap = b.start - a.end;

    if (a.midi === b.midi) {
      const wantGap = Math.max(minGapMs / 1000, Math.min(samePitchTargetSec, durA * 0.26));
      if (naturalGap < wantGap && durA - (wantGap - naturalGap) >= 0.015) {
        a.end = b.start - wantGap;
      }
    } else if (role === 'bass') {
      const bassGap = Math.min(0.012, durA * 0.16);
      if (naturalGap < bassGap && durA >= 0.065) {
        a.end = b.start - bassGap;
      }
    } else if (role === 'melody' && Math.abs(b.midi - a.midi) >= 7) {
      const leapBreath = Math.min(0.004, durA * 0.07);
      if (naturalGap < leapBreath && durA >= 0.08) {
        a.end = b.start - leapBreath;
      }
    }
  }
  return out;
}

export function arrange(tracks: InTrack[], partial: Partial<Options> = {}): Arranged {
  const opts: Options = { ...DEFAULTS, ...partial };
  const grid = buildBeatGridFromTracks(tracks, opts);
  const parts = extractParts(tracks, grid, opts);

  const rawAllPitched = [...parts.melody, ...parts.bass, ...parts.counter, ...parts.inner];
  const tonality = analyzeTonality(rawAllPitched, grid, opts.keySignatures);
  const phraseWins = buildPhraseWindows(rawAllPitched, grid);
  const sectionCount = countStructuralSections(phraseWins);

  const melPlaced = placeMelodyRelay(parts.melody, opts.leadRange, opts.response, opts.playable);
  const contour = checkContour(parts.melody, melPlaced.notes);

  const bassPlacedRaw = placeLine(parts.bass, opts.bassRange, false, opts.response, opts.playable);

  const chordInputNotes = [...melPlaced.notes, ...bassPlacedRaw.notes, ...parts.counter, ...parts.inner];
  const chords = opts.chords ? detectChords(chordInputNotes, bassPlacedRaw.notes, grid, tonality) : [];
  const bassArranged = arrangeBass(bassPlacedRaw.notes, chords, grid, opts);

  // Merge non-root chord tones harvested from thinned broken-bass figures into inner harmony when inner is sparse!
  const effectiveInner: Note[] = [...parts.inner];
  if (bassArranged.bloomedInner.length > 0) {
    for (const bn of bassArranged.bloomedInner) {
      let existing = 0;
      for (const en of parts.inner) {
        if (en.end <= bn.start + 0.01) continue;
        if (en.start >= bn.end - 0.01) break;
        existing++;
        if (existing >= 2) break;
      }
      if (existing < 2) effectiveInner.push(bn);
    }
    effectiveInner.sort((a, b) => a.start - b.start || a.midi - b.midi);
  }

  const harmony = voiceHarmony(
    effectiveInner,
    parts.counter,
    melPlaced.notes,
    bassArranged.notes,
    chords,
    grid,
    opts,
    bassArranged.thinned > 0,
    tonality,
  );

  const artMelody = articulateStream(melPlaced.notes, 'melody', opts.gapMs);
  const artBass = articulateStream(bassArranged.notes, 'bass', opts.gapMs);
  const artCounter = articulateStream(harmony.counter, 'counter', opts.gapMs);
  const artInner = articulateStream(harmony.directInner, 'inner', opts.gapMs);

  const pitchedItems: SchedItem[] = [];
  for (const n of artMelody) {
    const mw = grid.metricWeight(n.start);
    pitchedItems.push({
      start: n.start,
      end: n.end,
      midi: n.midi,
      vel: roleToMidiVel('melody', n.vel, mw, opts.mix),
      role: 'melody',
      shape: chooseNoteShape('melody', n, mw, opts),
    });
  }
  for (const n of artBass) {
    const mw = grid.metricWeight(n.start);
    pitchedItems.push({
      start: n.start,
      end: n.end,
      midi: n.midi,
      vel: roleToMidiVel('bass', n.vel, mw, opts.mix),
      role: 'bass',
      shape: chooseNoteShape('bass', n, mw, opts),
    });
  }
  for (const n of artCounter) {
    const mw = grid.metricWeight(n.start);
    pitchedItems.push({
      start: n.start,
      end: n.end,
      midi: n.midi,
      vel: roleToMidiVel('counter', n.vel, mw, opts.mix),
      role: 'counter',
      shape: chooseNoteShape('counter', n, mw, opts),
    });
  }
  for (const n of artInner) {
    const mw = grid.metricWeight(n.start);
    pitchedItems.push({
      start: n.start,
      end: n.end,
      midi: n.midi,
      vel: roleToMidiVel('inner', n.vel, mw, opts.mix),
      role: 'inner',
      shape: chooseNoteShape('inner', n, mw, opts),
    });
  }
  for (const n of harmony.arpNotes) {
    const mw = grid.metricWeight(n.start);
    pitchedItems.push({
      start: n.start,
      end: n.end,
      midi: n.midi,
      vel: roleToMidiVel('arp', n.vel, mw, opts.mix),
      role: 'arp',
      shape: chooseNoteShape('arp', n, mw, opts),
    });
  }

  const pitchCap = opts.buzzers === 3 ? 3 : 4;
  const selected = selectBestItems(pitchedItems, pitchCap);
  const assigned = assignPitchedChannels(selected.kept, opts.buzzers);
  const drumResult = scheduleDrumsWithDucking(assigned.voices, parts.drums, opts.buzzers);

  const voices = assigned.voices;
  let lastEndSec = 0;
  for (const v of voices) {
    for (const n of v) if (n.end > lastEndSec) lastEndSec = n.end;
  }
  const durationSec = Math.max(grid.duration, lastEndSec);

  const keptByRole = { melody: 0, bass: 0, counter: 0, inner: 0, arp: 0 };
  let melOnB1 = 0;
  let bassOnB2 = 0;
  const chordVoiceNotes: VNote[] = [];
  const bassVoiceNotes: VNote[] = [];
  const melVoiceNotes: VNote[] = [];

  for (let vi = 0; vi < 4; vi++) {
    for (const n of voices[vi]) {
      if (n.drum !== undefined) continue;
      if (n.role === 'melody') {
        keptByRole.melody++;
        melVoiceNotes.push(n);
        if (vi === 0) melOnB1++;
      } else if (n.role === 'bass') {
        keptByRole.bass++;
        bassVoiceNotes.push(n);
        if (vi === 1) bassOnB2++;
      } else if (n.role === 'counter') {
        keptByRole.counter++;
      } else if (n.role === 'arp') {
        keptByRole.arp++;
        chordVoiceNotes.push(n);
      } else {
        keptByRole.inner++;
        chordVoiceNotes.push(n);
      }
    }
  }

  bassVoiceNotes.sort((a, b) => a.start - b.start);
  melVoiceNotes.sort((a, b) => a.start - b.start);

  let underBass = 0;
  let withBass = 0;
  let aboveMel = 0;
  let withMel = 0;
  for (const cn of chordVoiceNotes) {
    const mid = 0.5 * (cn.start + cn.end);
    const bAt = bassVoiceNotes.find((b) => b.start <= mid && b.end >= mid);
    if (bAt) {
      withBass++;
      if (cn.midi < bAt.midi) underBass++;
    }
    const mAt = melVoiceNotes.find((m) => m.start <= mid && m.end >= mid);
    if (mAt) {
      withMel++;
      if (cn.midi > mAt.midi) aboveMel++;
    }
  }

  let activeFrames = 0;
  let unisonFrames = 0;
  let clashFrames = 0;
  const maxMs = Math.round(durationSec * 1000);
  const vPtr = [0, 0, 0, 0];
  for (let tMs = 0; tMs < maxMs; tMs += 25) {
    const tSec = tMs / 1000;
    const sounding: number[] = [];
    for (let vi = 0; vi < 4; vi++) {
      const arr = voices[vi];
      while (vPtr[vi] < arr.length && arr[vPtr[vi]].end <= tSec) vPtr[vi]++;
      if (vPtr[vi] < arr.length && arr[vPtr[vi]].start <= tSec && arr[vPtr[vi]].drum === undefined) {
        sounding.push(arr[vPtr[vi]].midi);
      }
    }
    if (sounding.length === 0) continue;
    activeFrames++;
    let hasUni = false;
    let hasClash = false;
    for (let a = 0; a < sounding.length; a++) {
      for (let b = a + 1; b < sounding.length; b++) {
        const diff = Math.abs(sounding[a] - sounding[b]);
        if (diff % 12 === 0) hasUni = true;
        if (diff === 1 || diff === 13) hasClash = true;
      }
    }
    if (hasUni) unisonFrames++;
    if (hasClash) clashFrames++;
  }

  let active4sWins = 0;
  let mel4sWins = 0;
  for (let ws = 0; ws < durationSec; ws += 4) {
    const we = ws + 4;
    const anySong = rawAllPitched.some((n) => n.end > ws && n.start < we);
    if (!anySong) continue;
    active4sWins++;
    if (melVoiceNotes.some((m) => m.end > ws && m.start < we)) mel4sWins++;
  }

  const busyPercent = voices.map((v) => {
    if (durationSec <= 0) return 0;
    const activeSec = v.reduce((s, n) => s + Math.max(0, n.end - n.start), 0);
    return Math.min(100, Math.round((100 * activeSec) / durationSec));
  });

  const bassSpanSec =
    bassArranged.notes.length > 1
      ? Math.max(0.5, bassArranged.notes[bassArranged.notes.length - 1].end - bassArranged.notes[0].start)
      : Math.max(1, durationSec);

  const warnings: string[] = [];
  if (parts.melody.length === 0 && parts.drums.length === 0) {
    warnings.push('this MIDI file has no playable notes or drums');
  }

  const report: Report = {
    buzzers: opts.buzzers,
    key: tonality.summary,
    sections: sectionCount,
    melody: {
      track: parts.melodyTrack,
      relayTracks: parts.relayTrackIds,
      windowCoveragePct: active4sWins > 0 ? Math.round((100 * mel4sWins) / active4sWins) : 100,
      total: parts.melody.length,
      kept: Math.min(parts.melody.length, keptByRole.melody),
      octaveShift: melPlaced.shift,
      outliersMoved: melPlaced.outliersMoved,
      phrasesShifted: melPlaced.phrasesShifted,
      addedLeaps: contour.addedLeaps,
      contourMismatches: contour.mismatches,
    },
    bass: {
      total: bassArranged.notes.length,
      kept: Math.min(bassArranged.notes.length, keptByRole.bass),
      octaveShift: bassPlacedRaw.shift,
    },
    counter: {
      total: harmony.counter.length,
      kept: keptByRole.counter,
    },
    inner: {
      total: effectiveInner.length,
      keptAsNotes: Math.min(effectiveInner.length, keptByRole.inner),
      arpGroups: harmony.arpGroups,
      arpSlices: keptByRole.arp,
      doublesDropped: harmony.doublesDropped,
    },
    drums: {
      total: parts.rawDrumTotal,
      kept: drumResult.keptDrums,
      duckedNotes: drumResult.duckedNotes,
    },
    busyPercent,
    singleTrackSplit: parts.singleTrackSplit,
    unplaced: assigned.unplaced,
    warnings,
    chords: {
      spans: chords.length,
      first: chords.slice(0, 8).map((c) => c.name),
      bassThinned: bassArranged.thinned,
    },
    voicing: {
      chordUnderBassPct: withBass > 0 ? Math.round((100 * underBass) / withBass) : 0,
      chordAboveMelodyPct: withMel > 0 ? Math.round((100 * aboveMel) / withMel) : 0,
      bassPerSec: Number((bassArranged.notes.length / bassSpanSec).toFixed(2)),
      unisonOctavePct: activeFrames > 0 ? Math.round((100 * unisonFrames) / activeFrames) : 0,
      semitoneClashPct: activeFrames > 0 ? Math.round((100 * clashFrames) / activeFrames) : 0,
      leadBuzzerPct: keptByRole.melody > 0 ? Math.round((100 * melOnB1) / keptByRole.melody) : 100,
      bassBuzzerPct: keptByRole.bass > 0 ? Math.round((100 * bassOnB2) / keptByRole.bass) : 100,
    },
  };

  const trackRows: TrackRow[] = parts.tracks.map((t) => ({
    index: t.index,
    name: t.name,
    channel: t.channel,
    kind: t.kind,
    notes: t.notes,
    score: t.score,
    target: t.target,
  }));

  return { voices, tracks: trackRows, report };
}
