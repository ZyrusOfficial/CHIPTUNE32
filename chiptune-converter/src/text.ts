// Text song format "CT1" and the plain-text catalog.
//
// Song file (.ct): one header line, then one line per event.
//
//   CT1 <length_ms> <event_count> <title>
//   [delta]<code>[value][.<vel>]
//
//   delta  decimal milliseconds since the previous event. Left out when it is 0.
//   code   A B C F = start a note on buzzer 1, 2, 3, 4   (value = MIDI note 0-127)
//          a b c f = silence buzzer 1, 2, 3, 4            (no value)
//          D G H I = drum hit on buzzer 4, 1, 2, 3        (value = 0 kick, 1 snare, 2 hat, 3 tom, 4 cymbal, 5 other)
//          E       = end of song                          (always the last line)
//   F f G H I only appear in songs made with --buzzers 4 (they need the 4-buzzer firmware). Songs made with
//   --buzzers 3 use only A B C a b c D E, exactly like the original format.
//   .vel   loudness 1-15 as one hex digit (1-9, a-f). Left out when equal to the previous
//          value used on that voice. Every voice starts at 15.
//
//   Example:   CT1 6000 4 Demo
//              A72.c        <- at 0 ms: voice 1 plays note 72 at loudness 12
//              250a         <- 250 ms later: voice 1 stops
//              D1           <- same instant: snare (loudness stays 15)
//              5750E        <- 5750 ms later: end
//
// event_count counts every line after the header, including the E line.
//
// Catalog (catalog.txt): first line "CATALOG 2", then one line per song with TAB separated fields:
//   <file>\t<size_bytes>\t<crc32 as 8 lowercase hex digits>\t<length_ms>\t<title>
// The crc32 (standard zlib/PNG CRC-32 of the whole song file) lets the player detect damaged
// downloads and notice when a song was re-converted under the same name.

import * as fs from 'fs';
import * as path from 'path';
import { Ev, TYPE } from './encode';

export const DEFAULT_VEL = 15;
const NOTE_ON = ['A', 'B', 'C', 'F'];
const NOTE_OFF = ['a', 'b', 'c', 'f'];
const DRUM_CODE = ['G', 'H', 'I', 'D'];

// True when the song needs the 4-buzzer firmware (uses F f G H I or ~shape suffixes).
export function needsFourBuzzerFirmware(text: string): boolean {
  const body = text.split('\n').slice(1).join('\n');
  return /^\d*[FfGHI]/m.test(body) || /~[sapv]/.test(body);
}

// Limits of the ESP32 player. Keep these equal to the firmware (config.h MAX_SONGS, buzzer_output.h kMinHz/kMaxHz).
export const ESP32_MAX_SONGS = 96; // the player lists at most this many songs
export const ESP32_MIN_NOTE = 40; // MIDI 40 = 82 Hz; the player's lowest pitch is 80 Hz (10-bit LEDC timer)
export const ESP32_MAX_NOTE = 126; // MIDI 126 = 11.8 kHz; the player's highest pitch is 12 kHz
export const MAX_SONG_BYTES = 1000000; // default ESP32 flash storage is about 1.4 MB, and a song needs 8 KB spare

export function limitWarnings(songCount: number, songBytes: number): string[] {
  const w: string[] = [];
  if (songCount > ESP32_MAX_SONGS) {
    w.push(`the song list has ${songCount} songs but the ESP32 player only shows the first ${ESP32_MAX_SONGS}. Delete songs you do not need from the out folder.`);
  }
  if (songBytes > MAX_SONG_BYTES) {
    w.push(`this song file is ${Math.round(songBytes / 1000)} KB. The ESP32's default storage is about 1.4 MB, so a very long song may not fit.`);
  }
  return w;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Titles go into a header line and the catalog: no control characters, at most 47 bytes of UTF-8.
// Normalizes fullwidth punctuation (e.g. ： ｜ ！), strips Latin diacritics (Café -> Cafe),
// and removes redundant non-ASCII CJK text when a readable ASCII title is already present so the
// 5x7 ASCII OLED font never renders "???" blocks!
export function cleanTitle(raw: string): string {
  // 1. Fold fullwidth forms (NFKC), then decompose Latin accents (NFD) and drop combining marks
  let t = raw
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]+/g, '')
    .normalize('NFC')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018\u2019`]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 2. If non-ASCII characters exist alongside a readable ASCII title (>= 3 ASCII letters),
  //    strip the non-ASCII runs and tidy leftover empty brackets / duplicate punctuation.
  if (/[^\x20-\x7e]/.test(t) && /[A-Za-z].*[A-Za-z].*[A-Za-z]/.test(t)) {
    t = t
      .replace(/[^\x20-\x7e]+/g, ' ')
      .replace(/\(\s*\)|\[\s*\]|\{\s*\}/g, ' ')
      .replace(/\(\s+/g, '(')
      .replace(/\s+\)/g, ')')
      .replace(/([!?:;|,-])\s+\1+/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    const unwrapped = /^\(([^()]+)\)$/.exec(t);
    if (unwrapped) t = unwrapped[1].trim();
  }

  let out = '';
  for (const ch of Array.from(t)) {
    if (Buffer.byteLength(out + ch, 'utf8') > 47) break;
    out += ch;
  }
  return out.trim() || 'Untitled';
}

export function encodeText(events: Ev[], songLengthSec: number, title: string): { text: string; lengthMs: number; eventCount: number } {
  const lastT = events.length ? events[events.length - 1].t : 0;
  const lengthMs = Math.max(Math.round(songLengthSec * 1000), lastT);
  const lastVel = [DEFAULT_VEL, DEFAULT_VEL, DEFAULT_VEL, DEFAULT_VEL];
  const lastShape = ['s', 's', 's', 's'];
  const lines: string[] = [];
  let prev = 0;
  const delta = (t: number) => {
    const d = t - prev;
    prev = t;
    return d > 0 ? String(d) : '';
  };
  const velSuffix = (voice: number, vel: number) => {
    if (vel === lastVel[voice]) return '';
    lastVel[voice] = vel;
    return '.' + vel.toString(16);
  };
  const shapeSuffix = (voice: number, shape?: string) => {
    if (!shape) return '';
    if (shape === lastShape[voice]) return '';
    lastShape[voice] = shape;
    return '~' + shape;
  };
  for (const e of events) {
    if (e.type === TYPE.ON) {
      lines.push(`${delta(e.t)}${NOTE_ON[e.voice]}${e.value}${velSuffix(e.voice, e.vel)}${shapeSuffix(e.voice, e.shape)}`);
    } else if (e.type === TYPE.OFF) {
      lines.push(`${delta(e.t)}${NOTE_OFF[e.voice]}`);
    } else if (e.type === TYPE.DRUM) {
      lines.push(`${delta(e.t)}${DRUM_CODE[e.voice]}${e.value}${velSuffix(e.voice, e.vel)}`);
    }
  }
  lines.push(`${delta(lengthMs)}E`);
  const header = `CT1 ${lengthMs} ${lines.length} ${cleanTitle(title)}`;
  return { text: header + '\n' + lines.join('\n') + '\n', lengthMs, eventCount: lines.length };
}

export interface CatalogEntry {
  file: string;
  size: number;
  crc: number;
  lengthMs: number;
  title: string;
}

function readHeader(filePath: string): { lengthMs: number; title: string } | null {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(160);
    const n = fs.readSync(fd, buf, 0, 160, 0);
    const line = buf.toString('utf8', 0, n).split('\n')[0];
    const m = /^CT1 (\d+) (\d+) (.*)$/.exec(line);
    return m ? { lengthMs: Number(m[1]), title: m[3] } : null;
  } finally {
    fs.closeSync(fd);
  }
}

// Picks a safe 1..24 char [a-z0-9_] file stem for <slug>.ct without colliding when multiple songs share
// a 24-character prefix or use non-ASCII (e.g. Japanese/Korean/Chinese) filenames.
export function chooseSongSlug(outDir: string, rawBase: string, songTitle: string): string {
  const normBase = rawBase.normalize('NFKC').trim();
  const rawAscii = normBase.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const hashHex = crc32(Buffer.from(normBase.toLowerCase(), 'utf8')).toString(16).padStart(8, '0');

  if (!rawAscii) {
    return /[^\x00-\x7f]/.test(normBase) ? `song_${hashHex}` : 'song';
  }

  const primary = rawAscii.slice(0, 24).replace(/_+$/, '') || 'song';
  const lossy = rawAscii.length > 24 || /[^\x00-\x7f]/.test(normBase);
  if (!lossy || !fs.existsSync(outDir)) return primary;

  const existingPrimary = path.join(outDir, `${primary}.ct`);
  if (!fs.existsSync(existingPrimary) && Buffer.byteLength(songTitle, 'utf8') < 47) return primary;
  if (fs.existsSync(existingPrimary)) {
    const h = readHeader(existingPrimary);
    if (!h || (h.title === songTitle && Buffer.byteLength(songTitle, 'utf8') < 47)) return primary;
  }

  const prefix = primary.slice(0, 19).replace(/_+$/, '') || 'song';
  return `${prefix}_${hashHex.slice(0, 4)}`;
}

function readOrder(catPath: string): string[] {
  if (!fs.existsSync(catPath)) return [];
  const lines = fs.readFileSync(catPath, 'utf8').split('\n');
  if (lines[0].trim() !== 'CATALOG 2') return [];
  return lines.slice(1).map((l) => l.split('\t')[0]).filter((f) => f);
}

// Rebuilds catalog.txt from the .ct files that are really in the folder.
// Songs keep their old position, so button numbers do not shift; new songs go to the end.
export function rebuildCatalog(outDir: string, justConverted: string): CatalogEntry[] {
  const catPath = path.join(outDir, 'catalog.txt');
  const present = new Map<string, CatalogEntry>();
  for (const f of fs.readdirSync(outDir)) {
    if (!f.endsWith('.ct')) continue;
    const full = path.join(outDir, f);
    const h = readHeader(full);
    if (h) {
      const data = fs.readFileSync(full);
      present.set(f, { file: f, size: data.length, crc: crc32(data), lengthMs: h.lengthMs, title: h.title });
    }
  }
  const order: string[] = readOrder(catPath).filter((f) => present.has(f));
  const fresh = [...present.keys()].filter((f) => !order.includes(f) && f !== justConverted).sort();
  order.push(...fresh);
  if (present.has(justConverted) && !order.includes(justConverted)) order.push(justConverted);
  const entries = order.map((f) => present.get(f)!);
  const body = entries
    .map((e) => `${e.file}\t${e.size}\t${e.crc.toString(16).padStart(8, '0')}\t${e.lengthMs}\t${e.title}`)
    .join('\n');
  fs.writeFileSync(catPath, 'CATALOG 2\n' + body + (body ? '\n' : ''));
  return entries;
}
