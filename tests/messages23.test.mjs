import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createServer} from '../server/index.mjs';

test('one message reaches both old and new clients, full snapshots still restore history',{timeout:8000},async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'han-chat-'));
 const app=createServer({dataDir:dir,audio:false}),s=app.store,sockets=[];
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 try{
  const host='127.0.0.1:'+app.server.address().port;
  const a=s.identity('甲'),b=s.identity('乙'),room=s.createParty(a.id,'合成测试');
  s.join(room.code,b.id);
  const next=async ws=>JSON.parse((await once(ws,'message'))[0]);
  for(const [user,option] of [[a,'&updates=messages-v1'],[b,'']]){
   const joined=sockets.map(next);
   const ws=new WebSocket('ws://'+host+'/ws?party='+room.id+option,['han-sing',user.token]);
   sockets.push(ws);assert.equal((await next(ws)).type,'state');
   for(const prior of await Promise.all(joined))assert.equal(prior.type,'state');
  }
  const send=async delta=>{
   const pushes=Promise.all(sockets.map(next));
   const r=await fetch('http://'+host+'/api/parties/'+room.id+'/action',{
    method:'POST',headers:{Authorization:'Bearer '+a.token,'Content-Type':'application/json'},
    body:JSON.stringify({action:'chat',text:'一起唱',delta})
   });
   assert.equal(r.status,200);
   const [modern,legacy]=await pushes,body=await r.json();
   assert.equal(modern.type,'message');assert.equal(modern.state,undefined);
   assert.equal(modern.message.name,a.name);
   assert.equal(modern.message.id,body.result.id);
   assert.equal(legacy.type,'state');
   assert.deepEqual(legacy.state.messages.at(-1),modern.message);
   return body;
  };
  assert.equal((await send(true)).state,undefined);
  assert.equal((await send(false)).state.messages.length,2);
  assert.equal(s.snapshot(room.id).messages.length,2);
 }finally{
  for(const ws of sockets)ws.terminate();
  await app.close();
  fs.rmSync(dir,{force:true,recursive:true,maxRetries:3});
 }
});
