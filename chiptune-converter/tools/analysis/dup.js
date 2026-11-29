const { Midi } = require(require('path').join(__dirname,'../../node_modules/@tonejs/midi'));
const fs = require('fs');
for (const f of process.argv.slice(2)) {
  const buf = fs.readFileSync(f);
  const midi = new Midi(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  const T = midi.tracks.map((t,i)=>({i,name:t.name,perc:t.instrument.percussion,set:new Set(t.notes.map(n=>Math.round(n.time*1000/25)+':'+n.midi)),n:t.notes.length})).filter(t=>t.n>0&&!t.perc);
  console.log('\n'+f);
  for (let a=0;a<T.length;a++) for (let b=a+1;b<T.length;b++) {
    let inter=0; for (const k of T[a].set) if (T[b].set.has(k)) inter++;
    const j = inter/(T[a].set.size+T[b].set.size-inter);
    const cov = inter/Math.min(T[a].set.size,T[b].set.size);
    if (cov>0.5) console.log(`  #${T[a].i} "${T[a].name}" vs #${T[b].i} "${T[b].name}": identical notes ${(cov*100).toFixed(0)}% of the smaller track (jaccard ${j.toFixed(2)})`);
  }
}
