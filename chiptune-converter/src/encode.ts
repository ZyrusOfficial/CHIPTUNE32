// Binary song format "CHIP" v1 (little endian)
//
// Header, 20 bytes:
//   0  char[4] magic "CHIP"
//   4  u8      version (1)
//   5  u8      voice count (4)
//   6  u16     flags (0)
//   8  u32     event count (includes NOP and END events)
//  12  u32     song length in ms
//  16  u8[4]   duty hint in percent per voice (V1..V4, 0 = not used)
//
// Events, 4 bytes each, in time order:
//   u16 delta_ms   time since previous event (0 = same moment)
//   u8  meta       bits 7-4 velocity (0-15), bits 3-2 voice (0-3), bits 1-0 type
//   u8  value      MIDI note (ON), drum id (DRUM), control code (CTRL)
//
// type: 0 NOTE_ON  - start (or replace) the note on this voice
//       1 NOTE_OFF - silence this voice
//       2 DRUM     - trigger drum id on this voice (the player decides its length)
//       3 CTRL     - value 0 = END of song, value 1 = NOP (only used to pass long gaps)

import type { VNote } from './arrange';
import type { NoteShape } from './types';

export const TYPE = { ON: 0, OFF: 1, DRUM: 2, CTRL: 3 } as const;
export const CTRL = { END: 0, NOP: 1 } as const;
export const DUTY_HINT = [50, 50, 50, 50];

export interface Ev {
  t: number; // absolute ms
  voice: number;
  type: number;
  value: number;
  vel: number; // 0-15
  shape?: NoteShape;
}

const vel4 = (v: number) => Math.max(1, Math.min(15, Math.round((v / 127) * 15)));

export function buildEvents(voices: VNote[][]): Ev[] {
  const evs: Ev[] = [];
  voices.forEach((notes, voice) => {
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const s = Math.round(n.start * 1000);
      if (n.drum !== undefined) {
        evs.push({ t: s, voice, type: TYPE.DRUM, value: n.drum, vel: vel4(n.vel) });
        continue;
      }
      evs.push({ t: s, voice, type: TYPE.ON, value: n.midi, vel: vel4(n.vel), ...(n.shape ? { shape: n.shape } : {}) });
      const e = Math.max(Math.round(n.end * 1000), s + 1);
      const next = notes[i + 1];
      // no OFF needed when the next note on this voice begins right at the end
      // (a drum is not a note: the silence before a drum on the same buzzer is always written)
      if (!next || next.drum !== undefined || Math.round(next.start * 1000) - e > 1) evs.push({ t: e, voice, type: TYPE.OFF, value: 0, vel: 0 });
    }
  });
  const indexed = evs.map((e, i) => ({ e, i }));
  indexed.sort((a, b) => a.e.t - b.e.t || (a.e.type === TYPE.OFF ? 0 : 1) - (b.e.type === TYPE.OFF ? 0 : 1) || a.i - b.i);
  return indexed.map((x) => x.e);
}

export function encodeBin(events: Ev[], songLengthSec: number): { bin: Buffer; lengthMs: number; eventCount: number } {
  const lastT = events.length ? events[events.length - 1].t : 0;
  const lengthMs = Math.max(Math.round(songLengthSec * 1000), lastT);
  const raw: number[][] = []; // [delta, meta, value]
  let prev = 0;
  const push = (t: number, voice: number, type: number, value: number, vel: number) => {
    let d = t - prev;
    while (d > 65535) {
      raw.push([65535, TYPE.CTRL, CTRL.NOP]);
      d -= 65535;
    }
    raw.push([d, (vel << 4) | (voice << 2) | type, value]);
    prev = t;
  };
  for (const e of events) push(e.t, e.voice, e.type, e.value, e.vel);
  push(lengthMs, 0, TYPE.CTRL, CTRL.END, 0);

  const bin = Buffer.alloc(20 + raw.length * 4);
  bin.write('CHIP', 0, 'ascii');
  bin.writeUInt8(1, 4);
  bin.writeUInt8(4, 5);
  bin.writeUInt16LE(0, 6);
  bin.writeUInt32LE(raw.length, 8);
  bin.writeUInt32LE(lengthMs, 12);
  DUTY_HINT.forEach((d, i) => bin.writeUInt8(d, 16 + i));
  raw.forEach((r, i) => {
    const o = 20 + i * 4;
    bin.writeUInt16LE(r[0], o);
    bin.writeUInt8(r[1], o + 2);
    bin.writeUInt8(r[2], o + 3);
  });
  return { bin, lengthMs, eventCount: raw.length };
}

export function loadStats(events: Ev[]) {
  const playable = events.filter((e) => e.type !== TYPE.CTRL);
  let maxPerSec = 0;
  for (let i = 0, j = 0; i < playable.length; i++) {
    while (playable[i].t - playable[j].t >= 1000) j++;
    maxPerSec = Math.max(maxPerSec, i - j + 1);
  }
  let minGapMs = Infinity;
  for (let v = 0; v < 4; v++) {
    const ons = playable.filter((e) => e.voice === v && e.type === TYPE.ON);
    for (let i = 1; i < ons.length; i++) minGapMs = Math.min(minGapMs, ons[i].t - ons[i - 1].t);
  }
  return { maxEventsPerSec: maxPerSec, minGapBetweenNotesMs: minGapMs === Infinity ? null : minGapMs };
}
