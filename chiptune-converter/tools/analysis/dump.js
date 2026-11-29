const { Midi } = require(require('path').join(__dirname,'../../node_modules/@tonejs/midi'));
const fs = require('fs');
for (const f of process.argv.slice(2)) {
  const buf = fs.readFileSync(f);
  const midi = new Midi(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  console.log(`\n== ${f}: ${midi.tracks.length} tracks, ${midi.duration.toFixed(1)} s, ppq ${midi.header.ppq}, tempos ${midi.header.tempos.length} (${midi.header.tempos.slice(0,3).map(t=>Math.round(t.bpm)).join(',')}), sigs ${midi.header.timeSignatures.map(s=>s.timeSignature.join('/')).slice(0,3).join(',')}`);
  midi.tracks.forEach((t,i)=>{ if(!t.notes.length) return; const p=t.notes.map(n=>n.midi); const avg=p.reduce((a,b)=>a+b,0)/p.length; console.log(`  #${i} "${t.name}" ch${t.channel} inst="${t.instrument.name}" perc=${t.instrument.percussion} notes=${t.notes.length} pitch ${Math.min(...p)}-${Math.max(...p)} avg ${avg.toFixed(0)}`); });
}
