const { Midi } = require(require('path').join(__dirname,'../../node_modules/@tonejs/midi'));
const fs=require('fs');const {buildLines}=require(require('path').join(__dirname,'../../dist/melody'));const {analyzeChords}=require(require('path').join(__dirname,'../../dist/chords'));const {DEFAULTS}=require(require('path').join(__dirname,'../../dist/types'));
const f=process.argv[2];const buf=fs.readFileSync(f);const midi=new Midi(buf.buffer.slice(buf.byteOffset,buf.byteOffset+buf.byteLength));
const tracks=midi.tracks.map(t=>({channel:t.channel,name:t.name,percussion:t.instrument.percussion,program:t.instrument.number,notes:t.notes.map(x=>({midi:x.midi,time:x.time,duration:x.duration,velocity:Math.round(x.velocity*127)}))}));
const L=buildLines(tracks,DEFAULTS); const all=[...L.melody,...L.bass,...L.counter,...L.inner];
const beats=[]; const ppq=midi.header.ppq; const endT=midi.header.secondsToTicks(midi.duration); for(let t=0;t<=endT;t+=ppq) beats.push(midi.header.ticksToSeconds(t)*1000);
const spans=analyzeChords(all,beats);
console.log(f,'tempo',Math.round(midi.header.tempos[0]?.bpm||0),'chord spans',spans.length,'| avg span',(spans.reduce((s,x)=>s+x.end-x.start,0)/spans.length/1000).toFixed(1)+'s');
console.log(spans.slice(+process.argv[3]||0,(+process.argv[3]||0)+16).map(s=>`${(s.start/1000).toFixed(1)}s ${s.name}`).join(' | '));
