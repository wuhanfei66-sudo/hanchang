import {LinkedLimiter} from '../server/limiter.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AudioEngine} from '../client/audio.js';
import {AudioRoom,unpack} from '../server/audio.mjs';

function engine(){
 const started=[],gain=[];const e=Object.create(AudioEngine.prototype);
 Object.assign(e,{user:{id:'singer'},state:{party:{id:'room',status:'active'},live:{id:'performance',song:'song',user:'singer',epoch:1,position:20,at:1000,playing:true},songs:[{id:'song',guide_ready:1}]},lastPerf:'performance',closed:false,monitor:{guide:0,ear:0},guideBuffers:new Map([['song',{duration:120}]]),anchor:{performance:'performance',start:10,position:20},notify:message=>assert.fail(message),onChange(){},guideGain:{gain:{setTargetAtTime(...args){gain.push(args);}}},ctx:{currentTime:12,createBufferSource(){const source={connect(destination){this.destination=destination;},start(...args){this.args=args;started.push(this);},stop(){this.stopped=true;}};return source;}}});
 return {e,started,gain};
}

test('独唱默认 20% 只应用一次，暂停和跳转保留静音，新一首重置，无原唱或共享桌面不加载',async t=>{
 const session=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
 Object.defineProperty(globalThis,'sessionStorage',{value:{getItem(){return null;}},configurable:true});
 t.after(()=>{if(session)Object.defineProperty(globalThis,'sessionStorage',session);else delete globalThis.sessionStorage;});
 const {e,gain}=engine();
 let loads=0;
 Object.assign(e,{lastPerf:'',userMuted:true,updateTracks(){},lease(){},flushBatch(){},serverNow:()=>1000,
  backingBuffers:new Map([['song:0',{duration:120}]]),
  async prepareGuide(){loads++;this.guideBuffers.set('song',{duration:120});}
 });
 const base={...e.state,members:[],tuning:{guide:.55}};
 const update=(id,epoch,playing,extra={})=>e.syncState({...base,live:{...base.live,id,epoch,playing,...extra}});
 await update('a',1,false);
 assert.equal(e.monitor.guide,.2);assert.equal(gain.at(-1)[0],.2);assert.equal(loads,1);
 await e.setMonitor('guide',.45);
 await update('a',2,true);assert.equal(e.monitor.guide,.45);assert(e.guide);
 await e.setMonitor('guide',0);
 await update('a',3,false);await update('a',4,true);await update('a',5,true,{position:11});
 assert.equal(e.monitor.guide,0);assert(!e.guide);assert.equal(loads,2);
 await update('b',1,true);assert.equal(e.monitor.guide,.2);assert.equal(loads,3);
 await update('c',1,true,{desktop:true});assert.equal(e.monitor.guide,0);assert.equal(loads,3);
 base.songs[0].guide_ready=0;
 await update('d',1,false);assert.equal(e.monitor.guide,0);assert.equal(loads,3);
 assert.equal(e.state.tuning.guide,.55);
});

test('原唱先于伴奏加载完成时要等本首定位，不能提前播放',async()=>{
 const {e,started}=engine();
 e.anchor=null;
 await e.setMonitor('guide',.2);
 assert.equal(started.length,0);
 e.anchor={performance:'performance',epoch:1,start:13,position:40};
 e.syncGuide();assert.equal(started.length,1);assert.deepEqual(started[0].args,[13,40]);
});

test('个人原唱只连接歌手本机，开关不修改公共音量，暂停与跳转跟随伴奏锚点',async()=>{
 const {e,started}=engine();e.state.tuning={guide:0};await e.setMonitor('guide',.65);
 assert.equal(e.state.tuning.guide,0);assert.equal(started.length,1);assert.equal(started[0].destination,e.guideGain);assert(Math.abs(started[0].args[0]-12.025)<1e-9);assert(Math.abs(started[0].args[1]-22.025)<1e-9);
 e.state.tuning.guide=.65;await e.setMonitor('guide',0);assert.equal(e.state.tuning.guide,.65);assert(started[0].stopped);
 await e.setMonitor('guide',.65);const current=started.at(-1);e.state.live.epoch=2;e.anchor={performance:'performance',start:13,position:40};e.syncGuide();assert(current.stopped);assert.deepEqual(started.at(-1).args,[13,40]);
 const latest=started.at(-1);e.state.live.playing=false;e.syncGuide();assert(latest.stopped);assert.equal(e.guide,null);
});

test('观众不能加载歌手个人原唱，异步下载完成后不在下一首串场播放',async()=>{
 const {e,started}=engine();e.state.live.user='other';await assert.rejects(e.setMonitor('guide',.65),/当前演唱者/);assert.equal(started.length,0);
 e.state.live.user='singer';let resolve;e.prepareGuide=()=>new Promise(r=>{resolve=r;});const pending=e.setMonitor('guide',.65);e.state.live={...e.state.live,id:'next-performance'};e.lastPerf='next-performance';e.monitor.guide=0;resolve({duration:120});await pending;assert.equal(started.length,0);assert.equal(e.monitor.guide,0);
});

test('原唱公共音轨只在打开后加入节目，关闭后归零，不写入原始演唱分轨',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'han-guide-mix-'));const backing=path.join(dir,'backing.s16'),guide=path.join(dir,'guide.s16');fs.writeFileSync(backing,Buffer.alloc(3840));const pcm=Buffer.alloc(3840);for(let i=0;i<1920;i++)pcm.writeInt16LE(10000,i*2);fs.writeFileSync(guide,pcm);
 const output=[];let level=0;const r={limiter:new LinkedLimiter(),history:[{id:'performance',user:'singer',epoch:1,playing:true,position:0,at:1000}],song:{duration:1},fd:fs.openSync(backing,'r'),guideFd:fs.openSync(guide,'r'),party:'party',store:{setting:()=>({vocal:0,backing:0,reverb:0,guide:level})},fx:{hp:0,last:0,low:0,env:0},reverb:new Float32Array(24000),reverbPos:0,blocks:new Map(),backingBlocks:new Map(),encoder:{write(stream,bytes){output.push(Buffer.from(bytes));}},seq:0};
 try{AudioRoom.prototype.mix.call(r,1000);assert(output.at(-1).every(x=>x===0));level=.65;AudioRoom.prototype.mix.call(r,1000);assert(output.at(-1).readFloatLE(7672)>.1);level=0;for(let i=0;i<3;i++)AudioRoom.prototype.mix.call(r,1000);assert(output.at(-1).every(x=>x===0));assert(!fs.existsSync(path.join(dir,'recordings')));}finally{fs.closeSync(r.fd);fs.closeSync(r.guideFd);}
});

test('开启个人原唱时上传与备份的采集人声仍是原始麦克风PCM',()=>{
 const prior=globalThis.sessionStorage;globalThis.sessionStorage={setItem(){}};try{const {e}=engine();e.measurement={milliseconds:120};e.monitor.guide=.65;e.state.live.position=0;e.micOn=true;e.talking=false;e.seq=0;e.batch=[];e.anchor={performance:'performance',epoch:1,start:12,position:0};e.serverNow=()=>2000;let uploaded;e.ws={readyState:1,bufferedAmount:0,send(b){uploaded=b;}};const raw=new Float32Array(960).fill(321/32768);e.captureBlock({pcm:raw.buffer,audioTime:12,rate:48000});const parsed=unpack(Buffer.from(uploaded));assert.equal(parsed.meta.kind,'vocal');assert.equal(parsed.meta.seq,0);assert.deepEqual(parsed.payload,Buffer.from(raw.buffer));assert.equal(e.batch.length,1);assert.deepEqual(Buffer.from(e.batch[0]),Buffer.from(uploaded));}finally{globalThis.sessionStorage=prior;}
});
