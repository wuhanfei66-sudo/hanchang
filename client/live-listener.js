import {OpusDecoder} from 'opus-decoder';
import {PlayoutClock} from './playout-clock.js';

export class LiveListener {
 constructor(engine){
  this.engine=engine;
  this.streams=new Map();
  this.retired=new Set();
 }
 watch(ctx){
  const resume=()=>{
   if(!this.engine.closed&&!document.hidden&&['interrupted','suspended'].includes(ctx.state))
    ctx.resume().catch(()=>{});
  };
  const stateChange=()=>{if(ctx.state!=='running')this.clear();};
  const events=['visibilitychange','pointerdown','keydown'];
  ctx.addEventListener('statechange',stateChange);
  for(const name of events)document.addEventListener(name,resume);
  this.unwatch=()=>{
   ctx.removeEventListener('statechange',stateChange);
   for(const name of events)document.removeEventListener(name,resume);
  };
 }
 close(){this.unwatch?.();this.clear();}
 clearPartner(){for(const [id,item] of this.streams)if(item.partner)this.dispose(id);}
 clear(){
  for(const stream of this.streams.keys())this.dispose(stream);
  this.retired.clear();
 }
 cancel(item){
  for(const source of item.sources){
   try{source.stop();}catch{}
   source.disconnect();
  }
  item.sources.clear();
  if(!item.talk){this.engine.heardTimeline=[];this.engine.heard=null;}
 }
 dispose(stream){
  const item=this.streams.get(stream);
  if(!item)return;
  this.streams.delete(stream);
  this.cancel(item);
  item.decoder.ready.then(()=>item.decoder.free(),()=>{});
 }
 create(meta){
  const talk=meta.stream!==0;
  const item={talk,partner:meta.kind==='duet-monitor',decoder:new OpusDecoder({channels:2,sampleRate:48000}),
   clock:new PlayoutClock(talk),sources:new Set(),ordinal:0,
   performance:meta.performance,epoch:meta.epoch};
  this.streams.set(meta.stream,item);
  return item;
 }
 // This snapshot stays on the device. All delays are per last scheduled
 // frame. Never treat an output clock estimate as an acoustic measurement.
 snapshot(stream=0){
  const item=this.streams.get(stream);
  if(!item)return null;
  const {clock,last}=item;
  return {...last,targetMs:Math.round(clock.target),discarded:clock.drops,
   missing:clock.gaps,restarts:clock.restarts,pending:item.sources.size};
 }
 async push(meta,data){
  const engine=this.engine,{ctx}=engine;
  if(engine.closed||!ctx||ctx.state!=='running'||meta.user===engine.user.id)return;
  const {stream,at,epoch,performance:id}=meta;
  if(!Number.isSafeInteger(stream)||stream<0||!Number.isFinite(at)||!data.length||data.length>4000)return;
  if(meta.kind==='duet-monitor'){
   const live=engine.state?.live;
   if(!stream||!live?.duet?.partner||!live.playing||meta.to!==engine.user.id||
     live.id!==id||live.epoch!==epoch||engine.duetMode!=='live'||
     (live.user===engine.user.id?live.duet.partner:live.user)!==meta.user)return;
  }else if(stream===0&&meta.partner===engine.user.id)return;
  const received=ctx.currentTime*1000;
  const age=engine.clockSynced?engine.serverNow()-at:null;
  let item=this.streams.get(stream);
  if(age!==null&&age>500){
   item?.clock.drop();
   return;
  }
  if(stream===0){
   if(!id||!Number.isFinite(meta.pos)||!Number.isSafeInteger(epoch)||this.retired.has(id))return;
   const live=engine.state?.live;
   if(live&&(id!==live.id||epoch<live.epoch))return;
   if(item?.performance===id&&epoch<item.epoch)return;
   if(item&&(item.performance!==id||item.epoch!==epoch)){
    if(item.performance!==id){
     this.retired.add(item.performance);
     if(this.retired.size>8)this.retired.delete(this.retired.values().next().value);
    }
    this.dispose(stream);
    item=null;
   }
  }else if(item&&received-item.seen>500){
   this.dispose(stream);
   item=null;
  }
  if(!item){
   for(const [key,entry] of this.streams)if(entry.talk&&received-entry.seen>5000)this.dispose(key);
   item=this.create(meta);
  }
  item.seen=received;
  // No unbounded promise chain. A replaced socket/epoch invalidates all
  // in-flight work, including the very first WASM initialisation.
  const ordinal=++item.ordinal;
  try{
   await item.decoder.ready;
   if(this.streams.get(stream)!==item||engine.closed||ctx.state!=='running')return;
   if(item.ordinal-ordinal>=10){item.clock.drop();return;}
   const previous=item.clock.seq;
   const seq=stream===0?meta.seq:meta.talkSeq;
   if(Number.isSafeInteger(seq)&&seq<=previous){item.clock.drop();return;}
   const decoded=item.decoder.decodeFrame(data);
   if(decoded.samplesDecoded!==960||decoded.errors.length){item.clock.drop();return;}
   const now=ctx.currentTime*1000;
   const plan=item.clock.plan(meta,now,now-received);
   if(!plan)return;
   if(plan.reset&&item.sources.size)this.cancel(item);
   this.schedule(item,meta,decoded.channelData,plan);
   item.last={mixWaitMs:Number.isFinite(meta.originAt)?at-meta.originAt:null,
    dispatchToReceiptMs:age,decodeWaitMs:Math.round(now-received),
    scheduledAheadMs:Math.round(plan.start-now),excessTransitMs:Math.round(plan.queueAge)};
  }catch(error){
   if(this.streams.get(stream)===item)this.dispose(stream);
   throw error;
  }
 }
 schedule(item,meta,channels,plan){
  const engine=this.engine,{ctx}=engine;
  const start=plan.start/1000,duration=plan.duration/1000;
  const play=(buffer,at,rate)=>{
   const source=ctx.createBufferSource();
   source.buffer=buffer;
   source.playbackRate.value=rate;
   source.connect(item.partner?engine.partnerGain:item.talk?engine.talkGain:engine.programmeGain);
   item.sources.add(source);
   source.onended=()=>{item.sources.delete(source);source.disconnect();};
   source.start(at);
  };
  // One or two missing packets: keep their slots silent. Smooth the cut
  // at both ends without repeating a syllable or inventing lyric progress.
  if(plan.loss&&item.tail){
   const edge=ctx.createBuffer(channels.length,96,48000);
   item.tail.forEach((sample,c)=>{
    const out=edge.getChannelData(c);
    for(let i=0;i<96;i++)out[i]=sample*(1-i/96);
   });
   const when=start-plan.missing*.02;
   if(when>=ctx.currentTime)play(edge,when,1);
  }
  const buffer=ctx.createBuffer(channels.length,960,48000);
  item.tail=channels.map((samples,c)=>{
   if(plan.loss||plan.reset)for(let i=0;i<96;i++)samples[i]*=i/96;
   buffer.copyToChannel(samples,c);
   return samples[959];
  });
  play(buffer,start,plan.rate);
  if(item.talk)return;
  engine.heard={performance:meta.performance,epoch:meta.epoch,position:meta.pos,
   contextTime:start,duration,rate:plan.rate};
  const timeline=engine.heardTimeline;
  timeline.push(engine.heard);
  while(timeline.length>160||timeline[0].contextTime+timeline[0].duration<ctx.currentTime-2.2)timeline.shift();
 }
}
