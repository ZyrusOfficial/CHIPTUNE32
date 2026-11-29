// Shared types for the converter engine.

export interface InNote {
  midi: number;
  time: number; // seconds
  duration: number; // seconds
  velocity: number; // 0-127
}
export interface InTrack {
  channel: number;
  name: string;
  percussion?: boolean;
  program?: number; // General MIDI instrument number 0-127 of the track, when the file says
  notes: InNote[];
}

// One note on one buzzer, in seconds. Drum hits carry `drum` (0 kick .. 5 other).
export interface VNote {
  start: number;
  end: number;
  midi: number;
  vel: number; // 0-127
  drum?: number;
  orig?: number; // pieces of one longer note share this id and are joined again when they touch
}

export type Role = 'melody' | 'bass' | 'counter' | 'inner' | 'arp' | 'drum';

// Internal note used while choosing and placing notes. Times are whole milliseconds.
export interface Item {
  id: number;
  start: number;
  end: number;
  midi: number; // pitch after octave placement
  origMidi: number; // pitch in the MIDI file
  vel: number; // 0-127
  role: Role;
  weight: number;
  track: number;
  line: number; // id of the line (melody, bass, counter track) this note belongs to, -1 for none
  drum?: number;
  group?: number; // chord group id (inner notes that start together)
  members?: Item[]; // arpeggio items: the notes they stand for
  origId: number; // id of the note this is a piece of (equal to id when not split)
  arpOrigin?: number; // arpeggio items: start of the whole arpeggio, so pieces keep the same rhythm
}

export interface Options {
  buzzers: 3 | 4; // 3 = note buzzers 1-3 and drums on buzzer 4 (original firmware); 4 = all four buzzers share notes and drums (new firmware)
  lead?: number; // track index to use as melody (default: automatic)
  bass?: number[]; // track indexes to use as bass (default: automatic)
  minNoteMs: number; // drop melodic notes shorter than this
  gapMs: number; // silence forced between repeated same-pitch notes on one buzzer
  arp: boolean; // turn chords that do not fit on the buzzers into arpeggios
  arpStepMs: number; // time between arpeggio notes
  arpMaxNotes: number; // chord tones used in one arpeggio
  leadRange: [number, number]; // MIDI range the melody is moved into (whole octaves)
  bassRange: [number, number];
  otherRange: [number, number];
  playable: [number, number]; // absolute limits of the ESP32 player
  drums: boolean;
  chords: boolean; // use chord analysis: calmer bass, chord tones between bass and melody, arpeggios from the chord's own notes
  bassBusy: number; // notes per second above which the bass is thinned to one note per beat
  arpPattern: 'up' | 'updown'; // order of the notes inside an arpeggio
  beatTimes?: number[]; // seconds of every beat (set by the CLI from the MIDI file)
  mix: [number, number, number, number]; // loudness 1-15 of melody, bass, counter-lines, chords (the melody should be on top)
  response?: Record<string, number>; // optional loudness of each MIDI note on your buzzers, 0..1 (from the sweep test sketch)
  metric?: (sec: number) => number; // 0..1 how strong the beat position is (set by the CLI from the MIDI file)
}

export const DEFAULTS: Options = {
  buzzers: 3,
  minNoteMs: 30,
  gapMs: 6,
  arp: true,
  arpStepMs: 33,
  arpMaxNotes: 3,
  leadRange: [60, 96],
  bassRange: [45, 64], // lower than before so there is room for chord notes between the bass and the melody
  otherRange: [55, 91],
  playable: [40, 126],
  drums: true,
  mix: [15, 12, 9, 7],
  chords: true,
  bassBusy: 4,
  arpPattern: 'updown',
};

export const DRUM = { kick: 0, snare: 1, hat: 2, tom: 3, cymbal: 4, other: 5 } as const;
// Length in ms the player sounds each drum (keep equal to the table in the firmware, player_core.h).
export const DRUM_MS = [70, 90, 30, 110, 260, 40];
// Higher number wins when drum hits start at the same moment.
export const DRUM_RANK = [6, 5, 2, 4, 3, 1];
export const DRUM_WEIGHT = [30, 30, 8, 14, 12, 5];

export function drumId(gmNote: number): number {
  if (gmNote === 35 || gmNote === 36) return DRUM.kick;
  if (gmNote === 37 || gmNote === 38 || gmNote === 39 || gmNote === 40) return DRUM.snare;
  if (gmNote === 42 || gmNote === 44 || gmNote === 46) return DRUM.hat;
  if ([41, 43, 45, 47, 48, 50].includes(gmNote)) return DRUM.tom;
  if ([49, 51, 52, 53, 55, 57, 59].includes(gmNote)) return DRUM.cymbal;
  return DRUM.other;
}
