// Shared musical and hardware types for the 4-buzzer ESP32 chiptune arrangement engine (Engine 3).

export interface InNote {
  midi: number;
  time: number;     // seconds
  duration: number; // seconds
  velocity: number; // 0..127
}

export interface InPedal {
  start: number; // seconds
  end: number;   // seconds
}

export interface InKeySig {
  time: number;            // seconds
  tonic: number;           // 0..11
  mode: 'major' | 'minor';
}

export interface InTrack {
  channel: number;
  name: string;
  instrument?: string;
  percussion?: boolean;
  program?: number; // General MIDI instrument 0..127
  channelGain?: number; // 0..1 from MIDI CC7 * CC11
  pedals?: InPedal[];   // MIDI CC64 damper pedal spans
  notes: InNote[];
}

export type NoteShape = 's' | 'a' | 'p' | 'v';

// One scheduled sound on one buzzer, in seconds. Drum hits carry `drum` (0..5).
export interface VNote {
  start: number;
  end: number;
  midi: number;
  vel: number; // 0..127 (mapped to 1..15 nibble by encode.ts)
  drum?: number;
  orig?: number;
  role?: Role;
  shape?: NoteShape;
}

export type Role = 'melody' | 'bass' | 'counter' | 'inner' | 'arp' | 'drum';

export type SubRole =
  | 'lead'
  | 'lead_relay'
  | 'harmony_twin'
  | 'bass'
  | 'ostinato'
  | 'counter'
  | 'rhythmic_comp'
  | 'pad'
  | 'drums'
  | 'duplicate'
  | 'unused';

export interface Note {
  start: number;          // seconds
  end: number;            // seconds
  midi: number;           // 0..127
  vel: number;            // 0..1 normalized
  rollId?: number;        // >0 when notes belong to one rolled piano/guitar chord onset
  harmonicStart?: number; // canonical chord onset for rolled chords
  harmonicEnd?: number;   // canonical chord release for rolled chords
  grace?: boolean;        // short stepwise ornamental pickup
  sourceTrack?: number;   // originating MIDI track index
}

export interface DrumHit {
  time: number; // seconds
  drum: number; // 0..5
  vel: number;  // 0..1
  accent?: boolean;
}

export interface KeySignature {
  tonic: number;      // 0..11 (0 = C)
  mode: 'major' | 'minor';
  name: string;
  confidence: number; // 0..1
}

export interface KeySpan extends KeySignature {
  start: number;
  end: number;
}

export interface SectionSpan {
  index: number;
  start: number;
  end: number;
  startBar: number;
  endBar: number;
  energy: number;
  label: string;
}

export interface Options {
  buzzers: 3 | 4;
  lead?: number;
  bass?: number[];
  minNoteMs: number;
  gapMs: number;
  arp: boolean;
  arpStepMs: number;
  arpMaxNotes: number;
  leadRange: [number, number];
  bassRange: [number, number];
  otherRange: [number, number];
  playable: [number, number];
  drums: boolean;
  chords: boolean;
  bassBusy: number;
  arpPattern: 'up' | 'updown';
  beatTimes?: number[];
  beatsPerBar?: number;
  keySignatures?: InKeySig[];
  shapes?: boolean;
  vibrato?: boolean;
  mix: [number, number, number, number]; // loudness 1-15 of melody, bass, counter-lines, chords
  response?: Record<string, number>;
  metric?: (sec: number) => number;
}

export const DEFAULTS: Options = {
  buzzers: 3,
  minNoteMs: 25,
  gapMs: 6,
  arp: true,
  arpStepMs: 33,
  arpMaxNotes: 3,
  leadRange: [60, 96],
  bassRange: [45, 64],
  otherRange: [50, 84],
  playable: [40, 126],
  drums: true,
  mix: [15, 13, 10, 8],
  chords: true,
  bassBusy: 4,
  arpPattern: 'updown',
};

export const DRUM = { kick: 0, snare: 1, hat: 2, tom: 3, cymbal: 4, other: 5 } as const;
export const DRUM_MS = [70, 90, 30, 110, 260, 40];
export const DRUM_RANK = [5, 6, 1, 3, 4, 2]; // snare > kick > cymbal > tom > rim > hat

export function drumId(gmNote: number): number {
  if (gmNote === 35 || gmNote === 36) return DRUM.kick;
  if (gmNote === 38 || gmNote === 40) return DRUM.snare;
  if (gmNote === 37 || gmNote === 39 || gmNote === 56 || gmNote === 75 || gmNote === 76) return DRUM.other;
  if (gmNote === 42 || gmNote === 44 || gmNote === 53 || gmNote === 54 || gmNote === 69 || gmNote === 70 || gmNote === 82) return DRUM.hat;
  if ([41, 43, 45, 47, 48, 50].includes(gmNote)) return DRUM.tom;
  if ([46, 49, 51, 52, 55, 57, 59].includes(gmNote)) return DRUM.cymbal;
  if (gmNote < 38) return DRUM.kick;
  if (gmNote < 45) return DRUM.hat;
  if (gmNote < 52) return DRUM.tom;
  return DRUM.hat;
}

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = (m: number): string => `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
