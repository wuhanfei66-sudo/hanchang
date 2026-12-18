import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createServer} from '../server/index.mjs';
import {writeJob} from '../server/jobs.mjs';
import {hash} from '../server/store.mjs';
import {pickComputeTask} from '../client/compute-share.js';

async function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'desktop-queue-'));
 const app=createServer({dataDir:root,audio:false});
 clearInterval(app.jobs.timer);
 t.after(async()=>{await app.close();assert.equal(path.dirname(root),path.resolve(os.tmpdir()));fs.rmSync(root,{recursive:true,force:true});});
 const {store,helpers}=app;
 helpers.enoughDisk=()=>true;
 const user=store.identity('电脑演示'),room=store.createParty(user.id,'本机隔离');
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+app.server.address().port+'/api/';
 const api=async (endpoint,body,token=user.token)=>{
  const response=await fetch(base+endpoint,{headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
  assert.equal(response.status,200);return response.json();
 };
 const add=(state='queued',created=Date.now())=>{
  const id=randomUUID(),bytes=Buffer.alloc(48);
  bytes.write('RIFF');bytes.writeUInt32LE(40,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);
  bytes.writeUInt16LE(2,22);bytes.writeUInt32LE(44100,24);bytes.writeUInt32LE(176400,28);bytes.writeUInt16LE(4,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(4,40);
  fs.mkdirSync(helpers.folder(id));fs.writeFileSync(helpers.source(id),bytes);
  if(state!=='raw')writeJob(helpers.jobFile(id),{version:1,song:id,state,created,inputSha256:hash(bytes),sourceSha256:hash(bytes)});
  store.run("INSERT INTO songs(id,party,owner,title,status,original,source_mode,created) VALUES(?,?,?,?,?,?,'original',?)",
   id,room.id,user.id,'合成',state==='raw'?'queued':'separating',helpers.source(id),created);
  return id;
 };
 return {add,api,helpers,room,jobs:app.jobs};
}
test('电脑版逐首领取时给同一房间备料，失联或停止后不挡服务器',async t=>{
 const {add,api,helpers,room,jobs}=await fixture(t);
 const first=add(),next=add('raw');
 const {token}=await api('compute/separation',{song:first});
 assert(!helpers.online(room.id));
 const {job}=await api('separation-worker/poll',{ready:true,protocol:1,configSha256:helpers.configHash},token);
 assert.equal(job.song,first);
 assert(helpers.online(room.id));assert(!helpers.online(randomUUID()));
 jobs.aligning=jobs.running=true;
 assert.equal(jobs.nextHelperInput().id,next);
 const worker=helpers.ownsJob(first).worker;
 helpers.run('UPDATE separation_helpers SET last_seen=? WHERE id=?',Date.now()-30000,worker);
 assert(!helpers.online(room.id));
 helpers.heartbeat({id:worker,party:room.id},first,job.run,{stage:'uploading'});
 assert(helpers.online(room.id));
 helpers.release({id:worker,party:room.id},first,job.run);
 assert(!helpers.online(room.id));
 assert.equal(jobs.nextHelperInput(),null);
});
test('持续共享跳过未解码、收尾中的歌曲和指定退回的任务',async t=>{
 const {add,api,helpers}=await fixture(t);
 add('raw',1);add('ready',2);
 const reserved=add('queued',3),valid=add('queued',4);
 helpers.run("INSERT INTO separation_handoffs VALUES(?,'server',?)",reserved,Date.now()+75000);
 const list=async()=> (await api('compute/tasks?desktop=1')).songs;
 const songs=await list();
 assert.equal(songs.length,4);assert.equal(pickComputeTask(songs)?.id,valid);
 helpers.run('UPDATE separation_handoffs SET expires=0');
 assert.equal(pickComputeTask(await list())?.id,reserved);
});