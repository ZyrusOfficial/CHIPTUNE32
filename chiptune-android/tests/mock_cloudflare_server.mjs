#!/usr/bin/env node
// Local Mock Cloudflare Pages Direct Upload v4 API + Edge CDN Server for E2E testing.
// Validates Bearer tokens, upload JWTs, BLAKE3(base64 + ext)[:32] asset hashes,
// multipart/form-data deployment manifests + _headers, and serves deployed assets live.

import * as http from 'http';
import * as path from 'path';

// Pure JS BLAKE3 reference implementation to cross-verify Java's Blake3.cloudflarePagesAssetHash!
const IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const PERM = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];

function rotr(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}
function g(s, a, b, c, d, mx, my) {
  s[a] = (s[a] + s[b] + mx) >>> 0;
  s[d] = rotr(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0;
  s[b] = rotr(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b] + my) >>> 0;
  s[d] = rotr(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0;
  s[b] = rotr(s[b] ^ s[c], 7);
}
function compress(cv, blockWords, counter, blockLen, flags) {
  const s = new Uint32Array([
    cv[0], cv[1], cv[2], cv[3], cv[4], cv[5], cv[6], cv[7],
    IV[0], IV[1], IV[2], IV[3],
    counter >>> 0, Math.floor(counter / 0x100000000) >>> 0, blockLen >>> 0, flags >>> 0,
  ]);
  let m = Uint32Array.from(blockWords);
  for (let r = 0; r < 7; r++) {
    g(s, 0, 4, 8, 12, m[0], m[1]);
    g(s, 1, 5, 9, 13, m[2], m[3]);
    g(s, 2, 6, 10, 14, m[4], m[5]);
    g(s, 3, 7, 11, 15, m[6], m[7]);
    g(s, 0, 5, 10, 15, m[8], m[9]);
    g(s, 1, 6, 11, 12, m[10], m[11]);
    g(s, 2, 7, 8, 13, m[12], m[13]);
    g(s, 3, 4, 9, 14, m[14], m[15]);
    if (r < 6) {
      const next = new Uint32Array(16);
      for (let i = 0; i < 16; i++) next[i] = m[PERM[i]];
      m = next;
    }
  }
  for (let i = 0; i < 8; i++) {
    s[i] = (s[i] ^ s[i + 8]) >>> 0;
    s[i + 8] = (s[i + 8] ^ cv[i]) >>> 0;
  }
  return s;
}
function wordsFromLE(buf64) {
  const w = new Uint32Array(16);
  for (let i = 0; i < 16; i++) {
    const o = i * 4;
    w[i] = ((buf64[o]) | (buf64[o + 1] << 8) | (buf64[o + 2] << 16) | (buf64[o + 3] << 24)) >>> 0;
  }
  return w;
}
function blake3Hex32(buf) {
  const CHUNK_START = 1, CHUNK_END = 2, PARENT = 4, ROOT = 8;
  const cvStack = [];
  let chunkCounter = 0;
  let pos = 0;

  function chunkOutput(slice, counter) {
    let cv = Uint32Array.from(IV);
    const total = slice.length;
    let blocks = Math.max(1, Math.ceil(total / 64));
    for (let b = 0; b < blocks; b++) {
      const start = b * 64;
      const sub = slice.subarray(start, Math.min(total, start + 64));
      const pad = Buffer.alloc(64);
      sub.copy(pad);
      const bw = wordsFromLE(pad);
      const fl = (b === 0 ? CHUNK_START : 0) | (b === blocks - 1 ? CHUNK_END : 0);
      if (b === blocks - 1) {
        return { cv, bw, counter, blockLen: sub.length, flags: fl };
      }
      cv = compress(cv, bw, counter, 64, fl).subarray(0, 8);
    }
  }
  function outCv(o) {
    return compress(o.cv, o.bw, o.counter, o.blockLen, o.flags).subarray(0, 8);
  }
  function parentOut(left, right) {
    const bw = new Uint32Array(16);
    bw.set(left, 0);
    bw.set(right, 8);
    return { cv: Uint32Array.from(IV), bw, counter: 0, blockLen: 64, flags: PARENT };
  }

  while (buf.length - pos > 1024) {
    const co = chunkOutput(buf.subarray(pos, pos + 1024), chunkCounter);
    let newCv = outCv(co);
    let tc = chunkCounter + 1;
    while ((tc & 1) === 0) {
      newCv = outCv(parentOut(cvStack.pop(), newCv));
      tc = Math.floor(tc / 2);
    }
    cvStack.push(newCv);
    chunkCounter++;
    pos += 1024;
  }

  let out = chunkOutput(buf.subarray(pos), chunkCounter);
  while (cvStack.length > 0) {
    out = parentOut(cvStack.pop(), outCv(out));
  }
  const rootWords = compress(out.cv, out.bw, 0, out.blockLen, out.flags | ROOT);
  const bytes = Buffer.alloc(16);
  for (let i = 0; i < 4; i++) bytes.writeUInt32LE(rootWords[i], i * 4);
  return bytes.toString('hex');
}

function wranglerAssetHash(rawBytes, extNoDot) {
  const b64 = rawBytes.toString('base64');
  return blake3Hex32(Buffer.from(b64 + extNoDot, 'utf8'));
}

const VALID_TOKEN = 'cf_test_token_vivo_y18';
const VALID_JWT = 'jwt_pages_upload_token_123';
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';

// State
const projects = new Map();
const uploadedBlobs = new Map(); // hash -> { bytes, contentType }
const knownHashes = new Set();
const liveSites = new Map(); // project -> Map(webPath -> { bytes, contentType, headers })

function readBodyBuf(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendCf(res, status, result, errors = []) {
  const body = JSON.stringify({
    success: status >= 200 && status < 300 && errors.length === 0,
    errors,
    messages: [],
    result,
  });
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

function parseMultipart(buf, contentType) {
  const m = /boundary=([^\s;]+)/i.exec(contentType || '');
  if (!m) throw new Error('Missing multipart boundary');
  const boundary = '--' + m[1].replace(/^"|"$/g, '');
  const parts = {};
  const rawStr = buf.toString('latin1');
  const segs = rawStr.split(boundary);
  for (const seg of segs.slice(1)) {
    if (seg.startsWith('--')) break;
    const trimmed = seg.startsWith('\r\n') ? seg.slice(2) : seg;
    const idx = trimmed.indexOf('\r\n\r\n');
    if (idx < 0) continue;
    const hdrText = trimmed.slice(0, idx);
    let contentLatin1 = trimmed.slice(idx + 4);
    if (contentLatin1.endsWith('\r\n')) contentLatin1 = contentLatin1.slice(0, -2);
    const nm = /name="([^"]+)"/.exec(hdrText);
    const fn = /filename="([^"]+)"/.exec(hdrText);
    if (nm) {
      parts[nm[1]] = {
        filename: fn ? fn[1] : null,
        bytes: Buffer.from(contentLatin1, 'latin1'),
        text: Buffer.from(contentLatin1, 'latin1').toString('utf8'),
      };
    }
  }
  return parts;
}

let serverPort = 0;

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', `http://127.0.0.1:${serverPort}`);
    const p = u.pathname;
    const auth = req.headers['authorization'] || '';

    // 1. Live CDN site requests: /site/<subdomain>/<file>
    if (p.startsWith('/site/')) {
      const rest = p.slice('/site/'.length);
      const slash = rest.indexOf('/');
      const sub = slash >= 0 ? rest.slice(0, slash) : rest;
      let filePath = slash >= 0 ? rest.slice(slash) : '/';
      if (filePath === '/') filePath = '/index.html';
      const site = liveSites.get(sub);
      if (!site || !site.files.has(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }
      const entry = site.files.get(filePath);
      res.writeHead(200, {
        'Content-Type': entry.contentType || 'application/octet-stream',
        'X-Has-Headers-Rules': site.headersText ? 'yes' : 'no',
      });
      res.end(entry.bytes);
      return;
    }

    // 2. Cloudflare v4 REST API
    if (p === '/client/v4/accounts' && req.method === 'GET') {
      if (auth !== `Bearer ${VALID_TOKEN}`) {
        return sendCf(res, 401, null, [{ code: 10000, message: 'Authentication error' }]);
      }
      return sendCf(res, 200, [{ id: ACCOUNT_ID, name: 'Test Account' }]);
    }

    if (p === `/client/v4/accounts/${ACCOUNT_ID}/pages/projects` && req.method === 'GET') {
      if (auth !== `Bearer ${VALID_TOKEN}`) {
        return sendCf(res, 401, null, [{ code: 10000, message: 'Authentication error' }]);
      }
      return sendCf(res, 200, [...projects.values()]);
    }

    if (p === `/client/v4/accounts/${ACCOUNT_ID}/pages/projects` && req.method === 'POST') {
      if (auth !== `Bearer ${VALID_TOKEN}`) {
        return sendCf(res, 401, null, [{ code: 10000, message: 'Authentication error' }]);
      }
      const body = JSON.parse((await readBodyBuf(req)).toString('utf8'));
      // Simulate Cloudflare appending a -4821 suffix!
      const subdomain = `127.0.0.1:${serverPort}/site/${body.name}-4821`;
      // Note: Cloudflare API returns subdomain without scheme; for local HTTP test we also store real Subdomain
      const proj = {
        name: body.name,
        production_branch: body.production_branch || 'main',
        subdomain: `${body.name}-4821.pages.dev`,
        localBaseUrl: `http://127.0.0.1:${serverPort}/site/${body.name}-4821/`,
        deployments: [],
      };
      projects.set(body.name, proj);
      return sendCf(res, 200, proj);
    }

    const projMatch = new RegExp(`^/client/v4/accounts/${ACCOUNT_ID}/pages/projects/([a-z0-9-]+)(/.*)?$`).exec(p);
    if (projMatch) {
      const projName = projMatch[1];
      const subRoute = projMatch[2] || '';
      const proj = projects.get(projName);

      if (!subRoute && req.method === 'GET') {
        if (auth !== `Bearer ${VALID_TOKEN}`) return sendCf(res, 401, null, [{ code: 10000, message: 'Auth error' }]);
        if (!proj) return sendCf(res, 404, null, [{ code: 8000007, message: 'Project not found' }]);
        return sendCf(res, 200, proj);
      }

      if (subRoute === '/upload-token' && req.method === 'GET') {
        if (auth !== `Bearer ${VALID_TOKEN}`) return sendCf(res, 401, null, [{ code: 10000, message: 'Auth error' }]);
        if (!proj) return sendCf(res, 404, null, [{ code: 8000007, message: 'Project not found' }]);
        return sendCf(res, 200, { jwt: VALID_JWT });
      }

      if (subRoute === '/deployments' && req.method === 'GET') {
        if (!proj) return sendCf(res, 404, null, [{ code: 8000007, message: 'Project not found' }]);
        return sendCf(res, 200, proj.deployments);
      }

      if (subRoute === '/deployments' && req.method === 'POST') {
        if (auth !== `Bearer ${VALID_TOKEN}`) return sendCf(res, 401, null, [{ code: 10000, message: 'Auth error' }]);
        if (!proj) return sendCf(res, 404, null, [{ code: 8000007, message: 'Project not found' }]);
        const raw = await readBodyBuf(req);
        const parts = parseMultipart(raw, req.headers['content-type']);
        if (!parts.manifest) return sendCf(res, 400, null, [{ code: 8000020, message: 'Missing manifest' }]);
        const manifest = JSON.parse(parts.manifest.text);
        if (manifest['/_headers']) {
          return sendCf(res, 400, null, [{ code: 8000021, message: '_headers must not be inside manifest' }]);
        }
        if (!parts._headers || !parts._headers.text.includes('/catalog.txt')) {
          return sendCf(res, 400, null, [{ code: 8000022, message: 'Missing _headers multipart file' }]);
        }
        const siteFiles = new Map();
        for (const [webPath, hash] of Object.entries(manifest)) {
          const blob = uploadedBlobs.get(hash);
          if (!blob) {
            return sendCf(res, 400, null, [{ code: 8000023, message: `Missing uploaded blob for ${webPath} (${hash})` }]);
          }
          // Verify Wrangler exact BLAKE3(base64 + ext)[:32] hash!
          const ext = path.extname(webPath).slice(1);
          const expectedHash = wranglerAssetHash(blob.bytes, ext);
          if (hash !== expectedHash) {
            return sendCf(res, 400, null, [{
              code: 8000024,
              message: `BLAKE3 asset hash mismatch on ${webPath}: got ${hash}, expected ${expectedHash}`,
            }]);
          }
          siteFiles.set(webPath, blob);
        }
        const subKey = `${projName}-4821`;
        liveSites.set(subKey, { files: siteFiles, headersText: parts._headers.text, branch: parts.branch?.text || 'main' });
        const dep = { id: 'dep_' + Date.now(), url: `http://127.0.0.1:${serverPort}/site/${subKey}/` };
        proj.deployments.push(dep);
        return sendCf(res, 200, dep);
      }
    }

    if (p === '/client/v4/pages/assets/check-missing' && req.method === 'POST') {
      if (auth !== `Bearer ${VALID_JWT}`) return sendCf(res, 401, null, [{ code: 10000, message: 'Bad JWT' }]);
      const body = JSON.parse((await readBodyBuf(req)).toString('utf8'));
      const missing = (body.hashes || []).filter((h) => !knownHashes.has(h));
      return sendCf(res, 200, missing);
    }

    if (p === '/client/v4/pages/assets/upload' && req.method === 'POST') {
      if (auth !== `Bearer ${VALID_JWT}`) return sendCf(res, 401, null, [{ code: 10000, message: 'Bad JWT' }]);
      const arr = JSON.parse((await readBodyBuf(req)).toString('utf8'));
      for (const item of arr) {
        const bytes = Buffer.from(item.value, 'base64');
        uploadedBlobs.set(item.key, {
          bytes,
          contentType: item.metadata?.contentType || 'application/octet-stream',
        });
      }
      return sendCf(res, 200, null);
    }

    if (p === '/client/v4/pages/assets/upsert-hashes' && req.method === 'POST') {
      if (auth !== `Bearer ${VALID_JWT}`) return sendCf(res, 401, null, [{ code: 10000, message: 'Bad JWT' }]);
      const body = JSON.parse((await readBodyBuf(req)).toString('utf8'));
      for (const h of body.hashes || []) knownHashes.add(h);
      return sendCf(res, 200, true);
    }

    sendCf(res, 404, null, [{ code: 7000, message: `Unknown route ${req.method} ${p}` }]);
  } catch (e) {
    sendCf(res, 500, null, [{ code: 9999, message: e.message }]);
  }
});

const reqPort = Number(process.argv[2] || 0);
server.listen(reqPort, '127.0.0.1', () => {
  serverPort = server.address().port;
  console.log(`MOCK_CF_PORT=${serverPort}`);
});
