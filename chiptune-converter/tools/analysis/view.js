const { Midi } = require(require('path').join(__dirname,'../../node_modules/@tonejs/midi'));
const fs = require('fs');
const M = require(require('path').join(__dirname,'../../dist/melody'));
const f=process.argv[2], t0=+process.argv[3], t1=+process.argv[4];
const buf=fs.readFileSync(f);const midi=new Midi(buf.buffer.slice(buf.byteOffset,buf.byteOffset+buf.byteLength));const t=midi.tracks.filter(t=>t.notes.length)[0];
const tr={channel:t.channel,name:t.name,notes:t.notes.map(x=>({midi:x.midi,time:x.time,duration:x.duration,velocity:Math.round(x.velocity*127)}))};
const items=M.toItems(tr,0,0); const cl=M.clusterByStart(items,25); const line=M.trimLine(M.extractTopLine(cl)); const ch=new Set(line);
const tops=cl.map(c=>Math.max(...c.map(x=>x.midi))).sort((a,b)=>a-b); console.log('register(70th pct of tops)=',tops[Math.floor(tops.length*0.7)]);
for(const c of cl){ const s=c[0].start/1000; if(s<t0||s>t1) continue; const pk=c.find(x=>ch.has(x)); console.log(s.toFixed(2).padStart(7), c.map(x=>x.midi).sort((a,b)=>b-a).map(m=>pk&&pk.midi===m?`[${m}]`:String(m)).join(' ')); }
