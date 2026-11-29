const { Midi } = require(require('path').join(__dirname,'../../node_modules/@tonejs/midi'));
const fs = require('fs');
const { buildLines } = require(require('path').join(__dirname,'../../dist/melody'));
const { placeLine } = require(require('path').join(__dirname,'../../dist/place'));
const { DEFAULTS } = require(require('path').join(__dirname,'../../dist/types'));
const f = process.argv[2];
const buf = fs.readFileSync(f);
const midi = new Midi(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const tracks = midi.tracks.map(t => ({channel:t.channel,name:t.name,percussion:t.instrument.percussion,program:t.instrument.number,notes:t.notes.map(n=>({midi:n.midi,time:n.time,duration:n.duration,velocity:Math.round(n.velocity*127)}))}));
const L = buildLines(tracks, DEFAULTS);
placeLine(L.melody, DEFAULTS.leadRange, DEFAULTS);
const m = L.melody.sort((a,b)=>a.start-b.start);
let shown=0;
for (let i=1;i<m.length && shown<12;i++){ const o=m[i].origMidi-m[i-1].origMidi, p=m[i].midi-m[i-1].midi; if (Math.abs(p-o)>=12){ shown++; console.log(`t=${(m[i].start/1000).toFixed(1)}s  file ${m[i-1].origMidi}->${m[i].origMidi} (${o>=0?'+':''}${o})   placed ${m[i-1].midi}->${m[i].midi} (${p>=0?'+':''}${p})  gap ${(m[i].start-m[i-1].end)}ms`); } }
const p=m.map(x=>x.origMidi); console.log('line range', Math.min(...p), Math.max(...p));
