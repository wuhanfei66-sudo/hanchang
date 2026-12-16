import test from 'node:test';
import assert from 'node:assert/strict';
import {MixClock,canSendLive} from '../server/mix-clock.mjs';
import {AudioRoom} from '../server/audio.mjs';
import {AudioEngine,packet} from '../client/audio.js';
import {PlayoutClock} from '../client/playout-clock.js';

const stage={id:'song',at:10000,epoch:2,playing:true,position:0};
test('慢连接单独限流，恢复留出余量，其他听众继续收听',()=>{
 const gaps=[];
 const slow={ws:{bufferedAmount:15000,send:raw=>gaps.push(JSON.parse(raw).type)}};
 const fast={ws:{bufferedAmount:0}};
 for(let time=0;time<2000;time+=20){
  assert.equal(canSendLive(slow,time),false);
  assert.equal(canSendLive(fast,time),true);
 }
 assert.deepEqual(gaps,['audioGap','audioGap']);
 slow.ws.bufferedAmount=5000;assert.equal(canSendLive(slow,2000),false);
 slow.ws.bufferedAmount=2000;assert.equal(canSendLive(slow,2010),true);
});
test('暂停排完尾音，跳转立即更换旧时钟，新段不受旧包干扰',()=>{
 const clock=new MixClock(),sent=[];
 clock.begin(stage,0);
 clock.end(2,stage.at+100);
 clock.drain(10300,at=>sent.push(at));
 clock.drain(10360,at=>sent.push(at));
 assert.deepEqual(sent,[10000,10020,10040,10060,10080]);
 clock.begin({...stage,epoch:3,at:11000},1000);
 clock.end(3,11200);
 clock.begin({...stage,epoch:4,at:11900,position:30},0);
 clock.observe({epoch:3,seq:0,pos:0,kind:'vocal'},13000);
 clock.drain(12160,at=>sent.push(at));
 assert.equal(sent.length,6);assert.equal(sent.at(-1),11900);
});
test('补传先于直播也能混音，补传和重复直播都不会重复计时',()=>{
 const samples=[],seen=new Set();
 const room=Object.assign(Object.create(AudioRoom.prototype),{
  party:'party',song:{duration:60},playback:stage,history:[stage],blocks:new Map(),liveSeen:new Set(),
  store:{get:()=>({id:stage.id,user:'singer'}),membership:()=>({muted:false})},
  tape:()=>({write:meta=>{const fresh=!seen.has(meta.seq);seen.add(meta.seq);return fresh;}}),
  mixClock:{observe:m=>samples.push(m.seq)}
 });
 const meta={kind:'vocal',performance:stage.id,playing:true,rate:48000,at:Date.now(),seq:5,pos:1,epoch:2};
 const raw=Buffer.alloc(1920);
 room.receive('singer',meta,raw,{backup:true});
 assert.equal(room.blocks.size,0);
 room.receive('singer',meta,raw);room.receive('singer',meta,raw);
 assert.deepEqual(samples,[5]);assert.equal(room.blocks.size,1);assert.equal(seen.size,1);
});
test('换连接期间的异步解码不会串音，听众时间线按实际播放速度推进',async()=>{
 const engine=new AudioEngine({user:{id:'viewer'},onChange(){}});
 const sources=[];
 engine.ctx={state:'running',currentTime:1,close(){},
  createBuffer:()=>({copyToChannel(){}}),
  createBufferSource:()=>({playbackRate:{},connect(){},disconnect(){},stop(){this.stopped=true;},start(){sources.push(this);}})};
 const message=(seq,epoch=2)=>packet({stream:0,performance:'song',user:'singer',seq,
  epoch,at:Date.now(),pos:seq*.02},new Uint8Array([0xf8,0xff,0xfe]));
 try{
  const first=engine.receive(message(0));
  engine.attach({});await first;
  assert.equal(sources.length,0);
  await engine.receive(message(1));
  assert.equal(sources.length,1);
  await engine.receive(message(2,3));
  assert(sources[0].stopped);assert.equal(sources.length,2);
  await engine.receive(message(3,2));
  assert.equal(sources.length,2);
  const f=engine.heardTimeline[0];f.rate=1.01;
  engine.ctx.currentTime=f.contextTime+.01;
  assert(Math.abs(engine.heardPosition().position-f.position-.0101)<1e-9);
  engine.resetListening();assert.equal(engine.heardPosition(),null);
 }finally{engine.close();}
});
test('长时间断流后只处理新包，持续换网后允许重新估计',()=>{
 const p=new PlayoutClock(false);
 p.plan({seq:0,at:0},0);
 for(let i=1;i<=95;i++)assert.equal(p.plan({seq:i,at:i*20},2100),null);
 const fresh=p.plan({seq:105,at:2100},2100);
 assert(fresh&&fresh.start<=2190);
 const switched=new PlayoutClock(false);
 switched.plan({seq:0,at:0},0);
 for(let i=1;i<=14;i++)switched.plan({seq:i,at:i*20},i*20+240);
 assert.equal(switched.seq,14);
});
function run({frames=300, lag=()=>155, offset=0, desktop=false, blocked=()=>false}={}){
 const clock=new MixClock();
 clock.begin({...stage,desktop},offset);
 const framesOut=[], arrivals=[];
 for(let part of desktop?['backing','vocal']:['vocal']){
  // For a high device latency, pre-roll packets still arrive before the
  // song, with correspondingly negative compensated sample coordinates.
  const preroll=desktop?0:25+Math.floor(lag(0,part)/20);
  for(let i=-preroll;i<frames;i++){
   const due=stage.at+i*20+lag(i,part);
   arrivals.push({due,meta:{kind:part,epoch:2,pos:i*.02,seq:i+preroll}});
  }
 }
 arrivals.sort((a,b)=>a.due-b.due);
 const end=stage.at+frames*20;
 for(let now=stage.at-700;now<end+3800;now+=10){
  if(blocked(now-stage.at))continue;
  if(now===end)clock.end(2,end);
  while(arrivals.length&&arrivals[0].due<=now)clock.observe(arrivals.shift().meta,now);
  clock.drain(now,(at,skip)=>framesOut.push({at,delay:now-at,skip}));
 }
 return framesOut;
}
test('20 ms 固定样本坐标，采集、上行和调音提前量只计一次',()=>{
 for(const [lag,offset] of [[55,0],[160,0],[160,500],[670,0],[2070,1000],[160,-500]]){
  const out=run({offset,lag:()=>lag});
  assert.equal(out.length,300);
  for(const [i,f] of out.entries()){
   assert.equal(f.at,stage.at+i*20);
   assert(f.delay>=lag+Math.max(0,offset)+15);
   assert(f.delay<=lag+Math.max(0,offset)+100);
  }
 }
});
test('电脑伴奏双路分别估算，按较慢一路混音',()=>{
 const out=run({desktop:true,lag:(i,part)=>part==='backing'?170:80});
 assert.equal(out.length,300);
 assert(out.every(f=>f.delay>=190&&f.delay<=320));
});
test('短期抖动及持续变慢后恢复，混音样本无重叠或跳过',()=>{
 const out=run({frames:1300,lag:i=>(i>100&&i<350?225:130)+(i%11)*2});
 assert.equal(out.length,1300);
 assert(out[220].delay>=260);
 assert(out.at(-1).delay<=220);
 assert(out.every((f,i)=>f.at===stage.at+i*20));
});
test('一秒阻塞后跳至当前帧并声明缺帧，避免突发补播旧节目',()=>{
 const out=run({blocked:t=>t>=1200&&t<2200});
 const i=out.findIndex(f=>f.skip>0);
 assert(i>0&&out[i].skip>30);
 assert.equal(out[i].at-out[i-1].at,20*(1+out[i].skip));
 assert(out[i].delay<300);
});
test('节目按序排程，短丢包保留时隙，乱序包不回放',()=>{
 const p=new PlayoutClock(false);
 const frame=i=>p.plan({seq:i,at:i*20},i*20,0);
 const zero=frame(0),one=frame(1),four=frame(4);
 assert(zero.start>=45&&zero.start<=90);
 assert.equal(one.start-zero.start,20);
 assert.equal(four.start-one.start,60);
 assert.equal(frame(4),null);
 assert.equal(frame(3),null);
});
test('短时抖动和 700 ms 积压后回归直播，连续讲话兼容旧版不变序号',()=>{
 for(const talk of [true,false]){
  const clock=new PlayoutClock(talk);
  let played=0,dropped=0,last;
  for(let i=0;i<400;i++){
   const t=i*20,now=Math.max(t+(i%7)*2,i>=80?2300:0);
   const result=clock.plan({seq:talk?0:i,at:t},now,0);
   if(!result){dropped++;continue;}
   assert(result.start>=now+5&&result.start<=now+260);
   played++;last=result.start-now;
  }
  assert(played>350&&dropped>20);
  assert(last<=125);
 }
});
