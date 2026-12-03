#!/usr/bin/env node
// CHIPTUNE32 Studio — Local GUI Server for Song Management, 4-Buzzer Preview & Cloudflare Publishing.
// Usage: node dist/studio.js [--port 4321] [--out out] [--open]

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { exec, spawn } from 'child_process';
import { Midi } from '@tonejs/midi';
import { arrange, DEFAULTS, type InTrack, type Options } from './arrange';
import { buildEvents } from './encode';
import {
  chooseSongSlug,
  cleanTitle,
  crc32,
  encodeText,
  needsFourBuzzerFirmware,
  rebuildCatalog,
} from './text';
import {
  loadConfig,
  pullFolder,
  publishFolder,
  quoteArg,
  setupProject,
  tryAutoDiscoverOrRepairConfig,
  wranglerCmd,
} from './publish';
import { STUDIO_HTML } from './studio_html';

const CONV_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CONV_ROOT, '..');
let MIDI_DIR = path.join(REPO_ROOT, 'MIDI');
const SECRETS_PATH = path.join(REPO_ROOT, 'esp32-player', 'esp32_player', 'secrets.h');
let META_PATH = path.join(CONV_ROOT, '.studio-meta.json');
let USER_PROFILES_PATH = path.join(CONV_ROOT, 'profiles.user.json');
const RESPONSE_PATH = path.join(CONV_ROOT, 'response.json');

interface ProfileDef {
  id: string;
  name: string;
  description: string;
  recommended?: boolean;
  custom?: boolean;
  options: Partial<Options> & { quantize?: number };
}

const BUILTIN_PROFILES: ProfileDef[] = [
  {
    id: 'studio_4bz',
    name: 'ESP32 Studio 4-Buzzer',
    description: 'Full SATB counterpoint, attack/pluck shapes & delayed vocal vibrato.',
    recommended: true,
    options: {
      buzzers: 4,
      shapes: true,
      vibrato: true,
      drums: true,
      arp: true,
      arpPattern: 'updown',
      arpStepMs: 33,
      arpMaxNotes: 3,
      mix: [15, 13, 10, 8],
      leadRange: [60, 96],
      bassRange: [45, 64],
    },
  },
  {
    id: 'solo_piano',
    name: 'Solo Piano & Ballad',
    description: 'Gentle inner chords & warm string-pluck decay for expressive solo piano.',
    options: {
      buzzers: 4,
      shapes: true,
      vibrato: true,
      drums: false,
      arp: true,
      arpPattern: 'updown',
      arpStepMs: 36,
      arpMaxNotes: 3,
      bassBusy: 5,
      mix: [15, 12, 9, 7],
      leadRange: [60, 96],
      bassRange: [45, 64],
    },
  },
  {
    id: 'jrock_band',
    name: 'J-Rock / Anime Band',
    description: 'Punchy bass & transient-ducked drums for full multi-track band songs.',
    options: {
      buzzers: 4,
      shapes: true,
      vibrato: true,
      drums: true,
      arp: true,
      arpPattern: 'updown',
      arpStepMs: 30,
      arpMaxNotes: 3,
      bassBusy: 4.5,
      mix: [15, 14, 10, 8],
      leadRange: [60, 96],
      bassRange: [45, 64],
    },
  },
  {
    id: 'retro_8bit',
    name: 'Retro 8-Bit Shimmer',
    description: 'Crisp un-vibrated square leads with fast 35 Hz chiptune arpeggios.',
    options: {
      buzzers: 4,
      shapes: true,
      vibrato: false,
      drums: true,
      arp: true,
      arpPattern: 'updown',
      arpStepMs: 28,
      arpMaxNotes: 3,
      mix: [15, 13, 11, 9],
      leadRange: [60, 96],
      bassRange: [45, 64],
    },
  },
  {
    id: 'clean_trio',
    name: 'Clean Sustained Voices',
    description: 'Disables fast arpeggio chatter — pure voice-led sustained chords only.',
    options: {
      buzzers: 4,
      shapes: true,
      vibrato: true,
      drums: true,
      arp: false,
      mix: [15, 13, 9, 7],
      leadRange: [60, 96],
      bassRange: [45, 64],
    },
  },
  {
    id: 'legacy_3bz',
    name: 'Legacy 3-Buzzer Board',
    description: '100% compatible with older un-reflashed 3-buzzer ESP32 firmware.',
    options: {
      buzzers: 3,
      shapes: false,
      vibrato: false,
      drums: true,
      arp: true,
      arpPattern: 'updown',
      arpStepMs: 33,
      arpMaxNotes: 3,
      mix: [15, 12, 9, 7],
      leadRange: [60, 96],
      bassRange: [45, 64],
    },
  },
];

interface SongMeta {
  sourceMidi?: string; // basename inside MIDI_DIR
  profileId?: string;
  key?: string;
  leadLock?: number;
  bassLock?: number;
  melodyCov?: number;
  melodyNotes?: number;
  chordsPreview?: string;
}

interface StudioMeta {
  lastPublishedCatalogCrc?: number;
  deletedSinceSync?: string[];
  songs: Record<string, SongMeta>;
}

function loadStudioMeta(): StudioMeta {
  try {
    if (fs.existsSync(META_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(META_PATH, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object') {
        return {
          lastPublishedCatalogCrc: parsed.lastPublishedCatalogCrc,
          deletedSinceSync: Array.isArray(parsed.deletedSinceSync) ? parsed.deletedSinceSync : [],
          songs: parsed.songs || {},
        };
      }
    }
  } catch {}
  return { deletedSinceSync: [], songs: {} };
}

function saveStudioMeta(m: StudioMeta): void {
  fs.writeFileSync(META_PATH, JSON.stringify(m, null, 2) + '\n', 'utf8');
}

function loadUserProfiles(): ProfileDef[] {
  try {
    if (fs.existsSync(USER_PROFILES_PATH)) {
      const arr = JSON.parse(fs.readFileSync(USER_PROFILES_PATH, 'utf8').replace(/^\uFEFF/, ''));
      if (Array.isArray(arr)) return arr;
    }
  } catch {}
  return [];
}

function saveUserProfiles(arr: ProfileDef[]): void {
  fs.writeFileSync(USER_PROFILES_PATH, JSON.stringify(arr, null, 2) + '\n', 'utf8');
}

function loadResponseCurve(): Record<string, number> | undefined {
  try {
    if (!fs.existsSync(RESPONSE_PATH)) return undefined;
    const j = JSON.parse(fs.readFileSync(RESPONSE_PATH, 'utf8').replace(/^\uFEFF/, ''));
    const notes = j.notes && typeof j.notes === 'object' ? j.notes : j;
    if (notes && typeof notes === 'object') return notes;
  } catch {}
  return undefined;
}

const KEY_NAME_MAP: Record<string, number> = {
  C: 0, 'B#': 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, Fb: 4,
  F: 5, 'E#': 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11,
};

function parseMidiBufferToTracks(buf: Buffer, quantize?: number): { midi: Midi; tracks: InTrack[]; beatTimes?: number[]; keySignatures?: Options['keySignatures'] } {
  const midi = new Midi(buf);
  const ppq = midi.header.ppq || 480;
  let beatTimes: number[] | undefined;
  if (midi.duration > 0) {
    const endTicks = Math.max(0, ...midi.tracks.flatMap((t) => t.notes.map((n) => n.ticks + n.durationTicks)));
    const sigs = midi.header.timeSignatures.length
      ? [...midi.header.timeSignatures].sort((a, b) => a.ticks - b.ticks)
      : [{ ticks: 0, timeSignature: [4, 4] }];
    if (sigs[0].ticks > 0) sigs.unshift({ ticks: 0, timeSignature: [4, 4] });
    const beats: number[] = [];
    for (let k = 0; k < sigs.length; k++) {
      const from = sigs[k].ticks;
      const to = k + 1 < sigs.length ? sigs[k + 1].ticks : endTicks;
      const beat = (ppq * 4) / sigs[k].timeSignature[1];
      for (let t = from; t < to && beats.length < 200000; t += beat) beats.push(midi.header.ticksToSeconds(t));
    }
    beatTimes = beats;
  }

  let keySignatures: Options['keySignatures'];
  if (midi.header.keySignatures && midi.header.keySignatures.length > 0) {
    keySignatures = midi.header.keySignatures
      .filter((ks) => KEY_NAME_MAP[ks.key] !== undefined)
      .map((ks) => ({
        time: midi.header.ticksToSeconds(ks.ticks),
        tonic: KEY_NAME_MAP[ks.key],
        mode: ks.scale === 'minor' ? ('minor' as const) : ('major' as const),
      }));
  }

  const grid = quantize && quantize > 0 ? (ppq * 4) / quantize : 0;
  const tracks: InTrack[] = midi.tracks.map((t) => {
    const cc64 = t.controlChanges?.[64] ?? [];
    const pedals: Array<{ start: number; end: number }> = [];
    let pedStart: number | null = null;
    for (const ev of cc64) {
      if (ev.value >= 0.5 && pedStart === null) pedStart = ev.time;
      else if (ev.value < 0.5 && pedStart !== null) {
        if (ev.time > pedStart + 0.02) pedals.push({ start: pedStart, end: ev.time });
        pedStart = null;
      }
    }
    if (pedStart !== null && midi.duration > pedStart + 0.02) pedals.push({ start: pedStart, end: midi.duration });

    const cc7 = t.controlChanges?.[7] ?? [];
    const cc11 = t.controlChanges?.[11] ?? [];
    const avgCc = (arr: Array<{ value: number }>) =>
      arr.length > 0 ? arr.reduce((s, x) => s + x.value, 0) / arr.length : 1.0;
    const channelGain = Math.max(0.15, Math.min(1.0, avgCc(cc7) * avgCc(cc11)));

    return {
      channel: t.channel,
      name: t.name,
      instrument: t.instrument.name,
      percussion: t.instrument.percussion,
      program: t.instrument.number,
      channelGain,
      pedals: pedals.length > 0 ? pedals : undefined,
      notes: t.notes.map((n) => ({
        midi: n.midi,
        time: grid ? midi.header.ticksToSeconds(Math.round(n.ticks / grid) * grid) : n.time,
        duration: n.duration,
        velocity: Math.max(1, Math.round(n.velocity * 127 * channelGain)),
      })),
    };
  });

  return { midi, tracks, beatTimes, keySignatures };
}

function buildArrangeOptions(raw: Record<string, unknown>, beatTimes?: number[], keySignatures?: Options['keySignatures']): Options {
  const opt: Options = {
    ...DEFAULTS,
    buzzers: raw.buzzers === 3 ? 3 : 4,
    shapes: Boolean(raw.shapes || raw.vibrato),
    vibrato: Boolean(raw.vibrato),
    drums: raw.drums !== false,
    arp: raw.arp !== false,
    arpPattern: raw.arpPattern === 'up' ? 'up' : 'updown',
    arpStepMs: Math.max(15, Math.min(100, Number(raw.arpStepMs) || 33)),
    arpMaxNotes: Math.max(2, Math.min(5, Number(raw.arpMaxNotes) || 3)),
    beatTimes,
    keySignatures,
    response: loadResponseCurve(),
  };
  if (Array.isArray(raw.mix) && raw.mix.length === 4) {
    opt.mix = raw.mix.map((x) => Math.max(1, Math.min(15, Math.round(Number(x) || 10)))) as [number, number, number, number];
  }
  if (Array.isArray(raw.leadRange) && raw.leadRange.length === 2) {
    const lo = Math.max(40, Math.min(120, Number(raw.leadRange[0]) || 60));
    const hi = Math.max(lo + 12, Math.min(126, Number(raw.leadRange[1]) || 96));
    opt.leadRange = [lo, hi];
  }
  if (Array.isArray(raw.bassRange) && raw.bassRange.length === 2) {
    const lo = Math.max(40, Math.min(110, Number(raw.bassRange[0]) || 45));
    const hi = Math.max(lo + 12, Math.min(126, Number(raw.bassRange[1]) || 64));
    opt.bassRange = [lo, hi];
  }
  if (typeof raw.lead === 'number' && Number.isInteger(raw.lead)) opt.lead = raw.lead;
  if (Array.isArray(raw.bass) && raw.bass.length > 0) opt.bass = raw.bass.map(Number);
  if (typeof raw.bassBusy === 'number') opt.bassBusy = raw.bassBusy;
  return opt;
}

// Parse any CT1 .ct file into 4 voice note arrays + drum hits for WebAudio & Piano Roll preview
interface PreviewNote {
  startMs: number;
  endMs: number;
  midi: number;
  vel: number;
  shape: string;
}
interface PreviewDrum {
  timeMs: number;
  voice: number;
  drum: number;
  vel: number;
}

function parseCt1(ctText: string) {
  const lines = ctText.split(/\r?\n/).filter((l) => l.length > 0);
  const hdr = /^CT1 (\d+) (\d+) (.*)$/.exec(lines[0] || '');
  const lengthMs = hdr ? Number(hdr[1]) : 0;
  const eventCount = hdr ? Number(hdr[2]) : 0;
  const title = hdr ? hdr[3] : 'Untitled';

  const voices: PreviewNote[][] = [[], [], [], []];
  const drums: PreviewDrum[] = [];
  const lastVel = [15, 15, 15, 15];
  const lastShape = ['s', 's', 's', 's'];
  const active: Array<PreviewNote | null> = [null, null, null, null];
  let now = 0;

  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i];
    const m = /^(\d*)([A-CFa-cfDGHIE])(.*)$/.exec(ln);
    if (!m) continue;
    if (m[1]) now += Number(m[1]);
    const code = m[2];
    const rest = m[3];

    if (code === 'A' || code === 'B' || code === 'C' || code === 'F') {
      const v = code === 'F' ? 3 : code.charCodeAt(0) - 65;
      if (active[v]) { active[v]!.endMs = now; voices[v].push(active[v]!); active[v] = null; }
      const pm = /^(\d+)(?:\.([1-9a-f]))?(?:~([sapv]))?$/.exec(rest);
      if (!pm) continue;
      if (pm[2]) lastVel[v] = parseInt(pm[2], 16);
      if (pm[3]) lastShape[v] = pm[3];
      active[v] = { startMs: now, endMs: lengthMs, midi: Number(pm[1]), vel: lastVel[v], shape: lastShape[v] };
    } else if (code === 'a' || code === 'b' || code === 'c' || code === 'f') {
      const v = code === 'f' ? 3 : code.charCodeAt(0) - 97;
      if (active[v]) { active[v]!.endMs = now; voices[v].push(active[v]!); active[v] = null; }
    } else if (code === 'D' || code === 'G' || code === 'H' || code === 'I') {
      const v = code === 'D' ? 3 : code.charCodeAt(0) - 71;
      if (active[v]) { active[v]!.endMs = now; voices[v].push(active[v]!); active[v] = null; }
      const dm = /^(\d+)(?:\.([1-9a-f]))?$/.exec(rest);
      if (!dm) continue;
      if (dm[2]) lastVel[v] = parseInt(dm[2], 16);
      drums.push({ timeMs: now, voice: v, drum: Number(dm[1]), vel: lastVel[v] });
    } else if (code === 'E') {
      for (let v = 0; v < 4; v++) {
        if (active[v]) { active[v]!.endMs = now; voices[v].push(active[v]!); active[v] = null; }
      }
      break;
    }
  }
  return { title, lengthMs, eventCount, voices, drums, fourBuzzer: needsFourBuzzerFirmware(ctText) };
}

function readCatalogOrdered(outDir: string) {
  const catPath = path.join(outDir, 'catalog.txt');
  if (!fs.existsSync(catPath)) return [];
  const lines = fs.readFileSync(catPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0] !== 'CATALOG 2') return [];
  const res: Array<{ slot: number; file: string; size: number; crcHex: string; lengthMs: number; title: string }> = [];
  for (const ln of lines.slice(1)) {
    if (!ln.trim()) continue;
    const f = ln.split('\t');
    if (f.length !== 5) continue;
    if (!fs.existsSync(path.join(outDir, f[0]))) continue;
    res.push({
      slot: res.length + 1,
      file: f[0],
      size: Number(f[1]),
      crcHex: f[2],
      lengthMs: Number(f[3]),
      title: f[4],
    });
  }
  return res;
}

function writeCatalogWithExactOrder(outDir: string, orderedFiles: string[]) {
  const present = new Map<string, { file: string; size: number; crc: number; lengthMs: number; title: string }>();
  if (fs.existsSync(outDir)) {
    for (const f of fs.readdirSync(outDir)) {
      if (!f.endsWith('.ct')) continue;
      const full = path.join(outDir, f);
      const data = fs.readFileSync(full);
      const firstLine = data.toString('utf8', 0, Math.min(data.length, 200)).split(/\r?\n/)[0];
      const m = /^CT1 (\d+) (\d+) (.*)$/.exec(firstLine);
      if (m) {
        present.set(f, { file: f, size: data.length, crc: crc32(data), lengthMs: Number(m[1]), title: m[3] });
      }
    }
  }
  const finalOrder: string[] = [];
  for (const f of orderedFiles) if (present.has(f) && !finalOrder.includes(f)) finalOrder.push(f);
  for (const f of [...present.keys()].sort()) if (!finalOrder.includes(f)) finalOrder.push(f);

  const body = finalOrder
    .map((f) => {
      const e = present.get(f)!;
      return `${e.file}\t${e.size}\t${e.crc.toString(16).padStart(8, '0')}\t${e.lengthMs}\t${e.title}`;
    })
    .join('\n');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'catalog.txt'), 'CATALOG 2\n' + body + (body ? '\n' : ''), 'utf8');
}

function freshReplacementSlug(rawBase: string, oldCtFile: string): string {
  const norm = rawBase.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'song';
  const prefix = norm.slice(0, 18).replace(/_+$/, '') || 'song';
  const tag = ((Date.now() ^ Math.floor(Math.random() * 0xffff)) & 0xffff).toString(16).padStart(4, '0');
  let cand = `${prefix}_v${tag}`;
  if (`${cand}.ct` === oldCtFile) cand = `${prefix}_w${tag}`;
  return cand;
}

function findSongMidiFullPath(outDir: string, songFile: string, songTitle: string, meta: StudioMeta): { fullPath: string; downloadName: string } | undefined {
  const slugMid = songFile.replace(/\.ct$/, '.mid');
  const inOut = path.join(outDir, slugMid);
  const m = meta.songs[songFile];
  if (fs.existsSync(inOut)) {
    return { fullPath: inOut, downloadName: m?.sourceMidi || slugMid };
  }
  if (m?.sourceMidi && fs.existsSync(path.join(MIDI_DIR, m.sourceMidi))) {
    return { fullPath: path.join(MIDI_DIR, m.sourceMidi), downloadName: m.sourceMidi };
  }
  if (!fs.existsSync(MIDI_DIR)) return undefined;
  for (const fn of fs.readdirSync(MIDI_DIR)) {
    if (!/\.(mid|midi)$/i.test(fn)) continue;
    const base = fn.replace(/(?:\.midi?)+$/i, '');
    if (cleanTitle(base) === songTitle) return { fullPath: path.join(MIDI_DIR, fn), downloadName: fn };
  }
  return undefined;
}

function readSecretsSsid(): string | undefined {
  try {
    if (!fs.existsSync(SECRETS_PATH)) return undefined;
    const txt = fs.readFileSync(SECRETS_PATH, 'utf8');
    const m = /#define\s+WIFI_SSID\s+"([^"]*)"/.exec(txt);
    if (m && m[1] !== 'YOUR_WIFI_SSID') return m[1];
  } catch {}
  return undefined;
}

function buildStatePayload(outDir: string) {
  const meta = loadStudioMeta();
  const songsRaw = readCatalogOrdered(outDir);
  const catPath = path.join(outDir, 'catalog.txt');
  const catCrc = fs.existsSync(catPath) ? crc32(fs.readFileSync(catPath)) : 0;
  const pubCfg = loadConfig();

  let syncState: 'unconfigured' | 'synced' | 'dirty' = 'unconfigured';
  if (pubCfg) {
    syncState = meta.lastPublishedCatalogCrc === catCrc && songsRaw.length > 0 ? 'synced' : 'dirty';
  }

  const songs = songsRaw.map((s) => {
    const sm = meta.songs[s.file] || {};
    const hasMidi = Boolean(findSongMidiFullPath(outDir, s.file, s.title, meta));
    return {
      ...s,
      key: sm.key,
      profileId: sm.profileId,
      hasMidi,
    };
  });

  const inCatTitles = new Set(songsRaw.map((s) => s.title));
  const inCatSources = new Set(Object.values(meta.songs).map((x) => x.sourceMidi).filter(Boolean));
  const midiFolderFiles = fs.existsSync(MIDI_DIR)
    ? fs
        .readdirSync(MIDI_DIR)
        .filter((f) => /\.(mid|midi)$/i.test(f))
        .sort()
        .map((name) => {
          const base = name.replace(/(?:\.midi?)+$/i, '');
          return {
            name,
            alreadyInCatalog: inCatSources.has(name) || inCatTitles.has(cleanTitle(base)),
          };
        })
    : [];

  return {
    songs,
    profiles: [...BUILTIN_PROFILES, ...loadUserProfiles()],
    publishConfig: pubCfg,
    syncState,
    midiFolderFiles,
    hasResponseCurve: Boolean(loadResponseCurve()),
    secretsSsid: readSecretsSsid(),
  };
}

function convertOneBuffer(
  outDir: string,
  buf: Buffer,
  fileName: string,
  titleOverride: string | undefined,
  replaceFile: string | undefined,
  rawOptions: Record<string, unknown>,
  saveToMidiFolder: boolean,
) {
  const quantize = Number(rawOptions.quantize) || 0;
  const { midi, tracks, beatTimes, keySignatures } = parseMidiBufferToTracks(buf, quantize);
  if (tracks.every((t) => t.notes.length === 0)) {
    throw new Error(`"${fileName}" contains no playable MIDI notes.`);
  }

  if (saveToMidiFolder) {
    fs.mkdirSync(MIDI_DIR, { recursive: true });
    const safeName = path.basename(fileName).replace(/[<>:"/\\|?*]+/g, '_');
    const dst = path.join(MIDI_DIR, safeName);
    if (!fs.existsSync(dst) || fs.readFileSync(dst).compare(buf) !== 0) {
      fs.writeFileSync(dst, buf);
    }
  }

  const opt = buildArrangeOptions(rawOptions, beatTimes, keySignatures);
  const result = arrange(tracks, opt);
  const events = buildEvents(result.voices);

  const base = path.basename(fileName).replace(/(?:\.midi?)+$/i, '').replace(/\.[^.]+$/, '');
  const songTitle = cleanTitle(titleOverride || base);
  fs.mkdirSync(outDir, { recursive: true });

  const prevOrder = readCatalogOrdered(outDir).map((s) => s.file);
  const slug = replaceFile ? freshReplacementSlug(base, replaceFile) : chooseSongSlug(outDir, base, songTitle);
  const ctName = `${slug}.ct`;

  const encoded = encodeText(events, midi.duration, songTitle);
  fs.writeFileSync(path.join(outDir, ctName), encoded.text, 'utf8');
  fs.writeFileSync(path.join(outDir, `${slug}.mid`), buf);

  const meta = loadStudioMeta();
  if (replaceFile && replaceFile !== ctName) {
    const oldPath = path.join(outDir, replaceFile);
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    const oldMid = path.join(outDir, replaceFile.replace(/\.ct$/, '.mid'));
    if (fs.existsSync(oldMid)) fs.unlinkSync(oldMid);
    delete meta.songs[replaceFile];
    meta.deletedSinceSync = (meta.deletedSinceSync || []).filter((f) => f !== replaceFile);
    if (!meta.deletedSinceSync.includes(replaceFile)) meta.deletedSinceSync.push(replaceFile);
    const repIdx = prevOrder.indexOf(replaceFile);
    if (repIdx >= 0) prevOrder[repIdx] = ctName;
    else prevOrder.push(ctName);
    writeCatalogWithExactOrder(outDir, prevOrder);
  } else {
    rebuildCatalog(outDir, ctName);
  }
  meta.deletedSinceSync = (meta.deletedSinceSync || []).filter((f) => f !== ctName);

  meta.songs[ctName] = {
    sourceMidi: path.basename(fileName).replace(/[<>:"/\\|?*]+/g, '_'),
    profileId: typeof rawOptions.profileId === 'string' ? rawOptions.profileId : 'custom',
    key: result.report.key,
    leadLock: result.report.voicing.leadBuzzerPct,
    bassLock: result.report.voicing.bassBuzzerPct,
    melodyCov: result.report.melody.windowCoveragePct,
    melodyNotes: result.report.melody.kept,
    chordsPreview: result.report.chords.first.slice(0, 6).join(' '),
  };
  saveStudioMeta(meta);

  return { file: ctName, title: songTitle, report: result.report };
}

function readBody(req: http.IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error('Request payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function syncPullIntoStudio(outDir: string, mode: 'merge' | 'mirror', logs: string[]) {
  const meta = loadStudioMeta();
  const res = await pullFolder(outDir, {
    mode,
    midiMirrorDir: MIDI_DIR,
    locallyDeletedFiles: mode === 'merge' ? meta.deletedSinceSync : [],
    secretsHeaderPath: SECRETS_PATH,
    queryWranglerOnFailure: true,
    log: (s) => logs.push(s),
  });
  if (res.code === 0) {
    if (res.manifest) {
      for (const ms of res.manifest.songs) {
        meta.songs[ms.ctFile] = {
          ...(meta.songs[ms.ctFile] || {}),
          ...(ms.midiOriginalName ? { sourceMidi: ms.midiOriginalName } : {}),
          ...(ms.profileId ? { profileId: ms.profileId } : {}),
          ...(ms.key ? { key: ms.key } : {}),
          ...(ms.leadLock !== undefined ? { leadLock: ms.leadLock } : {}),
          ...(ms.bassLock !== undefined ? { bassLock: ms.bassLock } : {}),
          ...(ms.melodyCov !== undefined ? { melodyCov: ms.melodyCov } : {}),
          ...(ms.melodyNotes !== undefined ? { melodyNotes: ms.melodyNotes } : {}),
          ...(ms.chordsPreview ? { chordsPreview: ms.chordsPreview } : {}),
        };
      }
      if (Array.isArray(res.manifest.customProfiles) && res.manifest.customProfiles.length > 0) {
        const cur = loadUserProfiles();
        const existingIds = new Set(cur.map((p) => p.id));
        for (const cp of res.manifest.customProfiles as ProfileDef[]) {
          if (cp && typeof cp.id === 'string' && !existingIds.has(cp.id)) cur.push(cp);
        }
        saveUserProfiles(cur);
      }
    }
    const catPath = path.join(outDir, 'catalog.txt');
    const localCount = readCatalogOrdered(outDir).length;
    if (fs.existsSync(catPath) && (mode === 'mirror' || (localCount === res.remoteSongsCount && (meta.deletedSinceSync || []).length === 0))) {
      meta.lastPublishedCatalogCrc = crc32(fs.readFileSync(catPath));
    }
    if (mode === 'mirror') meta.deletedSinceSync = [];
    saveStudioMeta(meta);
  }
  return res;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function runWranglerAsync(subArgs: string[], timeoutMs = 120000): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const args = [...wranglerCmd(), ...subArgs];
    const win = process.platform === 'win32';
    const child = win
      ? spawn(args.map((a) => quoteArg(a, true)).join(' '), { shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(args[0], args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      resolve({ code: 124, output: out + '\nTimed out waiting for Wrangler.' });
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.stderr?.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, output: out + '\n' + err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const clean = out.replace(/\x1b\[[0-9;]*m/g, '').trim();
      resolve({ code: code ?? 1, output: clean });
    });
  });
}

// Parse CLI args
let port = Number(process.env.PORT) || 4321;
let explicitPort = Boolean(process.env.PORT);
let outDir = path.join(CONV_ROOT, 'out');
let autoOpen = false;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--port' && argv[i + 1]) {
    port = Number(argv[++i]) || 4321;
    explicitPort = true;
  } else if (argv[i] === '--out' && argv[i + 1]) outDir = path.resolve(argv[++i]);
  else if (argv[i] === '--midi-dir' && argv[i + 1]) MIDI_DIR = path.resolve(argv[++i]);
  else if (argv[i] === '--meta' && argv[i + 1]) META_PATH = path.resolve(argv[++i]);
  else if (argv[i] === '--profiles' && argv[i + 1]) USER_PROFILES_PATH = path.resolve(argv[++i]);
  else if (argv[i] === '--open') autoOpen = true;
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    const pathname = u.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(STUDIO_HTML);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, buildStatePayload(outDir));
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/midi/')) {
      const file = decodeURIComponent(pathname.slice('/api/midi/'.length));
      if (!/^[a-z0-9_]{1,24}\.ct$/.test(file)) {
        sendJson(res, 400, { error: 'Invalid song filename' });
        return;
      }
      const fp = path.join(outDir, file);
      if (!fs.existsSync(fp)) {
        sendJson(res, 404, { error: 'Song file not found' });
        return;
      }
      const parsed = parseCt1(fs.readFileSync(fp, 'utf8'));
      const meta = loadStudioMeta();
      const found = findSongMidiFullPath(outDir, file, parsed.title, meta);
      if (!found) {
        sendJson(res, 404, { error: 'Editable MIDI not found for this song.' });
        return;
      }
      const mbuf = fs.readFileSync(found.fullPath);
      const safeDl = found.downloadName.replace(/["\\\r\n]/g, '_');
      res.writeHead(200, {
        'Content-Type': 'audio/midi',
        'Content-Length': String(mbuf.length),
        'Content-Disposition': `attachment; filename="${encodeURIComponent(safeDl)}"`,
        'Cache-Control': 'no-store',
      });
      res.end(mbuf);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/song/')) {
      const file = decodeURIComponent(pathname.slice('/api/song/'.length));
      if (!/^[a-z0-9_]{1,24}\.ct$/.test(file)) {
        sendJson(res, 400, { error: 'Invalid song filename' });
        return;
      }
      const fp = path.join(outDir, file);
      if (!fs.existsSync(fp)) {
        sendJson(res, 404, { error: 'Song file not found' });
        return;
      }
      const raw = fs.readFileSync(fp, 'utf8');
      const parsed = parseCt1(raw);
      const meta = loadStudioMeta();
      const srcMidi = findSongMidiFullPath(outDir, file, parsed.title, meta);
      let midiTracks: unknown[] = [];
      if (srcMidi) {
        try {
          const buf = fs.readFileSync(srcMidi.fullPath);
          const { tracks, beatTimes, keySignatures } = parseMidiBufferToTracks(buf, 0);
          const ar = arrange(tracks, { ...DEFAULTS, buzzers: 4, beatTimes, keySignatures });
          midiTracks = ar.tracks;
        } catch {}
      }
      sendJson(res, 200, {
        file,
        size: Buffer.byteLength(raw, 'utf8'),
        ...parsed,
        totalNotes: parsed.voices.reduce((s, v) => s + v.length, 0),
        meta: meta.songs[file] || null,
        hasSourceMidi: Boolean(srcMidi),
        midiTracks,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/inspect-midi') {
      const body = JSON.parse(await readBody(req));
      const buf = Buffer.from(String(body.base64 || ''), 'base64');
      const { tracks, beatTimes, keySignatures } = parseMidiBufferToTracks(buf, 0);
      const ar = arrange(tracks, { ...DEFAULTS, buzzers: 4, beatTimes, keySignatures });
      const base = path.basename(String(body.fileName || 'Song')).replace(/(?:\.midi?)+$/i, '');
      sendJson(res, 200, {
        suggestedTitle: cleanTitle(base),
        key: ar.report.key,
        tracks: ar.tracks,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/convert') {
      const body = JSON.parse(await readBody(req));
      const items = Array.isArray(body.items) ? body.items : [];
      const options = body.options && typeof body.options === 'object' ? body.options : {};
      const converted = [];
      for (const it of items) {
        const buf = Buffer.from(String(it.base64 || ''), 'base64');
        converted.push(
          convertOneBuffer(outDir, buf, String(it.fileName || 'song.mid'), it.title, it.replaceFile, options, true),
        );
      }
      sendJson(res, 200, { converted });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/convert-folder') {
      const body = JSON.parse(await readBody(req));
      const names: string[] = Array.isArray(body.fileNames) ? body.fileNames : [];
      const options = body.options && typeof body.options === 'object' ? body.options : {};
      const converted = [];
      for (const name of names) {
        const safe = path.basename(String(name));
        const full = path.join(MIDI_DIR, safe);
        if (!fs.existsSync(full)) continue;
        const buf = fs.readFileSync(full);
        converted.push(convertOneBuffer(outDir, buf, safe, undefined, undefined, options, false));
      }
      sendJson(res, 200, { converted });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/reconvert') {
      const body = JSON.parse(await readBody(req));
      const file = String(body.file || '');
      const fp = path.join(outDir, file);
      if (!fs.existsSync(fp)) throw new Error('Song not found in catalog');
      const hdr = parseCt1(fs.readFileSync(fp, 'utf8'));
      const meta = loadStudioMeta();
      const srcMidi = findSongMidiFullPath(outDir, file, hdr.title, meta);
      if (!srcMidi) throw new Error('Editable MIDI file not found locally — pull from Cloud or use Swap button instead.');
      const buf = fs.readFileSync(srcMidi.fullPath);
      const r = convertOneBuffer(outDir, buf, srcMidi.downloadName, hdr.title, file, body.options || {}, false);
      sendJson(res, 200, r);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/songs/reorder') {
      const body = JSON.parse(await readBody(req));
      const order: string[] = Array.isArray(body.order) ? body.order.map(String) : [];
      writeCatalogWithExactOrder(outDir, order);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/songs/rename') {
      const body = JSON.parse(await readBody(req));
      const file = String(body.file || '');
      if (!/^[a-z0-9_]{1,24}\.ct$/.test(file)) throw new Error('Invalid song filename');
      const fp = path.join(outDir, file);
      if (!fs.existsSync(fp)) throw new Error('Song file not found');
      const newTitle = cleanTitle(String(body.title || 'Untitled'));
      const lines = fs.readFileSync(fp, 'utf8').split(/\r?\n/);
      const m = /^CT1 (\d+) (\d+) (.*)$/.exec(lines[0] || '');
      if (!m) throw new Error('Invalid CT1 header');
      lines[0] = `CT1 ${m[1]} ${m[2]} ${newTitle}`;
      fs.writeFileSync(fp, lines.join('\n'), 'utf8');
      const order = readCatalogOrdered(outDir).map((s) => s.file);
      writeCatalogWithExactOrder(outDir, order);
      sendJson(res, 200, { ok: true, title: newTitle });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/songs/delete') {
      const body = JSON.parse(await readBody(req));
      const files: string[] = Array.isArray(body.files) ? body.files.map(String) : [];
      const meta = loadStudioMeta();
      const remaining = readCatalogOrdered(outDir)
        .map((s) => s.file)
        .filter((f) => !files.includes(f));
      for (const f of files) {
        if (!/^[a-z0-9_]{1,24}\.ct$/.test(f)) continue;
        const fp = path.join(outDir, f);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
        const mp = path.join(outDir, f.replace(/\.ct$/, '.mid'));
        if (fs.existsSync(mp)) fs.unlinkSync(mp);
        delete meta.songs[f];
        if (!meta.deletedSinceSync) meta.deletedSinceSync = [];
        if (!meta.deletedSinceSync.includes(f)) meta.deletedSinceSync.push(f);
      }
      saveStudioMeta(meta);
      writeCatalogWithExactOrder(outDir, remaining);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/profiles/save') {
      const body = JSON.parse(await readBody(req));
      const name = String(body.name || 'Custom Profile').slice(0, 36);
      const description = String(body.description || 'Custom profile').slice(0, 90);
      const id = 'user_' + Date.now().toString(36);
      const arr = loadUserProfiles();
      arr.push({ id, name, description, custom: true, options: body.options || {} });
      saveUserProfiles(arr);
      sendJson(res, 200, { ok: true, id });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/profiles/delete') {
      const body = JSON.parse(await readBody(req));
      const id = String(body.id || '');
      saveUserProfiles(loadUserProfiles().filter((p) => p.id !== id));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/response') {
      const body = JSON.parse(await readBody(req));
      if (body.clear) {
        if (fs.existsSync(RESPONSE_PATH)) fs.unlinkSync(RESPONSE_PATH);
        sendJson(res, 200, { ok: true });
        return;
      }
      const parsed = JSON.parse(String(body.jsonText || '').replace(/^\uFEFF/, ''));
      const notes = parsed.notes && typeof parsed.notes === 'object' ? parsed.notes : parsed;
      if (!notes || typeof notes !== 'object') throw new Error('Invalid response.json format');
      fs.writeFileSync(RESPONSE_PATH, JSON.stringify({ notes }, null, 2) + '\n', 'utf8');
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/publish/whoami') {
      const r = await runWranglerAsync(['whoami'], 30000);
      const loggedIn =
        r.code === 0 &&
        !/not authenticated|not logged in|run `wrangler login`/i.test(r.output);
      const emailMatch = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(r.output);
      sendJson(res, 200, {
        loggedIn,
        summary: loggedIn
          ? emailMatch
            ? `Signed in (${emailMatch[0]})`
            : 'Signed in to Cloudflare Wrangler'
          : 'Not signed in — click "Sign in to Cloudflare" first',
        logs: r.output,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/publish/login') {
      const r = await runWranglerAsync(['login'], 180000);
      sendJson(res, 200, {
        ok: r.code === 0,
        logs: r.output || (r.code === 0 ? 'Wrangler login succeeded.' : 'Wrangler login did not complete.'),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/publish/setup') {
      const body = JSON.parse(await readBody(req));
      const project = String(body.project || '').trim();
      const baseUrl = String(body.baseUrl || '').trim() || undefined;
      const existing = Boolean(body.existing);
      const logs: string[] = [];
      const code = setupProject(project, baseUrl, existing, (s) => logs.push(s));
      if (code !== 0) {
        throw new Error(logs.join('\n') || 'Wrangler setup failed.');
      }
      // Automatically download existing online catalog + editable .mid files into Studio!
      if (existing) {
        logs.push('');
        logs.push('Syncing existing online catalog & MIDI files into Studio...');
        await syncPullIntoStudio(outDir, 'merge', logs);
      }
      const cfg = loadConfig();
      sendJson(res, 200, {
        ok: true,
        config: cfg,
        message: logs.join('\n') || `Saved publish.config.json\nProject: ${cfg?.project}\nBASE_URL: ${cfg?.baseUrl}`,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/publish/pull') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const mode = body.mode === 'mirror' ? 'mirror' : 'merge';
      const logs: string[] = [];
      const r = await syncPullIntoStudio(outDir, mode, logs);
      sendJson(res, 200, {
        code: r.code,
        remoteSongsCount: r.remoteSongsCount,
        downloadedCt: r.downloadedCt,
        downloadedMidi: r.downloadedMidi,
        repairedFiles: r.repairedFiles,
        repairedBaseUrl: r.repairedBaseUrl,
        logs: logs.join('\n'),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/publish/run') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const logs: string[] = [];
      const preMeta = loadStudioMeta();
      // Safe-Merge Guard: if this local folder has NEVER synced with Cloud yet, pull & merge existing online songs first
      // so a fresh folder with 1 new song never accidentally wipes an existing 15-song online catalog!
      if (preMeta.lastPublishedCatalogCrc === undefined && !body.forceOverwrite) {
        logs.push('[Safe-Sync] Checking Cloud for existing songs before first publish from this folder...');
        const pr = await syncPullIntoStudio(outDir, 'merge', logs);
        if (pr.code === 1) {
          sendJson(res, 200, { code: 1, logs: logs.join('\n') });
          return;
        }
      }
      const meta = loadStudioMeta();
      const code = await publishFolder(outDir, {
        extraMidiDir: MIDI_DIR,
        songMetaMap: meta.songs,
        customProfiles: loadUserProfiles(),
        log: (s) => logs.push(s),
      });
      if (code === 0) {
        const catPath = path.join(outDir, 'catalog.txt');
        if (fs.existsSync(catPath)) {
          const freshMeta = loadStudioMeta();
          freshMeta.lastPublishedCatalogCrc = crc32(fs.readFileSync(catPath));
          freshMeta.deletedSinceSync = [];
          saveStudioMeta(freshMeta);
        }
      }
      sendJson(res, 200, { code, logs: logs.join('\n') });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/secrets/save') {
      const body = JSON.parse(await readBody(req));
      const ssid = String(body.ssid || '').replace(/["\\\r\n]/g, '');
      let pass = String(body.password || '').replace(/["\\\r\n]/g, '');
      // Preserve existing password if user left password blank while updating SSID or BASE_URL
      if (!pass && fs.existsSync(SECRETS_PATH)) {
        const old = fs.readFileSync(SECRETS_PATH, 'utf8');
        const mp = /#define\s+WIFI_PASSWORD\s+"([^"]*)"/.exec(old);
        if (mp) pass = mp[1];
      }
      const cfg = loadConfig();
      let baseUrl = String(body.baseUrl || cfg?.baseUrl || 'https://YOUR-SITE.pages.dev/').replace(/["\\\r\n]/g, '');
      if (!baseUrl.endsWith('/')) baseUrl += '/';
      if (!ssid) throw new Error('Please enter your 2.4 GHz Wi-Fi SSID.');
      const asciiContent = [
        '// Pure ASCII (no UTF-8 BOM) - generated by CHIPTUNE32 Studio.',
        '#pragma once',
        '',
        `#define WIFI_SSID     "${ssid}"`,
        `#define WIFI_PASSWORD "${pass}"`,
        `#define BASE_URL      "${baseUrl}"`,
        '',
      ].join('\n');
      fs.mkdirSync(path.dirname(SECRETS_PATH), { recursive: true });
      fs.writeFileSync(SECRETS_PATH, Buffer.from(asciiContent, 'ascii'));
      sendJson(res, 200, { ok: true, message: `Wrote pure-ASCII BOM-free secrets.h to:\n${SECRETS_PATH}` });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
  }
});

function openBrowserWindow(localUrl: string) {
  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      process.env['LOCALAPPDATA'] ? path.join(process.env['LOCALAPPDATA'], 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    ].filter(Boolean);
    for (const exe of candidates) {
      if (fs.existsSync(exe)) {
        try {
          const child = spawn(exe, [`--app=${localUrl}`], { detached: true, stdio: 'ignore' });
          child.unref();
          return;
        } catch {}
      }
    }
    exec(`cmd /c start "" "${localUrl}"`);
  } else if (process.platform === 'darwin') {
    exec(`open "${localUrl}"`);
  } else {
    exec(`xdg-open "${localUrl}" >/dev/null 2>&1 || true`);
  }
}

let portAttempts = 0;
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE' && !explicitPort && portAttempts < 15) {
    portAttempts++;
    port++;
    server.listen(port, '0.0.0.0');
    return;
  }
  console.error(`Failed to start CHIPTUNE32 Studio on port ${port}: ${err.message}`);
  process.exit(1);
});

server.listen(port, '0.0.0.0', () => {
  const localUrl = `http://127.0.0.1:${port}`;
  console.log(`\n  CHIPTUNE32 Studio running at: ${localUrl}`);
  console.log(`  Catalog folder:               ${outDir}\n`);
  if (autoOpen) openBrowserWindow(localUrl);

  // Automatic startup Cloud Pull if local catalog is empty and a Cloud config (or secrets.h BASE_URL) is available
  if (readCatalogOrdered(outDir).length === 0) {
    const bootLogs: string[] = [];
    const discovered = tryAutoDiscoverOrRepairConfig(SECRETS_PATH, (s) => bootLogs.push(s), false);
    if (discovered) {
      console.log(`  Local catalog is empty — syncing existing songs & MIDIs from ${discovered.baseUrl} ...`);
      syncPullIntoStudio(outDir, 'merge', bootLogs)
        .then((r) => {
          if (r.code === 0) {
            console.log(`  Synced ${r.remoteSongsCount} song(s) (${r.downloadedMidi} MIDI file(s)) from Cloud.`);
          }
        })
        .catch(() => {});
    }
  }
});
