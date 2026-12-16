// Run only inside a disposable QA directory containing prepare-bench.py fixtures.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from '../server/index.mjs';
const dataDir=path.resolve('fixture-180');
const p=JSON.parse(fs.readFileSync(path.join(dataDir,'input.json')));
assert(p.id.startsWith('aaaaaaaa-'));
const app=createServer({dataDir,audio:false}),s=app.store;
try{
 const u=s.identity('QA'),room=s.createParty(u.id,'QA');
 const started=Date.now()-180000;
 s.run("INSERT OR IGNORE INTO songs(id,party,owner,title,status,filename,duration,created) VALUES(?,?,?,'QA','ready','song.wav',180,?)",p.song,room.id,u.id,started);
 const ended=s.get('SELECT ended FROM performances WHERE id=?',p.id)?.ended||Date.now();
 s.run("INSERT OR REPLACE INTO performances(id,party,user,song,status,started,ended,manifest) VALUES(?,?,?,?,'ended',?,?,?)",p.id,room.id,u.id,p.song,started,ended,'{}');
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 const base='http://127.0.0.1:'+app.server.address().port+'/api/';
 const url=base+'recordings/'+p.id+'/';
 const headers={Authorization:'Bearer '+u.token};
 async function run(mode){
  const start=performance.now();
  let r=mode==='preview'?await fetch(url+mode,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:'{"track":"mix"}'}):await fetch(url+mode,{headers:{...headers,Range:'bytes=0-65535'}});
  if(mode==='preview'){
   assert.equal(r.status,200);
   const data=await r.json();r=await fetch(base+data.route,{headers:{Range:'bytes=0-65535'}});
  }
  assert.equal(r.status,206);
  const bytes=await r.arrayBuffer();assert.equal(bytes.byteLength,65536);
  return performance.now()-start;
 }
 if(process.env.PREWARM){
  const ready=path.join(dataDir,'recordings',p.id,'download-v2','ready.json');
  const prior=fs.statSync(ready,{throwIfNoEntry:false})?.mtimeMs;
  const start=performance.now();
  app.recordings.schedule(p.id);
  while(fs.statSync(ready,{throwIfNoEntry:false})?.mtimeMs===prior){
   assert(performance.now()-start<100000,'background render timeout');
   await new Promise(res=>setTimeout(res,100));
  }
  console.log('prepared',performance.now()-start);
 }
 console.log('initial',await run('preview'));
 for(const mode of ['preview','mix.mp3','mix.flac']){
  const list=[];for(let n=0;n<15;n++)list.push(await run(mode));
  list.sort((a,b)=>a-b);console.log(mode,JSON.stringify({median:list[7],max:list[14]}));
 }
}finally{await app.close();}
