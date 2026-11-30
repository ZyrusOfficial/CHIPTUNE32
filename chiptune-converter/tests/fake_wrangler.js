// Stands in for `wrangler` in tests. Simulates Cloudflare Pages by copying the deployed folder into FAKE_SITE.
// FAKE_MODE: ok | fail | partial | stale | corrupt | slow | create-fail
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const a = process.argv.slice(2);
const site = process.env.FAKE_SITE;
const mode = process.env.FAKE_MODE || 'ok';
fs.appendFileSync(process.env.FAKE_LOG, a.join(' ') + '\n');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dst, f));
}
function wipe(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
}

if (a[0] === 'whoami') {
  if (mode === 'fail') {
    console.log('You are not authenticated. Please run `wrangler login`.');
    process.exit(1);
  }
  console.log('You are logged in with an OAuth Token, associated with the email user@example.com!');
  process.exit(0);
}
if (a[0] === 'login') {
  if (mode === 'fail') process.exit(1);
  console.log('Successfully logged in.');
  process.exit(0);
}
if (a[0] === 'pages' && a[1] === 'project' && a[2] === 'create') {
  if (mode === 'create-fail') process.exit(1);
  if (a[3] !== 'demo-songs' || a[4] !== '--production-branch' || a[5] !== 'main') process.exit(9);
  process.exit(0);
}
if (a[0] === 'pages' && a[1] === 'deploy') {
  if (mode === 'fail') {
    console.error('fake wrangler: you are not logged in');
    process.exit(1);
  }
  const dir = a[2];
  const need = ['--project-name', 'demo-songs', '--branch', 'main', '--commit-dirty=true'];
  for (let i = 0; i < need.length; i += need.length > 3 && i === 4 ? 1 : 2) {
    if (need[i] === '--commit-dirty=true') {
      if (!a.includes(need[i])) process.exit(9);
    } else if (a[a.indexOf(need[i]) + 1] !== need[i + 1]) process.exit(9);
  }
  if (!fs.existsSync(path.join(dir, 'catalog.txt')) || !fs.existsSync(path.join(dir, 'index.html'))) process.exit(9);
  const apply = () => {
    const oldCat = fs.existsSync(path.join(site, 'catalog.txt')) ? fs.readFileSync(path.join(site, 'catalog.txt')) : null;
    wipe(site);
    copyDir(dir, site);
    const songs = fs.readdirSync(site).filter((f) => f.endsWith('.ct')).sort();
    if (mode === 'partial') fs.unlinkSync(path.join(site, songs[0]));
    if (mode === 'stale' && oldCat) fs.writeFileSync(path.join(site, 'catalog.txt'), oldCat);
    if (mode === 'corrupt') {
      const p = path.join(site, songs[songs.length - 1]);
      const b = fs.readFileSync(p);
      let i = Math.floor(b.length / 2);
      while (b[i] < 48 || b[i] > 57) i++;
      b[i] = b[i] === 55 ? 56 : 55;
      fs.writeFileSync(p, b);
    }
  };
  if (mode === 'slow') {
    const code = `const fs=require('fs');const path=require('path');setTimeout(()=>{const s=${JSON.stringify(site)},d=${JSON.stringify(dir)};for(const f of fs.readdirSync(s))fs.unlinkSync(path.join(s,f));for(const f of fs.readdirSync(d))fs.copyFileSync(path.join(d,f),path.join(s,f));},2500);`;
    // keep the staged folder alive: copy it somewhere first because the caller deletes it
    const keep = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fakekeep-'));
    copyDir(dir, keep);
    const code2 = code.replace(JSON.stringify(dir), JSON.stringify(keep));
    spawn(process.execPath, ['-e', code2], { detached: true, stdio: 'ignore' }).unref();
  } else {
    apply();
  }
  process.exit(0);
}
process.exit(8);
