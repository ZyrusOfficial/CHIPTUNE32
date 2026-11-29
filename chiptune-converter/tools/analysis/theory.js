const { Midi } = require(require('path').join(__dirname,'../../node_modules/@tonejs/midi'));
const fs = require('fs');
const { buildLines, clusterByStart } = require(require('path').join(__dirname,'../../dist/melody'));
const { placeLine } = require(require('path').join(__dirname,'../../dist/place'));
const { DEFAULTS } = require(require('path').join(__dirname,'../../dist/types'));
for (const n of process.argv.slice(2)) {
  const buf=fs.readFileSync(n);const midi=new Midi(buf.buffer.slice(buf.byteOffset,buf.byteOffset+buf.byteLength));
  const tracks=midi.tracks.map(t=>({channel:t.channel,name:t.name,percussion:t.instrument.percussion,program:t.instrument.number,notes:t.notes.map(x=>({midi:x.midi,time:x.time,duration:x.duration,velocity:Math.round(x.velocity*127)}))}));
  const L=buildLines(tracks,DEFAULTS);
  const dur=midi.duration;
  placeLine(L.melody,DEFAULTS.leadRange,DEFAULTS); placeLine(L.bass,DEFAULTS.bassRange,DEFAULTS);
  const byT={}; for(const x of L.inner){(byT[x.track]=byT[x.track]||[]).push(x);} for(const k in byT) placeLine(byT[k],DEFAULTS.otherRange,DEFAULTS);
  require(require('path').join(__dirname,'../../dist/accomp')).voiceInner(L.inner,[...L.bass].sort((a,b)=>a.start-b.start),[...L.melody].sort((a,b)=>a.start-b.start),DEFAULTS); // the voicing step of the converter
  const bassMed=(a=>a.sort((x,y)=>x-y)[Math.floor(a.length/2)]||0)(L.bass.map(b=>b.end-b.start));
  // crossings: inner notes sounding below the bass note
  let cross=0,tot=0; const bs=[...L.bass].sort((a,b)=>a.start-b.start);
  for(const x of L.inner){ const b=bs.find(b=>b.start<=x.start&&b.end>x.start); if(b){tot++; if(x.midi<b.midi) cross++;} }
  let above=0,tm=0; const ms=[...L.melody].sort((a,b)=>a.start-b.start); for(const x of L.inner){ const m=ms.find(m=>m.start<=x.start&&m.end>x.start); if(m){tm++; if(x.midi>m.midi) above++;} }
  // inner groups
  const cl=clusterByStart(L.inner,30); const multi=cl.filter(c=>c.length>=2).reduce((s,c)=>s+c.length,0);
  // bass changes per second and distinct pitch classes per 2 s
  console.log(`${n}: melody ${(L.melody.length/dur).toFixed(1)} notes/s | bass ${(L.bass.length/dur).toFixed(1)} notes/s, median bass note ${bassMed} ms | chord notes ${L.inner.length}, in groups of 2+ at the same onset: ${(multi/Math.max(1,L.inner.length)*100).toFixed(0)}% | chord notes sounding BELOW the bass note: ${tot?(cross/tot*100).toFixed(0):0}% of ${tot} | chord notes ABOVE the melody note: ${tm?(above/tm*100).toFixed(0):0}% of ${tm}`);
}
