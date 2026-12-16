import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {createServer} from '../server/index.mjs';
import {roomSlots} from '../server/room-idle.mjs';
import {Store,id} from '../server/store.mjs';
import {Jobs} from '../server/jobs.mjs';

const temp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'han-room24-'));
test('idle slots preserve invites and require a free slot after restart',()=>{
 const dir=temp();let s=new Store(dir);
 try{
  const u=s.identity('房主'),rooms=new Map(),clients=new Set();
  let slots=roomSlots(s,clients,rooms,5000);
  const a=Array.from({length:8},(_,n)=>s.createParty(u.id,String(n)));
  const first=a[0],live=a[1],online=a[2];
  assert.throws(()=>slots.capacity(),/已满/);
  rooms.set(live.id,{live:{}});clients.add({party:online.id,ws:{readyState:1}});
  slots.sweep(Date.now()+6000);
  assert(slots.sleeping(first.id));assert(!slots.sleeping(live.id));assert(!slots.sleeping(online.id));
  s.close();s=new Store(dir);slots=roomSlots(s,clients,rooms,5000);
  assert(slots.sleeping(first.id));
  for(let i=0;i<6;i++){slots.capacity();s.createParty(u.id,'新场');}
  assert.throws(()=>slots.wake(first.id),/已满/);
  assert(slots.sleeping(first.id));
  slots.sweep(Date.now()+12000);slots.wake(first.id);
  assert(!slots.sleeping(first.id));assert.equal(s.join(first.code,u.id).owner,u.id);
 }finally{s.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test('password must pass before waking; private data stays per recipient',async()=>{
 const dir=temp(),a=createServer({dataDir:dir,audio:false,idleMs:10000}),s=a.store,connections=[];
 a.server.listen(0,'127.0.0.1');await once(a.server,'listening');
 try{
  const addr='127.0.0.1:'+a.server.address().port;
  const post=async (route,u,body)=>{const r=await fetch('http://'+addr+'/api/'+route,{method:'POST',headers:{Authorization:'Bearer '+u.token,'content-type':'application/json'},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
  const owner=s.identity('甲'),other=s.identity('乙');
  const {data:p}=await post('parties',owner,{name:'合唱',password:'test123',visibility:'private'});
  a.slots.sweep();a.slots.sweep(Date.now()+12000);assert(a.slots.sleeping(p.id));
  assert.equal((await post('join',other,{code:p.code,password:'wrong'})).status,428);
  assert(a.slots.sleeping(p.id));
  assert.equal((await post('join',other,{code:p.code,password:'test123'})).status,200);
  assert(!a.slots.sleeping(p.id));
  s.run('UPDATE members SET balance=42 WHERE party=? AND user=?',p.id,other.id);
  const read=async ws=>JSON.parse((await once(ws,'message'))[0]).state;
  for(const u of [owner,other]){
    const pushed=connections.map(read);
    const ws=new WebSocket('ws://'+addr+'/ws?party='+p.id+(u===owner?'&catalog=1':''),['han-sing',u.token]);
    connections.push(ws);await read(ws);await Promise.all(pushed);
  }
  let n=0;const original=s.snapshot.bind(s);
  s.snapshot=(...args)=>{n++;return original(...args);};
  const messages=connections.map(read);a.broadcast(p.id);
  const [x,y]=await Promise.all(messages);
  assert.equal(n,1);assert.equal(x.reuseSongs,true);assert.equal(x.songs,undefined);
  assert.deepEqual(y.songs,[]);assert.equal(x.balance,1000);assert.equal(y.balance,42);
  assert(!y.wallets&&!x.wallets&&!y.aiSettings);assert.equal(y.members.length,2);
  s.run("INSERT INTO songs(id,party,owner,title,status,created) VALUES(?,?,?,'新曲','ready',0)",id(),p.id,owner.id);
  const changed=connections.map(read);a.broadcast(p.id);
  for(const state of await Promise.all(changed))assert.equal(state.songs[0].title,'新曲');
 }finally{
  for(const ws of connections)ws.terminate();
  await a.close();fs.rmSync(dir,{recursive:true,force:true});
 }
});
test('busy slot defers a conversion without charging the retry budget',async()=>{
 const dir=temp(),s=new Store(dir),jobs=new Jobs(s,dir,()=>{});
 try{
  const owner=s.identity('模拟上传'),p=s.createParty(owner.id,'测试'),song=id();
  fs.mkdirSync(path.join(dir,'songs',song),{recursive:true});
  s.run("INSERT INTO songs(id,party,owner,title,status,created,original) VALUES(?,?,?,'模拟','queued',0,'fixture.wav')",song,p.id,owner.id);
  jobs.convert=async()=>{throw Object.assign(Error('busy'),{code:75});};
  await jobs.pump();
  const result=s.get('SELECT * FROM songs WHERE id=?',song);
  assert.equal(result.status,'queued');assert(result.retry_at>Date.now());
  assert.equal(result.processing_retries,0);assert.match(result.detail,/自动转码/);
 }finally{jobs.close();s.close();fs.rmSync(dir,{recursive:true,force:true});}
});
