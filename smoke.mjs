// Run inside the release image with the real packages and an isolated room.
// This probe never connects to public services and never opens a physical mic.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import WebSocket from 'ws';
import {createServer} from './server/index.mjs';
import {pack,unpack} from './server/audio.mjs';

process.env.HAN_TRUST_ONE_PROXY='1';
process.env.HAN_LYRICS_LOOKUP='0';
execFileSync(process.env.PYTHON,['-c','import numpy, scipy, soundfile, PIL, mutagen, Crypto']);
for (const exe of ['ffmpeg','ffprobe']) execFileSync(exe,['-version']);
const dir=mkdtempSync(join(tmpdir(),'han-probe-'));
const app=createServer({dataDir:dir});
const clients=[];
async function until(check,what) {
 for (let i=0; i<200; i++) {
  if(check())return;
  await wait(50);
 }
 throw Error('Timed out waiting for '+what);
}
try {
 assert.equal(app.app.get('trust proxy'),1);
 assert.equal(readFileSync(join(dir,'admin-login.key'),'utf8').length,43);
 app.server.listen(0,'127.0.0.1');
 await once(app.server,'listening');
 const origin='http://127.0.0.1:'+app.server.address().port;
 const api=async(route,body,token)=>{
  const r=await fetch(origin+'/api/'+route,{method:body?'POST':'GET',
   headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
   body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(8000)});
  assert.ok(r.ok,route+' '+r.status);
  return r.json();
 };
 for(const asset of ['/','/app.js','/app.css','/capture-worklet.js']){
  const res=await fetch(origin+asset);
  assert.ok(res.ok && (await res.arrayBuffer()).byteLength>0,asset);
 }
 assert.equal((await api('health')).ok,true);
 const host=await api('identity',{name:'A'}), guest=await api('identity',{name:'B'});
 const room=await api('parties',{name:'Probe'},host.token);
 for(const person of [host,guest]){
  const state=await api('join',{code:room.code},person.token);
  assert.equal(state.party.id,room.id);
  const ws=new WebSocket(origin.replace('http:','ws:')+'/ws?voice=1&party='+room.id,
    ['han-sing',person.token],{origin,handshakeTimeout:6000});
  const item={ws,control:[],audio:[]};
  clients.push(item);
  ws.on('message',(d,binary)=>binary?item.audio.push(unpack(d)):item.control.push(JSON.parse(d)));
  await once(ws,'open');
  await until(()=>item.control.some(m=>m.type==='state'),'state');
 }
 await until(()=>app.rooms.get(room.id)?.encoder.ready,'Opus');
 const [a,b]=clients;
 a.ws.send(JSON.stringify({type:'talk',enabled:true,continuous:true,leaseId:1,clip:true}));
 await until(()=>a.control.some(m=>m.type==='talk'&&m.enabled),'speaker');
 const samples=Buffer.alloc(1920);
 for(let j=0;j<960;j++)samples.writeInt16LE(Math.round(8000*Math.sin(j*Math.PI/50)),j*2);
 for(let seq=0;seq<8;seq++){
  a.ws.send(pack({kind:'talk',seq,leaseId:1,at:Date.now(),rate:48000,format:'s16le',channels:1},samples));
  await wait(20);
 }
 await until(()=>b.audio.some(p=>p.meta.kind==='talk' && p.payload.length),'audio');
 assert.equal(a.audio.length,0);
 console.log('PASS: production HTTP, SQLite, two WebSockets and Opus');
} finally {
 for(const c of clients)c.ws.terminate();
 await app.close();
 rmSync(dir,{recursive:true,force:true});
}
