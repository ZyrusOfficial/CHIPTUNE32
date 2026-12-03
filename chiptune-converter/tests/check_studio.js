// End-to-end integration test for CHIPTUNE32 Studio HTTP server & endpoints.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chiptune32-studio-'));
  const outDir = path.join(tmp, 'out');
  const midiDir = path.join(tmp, 'MIDI');
  const siteDir = path.join(tmp, 'site');
  const wranglerLog = path.join(tmp, 'wrangler.log');
  const pubCfgPath = path.join(tmp, 'publish.config.json');
  const metaPath = path.join(tmp, 'meta.json');
  const profilesPath = path.join(tmp, 'profiles.json');
  fs.mkdirSync(midiDir, { recursive: true });
  fs.mkdirSync(siteDir, { recursive: true });

  // Tiny static HTTP server simulating Cloudflare Pages for Studio publish verification
  const siteSrv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const fp = path.join(siteDir, path.basename(u.pathname));
    if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      res.writeHead(200, { 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(fp));
    } else {
      res.writeHead(404);
      res.end('missing');
    }
  });
  await new Promise((r) => siteSrv.listen(0, '127.0.0.1', r));
  const siteBaseUrl = `http://127.0.0.1:${siteSrv.address().port}/`;

  const sampleA = path.resolve(__dirname, 'fixtures', 'piano_chords.mid');
  const sampleB = path.resolve(__dirname, 'fixtures', 'dense_tracks.mid');
  fs.copyFileSync(sampleA, path.join(midiDir, 'piano_chords.mid'));

  const port = 14321 + Math.floor(Math.random() * 2000);
  const child = spawn(
    process.execPath,
    [
      path.resolve(__dirname, '..', 'dist', 'studio.js'),
      '--port', String(port),
      '--out', outDir,
      '--midi-dir', midiDir,
      '--meta', metaPath,
      '--profiles', profilesPath,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CHIPTUNE_PUBLISH_CONFIG: pubCfgPath,
        CHIPTUNE_WRANGLER: `${process.execPath} ${path.resolve(__dirname, 'fake_wrangler.js')}`,
        FAKE_SITE: siteDir,
        FAKE_LOG: wranglerLog,
        FAKE_MODE: 'ok',
      },
    }
  );

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Studio startup timeout')), 8000);
      child.stdout.on('data', (d) => {
        if (String(d).includes('CHIPTUNE32 Studio running')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) => reject(new Error('Studio exited early: ' + code)));
    });

    const base = `http://127.0.0.1:${port}`;
    const htmlRes = await fetch(base + '/');
    assert.strictEqual(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert(html.includes('CHIPTUNE32') && html.includes('Studio'));

    // 1. Initial state
    let st = await (await fetch(base + '/api/state')).json();
    assert.strictEqual(st.songs.length, 0);
    assert(st.profiles.length >= 6);
    assert.strictEqual(st.midiFolderFiles.length, 1);

    // 2. Inspect MIDI
    const b64B = fs.readFileSync(sampleB).toString('base64');
    const insp = await (await fetch(base + '/api/inspect-midi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'dense_tracks.mid', base64: b64B }),
    })).json();
    assert(insp.suggestedTitle.length > 0);
    assert(Array.isArray(insp.tracks) && insp.tracks.length > 0);

    // 3. Convert folder + upload convert
    const cf = await (await fetch(base + '/api/convert-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileNames: ['piano_chords.mid'], options: st.profiles[0].options }),
    })).json();
    assert.strictEqual(cf.converted.length, 1);

    const cu = await (await fetch(base + '/api/convert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ fileName: 'dense_tracks.mid', base64: b64B, title: 'Dense Band Test' }],
        options: st.profiles[0].options,
      }),
    })).json();
    assert.strictEqual(cu.converted.length, 1);

    // 4. Verify catalog order & song preview parser
    st = await (await fetch(base + '/api/state')).json();
    assert.strictEqual(st.songs.length, 2);
    const songDetail = await (await fetch(base + '/api/song/' + encodeURIComponent(st.songs[1].file))).json();
    assert.strictEqual(songDetail.title, 'Dense Band Test');
    assert(songDetail.totalNotes > 10);
    assert.strictEqual(songDetail.voices.length, 4);

    // 5. Rename & Reorder
    const ren = await (await fetch(base + '/api/songs/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: st.songs[0].file, title: 'Renamed First Song' }),
    })).json();
    assert.strictEqual(ren.title, 'Renamed First Song');

    const reversed = [st.songs[1].file, st.songs[0].file];
    await fetch(base + '/api/songs/reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: reversed }),
    });
    st = await (await fetch(base + '/api/state')).json();
    assert.strictEqual(st.songs[0].file, reversed[0]);
    assert.strictEqual(st.songs[1].title, 'Renamed First Song');

    // 6. Swap in-place (cache-busting fresh .ct filename in exact same slot #1!)
    const oldSlot1File = st.songs[0].file;
    const sw = await (await fetch(base + '/api/convert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ fileName: 'dense_tracks.mid', base64: b64B, title: 'Swapped Slot One', replaceFile: oldSlot1File }],
        options: st.profiles[0].options,
      }),
    })).json();
    assert.notStrictEqual(sw.converted[0].file, oldSlot1File, 'Swap must mint a fresh cache-busted .ct filename');
    assert(!fs.existsSync(path.join(outDir, oldSlot1File)), 'Old replaced .ct must be deleted');
    st = await (await fetch(base + '/api/state')).json();
    assert.strictEqual(st.songs.length, 2);
    assert.strictEqual(st.songs[0].file, sw.converted[0].file, 'Swapped song must stay in slot #1');

    // 7. Save & delete custom profile + delete song
    const sp = await (await fetch(base + '/api/profiles/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'My Custom 4BZ', description: 'Test', options: st.profiles[0].options }),
    })).json();
    assert(sp.id.startsWith('user_'));

    await fetch(base + '/api/songs/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: [st.songs[0].file] }),
    });
    st = await (await fetch(base + '/api/state')).json();
    assert.strictEqual(st.songs.length, 1);

    // 8. Wrangler whoami, login, project setup (pages project create), and live publish + verify!
    const who = await (await fetch(base + '/api/publish/whoami')).json();
    assert.strictEqual(who.loggedIn, true);
    assert(who.summary.includes('user@example.com'));

    const lgn = await (await fetch(base + '/api/publish/login', { method: 'POST', body: '{}' })).json();
    assert.strictEqual(lgn.ok, true);

    const setupRes = await (await fetch(base + '/api/publish/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'demo-songs', baseUrl: siteBaseUrl, existing: false }),
    })).json();
    assert.strictEqual(setupRes.ok, true);

    const pubRes = await (await fetch(base + '/api/publish/run', { method: 'POST', body: '{}' })).json();
    assert.strictEqual(pubRes.code, 0);
    st = await (await fetch(base + '/api/state')).json();
    assert.strictEqual(st.syncState, 'synced');
    const wCalls = fs.readFileSync(wranglerLog, 'utf8');
    assert(wCalls.includes('pages project create demo-songs --production-branch main'));
    assert(wCalls.includes('pages deploy'));

    // 9. Wipe local out/ + MIDI/ ("second PC") and verify Cloud Pull downloads .ct + editable .mid + enables Reconvert & .mid download!
    const publishedCtName = st.songs[0].file;
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(midiDir, { recursive: true, force: true });
    const pullRes = await (await fetch(base + '/api/publish/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'merge' }),
    })).json();
    assert.strictEqual(pullRes.code, 0);
    assert.strictEqual(pullRes.downloadedCt, 1);
    assert.strictEqual(pullRes.downloadedMidi, 1);

    st = await (await fetch(base + '/api/state')).json();
    assert.strictEqual(st.songs.length, 1);
    assert.strictEqual(st.songs[0].file, publishedCtName);
    assert.strictEqual(st.songs[0].hasMidi, true);

    const midDl = await fetch(base + '/api/midi/' + encodeURIComponent(publishedCtName));
    assert.strictEqual(midDl.status, 200);
    const midBuf = Buffer.from(await midDl.arrayBuffer());
    assert.strictEqual(midBuf.slice(0, 4).toString('ascii'), 'MThd');

    const reconv = await (await fetch(base + '/api/reconvert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: publishedCtName, options: st.profiles[1].options }),
    })).json();
    assert(reconv.file.endsWith('.ct'));

    console.log('studio server checks OK');
  } finally {
    child.kill('SIGTERM');
    siteSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
