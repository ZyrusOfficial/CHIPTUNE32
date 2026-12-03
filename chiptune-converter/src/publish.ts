#!/usr/bin/env node
// Publishes and syncs the converter's output folder with Cloudflare Pages (Direct Upload with Wrangler).
// Uploads catalog.txt + .ct files (for ESP32) AND .mid files + studio.manifest (for multi-device Studio sync).
//
//   node dist/publish.js --setup <project-name> [--url https://...] [--existing]   one time
//   node dist/publish.js <out_dir> [--dry-run] [--no-verify]                       upload catalog + .ct + .mid
//   node dist/publish.js <out_dir> --pull [--mirror]                               download/sync from Cloudflare

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { cleanTitle, crc32, limitWarnings } from './text';

export interface PublishConfig {
  project: string;
  branch: string;
  baseUrl: string; // ends with "/", this is what goes into BASE_URL in the ESP32's secrets.h
}

export interface ManifestSongEntry {
  slot: number;
  ctFile: string;
  ctSize: number;
  ctCrc: string;
  lengthMs: number;
  title: string;
  midiFile?: string;
  midiSize?: number;
  midiCrc?: string;
  midiOriginalName?: string;
  profileId?: string;
  key?: string;
  leadLock?: number;
  bassLock?: number;
  melodyCov?: number;
  melodyNotes?: number;
  chordsPreview?: string;
}

export interface StudioManifest {
  version: 1;
  updatedAt: string;
  songs: ManifestSongEntry[];
  customProfiles?: unknown[];
}

const ROOT = path.resolve(__dirname, '..');
const SONG_NAME = /^[a-z0-9_]{1,24}\.ct$/;
const MIDI_SLUG_NAME = /^[a-z0-9_]{1,24}\.mid$/;
const PROJECT_NAME = /^(?:[a-z0-9]|[a-z0-9][a-z0-9-]{0,56}[a-z0-9])$/;
const MAX_FILES = 20000; // Cloudflare Pages limit per deployment
const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB per file

export function configPath(): string {
  return process.env.CHIPTUNE_PUBLISH_CONFIG || path.join(ROOT, 'publish.config.json');
}

export function normalizeBaseUrl(raw: string): string | null {
  let u = raw.trim().replace(/^["']+|["']+$/g, '');
  if (!u) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(u)) {
    if (!/^https?:\/\//i.test(u)) return null;
  } else if (PROJECT_NAME.test(u)) {
    u = `https://${u}.pages.dev/`;
  } else if (/^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(u)) {
    u = `https://${u}`;
  } else {
    return null;
  }
  u = u.replace(/\/(?:catalog\.txt|studio\.manifest|studio-manifest\.json|index\.html)(?:\?.*)?$/i, '/');
  u = u.replace(/^http:\/\/([a-z0-9-]+\.pages\.dev)/i, 'https://$1');
  if (!u.endsWith('/')) u += '/';
  return u;
}

export function loadConfig(): PublishConfig | null {
  const p = configPath();
  if (!fs.existsSync(p)) return null;
  try {
    const c = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof c.project === 'string' && typeof c.baseUrl === 'string' && typeof c.branch === 'string') {
      const norm = normalizeBaseUrl(c.baseUrl);
      return { project: c.project, branch: c.branch, baseUrl: norm || c.baseUrl };
    }
  } catch {
    /* fall through */
  }
  return null;
}

export function saveConfig(c: PublishConfig): void {
  fs.writeFileSync(configPath(), JSON.stringify(c, null, 2) + '\n', 'utf8');
}

// The Wrangler command. Tests replace it with a fake through CHIPTUNE_WRANGLER.
export function wranglerCmd(): string[] {
  const o = process.env.CHIPTUNE_WRANGLER;
  return o ? o.split(' ').filter(Boolean) : ['npx', '--yes', 'wrangler@4'];
}

export function quoteArg(a: string, windows: boolean): string {
  if (!windows) return a;
  return /^[A-Za-z0-9_\-./:=@\\]+$/.test(a) ? a : '"' + a.replace(/"/g, '\\"') + '"';
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

function run(args: string[], captureLog?: (s: string) => void): { code: number; output: string } {
  const win = process.platform === 'win32';
  const stdio = captureLog ? ('pipe' as const) : ('inherit' as const);
  const r = win
    ? spawnSync(args.map((a) => quoteArg(a, true)).join(' '), { stdio, shell: true, encoding: 'utf8' })
    : spawnSync(args[0], args.slice(1), { stdio, encoding: 'utf8' });
  const combined = captureLog ? stripAnsi(`${r.stdout || ''}${r.stderr || ''}`) : '';
  if (captureLog && combined.trim()) {
    for (const ln of combined.trimEnd().split(/\r?\n/)) captureLog(ln);
  }
  if (r.error) {
    const msg = 'Could not start the command: ' + r.error.message + '\nIs Node.js (with npx) installed and on your PATH?';
    if (captureLog) captureLog(msg);
    else console.error(msg);
    return { code: 1, output: combined };
  }
  return { code: r.status === null ? 1 : r.status, output: combined };
}

export interface LocalSong {
  file: string;
  size: number;
  crc: number;
  length: number;
  title: string;
  midiFile?: string;
  midiPath?: string;
  midiSize?: number;
  midiCrc?: number;
  midiOriginalName?: string;
}

function isValidMidiBytes(buf: Buffer): boolean {
  return buf.length >= 14 && buf[0] === 0x4d && buf[1] === 0x54 && buf[2] === 0x68 && buf[3] === 0x64;
}

function isValidCt1Bytes(buf: Buffer, expectLengthMs?: number): boolean {
  const txt = buf.toString('utf8');
  const lines = txt.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length < 2) return false;
  const m = /^CT1 (\d+) (\d+) (.*)$/.exec(lines[0]);
  if (!m) return false;
  const lengthMs = Number(m[1]);
  const eventCount = Number(m[2]);
  if (expectLengthMs !== undefined && lengthMs !== expectLengthMs) return false;
  if (lines.length - 1 !== eventCount) return false;
  return /^\d*E$/.test(lines[lines.length - 1]);
}

function locateCompanionMidi(
  outDir: string,
  song: { file: string; title: string },
  extraMidiDir?: string,
  hintedSourceMidi?: string,
): { fullPath: string; originalName: string } | null {
  const slugMid = song.file.replace(/\.ct$/, '.mid');
  const direct = path.join(outDir, slugMid);
  if (fs.existsSync(direct)) {
    const b = fs.readFileSync(direct);
    if (isValidMidiBytes(b) && b.length <= MAX_FILE_BYTES) {
      return { fullPath: direct, originalName: hintedSourceMidi || slugMid };
    }
  }
  const midiDir = extraMidiDir || path.resolve(ROOT, '..', 'MIDI');
  if (hintedSourceMidi) {
    const p = path.join(midiDir, path.basename(hintedSourceMidi));
    if (fs.existsSync(p)) {
      const b = fs.readFileSync(p);
      if (isValidMidiBytes(b) && b.length <= MAX_FILE_BYTES) {
        return { fullPath: p, originalName: path.basename(hintedSourceMidi) };
      }
    }
  }
  if (fs.existsSync(midiDir)) {
    for (const fn of fs.readdirSync(midiDir)) {
      if (!/\.(mid|midi)$/i.test(fn)) continue;
      const base = fn.replace(/(?:\.midi?)+$/i, '');
      if (cleanTitle(base) === song.title) {
        const p = path.join(midiDir, fn);
        const b = fs.readFileSync(p);
        if (isValidMidiBytes(b) && b.length <= MAX_FILE_BYTES) {
          return { fullPath: p, originalName: fn };
        }
      }
    }
  }
  return null;
}

// Reads catalog.txt and checks that every song file exists and matches its size and checksum.
export function readLocalCatalog(
  outDir: string,
  extraMidiDir?: string,
  songMetaMap?: Record<string, Partial<ManifestSongEntry> & { sourceMidi?: string }>,
): { songs: LocalSong[]; text: Buffer } {
  const catPath = path.join(outDir, 'catalog.txt');
  if (!fs.existsSync(catPath)) throw new Error(`no catalog.txt in "${outDir}". Convert a song into that folder first.`);
  const rawBuf = fs.readFileSync(catPath);
  const cleanStr = rawBuf.toString('utf8').replace(/^\uFEFF/, '');
  const text = Buffer.from(cleanStr, 'utf8');
  const lines = cleanStr.split(/\r?\n/);
  if (lines[0] !== 'CATALOG 2') throw new Error('catalog.txt is not in the expected format (first line should be "CATALOG 2"). Convert a song again to rebuild it.');
  const songs: LocalSong[] = [];
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const f = line.split('\t');
    if (f.length !== 5) throw new Error(`bad line in catalog.txt: "${line}"`);
    const [file, size, crc, length, title] = f;
    if (!SONG_NAME.test(file)) throw new Error(`catalog.txt lists an unusable file name: "${file}"`);
    const fp = path.join(outDir, file);
    if (!fs.existsSync(fp)) throw new Error(`catalog.txt lists ${file} but the file is missing from "${outDir}"`);
    const data = fs.readFileSync(fp);
    if (data.length !== Number(size) || crc32(data).toString(16).padStart(8, '0') !== crc) {
      throw new Error(`${file} does not match catalog.txt (changed after the catalog was built). Convert it again.`);
    }
    if (data.length > MAX_FILE_BYTES) throw new Error(`${file} is bigger than Cloudflare's 25 MiB file limit`);

    const entry: LocalSong = { file, size: data.length, crc: Number.parseInt(crc, 16), length: Number(length), title };
    const hinted = songMetaMap?.[file]?.sourceMidi || songMetaMap?.[file]?.midiOriginalName;
    const mid = locateCompanionMidi(outDir, entry, extraMidiDir, hinted);
    if (mid) {
      const mbuf = fs.readFileSync(mid.fullPath);
      entry.midiFile = file.replace(/\.ct$/, '.mid');
      entry.midiPath = mid.fullPath;
      entry.midiSize = mbuf.length;
      entry.midiCrc = crc32(mbuf);
      entry.midiOriginalName = mid.originalName;
    }
    songs.push(entry);
  }
  if (songs.length * 2 + 3 > MAX_FILES) throw new Error('too many songs for one Cloudflare Pages deployment');
  return { songs, text };
}

// Copies catalog.txt, .ct files, companion .mid files, and studio-manifest.json into a clean temporary folder.
function stage(
  outDir: string,
  songs: LocalSong[],
  catalog: Buffer,
  songMetaMap?: Record<string, Partial<ManifestSongEntry> & { sourceMidi?: string }>,
  customProfiles?: unknown[],
): { dir: string; manifestBuf: Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chiptune-site-'));
  fs.writeFileSync(path.join(dir, 'catalog.txt'), catalog);
  const manifestSongs: ManifestSongEntry[] = [];
  for (let i = 0; i < songs.length; i++) {
    const s = songs[i];
    fs.copyFileSync(path.join(outDir, s.file), path.join(dir, s.file));
    if (s.midiFile && s.midiPath && fs.existsSync(s.midiPath)) {
      fs.copyFileSync(s.midiPath, path.join(dir, s.midiFile));
    }
    const sm = songMetaMap?.[s.file] || {};
    manifestSongs.push({
      slot: i + 1,
      ctFile: s.file,
      ctSize: s.size,
      ctCrc: s.crc.toString(16).padStart(8, '0'),
      lengthMs: s.length,
      title: s.title,
      ...(s.midiFile && s.midiSize !== undefined && s.midiCrc !== undefined
        ? {
            midiFile: s.midiFile,
            midiSize: s.midiSize,
            midiCrc: s.midiCrc.toString(16).padStart(8, '0'),
            midiOriginalName: s.midiOriginalName || s.midiFile,
          }
        : {}),
      ...(sm.profileId ? { profileId: sm.profileId } : {}),
      ...(sm.key ? { key: sm.key } : {}),
      ...(sm.leadLock !== undefined ? { leadLock: sm.leadLock } : {}),
      ...(sm.bassLock !== undefined ? { bassLock: sm.bassLock } : {}),
      ...(sm.melodyCov !== undefined ? { melodyCov: sm.melodyCov } : {}),
      ...(sm.melodyNotes !== undefined ? { melodyNotes: sm.melodyNotes } : {}),
      ...(sm.chordsPreview ? { chordsPreview: sm.chordsPreview } : {}),
    });
  }
  const manifest: StudioManifest = {
    version: 1,
    updatedAt: new Date().toISOString(),
    songs: manifestSongs,
    ...(customProfiles && customProfiles.length > 0 ? { customProfiles } : {}),
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'studio.manifest'), manifestBuf);
  const midiCount = songs.filter((s) => s.midiFile).length;
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    `<!doctype html><meta charset="utf-8"><title>Chiptune songs</title><p>Chiptune song server: ${songs.length} song${songs.length === 1 ? '' : 's'} (${midiCount} MIDI source${midiCount === 1 ? '' : 's'} synced).</p>\n`,
  );
  return { dir, manifestBuf };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface FetchDiagResult {
  status: number;
  body: Buffer;
  error?: string;
}

export async function fetchBytesRobust(url: string, retries = 3, timeoutMs = 15000): Promise<FetchDiagResult> {
  let lastErr = 'no response';
  for (let attempt = 1; attempt <= retries; attempt++) {
    const sep = url.includes('?') ? '&' : '?';
    const bustUrl = `${url}${sep}_cb=${Date.now()}_${attempt}_${Math.floor(Math.random() * 100000)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(bustUrl, {
        headers: {
          'Cache-Control': 'no-cache, no-store, max-age=0',
          Pragma: 'no-cache',
        },
        signal: ctrl.signal,
      });
      const buf = Buffer.from(await r.arrayBuffer());
      clearTimeout(timer);
      if (r.status >= 500 || r.status === 429) {
        lastErr = `HTTP ${r.status}`;
      } else {
        return { status: r.status, body: buf };
      }
    } catch (e) {
      clearTimeout(timer);
      lastErr = e instanceof Error ? e.message : String(e);
    }
    if (attempt < retries) {
      await sleep(attempt === 1 ? 400 : attempt === 2 ? 1100 : 2200);
    }
  }
  return { status: 0, body: Buffer.alloc(0), error: lastErr };
}

// Downloads the catalog, .ct files, and uploaded .mid files from the live site to verify exact CRC match.
async function verifyRemote(cfg: PublishConfig, songs: LocalSong[], catalog: Buffer, log: (s: string) => void): Promise<string | null> {
  const tries = Number(process.env.CHIPTUNE_VERIFY_TRIES || 12);
  const delay = Number(process.env.CHIPTUNE_VERIFY_DELAY_MS || 3000);
  let problem = 'unknown problem';
  for (let attempt = 1; attempt <= tries; attempt++) {
    problem = '';
    const cat = await fetchBytesRobust(`${cfg.baseUrl}catalog.txt`, 1, 10000);
    if (cat.status === 0) problem = `cannot reach ${cfg.baseUrl}  (${cat.error || 'wrong address, or no internet'})`;
    else if (cat.status !== 200) problem = `catalog.txt answered HTTP ${cat.status}`;
    else if (!cat.body.equals(catalog)) problem = 'the online catalog.txt is not the new one yet';
    else {
      for (const s of songs) {
        const r = await fetchBytesRobust(`${cfg.baseUrl}${s.file}?v=${s.crc.toString(16).padStart(8, '0')}`, 1, 10000);
        if (r.status !== 200) {
          problem = `${s.file} is not online (HTTP ${r.status || 'no answer'})`;
          break;
        }
        if (r.body.length !== s.size || crc32(r.body) !== s.crc) {
          problem = `${s.file} online differs from the local file`;
          break;
        }
        if (s.midiFile && s.midiSize !== undefined && s.midiCrc !== undefined) {
          const mr = await fetchBytesRobust(`${cfg.baseUrl}${s.midiFile}?v=${s.midiCrc.toString(16).padStart(8, '0')}`, 1, 12000);
          if (mr.status !== 200) {
            problem = `${s.midiFile} is not online (HTTP ${mr.status || 'no answer'})`;
            break;
          }
          if (mr.body.length !== s.midiSize || crc32(mr.body) !== s.midiCrc) {
            problem = `${s.midiFile} online differs from the local MIDI file`;
            break;
          }
        }
      }
    }
    if (!problem) return null;
    if (attempt < tries) {
      log(`  waiting for the site to update (${attempt}/${tries}): ${problem}`);
      await sleep(delay);
    }
  }
  return problem;
}

// Automatic Troubleshooter: tries to discover or repair publish.config.json via secrets.h or Wrangler
export function tryAutoDiscoverOrRepairConfig(
  secretsHeaderPath: string | undefined,
  log: (s: string) => void,
  queryWranglerOnMissing = false,
): PublishConfig | null {
  const existing = loadConfig();
  if (existing) {
    const fixed = normalizeBaseUrl(existing.baseUrl);
    if (fixed && fixed !== existing.baseUrl) {
      log(`[Auto-Fix] Normalized BASE_URL from "${existing.baseUrl}" -> "${fixed}"`);
      existing.baseUrl = fixed;
      saveConfig(existing);
    }
    return existing;
  }

  // Fallback 1: Read BASE_URL from esp32-player/esp32_player/secrets.h if present
  const secPath = secretsHeaderPath || path.resolve(ROOT, '..', 'esp32-player', 'esp32_player', 'secrets.h');
  if (fs.existsSync(secPath)) {
    try {
      const txt = fs.readFileSync(secPath, 'utf8');
      const m = /#define\s+BASE_URL\s+"([^"]+)"/.exec(txt);
      if (m && m[1] && !/YOUR-SITE|YOUR_SITE|example\.com/i.test(m[1])) {
        const norm = normalizeBaseUrl(m[1]);
        if (norm) {
          const sub = /^https?:\/\/([a-z0-9-]+)\.pages\.dev\//i.exec(norm);
          const project = sub ? sub[1] : 'chiptune-songs';
          const cfg: PublishConfig = { project, branch: 'main', baseUrl: norm };
          saveConfig(cfg);
          log(`[Auto-Discovery] Recovered Cloudflare config from secrets.h: ${norm}`);
          return cfg;
        }
      }
    } catch {}
  }

  // Fallback 2: Ask Wrangler for existing Cloudflare Pages projects if requested
  if (queryWranglerOnMissing) {
    const r = run([...wranglerCmd(), 'pages', 'project', 'list']);
    if (r.code === 0 && r.output) {
      const domainMatch = /\b([a-z0-9-]+\.pages\.dev)\b/gi;
      const domains: string[] = [];
      let dm: RegExpExecArray | null;
      while ((dm = domainMatch.exec(r.output)) !== null) {
        if (!domains.includes(dm[1].toLowerCase())) domains.push(dm[1].toLowerCase());
      }
      const preferred = domains.find((d) => d.includes('chiptune')) || (domains.length === 1 ? domains[0] : undefined);
      if (preferred) {
        const project = preferred.replace(/\.pages\.dev$/, '');
        const cfg: PublishConfig = { project, branch: 'main', baseUrl: `https://${preferred}/` };
        saveConfig(cfg);
        log(`[Auto-Discovery] Detected Cloudflare Pages project via Wrangler: ${cfg.baseUrl}`);
        return cfg;
      }
    }
  }
  return null;
}

// Queries Wrangler deployments/projects to auto-correct a 404/unreachable .pages.dev subdomain (e.g. missing -4821 suffix)
function tryRepairSubdomainViaWrangler(cfg: PublishConfig, log: (s: string) => void): PublishConfig | null {
  log(`[Troubleshooter] Checking Wrangler deployments for project "${cfg.project}" to verify live domain...`);
  const logs: string[] = [];
  const r = run([...wranglerCmd(), 'pages', 'deployment', 'list', '--project-name', cfg.project], (s) => logs.push(s));
  const combined = logs.join('\n') || r.output;
  const urls = [...combined.matchAll(/https:\/\/([a-z0-9-]+)\.pages\.dev\/?/gi)].map((m) => m[1].toLowerCase());
  // Prefer shortest production alias (not 8-char preview deployment hash prefix like a1b2c3d4.project.pages.dev)
  for (const sub of urls) {
    const cand = `https://${sub}.pages.dev/`;
    if (cand.toLowerCase() !== cfg.baseUrl.toLowerCase()) {
      const nextCfg: PublishConfig = { ...cfg, baseUrl: cand };
      saveConfig(nextCfg);
      log(`[Auto-Fix] Updated BASE_URL from "${cfg.baseUrl}" -> "${cand}"`);
      return nextCfg;
    }
  }
  return null;
}

export interface PullOptions {
  mode?: 'merge' | 'mirror';
  midiMirrorDir?: string;
  locallyDeletedFiles?: string[];
  secretsHeaderPath?: string;
  queryWranglerOnFailure?: boolean;
  log?: (s: string) => void;
}

export interface PullResult {
  code: number; // 0 = synced, 1 = failed, 2 = cloud project is empty (no catalog published yet)
  remoteSongsCount: number;
  downloadedCt: number;
  downloadedMidi: number;
  skippedCached: number;
  repairedFiles: number;
  manifest: StudioManifest | null;
  repairedBaseUrl?: string;
}

// Downloads & verifies existing catalog.txt + .ct files + .mid files + studio-manifest.json from Cloudflare Pages,
// with multi-stage automatic troubleshooting for URL errors, CDN caches, partial local files, and legacy deployments.
export async function pullFolder(outDir: string, opts: PullOptions = {}): Promise<PullResult> {
  const mode = opts.mode || 'merge';
  const log = opts.log || ((s: string) => console.log(s));
  const emptyRes = (code: number): PullResult => ({
    code,
    remoteSongsCount: 0,
    downloadedCt: 0,
    downloadedMidi: 0,
    skippedCached: 0,
    repairedFiles: 0,
    manifest: null,
  });

  let cfg = tryAutoDiscoverOrRepairConfig(opts.secretsHeaderPath, log, Boolean(opts.queryWranglerOnFailure));
  if (!cfg) {
    log('Cloud config not set up yet. Open "Cloudflare & Wi-Fi" and enter your Pages project or URL.');
    return emptyRes(1);
  }

  log(`Checking online catalog at ${cfg.baseUrl}catalog.txt ...`);
  let catRes = await fetchBytesRobust(`${cfg.baseUrl}catalog.txt`, 3, 15000);
  let repairedUrl: string | undefined;

  // Automatic Troubleshooting if catalog.txt failed to download!
  if (catRes.status !== 200) {
    if (catRes.status === 404) {
      // Check if root index.html is reachable (distinguishes "empty brand-new project" vs "wrong subdomain URL")
      const rootRes = await fetchBytesRobust(cfg.baseUrl, 1, 8000);
      if (rootRes.status === 200 && rootRes.body.toString('utf8').includes('Chiptune song server')) {
        log('Site root is reachable, retrying catalog.txt with cache-bypass...');
        catRes = await fetchBytesRobust(`${cfg.baseUrl}catalog.txt?force=${Date.now()}`, 2, 12000);
      }
    }

    if (catRes.status !== 200 && opts.queryWranglerOnFailure) {
      const fixedCfg = tryRepairSubdomainViaWrangler(cfg, log);
      if (fixedCfg) {
        cfg = fixedCfg;
        repairedUrl = cfg.baseUrl;
        catRes = await fetchBytesRobust(`${cfg.baseUrl}catalog.txt`, 2, 15000);
      }
    }

    if (catRes.status === 404) {
      log(
        `No catalog.txt found at ${cfg.baseUrl} (HTTP 404). ` +
          `Either this Cloudflare Pages project has never been published yet, or the Live Pages URL needs your project's exact .pages.dev address.`,
      );
      return emptyRes(2);
    }
    if (catRes.status !== 200) {
      log(
        `Could not download catalog.txt from ${cfg.baseUrl} (${catRes.status ? 'HTTP ' + catRes.status : catRes.error || 'network unreachable'}). ` +
          `Check your internet connection and verify BASE_URL in Cloudflare & Wi-Fi Setup.`,
      );
      return emptyRes(1);
    }
  }

  // Parse and validate remote catalog.txt (tolerating UTF-8 BOM and CRLF)
  const catText = catRes.body.toString('utf8').replace(/^\uFEFF/, '');
  const catLines = catText.split(/\r?\n/);
  if (catLines[0] !== 'CATALOG 2') {
    log(`Online catalog.txt at ${cfg.baseUrl} does not start with "CATALOG 2" (got "${(catLines[0] || '').slice(0, 40)}"). Verify BASE_URL points to your Chiptune Pages site.`);
    return emptyRes(1);
  }

  interface RemoteSongSpec {
    file: string;
    size: number;
    crcHex: string;
    crc: number;
    lengthMs: number;
    title: string;
  }
  const remoteSongs: RemoteSongSpec[] = [];
  for (const ln of catLines.slice(1)) {
    if (!ln.trim()) continue;
    const f = ln.split('\t');
    if (f.length !== 5 || !SONG_NAME.test(f[0])) continue;
    remoteSongs.push({
      file: f[0],
      size: Number(f[1]),
      crcHex: f[2].toLowerCase(),
      crc: Number.parseInt(f[2], 16),
      lengthMs: Number(f[3]),
      title: f[4],
    });
  }

  // Optional studio.manifest fetch (graceful fallback if cloud was published with CLI v1.0.0)
  let manifest: StudioManifest | null = null;
  const manRes = await fetchBytesRobust(`${cfg.baseUrl}studio.manifest`, 2, 10000);
  if (manRes.status === 200) {
    try {
      const parsed = JSON.parse(manRes.body.toString('utf8').replace(/^\uFEFF/, ''));
      if (parsed && parsed.version === 1 && Array.isArray(parsed.songs)) manifest = parsed as StudioManifest;
    } catch {
      log('[Notice] studio.manifest could not be parsed; continuing with catalog.txt + direct MIDI sync.');
    }
  }
  const manifestByCt = new Map<string, ManifestSongEntry>();
  if (manifest) {
    for (const ms of manifest.songs) manifestByCt.set(ms.ctFile, ms);
  }

  fs.mkdirSync(outDir, { recursive: true });
  if (opts.midiMirrorDir) fs.mkdirSync(opts.midiMirrorDir, { recursive: true });

  // Read existing local catalog order before modifying so 'merge' mode preserves local-only additions
  const deletedSet = new Set(opts.locallyDeletedFiles || []);
  const prevLocalOrder: string[] = [];
  const localCatPath = path.join(outDir, 'catalog.txt');
  if (fs.existsSync(localCatPath)) {
    const lns = fs.readFileSync(localCatPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    if (lns[0] === 'CATALOG 2') {
      for (const l of lns.slice(1)) {
        const col0 = l.split('\t')[0];
        if (col0 && SONG_NAME.test(col0)) prevLocalOrder.push(col0);
      }
    }
  }

  let downloadedCt = 0;
  let downloadedMidi = 0;
  let skippedCached = 0;
  let repairedFiles = 0;
  const syncedCtOrder: string[] = [];

  for (const rs of remoteSongs) {
    if (mode === 'merge' && deletedSet.has(rs.file)) {
      log(`  skipping ${rs.file} (marked deleted locally)`);
      continue;
    }

    const ctDest = path.join(outDir, rs.file);
    let needCt = true;
    let hadCorruptLocal = false;
    if (fs.existsSync(ctDest)) {
      const cur = fs.readFileSync(ctDest);
      if (cur.length === rs.size && crc32(cur) === rs.crc && isValidCt1Bytes(cur, rs.lengthMs)) {
        needCt = false;
        skippedCached++;
      } else {
        hadCorruptLocal = true;
      }
    }

    if (needCt) {
      let okCt = false;
      for (let tryNum = 1; tryNum <= 2 && !okCt; tryNum++) {
        const dl = await fetchBytesRobust(`${cfg.baseUrl}${rs.file}?v=${rs.crcHex}&try=${tryNum}`, 3, 15000);
        if (dl.status === 200 && dl.body.length === rs.size && crc32(dl.body) === rs.crc && isValidCt1Bytes(dl.body, rs.lengthMs)) {
          const tmpPart = `${ctDest}.part`;
          fs.writeFileSync(tmpPart, dl.body);
          fs.renameSync(tmpPart, ctDest);
          okCt = true;
          downloadedCt++;
          if (hadCorruptLocal) repairedFiles++;
        }
      }
      if (!okCt) {
        log(`Error: failed to download intact ${rs.file} (expected ${rs.size} B, CRC ${rs.crcHex}).`);
        return emptyRes(1);
      }
    }
    syncedCtOrder.push(rs.file);

    // Sync companion editable MIDI file (<slug>.mid)
    const manSong = manifestByCt.get(rs.file);
    const midiSlug = manSong?.midiFile && MIDI_SLUG_NAME.test(manSong.midiFile)
      ? manSong.midiFile
      : rs.file.replace(/\.ct$/, '.mid');
    const midDest = path.join(outDir, midiSlug);
    const expectMidSize = manSong?.midiSize;
    const expectMidCrc = manSong?.midiCrc ? Number.parseInt(manSong.midiCrc, 16) : undefined;

    let haveValidMid = false;
    if (fs.existsSync(midDest)) {
      const curM = fs.readFileSync(midDest);
      if (
        isValidMidiBytes(curM) &&
        (expectMidSize === undefined || curM.length === expectMidSize) &&
        (expectMidCrc === undefined || crc32(curM) === expectMidCrc)
      ) {
        haveValidMid = true;
      }
    }

    // Only attempt MIDI download if manifest lists midiFile OR if there was no manifest (legacy probe)
    const shouldTryMid = !haveValidMid && (!manifest || Boolean(manSong?.midiFile));
    if (shouldTryMid) {
      const vParam = manSong?.midiCrc ? `?v=${manSong.midiCrc}` : '';
      const mdl = await fetchBytesRobust(`${cfg.baseUrl}${midiSlug}${vParam}`, 2, 15000);
      if (
        mdl.status === 200 &&
        isValidMidiBytes(mdl.body) &&
        (expectMidSize === undefined || mdl.body.length === expectMidSize) &&
        (expectMidCrc === undefined || crc32(mdl.body) === expectMidCrc)
      ) {
        const tmpPart = `${midDest}.part`;
        fs.writeFileSync(tmpPart, mdl.body);
        fs.renameSync(tmpPart, midDest);
        haveValidMid = true;
        downloadedMidi++;
      }
    }

    // Mirror editable MIDI into ../MIDI/ with original readable filename if available so user can edit across devices!
    if (haveValidMid && opts.midiMirrorDir) {
      const friendlyRaw = manSong?.midiOriginalName || midiSlug;
      const safeFriendly = path.basename(friendlyRaw).replace(/[<>:"/\\|?*]+/g, '_');
      const mirrorPath = path.join(opts.midiMirrorDir, safeFriendly);
      if (!fs.existsSync(mirrorPath)) {
        fs.copyFileSync(midDest, mirrorPath);
      }
    }
  }

  // Finalize local catalog.txt according to mode ('merge' keeps local-only additions; 'mirror' removes unreferenced local .ct/.mid)
  const remoteSet = new Set(syncedCtOrder);
  const finalOrder = [...syncedCtOrder];
  if (mode === 'merge') {
    for (const loc of prevLocalOrder) {
      if (!remoteSet.has(loc) && !deletedSet.has(loc) && fs.existsSync(path.join(outDir, loc))) {
        finalOrder.push(loc);
      }
    }
  } else {
    for (const f of fs.readdirSync(outDir)) {
      if (f.endsWith('.ct') && !remoteSet.has(f)) {
        fs.unlinkSync(path.join(outDir, f));
        const mf = path.join(outDir, f.replace(/\.ct$/, '.mid'));
        if (fs.existsSync(mf)) fs.unlinkSync(mf);
      }
    }
  }

  const outRows: string[] = [];
  for (const f of finalOrder) {
    const fp = path.join(outDir, f);
    if (!fs.existsSync(fp)) continue;
    const data = fs.readFileSync(fp);
    const hdr = /^CT1 (\d+) (\d+) (.*)$/.exec(data.toString('utf8', 0, Math.min(data.length, 200)).split(/\r?\n/)[0] || '');
    if (!hdr) continue;
    outRows.push(`${f}\t${data.length}\t${crc32(data).toString(16).padStart(8, '0')}\t${hdr[1]}\t${hdr[3]}`);
  }
  fs.writeFileSync(localCatPath, 'CATALOG 2\n' + outRows.join('\n') + (outRows.length ? '\n' : ''), 'utf8');

  log(
    `Cloud sync complete: ${remoteSongs.length} online song(s) — downloaded ${downloadedCt} .ct, ${downloadedMidi} .mid, ${skippedCached} already up-to-date` +
      (repairedFiles ? `, ${repairedFiles} repaired` : '') +
      `.`,
  );
  return {
    code: 0,
    remoteSongsCount: remoteSongs.length,
    downloadedCt,
    downloadedMidi,
    skippedCached,
    repairedFiles,
    manifest,
    repairedBaseUrl: repairedUrl,
  };
}

export interface PublishOptions {
  dryRun?: boolean;
  verify?: boolean;
  extraMidiDir?: string;
  songMetaMap?: Record<string, Partial<ManifestSongEntry> & { sourceMidi?: string }>;
  customProfiles?: unknown[];
  log?: (s: string) => void;
}

// Returns 0 = published and verified, 1 = problem before or during the upload, 2 = uploaded but the check failed.
export async function publishFolder(outDir: string, opts: PublishOptions = {}): Promise<number> {
  const hasCustomLog = Boolean(opts.log);
  const log = opts.log || ((s: string) => console.log(s));
  const err = (s: string) => {
    if (hasCustomLog) log(s);
    else console.error(s);
  };
  const cfg = loadConfig();
  if (!cfg) {
    err('Not set up yet. Run once:  node dist/publish.js --setup <project-name>   (or open Cloudflare Setup in Studio)');
    return 1;
  }
  let local;
  try {
    local = readLocalCatalog(outDir, opts.extraMidiDir, opts.songMetaMap);
  } catch (e) {
    err('Error: ' + (e as Error).message);
    return 1;
  }
  if (local.songs.length === 0) {
    err('Error: the song list is empty, nothing to publish.');
    return 1;
  }
  for (const w of limitWarnings(local.songs.length, Math.max(0, ...local.songs.map((x) => x.size)))) err('Warning: ' + w);
  const { dir: site } = stage(outDir, local.songs, local.text, opts.songMetaMap, opts.customProfiles);
  try {
    const midiCount = local.songs.filter((s) => s.midiFile).length;
    log(`Publishing ${local.songs.length} song(s) (+ ${midiCount} editable .mid file(s)) to ${cfg.baseUrl}`);
    if (opts.dryRun) {
      for (const f of fs.readdirSync(site).sort()) log(`  would upload ${f}`);
      log('Dry run: nothing was uploaded.');
      return 0;
    }
    const args = [...wranglerCmd(), 'pages', 'deploy', site, '--project-name', cfg.project, '--branch', cfg.branch, '--commit-dirty=true', '--commit-message', 'chiptune-update'];
    const { code } = run(args, hasCustomLog ? log : undefined);
    if (code !== 0) {
      err('The upload failed. If Wrangler asked you to log in, click "Sign in to Cloudflare" (or run: npx wrangler login) and try again.');
      return 1;
    }
    if (opts.verify === false) {
      log('Uploaded (check skipped).');
      return 0;
    }
    log('Checking the live site (.ct + .mid + catalog)...');
    const problem = await verifyRemote(cfg, local.songs, local.text, log);
    if (problem) {
      err(`The upload finished, but the check failed: ${problem}`);
      err(`If the address is wrong, find your project's address in the Cloudflare dashboard (Workers & Pages) and run:\n  node dist/publish.js --setup ${cfg.project} --existing --url https://THE-ADDRESS/`);
      return 2;
    }
    log(`Done. All ${local.songs.length} song(s), ${midiCount} MIDI source(s), and the catalog are online and match.`);
    log(`ESP32 BASE_URL: ${cfg.baseUrl}`);
    return 0;
  } finally {
    fs.rmSync(site, { recursive: true, force: true });
  }
}

export function setupProject(project: string, url: string | undefined, existing: boolean, captureLog?: (s: string) => void): number {
  const err = (s: string) => {
    if (captureLog) captureLog(s);
    else console.error(s);
  };
  const info = (s: string) => {
    if (captureLog) captureLog(s);
    else console.log(s);
  };
  if (!PROJECT_NAME.test(project)) {
    err('Error: the project name may only use lowercase letters, digits and hyphens (not at the start or end), up to 58 characters.');
    return 1;
  }
  const normalizedUrl = url ? normalizeBaseUrl(url) : `https://${project}.pages.dev/`;
  if (!normalizedUrl) {
    err('Error: --url must start with https:// (or http://)');
    return 1;
  }
  let baseUrl = normalizedUrl;
  if (!existing) {
    const r = run([...wranglerCmd(), 'pages', 'project', 'create', project, '--production-branch', 'main'], captureLog);
    if (r.code !== 0) {
      err('Wrangler could not create the project. If it asked you to log in, click "Sign in to Cloudflare" (or run: npx wrangler login).\nIf the project already exists, check "Project already exists" (--existing) and try again.');
      return 1;
    }
    if (!url) {
      const mUrl = /https:\/\/[a-z0-9-]+\.pages\.dev\/?/i.exec(r.output);
      if (mUrl) baseUrl = mUrl[0].endsWith('/') ? mUrl[0] : mUrl[0] + '/';
    }
  }
  saveConfig({ project, branch: 'main', baseUrl });
  info(`Saved ${configPath()}`);
  info(`Put this in secrets.h on the ESP32:   #define BASE_URL "${baseUrl}"`);
  info('Note: if the name was already taken, Cloudflare adds random characters to the address. Check it in the dashboard; if it differs run:');
  info(`  node dist/publish.js --setup ${project} --existing --url https://THE-REAL-ADDRESS/`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  let setup: string | undefined;
  let url: string | undefined;
  let existing = false;
  let dryRun = false;
  let verify = true;
  let pull = false;
  let mirror = false;
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--setup') setup = argv[++i];
    else if (a === '--url') url = argv[++i];
    else if (a === '--existing') existing = true;
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--no-verify') verify = false;
    else if (a === '--pull') pull = true;
    else if (a === '--mirror') mirror = true;
    else if (a.startsWith('--')) {
      console.error(`Unknown option ${a}`);
      return 1;
    } else pos.push(a);
  }
  if (setup !== undefined) {
    if (!setup) {
      console.error('Usage: node dist/publish.js --setup <project-name> [--url https://...] [--existing]');
      return 1;
    }
    return setupProject(setup, url, existing);
  }
  if (pos.length !== 1) {
    console.error(
      'Usage: node dist/publish.js <out_dir> [--dry-run] [--no-verify]\n' +
        '       node dist/publish.js <out_dir> --pull [--mirror]\n' +
        '       node dist/publish.js --setup <project-name> [--url https://...] [--existing]',
    );
    return 1;
  }
  if (pull) {
    const r = await pullFolder(pos[0], { mode: mirror ? 'mirror' : 'merge', queryWranglerOnFailure: true });
    return r.code === 1 ? 1 : 0;
  }
  return publishFolder(pos[0], { dryRun, verify });
}

if (require.main === module) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
