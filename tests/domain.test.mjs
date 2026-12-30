import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Store,id} from '../server/store.mjs';
import {AudioRoom,Tape,pack,unpack} from '../server/audio.mjs';
import {createServer} from '../server/index.mjs';
import {WebSocket} from 'ws';

const parent=path.resolve('tests/tmp');fs.mkdirSync(parent,{recursive:true});
function directory(){return fs.mkdtempSync(path.join(parent,'run-'));}
function seed(store){const owner=store.identity('房主'),singer=store.identity('演唱者'),viewer=store.identity('观众'),p=store.createParty(owner.id,'测试聚会');store.join(p.code,singer.id);store.join(p.code,viewer.id);const song=id(),performance=id();store.run("INSERT INTO songs(id,party,owner,title,status,created) VALUES(?,?,?,?,'ready',?)",song,p.id,singer.id,'测试曲',Date.now());store.run("INSERT INTO performances(id,party,user,song,status,started) VALUES(?,?,?,?,'ended',?)",performance,p.id,singer.id,song,Date.now());return {owner,singer,viewer,p,song,performance};}
test('每场只领1000，新礼物按价扣款、重试幂等、历史账本保持原金额',()=>{const dir=directory(),s=new Store(dir),x=seed(s),request={id:id(),kind:4,performance:x.performance};s.gift(x.p.id,x.viewer.id,request);s.gift(x.p.id,x.viewer.id,request);assert.equal(s.membership(x.p.id,x.viewer.id).balance,745);s.join(x.p.code,x.viewer.id);assert.equal(s.membership(x.p.id,x.viewer.id).balance,745);s.gift(x.p.id,x.viewer.id,{...request,id:id()});s.gift(x.p.id,x.viewer.id,{...request,id:id()});assert.equal(s.membership(x.p.id,x.viewer.id).balance,235);assert.throws(()=>s.gift(x.p.id,x.viewer.id,{...request,id:id()}),/憨币不足/);assert.equal(s.get('SELECT COUNT(*) n FROM gifts').n,3);s.run("UPDATE parties SET status='ended' WHERE id=?",x.p.id);assert.equal(s.gift(x.p.id,x.viewer.id,request).cost,255);assert.throws(()=>s.gift(x.p.id,x.viewer.id,{...request,id:id()}),/结束/);s.close();const reopened=new Store(dir);assert.equal(reopened.membership(x.p.id,x.viewer.id).balance,235);assert.equal(reopened.get('SELECT SUM(cost) value FROM gifts').value,765);reopened.close();});

test('禁止自己送礼、串房送礼、交易号复用和非管理员操作',()=>{const s=new Store(directory()),x=seed(s),p2=s.createParty(x.viewer.id,'第二场');assert.throws(()=>s.gift(x.p.id,x.singer.id,{id:id(),kind:0,performance:x.performance}),/自己/);assert.throws(()=>s.gift(p2.id,x.viewer.id,{id:id(),kind:0,performance:x.performance}),/不存在/);assert.throws(()=>s.manage(x.p.id,x.viewer.id),/权限/);s.run("UPDATE members SET role='host' WHERE party=? AND user=?",x.p.id,x.viewer.id);s.manage(x.p.id,x.viewer.id);assert.throws(()=>s.admin(x.p.id,x.viewer.id),/管理员/);const req={id:id(),kind:0,performance:x.performance};s.gift(x.p.id,x.viewer.id,req);assert.throws(()=>s.gift(x.p.id,x.viewer.id,{...req,kind:1}),/冲突/);assert.equal(s.membership(x.p.id,x.singer.id).balance,1000);s.close();});
test('分轨按序号保存，重复包不覆盖，缺段可补且重启可恢复',()=>{const dir=directory(),perf=id(),t=new Tape(dir,perf),pcm=Buffer.alloc(1920);pcm.writeInt16LE(12345);const meta={kind:'vocal',seq:0,rate:48000,at:Date.now(),epoch:1,pos:0};t.write(meta,pcm);t.write({...meta,seq:2},pcm);assert.equal(t.summary().missing,1);assert.equal(t.write(meta,Buffer.alloc(1920)),false);assert.throws(()=>t.write({...meta,seq:1000000000},pcm),/超出/);t.close();const r=new Tape(dir,perf);assert.equal(r.summary().packets,2);r.write({...meta,seq:1},pcm);assert.equal(r.summary().missing,0);r.close();const original=fs.readFileSync(path.join(dir,'recordings',perf,'vocal-original.pcm'));assert.equal(original.length,5760);assert.equal(original.readInt16LE(),12345);});
test('音频包验证拒绝畸形头，PCM完整往返',()=>{const meta={kind:'vocal',seq:1,rate:48000},payload=Buffer.alloc(1920,7);const encoded=pack(meta,payload),r=unpack(encoded);assert.deepEqual(r.meta,meta);assert.deepEqual(r.payload,payload);assert.throws(()=>unpack(Buffer.from([255,255,255,127,1])));});
test('HTTP身份、排队、权限、歌词与下载公共入口',async()=>{const instance=createServer({dataDir:directory(),audio:false});await new Promise(r=>instance.server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+instance.server.address().port;async function api(route,body,token){const r=await fetch(base+'/api/'+route,{method:body?'POST':'GET',headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,body:await r.json()};}try{const a=(await api('identity',{name:'管理员',admin:true,adminKey:fs.readFileSync(path.join(instance.store.dir,'admin-login.key'),'utf8')})).body,b=(await api('identity',{name:'普通成员'})).body,p=(await api('parties',{name:'HTTP测试'},a.token)).body;await api('join',{code:p.code},b.token);const denied=await api(`parties/${p.id}/action`,{action:'end'},b.token);assert.equal(denied.status,403);const song=id();instance.store.run("INSERT INTO songs(id,party,owner,title,status,lyrics,created) VALUES(?,?,?,?,'ready',?,?)",song,p.id,a.id,'测试歌曲','第一句\n第二句',Date.now());await api(`parties/${p.id}/action`,{calibration:{milliseconds:120,confidence:.92,spreadMs:1},action:'queue',song},b.token);await api(`parties/${p.id}/action`,{calibration:{milliseconds:120,confidence:.92,spreadMs:1},action:'queue',song},b.token);assert.equal(instance.store.all('SELECT * FROM queue').length,1);const lyrics=await api(`parties/${p.id}/songs/${song}/lyrics`,null,b.token);assert.equal(lyrics.body.lyrics,'第一句\n第二句');const downloads=await api('downloads');assert.equal(downloads.status,200);const outsider=(await api('identity',{name:'外人'})).body;assert.equal((await api(`parties/${p.id}`,null,outsider.token)).status,403);const state=await api(`parties/${p.id}`,null,b.token);assert.equal(state.body.balance,1000);assert.equal(state.body.wallets,undefined);}finally{await instance.close();}});

test('反复按住讲话复用个人通道，释放席位后仍限制同时讲话人数',()=>{const room={store:{membership:()=>({role:'audience',muted:false})},party:'test',live:null,talkers:new Map(),talkStreams:new Map(),nextStream:1};const talk=(user,on)=>AudioRoom.prototype.talk.call(room,user,on);talk('a',true);const stream=room.talkers.get('a').stream;for(let i=0;i<200;i++){talk('a',false);talk('a',true);assert.equal(room.talkers.get('a').stream,stream);}assert.equal(room.nextStream,2);talk('b',true);assert.throws(()=>talk('c',true),/两人/);talk('a',false);talk('c',true);assert.equal(room.talkers.size,2);room.talkers.clear();talk('a',true);assert.equal(room.talkers.get('a').stream,stream);assert.equal(room.nextStream,4);});

test('录音末尾丢失能被总段数发现，补齐并收到收尾确认后才算完整',()=>{
 const dir=directory(),performance=id(),tape=new Tape(dir,performance),pcm=Buffer.alloc(1920);
 tape.write({kind:'vocal',seq:0,rate:48000},pcm);tape.markExpected(3,true);
 assert.equal(tape.summary().missing,2);assert.equal(tape.summary().captureComplete,false);tape.close();
 const restored=new Tape(dir,performance);assert.equal(restored.summary().expected,3);assert.equal(restored.summary().finalExpected,3);
 restored.write({kind:'vocal',seq:1,rate:48000},pcm);restored.write({kind:'vocal',seq:2,rate:48000},pcm);
 assert.equal(restored.summary().captureComplete,true);assert.equal(restored.summary().missing,0);
 assert.throws(()=>restored.markExpected(100000000),/无效/);restored.close();assert.throws(()=>new Tape(dir,'../../outside'),/无效/);
});

test('被禁言的演唱者音频不进入公共混音，分轨仍可保存和补传',()=>{
 const store=new Store(directory()),x=seed(store);store.run('UPDATE members SET muted=1 WHERE party=? AND user=?',x.p.id,x.singer.id);
 let writes=0;const room={store,party:x.p.id,playback:{id:x.performance},history:[{epoch:1,playing:true,at:Date.now()-1000}],song:{duration:60},blocks:new Map(),tape:()=>({write(){writes++;return true;}})};
 const meta={kind:'vocal',performance:x.performance,seq:0,pos:0,at:Date.now(),rate:48000,epoch:1};
 AudioRoom.prototype.receive.call(room,x.singer.id,meta,Buffer.alloc(1920));assert.equal(writes,1);assert.equal(room.blocks.size,0);
 store.run('UPDATE members SET muted=0 WHERE party=? AND user=?',x.p.id,x.singer.id);
 AudioRoom.prototype.receive.call(room,x.singer.id,{...meta,seq:1},Buffer.alloc(1920));assert(room.blocks.size>0);store.close();
});

test('AI配置状态按聚会隔离，不能读到其他聚会的Key',()=>{
 const store=new Store(directory()),x=seed(store),other=store.createParty(x.owner.id,'另外一场');store.set('ai:'+x.p.id,{key:'synthetic-test-only'});
 assert.equal(store.snapshot(x.p.id).aiConfigured,true);assert.equal(store.snapshot(other.id).aiConfigured,false);
 assert(!JSON.stringify(store.snapshot(x.p.id)).includes('synthetic-test-only'));store.close();
});

test('补传入口在创建录音目录前验证演唱归属，拒绝其他人和伪造路径',async()=>{
 const instance=createServer({dataDir:directory(),audio:false});const x=seed(instance.store);await new Promise(resolve=>instance.server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+instance.server.address().port;
 try{for(const performance of [x.performance,'..%2F..%2Foutside']){const response=await fetch(`${base}/api/parties/${x.p.id}/performances/${performance}/backup`,{method:'POST',headers:{Authorization:'Bearer '+x.viewer.token,'Content-Type':'application/octet-stream','X-Recording-Expected':'0'},body:new Uint8Array(0)});assert.equal(response.status,403);}assert(!fs.existsSync(path.join(instance.store.dir,'recordings')));}finally{await instance.close();}
});

test('管理员重开AI设置时保留服务和模型，普通成员看不到设置或Key',async()=>{
 const instance=createServer({dataDir:directory(),audio:false}),x=seed(instance.store);instance.store.set('ai:'+x.p.id,{key:'only-a-synthetic-secret',endpoint:'https://audio.example.com/transcriptions',model:'custom-audio-model',maxCalls:7,referenceOffset:.4});
 await new Promise(resolve=>instance.server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+instance.server.address().port;
 try{const state=async user=>(await fetch(`${base}/api/parties/${x.p.id}`,{headers:{Authorization:'Bearer '+user.token}})).json();const admin=await state(x.owner),viewer=await state(x.viewer);assert.equal(admin.aiSettings.endpoint,'https://audio.example.com/transcriptions');assert.equal(admin.aiSettings.model,'custom-audio-model');assert.equal(admin.aiSettings.maxCalls,7);assert.equal(viewer.aiSettings,undefined);assert(!JSON.stringify(admin).includes('only-a-synthetic-secret'));assert(!JSON.stringify(viewer).includes('only-a-synthetic-secret'));}finally{await instance.close();}
});

test('同一页面的重连保留演唱，另一个设备接管时仍结束旧演唱',async()=>{
 const instance=createServer({dataDir:directory(),audio:false}),x=seed(instance.store);let interrupted=0;
 instance.rooms.set(x.p.id,{live:{user:x.singer.id},current:()=>null,finish(){interrupted++;this.live=null;},talk(){},close(){}});
 await new Promise(resolve=>instance.server.listen(0,'127.0.0.1',resolve));const firstSession=id(),otherSession=id(),sockets=[];
 const open=async session=>{const socket=new WebSocket(`ws://127.0.0.1:${instance.server.address().port}/ws?party=${x.p.id}&session=${session}`,['han-sing',x.singer.token]);sockets.push(socket);await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});return socket;};
 try{const first=await open(firstSession);const closed=new Promise(resolve=>first.once('close',resolve));await open(firstSession);await closed;assert.equal(interrupted,0);await open(otherSession);assert.equal(interrupted,1);}finally{sockets.forEach(socket=>socket.terminate());await instance.close();}
});

test('暂停后的讲话保留原始轨，但不覆盖仍在播出的歌曲尾部',()=>{
 const store=new Store(directory()),x=seed(store),now=Date.now();let writes=0;
 const room={store,party:x.p.id,playback:{id:x.performance},history:[{epoch:1,playing:true,at:now-3000},{epoch:1,playing:false,at:now-1000}],song:{duration:60},blocks:new Map(),tape:()=>({write(){writes++;return true;}})};
 const meta={kind:'vocal',performance:x.performance,seq:0,pos:1.9,at:now,rate:48000,epoch:1};
 AudioRoom.prototype.receive.call(room,x.singer.id,meta,Buffer.alloc(1920));assert.equal(writes,1);assert.equal(room.blocks.size,0);
 AudioRoom.prototype.receive.call(room,x.singer.id,{...meta,seq:1,at:now-1500},Buffer.alloc(1920));assert.equal(writes,2);assert(room.blocks.size>0);store.close();
});
