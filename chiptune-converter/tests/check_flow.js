// Checks that the note chooser (src/flow.ts) really finds the best set: compared with brute force on random small cases.
const { selectBest } = require('../dist/flow');

function rnd(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}
function fits(items, pick, k) {
  const pts = new Set();
  items.forEach((it, i) => { if (pick[i]) { pts.add(it.start); } });
  for (const t of pts) {
    let c = 0;
    items.forEach((it, i) => { if (pick[i] && it.start <= t && t < it.end) c++; });
    if (c > k) return false;
  }
  return true;
}
let bad = 0;
const r = rnd(12345);
for (let trial = 0; trial < 400; trial++) {
  const n = 1 + Math.floor(r() * 11);
  const k = 1 + Math.floor(r() * 4);
  const items = [];
  for (let i = 0; i < n; i++) {
    const s = Math.floor(r() * 40);
    items.push({ start: s, end: s + 1 + Math.floor(r() * 18), weight: 1 + Math.floor(r() * 50) });
  }
  let best = 0;
  for (let m = 0; m < (1 << n); m++) {
    const pick = items.map((_, i) => (m >> i) & 1);
    if (!fits(items, pick, k)) continue;
    best = Math.max(best, items.reduce((a, it, i) => a + (pick[i] ? it.weight : 0), 0));
  }
  const got = selectBest(items, k);
  const w = items.reduce((a, it, i) => a + (got[i] ? it.weight : 0), 0);
  if (!fits(items, got, k) || w !== best) { bad++; console.log('MISMATCH', { n, k, best, w }); }
}
// speed: 20000 notes, 4 buzzers
const big = [];
for (let i = 0; i < 20000; i++) { const s = Math.floor(r() * 300000); big.push({ start: s, end: s + 50 + Math.floor(r() * 1500), weight: 1 + r() * 100 }); }
const t0 = Date.now();
const sel = selectBest(big, 4);
const ms = Date.now() - t0;
if (!fits(big, sel, 4)) { bad++; console.log('big case does not fit'); }
console.log(`flow checks: 400 random cases compared with brute force, 20000 notes chosen in ${ms} ms`);
if (bad) { console.log('FLOW FAIL'); process.exit(1); }
console.log('flow checks OK');
