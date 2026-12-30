import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {OpusDecoder} from 'opus-decoder';
import {createServer} from '../server/index.mjs';
import {id} from '../server/store.mjs';
import {unpack,pack} from '../server/audio.mjs';
import {sheet,guideSpans,validParts} from '../shared/duet.mjs';
import {LiveListener} from '../client/live-listener.js';
import {MixClock} from '../server/mix-clock.mjs';

test('合唱分句与个人原唱范围，合唱句不叠原唱，同一时刻重叠分句合并',()=>{
 const d={times:[0,1,2,3,4,4,5],parts:[1,2,2,3,1,2]};
 assert(validParts(d.parts,6));
 assert(!validParts([0,1,2],3));
 assert(!validParts([1,1],2));
 assert.deepEqual(guideSpans(d,true),[{start:1,end:3}]);
 assert.deepEqual(guideSpans(d,false),[{start:0,end:1}]);
 assert(!sheet({timed:[{time:0,text:'甲'}],duration:5}));
 assert(!sheet({guide_ready:1,timed:[{time:null,text:'乙'}],duration:5}));
 const clock=new MixClock();clock.begin({epoch:1,at:1000,position:0,duet:d},0);
 for(let seq=0;seq<8;seq++)for(const partner of [false,true])clock.observe({seq,epoch:1,pos:seq*.02,kind:'vocal'},1000+seq*20+(partner?340:60),partner);
 assert.equal(clock.target(clock.segment),380);
});
test('个人监听拒收本人、旧段、观众混音及原唱模式下搭档实唱',async()=>{
 const engine={user:{id:'b'},ctx:{state:'running',currentTime:1},duetMode:'guide',state:{live:{id:'p',epoch:7,playing:true,user:'a',duet:{partner:'b'}}}};
 const listener=new LiveListener(engine);
 const m={kind:'duet-monitor',stream:1,performance:'p',user:'a',epoch:7,at:1,to:'b'};
 let created=0;
 listener.create=()=>{created++;throw Error('wanted')};
 await listener.push(m,[1]);engine.duetMode='live';
 for(const patch of [{to:'c'},{epoch:6},{user:'b'},{kind:'programme',stream:0,partner:'b',pos:1}])await listener.push({...m,...patch},[1]);
 assert.equal(created,0);
 await assert.rejects(listener.push(m,[1]),/wanted/);
});

test('三方真实套接字合唱，分句权限、同时抢麦、独立录音序号、监听隔离与观众双声部',async t=>{
 const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'han-duet-')),old=process.env.PATH;
 if(process.platform==='win32'&&process.env.HAN_TEST_OPUS_DLL){
  fs.copyFileSync(process.env.HAN_TEST_OPUS_DLL,path.join(dataDir,'opus.dll'));process.env.PATH=dataDir+path.delimiter+old;
 }
 const app=createServer({dataDir}),s=app.store,clients=[];
 const decoder=new OpusDecoder({channels:2,sampleRate:48000});
 t.after(async()=>{clients.forEach(c=>c.ws.close());await app.close();await decoder.ready;decoder.free();process.env.PATH=old;fs.rmSync(dataDir,{recursive:true,force:true});});
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 const host='127.0.0.1:'+app.server.address().port;
 const [a,b,c]=['甲','乙','丙'].map(n=>s.identity('歌手'+n)),party=s.createParty(a.id,'合唱测试');
 s.join(party.code,b.id);s.join(party.code,c.id);
 const song=id(),folder=path.join(dataDir,'songs',song);
 fs.mkdirSync(folder);
 const timed=['甲','乙','齐'].map((text,i)=>({time:i,end:i+1,text}));
 s.run("INSERT INTO songs(id,party,owner,title,status,filename,duration,created,guide_ready,timed) VALUES(?,?,?,?,'ready','song.wav',3,?,1,?)",song,party.id,a.id,'测试',Date.now(),JSON.stringify(timed));
 fs.writeFileSync(path.join(folder,'backing.s16'),Buffer.alloc(48000*3*4));
 fs.writeFileSync(path.join(folder,'guide.s16'),Buffer.alloc(48000*3*4,63));
 s.set('tuning:'+party.id,{vocal:1,backing:1,reverb:0,highpass:0,threshold:0});
 const api='http://'+host+'/api/parties/'+party.id+'/';
 const request=async(who,action,params={},ok=true)=>{
  const r=await fetch(api+'action',{method:'POST',headers:{Authorization:'Bearer '+who.token,'Content-Type':'application/json'},body:JSON.stringify({calibration:{milliseconds:120,confidence:.92,spreadMs:1},action,...params})});
  const j=await r.json();assert.equal(r.ok,ok,action+' '+j.error);return j.state?.live;
 };
 const connect=async who=>{
  const ws=new WebSocket('ws://'+host+'/ws?party='+party.id,['han-sing',who.token]),messages=[],faults=[];
  clients.push({ws,messages,faults});
  ws.on('message',(buf,binary)=>{if(binary)messages.push(unpack(buf));else{const m=JSON.parse(buf);if(m.type==='error')faults.push(m.message);}});
  await once(ws,'open');
 };
 await Promise.all([a,b,c].map(connect));await decoder.ready;
 const {id:performance}=await request(a,'queue',{song,duet:true});
 const parts=[1,2,3];
 await request(b,'duet-parts',{performance,parts},false);
 await request(a,'duet-parts',{performance,parts:[3]},false);
 await request(a,'duet-parts',{performance,parts});
 await request(a,'play',{},false);
 await request(b,'duet-join',{performance,revision:0},false);
 await request(b,'duet-join',{performance,revision:1});
 await request(c,'duet-join',{performance,revision:1},false);
 await request(b,'queue',{song},false);
 await request(a,'guide',{performance,enabled:true},false);
 await request(b,'play',{},false);
 const room=app.rooms.get(party.id);
 for(const client of clients.slice(0,2))client.ws.send(JSON.stringify({type:'duet-ready',performance}));
 for(let i=0;i<80&&!room.live.duet.partnerReady;i++)await wait(10);
 const live=await request(a,'play');
 await wait(Math.max(0,live.at-Date.now()));
 const voice=(seq,hz)=>{
  const data=Buffer.alloc(1920);
  for(let i=0;i<960;i++)data.writeInt16LE(Math.round(3800*Math.sin(Math.PI*2*hz*i/48000)),i*2);
  return pack({kind:'vocal',seq,performance,at:Date.now(),epoch:live.epoch,pos:seq*.02,playing:true,rate:48000},data);
 };
 for(let seq=0;seq<35;seq++){
  const delay=live.at+seq*20-Date.now();if(delay>0)await wait(delay);
  clients[0].ws.send(voice(seq,450));clients[1].ws.send(voice(seq,850));
 }
 await wait(450);
 assert.deepEqual(clients.flatMap(c=>c.faults),[]);
 for(const [i,client] of clients.entries()){
  assert(client.messages.length>10,'no audio '+i);
  assert(client.messages.every(({meta})=>i===2?meta.kind==='programme':meta.kind==='duet-monitor'&&meta.to===[a,b][i].id));
 }
 const power=[0,0,0];
 for(const m of clients[2].messages){
  const x=decoder.decodeFrame(m.payload).channelData[0];
  [450,850,1300].forEach((hz,i)=>{
   let re=0,im=0;for(let k=0;k<x.length;k++){re+=x[k]*Math.cos(2*Math.PI*hz*k/48000);im+=x[k]*Math.sin(2*Math.PI*hz*k/48000);}
   power[i]+=re**2+im**2;
  });
 }
 assert(power[0]>1000&&power[1]>1000&&power[2]<Math.min(power[0],power[1])*.05,JSON.stringify(power));
 const backup=async who=>fetch(api+'performances/'+performance+'/backup',{method:'POST',headers:{Authorization:'Bearer '+who.token,'Content-Type':'application/octet-stream','X-Recording-Expected':'35','X-Recording-Final':'1'},body:Buffer.alloc(0)});
 assert.equal((await backup(c)).status,403);
 assert.equal((await backup(b)).status,200);assert.equal((await backup(a)).status,200);
 const summary=room.recording(live);
 assert.equal(summary.packets,35);assert.equal(summary.partner.packets,35);assert(summary.captureComplete);
 await request(a,'pause');await request(a,'seek',{position:1});
 assert(room.live.epoch>live.epoch);
 await request(b,'finish');
 assert(!room.live);
 assert.equal(JSON.parse(s.get('SELECT manifest FROM performances WHERE id=?',performance).manifest).partner.packets,35);
});
