#!/usr/bin/env node
// Publishes the converter's output folder to Cloudflare Pages (Direct Upload with Wrangler), then downloads
// everything back from the live site and compares it with the local files.
//
//   node dist/publish.js --setup <project-name> [--url https://...] [--existing]   one time
//   node dist/publish.js <out_dir> [--dry-run] [--no-verify]                       every time you add songs
//
// Only catalog.txt and the .ct files listed in it are uploaded (never .json / .bin copies).
// A Pages deployment replaces the whole site, so songs you deleted locally disappear online as well.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { crc32, limitWarnings } from './text';

export interface PublishConfig {
  project: string;
  branch: string;
  baseUrl: string; // ends with "/", this is what goes into BASE_URL in the ESP32's secrets.h
}

const ROOT = path.resolve(__dirname, '..');
const SONG_NAME = /^[a-z0-9_]{1,24}\.ct$/;
const PROJECT_NAME = /^(?:[a-z0-9]|[a-z0-9][a-z0-9-]{0,56}[a-z0-9])$/;
const MAX_FILES = 20000; // Cloudflare Pages limit per deployment
const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB per file

export function configPath(): string {
  return process.env.CHIPTUNE_PUBLISH_CONFIG || path.join(ROOT, 'publish.config.json');
}

export function loadConfig(): PublishConfig | null {
  const p = configPath();
  if (!fs.existsSync(p)) return null;
  try {
    const c = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof c.project === 'string' && typeof c.baseUrl === 'string' && typeof c.branch === 'string') return c;
  } catch {
    /* fall through */
  }
  return null;
}

function saveConfig(c: PublishConfig): void {
  fs.writeFileSync(configPath(), JSON.stringify(c, null, 2) + '\n');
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
}

// Reads catalog.txt and checks that every song file exists and matches its size and checksum.
export function readLocalCatalog(outDir: string): { songs: LocalSong[]; text: Buffer } {
  const catPath = path.join(outDir, 'catalog.txt');
  if (!fs.existsSync(catPath)) throw new Error(`no catalog.txt in "${outDir}". Convert a song into that folder first.`);
  const text = fs.readFileSync(catPath);
  const lines = text.toString('utf8').split('\n');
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
    songs.push({ file, size: data.length, crc: Number.parseInt(crc, 16), length: Number(length), title });
  }
  if (songs.length + 2 > MAX_FILES) throw new Error('too many songs for one Cloudflare Pages deployment');
  return { songs, text };
}

// Copies exactly the files that should go online into a fresh temporary folder.
function stage(outDir: string, songs: LocalSong[], catalog: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chiptune-site-'));
  fs.writeFileSync(path.join(dir, 'catalog.txt'), catalog);
  for (const s of songs) fs.copyFileSync(path.join(outDir, s.file), path.join(dir, s.file));
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    `<!doctype html><meta charset="utf-8"><title>Chiptune songs</title><p>Chiptune song server: ${songs.length} song${songs.length === 1 ? '' : 's'}.</p>\n`,
  );
  return dir;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function fetchBytes(url: string): Promise<{ status: number; body: Buffer } | null> {
  try {
    const f = (globalThis as unknown as { fetch: (u: string, i?: unknown) => Promise<{ status: number; arrayBuffer(): Promise<ArrayBuffer> }> }).fetch;
    const r = await f(url, { headers: { 'Cache-Control': 'no-cache' } });
    return { status: r.status, body: Buffer.from(await r.arrayBuffer()) };
  } catch {
    return null;
  }
}

// Downloads the catalog and every song from the live site. Returns null when all match, else what is wrong.
async function verifyRemote(cfg: PublishConfig, songs: LocalSong[], catalog: Buffer, log: (s: string) => void): Promise<string | null> {
  const tries = Number(process.env.CHIPTUNE_VERIFY_TRIES || 12);
  const delay = Number(process.env.CHIPTUNE_VERIFY_DELAY_MS || 3000);
  let problem = 'unknown problem';
  for (let attempt = 1; attempt <= tries; attempt++) {
    problem = '';
    const cat = await fetchBytes(`${cfg.baseUrl}catalog.txt?t=${Date.now()}`);
    if (!cat) problem = `cannot reach ${cfg.baseUrl}  (wrong address, or no internet)`;
    else if (cat.status !== 200) problem = `catalog.txt answered HTTP ${cat.status}`;
    else if (!cat.body.equals(catalog)) problem = 'the online catalog.txt is not the new one yet';
    else {
      for (const s of songs) {
        const r = await fetchBytes(`${cfg.baseUrl}${s.file}?t=${Date.now()}`);
        if (!r || r.status !== 200) {
          problem = `${s.file} is not online (HTTP ${r ? r.status : 'no answer'})`;
          break;
        }
        if (r.body.length !== s.size || crc32(r.body) !== s.crc) {
          problem = `${s.file} online differs from the local file`;
          break;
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

export interface PublishOptions {
  dryRun?: boolean;
  verify?: boolean;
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
    err('Not set up yet. Open Cloudflare & Wi-Fi Setup first (or run: node dist/publish.js --setup <project-name>).');
    return 1;
  }
  let local;
  try {
    local = readLocalCatalog(outDir);
  } catch (e) {
    err('Error: ' + (e as Error).message);
    return 1;
  }
  if (local.songs.length === 0) {
    err('Error: the song list is empty, nothing to publish.');
    return 1;
  }
  for (const w of limitWarnings(local.songs.length, Math.max(0, ...local.songs.map((x) => x.size)))) err('Warning: ' + w);
  const site = stage(outDir, local.songs, local.text);
  try {
    log(`Publishing ${local.songs.length} song(s) to ${cfg.baseUrl}`);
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
    log('Checking the live site...');
    const problem = await verifyRemote(cfg, local.songs, local.text, log);
    if (problem) {
      err(`The upload finished, but the check failed: ${problem}`);
      err(`If the address is wrong, find your project's address in the Cloudflare dashboard (Workers & Pages) and run:\n  node dist/publish.js --setup ${cfg.project} --existing --url https://THE-ADDRESS/`);
      return 2;
    }
    log(`Done. All ${local.songs.length} song(s) and the catalog are online and match.`);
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
  let baseUrl = url || `https://${project}.pages.dev/`;
  if (!/^https?:\/\//.test(baseUrl)) {
    err('Error: --url must start with https:// (or http://)');
    return 1;
  }
  if (!baseUrl.endsWith('/')) baseUrl += '/';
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
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--setup') setup = argv[++i];
    else if (a === '--url') url = argv[++i];
    else if (a === '--existing') existing = true;
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--no-verify') verify = false;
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
    console.error('Usage: node dist/publish.js <out_dir> [--dry-run] [--no-verify]\n       node dist/publish.js --setup <project-name> [--url https://...] [--existing]');
    return 1;
  }
  return publishFolder(pos[0], { dryRun, verify });
}

if (require.main === module) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
