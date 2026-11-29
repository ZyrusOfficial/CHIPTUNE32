const { Midi } = require(require('path').join(__dirname,'../../node_modules/@tonejs/midi'));
const fs = require('fs');
const { buildLines } = require(require('path').join(__dirname,'../../dist/melody'));
const { DEFAULTS } = require(require('path').join(__dirname,'../../dist/types'));
const f = process.argv[2];
const buf = fs.readFileSync(f);
const midi = new Midi(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const tracks = midi.tracks.map(t => ({channel:t.channel,name:t.name,percussion:t.instrument.percussion,notes:t.notes.map(n=>({midi:n.midi,time:n.time,duration:n.duration,velocity:Math.round(n.velocity*127)}))}));
const L = buildLines(tracks, DEFAULTS);
const m = L.melody.sort((a,b)=>a.start-b.start);
const p = m.map(n=>n.origMidi);
const hist = {}; p.forEach(x=>{const b=Math.floor(x/12)*12; hist[b]=(hist[b]||0)+1;});
console.log(f, 'melody notes', m.length, 'range', Math.min(...p), Math.max(...p), 'hist by octave start', JSON.stringify(hist));
let big=0, huge=0; for(let i=1;i<m.length;i++){const d=Math.abs(m[i].origMidi-m[i-1].origMidi); if(d>12)big++; if(d>19)huge++;}
console.log('  leaps >12:', big, ' >19:', huge, ' of', m.length-1);
// time coverage: fraction of song seconds where a melody note sounds
const end = Math.max(...m.map(n=>n.end)); let cov=0; for(const n of m) cov += n.end-n.start; console.log('  melody sounding', (cov/end*100).toFixed(0)+'% of song');
console.log('  first 40:', m.slice(0,40).map(n=>n.origMidi).join(' '));
// sample a stretch in the middle
const mid = Math.floor(m.length/2); console.log('  middle 40:', m.slice(mid,mid+40).map(n=>n.origMidi).join(' '));
const low = m.filter(n=>n.origMidi<55).length; console.log('  melody notes below G3 (55):', low);
console.log('  bass notes', L.bass.length, 'inner', L.inner.length, 'poly of lead', L.info[L.split.lead].poly.toFixed(2));
