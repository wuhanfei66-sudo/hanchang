import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from '../server/index.mjs';
import {readJob,writeJob} from '../server/jobs.mjs';
import {hash} from '../server/store.mjs';

function wave(samples = 4410) {
 const bytes = Buffer.alloc(44 + samples * 4);
 bytes.write('RIFF');
 bytes.writeUInt32LE(bytes.length-8,4);
 bytes.write('WAVEfmt ',8);
 bytes.writeUInt32LE(16,16);
 bytes.writeUInt16LE(1,20);
 bytes.writeUInt16LE(2,22);
 bytes.writeUInt32LE(44100,24);
 bytes.writeUInt32LE(176400,28);
 bytes.writeUInt16LE(4,32);
 bytes.writeUInt16LE(16,34);
 bytes.write('data',36);
 bytes.writeUInt32LE(samples*4,40);
 return bytes;
}

test('配对范围、多个助手分领、服务器转交、掉线和分轨回传', async t => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'han-helper-'));
 const app=createServer({dataDir:root,audio:false});
 t.after(async()=>{await app.close();assert.equal(path.dirname(root),path.resolve(os.tmpdir()));fs.rmSync(root,{recursive:true,force:true});});
 app.jobs.close();
 const {store,helpers}=app;
 helpers.enoughDisk=()=>true;
 const admin=store.identity('管理员'), audience=store.identity('听众'), other=store.identity('另一场管理员');
 const room=store.createParty(admin.id,'配对范围'), otherRoom=store.createParty(other.id,'另一场');
 store.join(room.code,audience.id);
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+app.server.address().port+'/api/';
 const manage='parties/'+room.id+'/separation-helpers', worker='separation-worker/';
 async function request(route,{token,method='GET',body,run}={}){
  const headers={};
  if(token)headers.Authorization='Bearer '+token;
  if(run)headers['X-Worker-Run']=run;
  if(body!==undefined)headers['Content-Type']=Buffer.isBuffer(body)?'application/octet-stream':'application/json';
  return fetch(base+route,{method,headers,body:body===undefined?undefined:Buffer.isBuffer(body)?body:JSON.stringify(body)});
 }
 const asAdmin=(suffix,method,body)=>request(manage+suffix,{token:admin.token,method,body});
 async function pair(name){
  const code=(await (await asAdmin('/pair-code','POST',{})).json()).code;
  const response=await request(worker+'pair',{method:'POST',body:{code,name}});
  assert.equal(response.status,200);
  assert.equal((await request(worker+'pair',{method:'POST',body:{code,name}})).status,401);
  return response.json();
 }
 function song(party, user, state='queued', created=Date.now()) {
  const id=randomUUID(), folder=helpers.folder(id), source=helpers.source(id), bytes=wave();
  fs.mkdirSync(folder);
  fs.writeFileSync(source,bytes);
  writeJob(helpers.jobFile(id),{version:1,song:id,state,created,inputSha256:hash(bytes),sourceSha256:hash(bytes)});
  store.run("INSERT INTO songs(id,party,owner,title,status,original,source_mode,created) VALUES(?,?,?,?,'separating',?,'original',?)",
   id,party.id,user.id,'测试歌曲',source,created);
  return {id,bytes};
 }
 const input={protocol:1,configSha256:helpers.configHash,device:'测试显卡',gpu:true,ready:true};
 const poll=async helper=>(await (await request(worker+'poll',{token:helper.token,method:'POST',body:input})).json()).job;
 const job=(helper,task,action,method,body)=>request(worker+'jobs/'+task.song+'/'+action,{token:helper.token,run:task.run,method,body});
 assert.equal((await request(manage+'/pair-code',{token:audience.token,method:'POST',body:{}})).status,403);
 assert.equal((await asAdmin('/pair-code','POST',{global:true})).status,403);
 const helperA=await pair('助手甲'), helperB=await pair('助手乙');
 song(otherRoom,other,'queued',1);
 const a=song(room,admin,'queued',2), b=song(room,admin,'queued',3);
 const [first,second]=await Promise.all([poll(helperA),poll(helperB)]);
 assert.deepEqual(new Set([first.song,second.song]),new Set([a.id,b.id]));
 assert.equal(await poll(helperA),null);
 assert.equal((await job(helperB,first,'source')).status,409);
 assert.equal((await job(helperA,first,'source')).status,200);
 assert.equal((await job(helperA,first,'stems/backing?offset=0','PUT',wave(1))).status,200);
 assert.equal((await job(helperA,first,'complete','POST',{})).status,422);
 assert.equal((await job(helperA,first,'release','POST',{})).status,200);
 assert.equal((await job(helperA,first,'stems/guide?offset=0','PUT',wave())).status,409);
 assert.equal(await poll(helperA),null);
 const expires=Date.now()-1;
 helpers.run('UPDATE separation_leases SET expires=? WHERE song=?',expires,second.song);
 assert.equal((await job(helperB,second,'heartbeat','POST',{})).status,409);
 const resumed=await poll(helperB);
 assert.equal(resumed.song,second.song);
 assert.notEqual(resumed.run,second.run);
 for(const stem of ['backing','guide']){
  const response=await job(helperB,resumed,'stems/'+stem+'?offset=0','PUT',wave());
  assert.equal(response.status,200);
 }
 assert.equal((await job(helperB,resumed,'complete','POST',{})).status,200);
 assert.equal(readJob(helpers.jobFile(resumed.song)).state,'ready');
 const cpu=song(room,admin,'running',4);
 helpers.run("INSERT INTO separation_leases(song,worker,run,expires,deadline) VALUES(?,'server',?,0,0)",cpu.id,randomUUID());
 assert.equal((await asAdmin('/transfer','POST',{song:cpu.id,worker:helperA.id})).status,200);
 assert.equal(await poll(helperA),null);
 const file=helpers.jobFile(cpu.id);
 writeJob(file,{...readJob(file),state:'queued'});
 assert.equal(await poll(helperA),null);
 helpers.run("DELETE FROM separation_leases WHERE song=? AND worker='server'",cpu.id);
 const moved=await poll(helperA);
 assert.equal(moved.song,cpu.id);
 assert.equal(await poll(helperB),null);
 assert.equal((await asAdmin('/'+helperA.id,'DELETE')).status,200);
 assert.equal((await request(worker+'info',{token:helperA.token})).status,401);
 const manualTarget=song(room,admin,'queued',40);
 const requestClaim=(user,roomId,id)=>request('compute/separation',{token:user.token,method:'POST',body:{room:roomId,song:id}});
 assert.equal((await requestClaim(other,room.id,manualTarget.id)).status,403);
 const manual=await (await requestClaim(audience,room.id,manualTarget.id)).json();
 const selected=await poll(manual);
 assert.equal(selected.song,manualTarget.id);
 assert.equal((await job(manual,selected,'release','POST',{})).status,200);
 const running=song(room,admin,'running',41);
 helpers.run("INSERT INTO separation_leases(song,worker,run,expires,deadline) VALUES(?,'server',?,0,0)",running.id,randomUUID());
 const transfer=await (await requestClaim(audience,room.id,running.id)).json();
 assert.equal(await poll(transfer),null);
 assert.ok(helpers.get('SELECT target FROM separation_handoffs WHERE song=?',running.id));
 writeJob(helpers.jobFile(running.id),{...readJob(helpers.jobFile(running.id)),state:'queued'});
 helpers.run("DELETE FROM separation_leases WHERE song=? AND worker='server'",running.id);
 assert.equal((await poll(transfer)).song,running.id);
});

test('Windows 换行不会改变分离助手配置哈希', async t => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'han-helper-hash-'));
 const app=createServer({dataDir:root,audio:false});
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});
 app.jobs.close();
 const config=fs.readFileSync(new URL('../server/uvr/settings.json',import.meta.url));
 const windows=Buffer.from(config.toString('utf8').replace(/\r\n?/g,'\n').replace(/\n/g,'\r\n'));
 assert.equal(app.helpers.configHash,hash(windows));
});
