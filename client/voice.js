import {pcmPayload} from './audio-timing.js';

// A lease describes exactly one source. Replacing the source invalidates both
// its pending permissions and queued callbacks, even on the same WebSocket.
export class VoiceSession {
 constructor(engine,packet){
  this.engine=engine;
  this.packet=packet;
  this.serial=0;
  this.current=null;
  this.hide=()=>this.leave();
  this.visibility=()=>{if(document.hidden)this.leave();};
  globalThis.document?.addEventListener('visibilitychange',this.visibility);
  globalThis.window?.addEventListener('pagehide',this.hide);
 }

 state(){
  const slot=this.current,clip=slot?.clip;
  return {
   seated:!!slot?.seated,
   muted:slot?.mode==='muted',
   pending:!!slot&&!slot.accepted&&slot.mode!=='ptt',
   clip:clip?{
    id:clip.id,name:clip.name,position:clip.audio?.currentTime||0,
    duration:Number.isFinite(clip.audio?.duration)?clip.audio.duration:0,
   }:null,
  };
 }

 isMic(){
  return this.current?.mode==='chat'||this.current?.mode==='ptt';
 }

 allowed(mode){
  const e=this.engine,state=e.state;
  const member=state?.members.find(m=>m.id===e.user.id);
  return !e.closed&&!e.backgrounded&&!globalThis.document?.hidden&&e.ws?.readyState===1
   &&!e.testingMic&&!e.preparingMicTest&&!e.calibrating&&state?.party.status==='active'&&member&&!member.muted
   &&(!e.singer()||mode==='ptt'&&!state.live.playing);
 }

 async begin(mode,clip=null){
  const e=this.engine,previous=this.current;
  if(!this.allowed(mode))throw new Error('请连接歌房，结束演唱或试麦后再打开麦克风');
  const slot={
   id:++this.serial,mode,clip,accepted:false,seated:!!previous?.seated,
   keepSeat:previous?.clip?previous.keepSeat:!!previous?.seated,
   started:false,seq:0,loudUntil:-Infinity,
  };
  this.current=slot;
  if(previous)this.release(previous);
  e.wantTalk=mode==='ptt';
  e.onChange();
  try{
   if(clip){
    await e.init();
    if(this.current===slot)this.prepareClip(slot);
   }else if(mode!=='muted'){
    await e.ensureMic(true,true);
   }
   if(this.current!==slot)return;
   if(!this.allowed(mode)){this.leave();return;}
   slot.started=true;
   slot.lastAck=performance.now();
   this.request(slot);
  }catch(error){
   if(this.current!==slot)return;
   this.leave();
   throw error;
  }
 }

 join(){
  if(!this.current)return this.begin('chat');
 }
 mute(muted){
  const slot=this.current;
  if(!slot?.seated||slot.mode==='ptt'||!!muted===(slot.mode==='muted'))return;
  if(slot.clip)return this.stopClip();
  return this.begin(muted?'muted':'chat');
 }
 startTalk(){
  if(!this.current&&this.allowed('ptt'))return this.begin('ptt');
 }
 stopTalk(){if(this.current?.mode==='ptt')this.leave();}

 play(blob,{id,name}={}){
  if(!blob?.size)throw new Error('录音为空，无法播放');
  if(this.current?.mode==='ptt')throw new Error('请先松开按住说话');
  return this.begin('clip',{blob,id,name});
 }
 prepareClip(slot){
  const {clip}=slot,{ctx,talkGain}=this.engine;
  // Stream a local Blob through the browser decoder instead of allocating a
  // full-length PCM buffer. Explicit mono downmix keeps both stereo channels.
  const audio=clip.audio=new Audio();
  audio.preload='metadata';
  audio.src=clip.url=URL.createObjectURL(clip.blob);
  const source=clip.source=ctx.createMediaElementSource(audio);
  const capture=clip.capture=new AudioWorkletNode(ctx,'han-capture',{
   numberOfOutputs:1,outputChannelCount:[1],channelCount:1,
   channelCountMode:'explicit',channelInterpretation:'speakers',processorOptions:{channels:1},
  });
  source.connect(talkGain);
  source.connect(capture);
  capture.connect(ctx.destination); // han-capture writes silence to its output.
  capture.port.onmessage=({data})=>{
   if(this.current===slot)this.frame(data,true);
  };
  audio.onended=()=>{if(this.current===slot)this.stopClip();};
  audio.onerror=capture.onprocessorerror=()=>this.clipError(slot);
 }
 clipError(slot){
  if(this.current!==slot)return;
  this.stopClip();
  this.engine.notify('录音播放失败，请检查音频格式或浏览器播放权限');
 }
 stopClip(){
  const slot=this.current;
  if(!slot?.clip)return;
  // Returning to a seat always requires a separate explicit unmute.
  if(slot.keepSeat&&this.allowed('muted')){
   this.begin('muted').catch(error=>this.engine.notify(error.message));
  }else this.leave();
 }

 request(slot){
  slot.lastSent=performance.now();
  this.engine.send({type:'talk',enabled:true,leaseId:slot.id,continuous:slot.mode!=='ptt',
   muted:slot.mode==='muted',clip:!!slot.clip});
 }
 renew(){
  const slot=this.current;
  if(!slot)return;
  if(!this.allowed(slot.mode)){this.leave();return;}
  if(!slot.started)return;
  const now=performance.now(),ptt=slot.mode==='ptt';
  if(now-slot.lastAck>(ptt?3000:12000)){
   this.leave();
   this.engine.notify('语音连接超时，请重新打开麦克风');
  }else if(now-slot.lastSent>=(ptt?900:3900))this.request(slot);
 }
 ack(enabled,message={}){
  const slot=this.current;
  if(!slot?.started||message.leaseId!==slot.id)return;
  const muted=slot.mode==='muted';
  if(!this.allowed(slot.mode)||!message.seated||enabled!==!muted
     ||!!message.muted!==muted||!!message.clip!==!!slot.clip){
   this.leave();
   if(message.error)this.engine.notify(message.error);
   return;
  }
  slot.lastAck=performance.now();
  if(slot.accepted)return;
  slot.accepted=true;
  slot.seated=slot.mode!=='ptt';
  const e=this.engine;
  e.micOn=slot.mode==='chat';
  e.talking=e.micOn||slot.mode==='ptt';
  if(e.talking)slot.micStart=e.ctx.currentTime;
  e.updateTracks();
  if(slot.clip)slot.clip.audio.play().catch(()=>this.clipError(slot));
  e.onChange();
 }
 syncSeats(voice){
  if(!this.current?.accepted||!Array.isArray(voice?.seats))return;
  const seat=voice.seats.find(s=>s.user===this.engine.user.id);
  if(!seat)this.leave();
 }

 frame({pcm,audioTime,rate},fromClip=false){
  const slot=this.current,e=this.engine;
  if(!slot?.accepted||slot.mode==='muted'||!!slot.clip!==fromClip||!this.allowed(slot.mode)
   ||e.ws.bufferedAmount>=64000||(!fromClip&&audioTime<slot.micStart))return;
  const now=performance.now();
  if(!fromClip){
   const samples=new Float32Array(pcm);
   let power=0;
   for(let i=0;i<samples.length;i++)power+=samples[i]*samples[i];
   if(power>samples.length*.0015**2)slot.loudUntil=now+350;
   if(now>slot.loudUntil)return;
  }
  const payload=pcmPayload(pcm,true);
  const at=e.serverNow()+(audioTime-e.ctx.currentTime)*1000;
  e.ws.send(this.packet({kind:'talk',seq:slot.seq++,at,rate,leaseId:slot.id,
   format:payload.format,channels:1},payload.pcm));
 }

 release(slot){
  const {clip}=slot,e=this.engine;
  if(clip?.audio){
   clip.audio.onended=clip.audio.onerror=null;
   clip.audio.pause();
   clip.audio.removeAttribute('src');
   clip.audio.load();
   if(clip.capture){
    clip.capture.port.onmessage=null;
    clip.capture.port.postMessage('stop');
    clip.capture.onprocessorerror=null;
    clip.capture.disconnect();
   }
   clip.source?.disconnect();
   if(clip.url)URL.revokeObjectURL(clip.url);
  }
  e.wantTalk=e.talking=e.micOn=false;
  e.updateTracks();
  if(slot.mode==='chat'||slot.mode==='ptt')e.mic?.releaseVoice();
 }
 leave(){
  const slot=this.current;
  // Invalidate a recording download even when it hasn't acquired a seat yet.
  const leaseId=++this.serial;
  if(!slot)return;
  this.current=null;
  this.release(slot);
  this.engine.send({type:'talk',enabled:false,leaseId});
  this.engine.onChange();
 }
 close(){
  globalThis.document?.removeEventListener('visibilitychange',this.visibility);
  globalThis.window?.removeEventListener('pagehide',this.hide);
  this.leave();
 }
}
