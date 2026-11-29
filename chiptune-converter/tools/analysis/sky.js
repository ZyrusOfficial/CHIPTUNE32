const { Midi } = require(require('path').join(__dirname,'../../node_modules/@tonejs/midi'));
const fs = require('fs');
const { toItems, clusterByStart, extractTopLine } = require(require('path').join(__dirname,'../../dist/melody'));
for (const f of process.argv.slice(2)) {
  const buf = fs.readFileSync(f);
  const midi = new Midi(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  const t = midi.tracks.filter(t=>t.notes.length)[0];
  const tr = {channel:t.channel,name:t.name,notes:t.notes.map(n=>({midi:n.midi,time:n.time,duration:n.duration,velocity:Math.round(n.velocity*127)}))};
  const items = toItems(tr,0,0);
  const cl = clusterByStart(items,25);
  const line = extractTopLine(cl);
  const chosen = new Set(line);
  let top=0, notTop=0, skipped=0, farBelow=0;
  const examples=[];
  for (const c of cl) {
    const T = c.reduce((a,b)=>b.midi>a.midi?b:a);
    const pick = c.find(n=>chosen.has(n));
    if (!pick) skipped++;
    else if (pick===T) top++;
    else { notTop++; if (T.midi-pick.midi>=12) { farBelow++; if (examples.length<5) examples.push(`t=${(T.start/1000).toFixed(1)}s top ${T.midi} picked ${pick.midi} (cluster ${c.map(n=>n.midi).sort((a,b)=>b-a).join(',')})`); } }
  }
  console.log(f.split('/').pop(), 'clusters', cl.length, 'picked top', top, '| picked lower note', notTop, '(>=1 octave below top:', farBelow+')', '| no melody note', skipped);
  examples.forEach(e=>console.log('   ', e));
}
