import {performer,guideSpans} from '../shared/duet.mjs';
import {latencyEstimate,capturePosition,pcmPayload,playoutTime,effectiveDelay,vocalPosition} from './audio-timing.js';
import {LiveListener} from './live-listener.js';
import {Capacitor,registerPlugin} from '@capacitor/core';
import {calibrationTone,calibrationDelays,estimateDeviceDelay} from './calibration.js';
import {routeKey,readMeasurement,requireMeasurement} from './device-check.js';
import {Microphone,mobileAudio} from './microphone.js';
import {VoiceSession} from './voice.js';
const SOLO_GUIDE_LEVEL=.2;
const nativeRoomAudio=Capacitor.getPlatform()==='android'?registerPlugin('RoomAudio'):null;

export function packet(meta,pcm){const h=new TextEncoder().encode(JSON.stringify(meta)),b=new Uint8Array(4+h.length+pcm.byteLength);new DataView(b.buffer).setUint32(0,h.length,true);b.set(h,4);b.set(new Uint8Array(pcm),4+h.length);return b.buffer;}
function parse(b){const d=new DataView(b),n=d.getUint32(0,true);if(n>2048||n+4>=b.byteLength)throw new Error('声音数据无效');return {meta:JSON.parse(new TextDecoder().decode(new Uint8Array(b,4,n))),data:new Uint8Array(b,4+n)};}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
import {RecordingBackups} from './recording-backup.js';

export class AudioEngine{
 constructor({base,token,user,notify,onChange,backups}){Object.assign(this,{base,token,user,notify,onChange});this.offset=0;this.state=null;this.ws=null;this.listener=new LiveListener(this);this.voice=new VoiceSession(this,packet);this.backingBuffers=new Map();this.guideBuffers=new Map();this.backups=backups||new RecordingBackups({base,token,user,notify});this.batch=[];this.seq=0;this.talkOn=false;this.micOn=false;this.userMuted=false;this.lastRole='';this.lastPerf='';this.talking=false;this.heard=null;this.heardTimeline=[];this.closed=false;this.monitor={backing:mobileAudio?1:.8,talk:.7,ear:0,guide:0,programme:mobileAudio?1:.85};if(mobileAudio)this.watchMobile();this.leaseTimer=setInterval(()=>this.lease(),1000);}
 serverNow(){return Date.now()+this.offset;}
 async init(){if(this.ctx){await this.captureReady;if(!this.backgrounded)await this.ctx.resume();return;}this.ctx=new AudioContext({sampleRate:48000,latencyHint:'interactive'});if(this.ctx.sampleRate!==48000)throw new Error('当前设备不支持48kHz采集，请更换浏览器或客户端');this.master=this.ctx.createGain();this.master.gain.value=this.monitor.programme;this.masterLimiter=this.ctx.createDynamicsCompressor();Object.assign(this.masterLimiter.threshold,{value:-2});this.masterLimiter.knee.value=3;this.masterLimiter.ratio.value=12;this.masterLimiter.attack.value=.003;this.masterLimiter.release.value=.12;this.master.connect(this.masterLimiter);this.masterLimiter.connect(this.ctx.destination);this.programmeGain=this.ctx.createGain();this.programmeGain.connect(this.master);this.partnerGain=this.ctx.createGain();this.partnerGain.gain.value=.85;this.partnerGain.connect(this.master);this.talkGain=this.ctx.createGain();this.talkGain.gain.value=this.monitor.talk;this.talkGain.connect(this.master);this.backingGain=this.ctx.createGain();this.backingGain.gain.value=this.monitor.backing;this.backingGain.connect(this.master);this.guideGain=this.ctx.createGain();this.guideGain.gain.value=0;this.guideGain.connect(this.master);this.earGain=this.ctx.createGain();this.earGain.gain.value=0;this.earGain.connect(this.master);this.listener.watch(this.ctx);this.captureReady=this.ctx.audioWorklet.addModule(new URL('./capture-worklet.js',import.meta.url));await this.captureReady;if(this.backgrounded)await this.ctx.suspend();else await this.ctx.resume();}
 resetListening(){this.listener.clear();}
 listeningStats(stream=0){return this.listener.snapshot(stream);}
 attach(ws){this.leaveVoice();this.resetListening();this.clockSynced=false;this.ws=ws;ws.binaryType='arraybuffer';}
 send(obj){if(this.ws?.readyState===1)this.ws.send(JSON.stringify(obj));}
 microphone(){return this.mic??=new Microphone(this);}
 async ensureMic(hold=false,voice=this.voice?.isMic()){
  try{await this.microphone().ensure(hold,voice);}
  catch(error){
   if(['NotAllowedError','PermissionDeniedError'].includes(error.name))throw new Error('麦克风未获允许。可先听歌，或在系统设置中允许后重试。');
   if(error.name==='NotFoundError')throw new Error('找不到麦克风，请连接设备后重试。');
   throw error;
  }
 }
 inputLost(message){
  this.micOn=false;
  this.leaveVoice();
  this.updateTracks();
  this.onChange();
  this.notify(message);
 }
 updateTracks(){
  const enabled=!this.closed&&!this.backgrounded&&!!(this.micOn||this.talking||this.calibrating||this.testingMic);
  this.mic?.setEnabled(enabled);
  if(nativeRoomAudio&&this.nativeEnabled!==enabled){
   this.nativeEnabled=enabled;
   nativeRoomAudio.keepAlive({enabled}).catch(()=>{if(this.nativeEnabled===enabled)this.nativeEnabled=undefined;});
  }
 }
 watchMobile(){
  const change=()=>this.setBackground(document.hidden||!!this.nativeHidden);
  const nativeHide=()=>{this.nativeHidden=true;change();};
  const nativeShow=()=>{this.nativeHidden=false;change();this.mic?.refreshRoute().catch(()=>{});};
  window.addEventListener('han-hidden',nativeHide);
  window.addEventListener('han-visible',nativeShow);
  const hide=()=>this.setBackground(true);
  document.addEventListener('visibilitychange',change);
  window.addEventListener('pagehide',hide);
  window.addEventListener('pageshow',change);
  this.unwatchMobile=()=>{
   window.removeEventListener('han-hidden',nativeHide);
   window.removeEventListener('han-visible',nativeShow);
   document.removeEventListener('visibilitychange',change);
   window.removeEventListener('pagehide',hide);
   window.removeEventListener('pageshow',change);
  };
  this.backgrounded=document.hidden;
 }
 setBackground(hidden){
  if(this.closed||hidden===this.backgrounded)return;
  this.backgrounded=hidden;
  this.cancelledInput=(this.cancelledInput||0)+1;
  if(hidden){
   // Keep the room timeline running. Do not transmit or replay the hidden interval.
   this.interruptCalibration?.();
   this.stopMicTest();
   this.leaveVoice();
   // Stage capture does not have a voice-chat lease. Sync the actual
   // native service and the cached flag even when leaveVoice is a no-op.
   this.updateTracks();
   this.stopBacking();
   this.anchor=null;
   this.backingKey=null;
   this.resetListening();
   this.flushBatch();
   this.ctx?.suspend().catch(()=>{});
   // Release even on a fast hide/show. The OS may already have closed
   // the input while the WebView was paused; never reuse a stale session.
   const mic=this.mic;
   if(mic)mic.operation(()=>mic.disconnect()).catch(()=>{});
   this.onMobilePause?.();
  }else{
   this.ctx?.resume().catch(()=>this.notify('请点「收听」恢复声音'));
   this.resumeInput=true;
   const latest=this.pendingState||this.state;
   if(latest)this.sync(latest).catch(error=>this.notify(error.message));
  }
 }
 refreshDeviceDelay(force=false,hardware=this.mic?.hardware){
  if(!this.ctx||!this.mic?.id)return;
  const now=performance.now();
  if(!force&&now-(this.delayCheckedAt??-1000)<350)return;
  this.delayCheckedAt=now;
  const estimate=latencyEstimate(this.ctx,this.mic.stream?.getAudioTracks()[0]);
  const key=routeKey(this.mic);
  const changed=key!==this.deviceDelayKey;
  if(changed||force){
   this.deviceDelayKey=key;
   this.measurement=readMeasurement(localStorage.getItem(key));
   this.delayOverride=this.measurement?.milliseconds??null;
   if(changed&&this.stageTiming&&this.stageTiming.key!==key){
    this.stageTiming=null;
    if(this.singer()&&this.state?.live?.playing){
     this.micOn=false;this.updateTracks();
     this.notify('音频设备已切换，请暂停伴奏并重新校准后再开麦');
    }
   }
  }
  this.delayInfo=estimate;
  this.delaySource=this.delayOverride===null?'estimated':'saved';
  const next=this.delayOverride??effectiveDelay(this.ctx,estimate,{hardware});
  this.deviceDelayMs=changed||force||!Number.isFinite(this.deviceDelayMs)?next:this.deviceDelayMs+Math.max(-12,Math.min(12,next-this.deviceDelayMs));
 }
 async prepareSinger(){
  if(this.calibrating||this.testingMic)throw new Error('请先结束试麦或校准');
  if(this.voice.current)throw new Error('请先停止语音发言，再准备演唱');
  await this.ensureMic(false,false);
  await this.microphone().refreshRoute();
  await requireMeasurement(this);
  if(this.closed||this.backgrounded||!this.measurement)throw new Error('请重新校准');
  return this.measurement;
 }
 role(){return this.state?.members.find(m=>m.id===this.user.id)?.role||'audience';}
 singer(){return performer(this.state?.live,this.user.id);}
 sync(state){
  if(this.voice?.current){
   const member=state.members.find(m=>m.id===this.user.id);
   if(state.party.id!==this.state.party.id||state.party.status!=='active'||!member||member.muted
     ||member.role!==this.role()||performer(state.live,this.user.id)!==this.singer()
     ||this.singer()&&state.live?.playing)this.leaveVoice();
  }
  this.pendingState=state;if(this.syncing)return this.syncing;this.syncing=(async()=>{while(this.pendingState&&!this.closed){const next=this.pendingState;this.pendingState=null;await this.syncState(next);}})().finally(()=>{this.syncing=null;if(this.pendingState&&!this.closed)this.sync(this.pendingState).catch(e=>this.notify(e.message));});return this.syncing;}
 async syncState(state){
  const previous=this.state?.live;
  if(previous&&state.live&&(previous.id!==state.live.id||previous.epoch!==state.live.epoch))this.listener?.dispose(0);
  if(previous?.duet&&(previous.id!==state.live?.id||previous.epoch!==state.live?.epoch||!state.live?.playing))this.listener?.clearPartner?.();
  this.state=state;
  const role=this.singer()?'singer':this.role();
  const changed=this.lastRole!==role;
  const singing=role==='singer'&&!!state.live.playing;
  const boundary=changed||singing!==this.singing||previous?.id!==state.live?.id&&role==='singer';
  this.singing=singing;
  this.lastRole=role;
  const forbidden=state.party.status!=='active'||state.members.some(m=>m.id===this.user.id&&m.muted);
  if(boundary||forbidden){
   // A stage change must never turn a held talk key into an open microphone.
   // Hosts can still opt into a continuous mic in the listening panel.
   this.cancelledInput=(this.cancelledInput||0)+1;
   this.micOn=false;
   if(this.voice?.current)this.leaveVoice();
   else this.updateTracks();
   if(singing&&!forbidden&&!this.userMuted)this.micOn=true;
   this.onChange();
  }
  if(this.backgrounded){
   if(this.lastPerf&&state.live?.id!==this.lastPerf){
    this.flushBatch(true);
    this.lastPerf='';
    this.monitor.guide=0;
    this.guideBuffers.clear();
    this.guideGain.gain.value=0;
   }
   return;
  }
  if(boundary||this.resumeInput||forbidden){
   this.resumeInput=false;
   if(this.micOn){
    try{await this.ensureMic(true);if(this.closed||this.backgrounded||!this.micOn)this.updateTracks();}
    catch(e){if(!this.backgrounded){this.micOn=false;this.notify(e.message||'请允许麦克风访问后开麦');}}
   }
   this.updateTracks();
   if(this.closed||this.backgrounded)return;
  }
  const live=state.live;
  if(live&&this.singer()){
   if(this.lastPerf!==live.id){
    this.stageTiming=null;
    if(this.lastPerf)this.flushBatch(true);
    this.lastPerf=live.id;
    this.duetMode=live.duet?'guide':null;
    this.stopGuide();
    this.guideBuffers.clear();
    this.seq=Math.max(Number(sessionStorage.getItem('han-seq:'+live.id)||0),Number(live.recording?.expected)||0);
    // Apply once per solo. A manual zero is also a choice until the song ends.
    if(!live.duet&&this.canGuide(live))void this.setGuideMonitor(SOLO_GUIDE_LEVEL);
    else{
     this.monitor.guide=0;
     if(this.guideGain)this.guideGain.gain.setTargetAtTime(0,this.ctx.currentTime,.015);
    }
   }
   if(!live.desktop&&!this.backingBuffers.has(live.song+':'+(live.semitones||0))){this.preparing=true;this.onChange();try{const response=await fetch(new URL(`api/parties/${state.party.id}/songs/${live.song}/audio?semitones=${live.semitones||0}`,this.base),{headers:{Authorization:'Bearer '+this.token}});if(!response.ok)throw new Error('伴奏下载失败');const buffer=await this.ctx.decodeAudioData(await response.arrayBuffer());this.backingBuffers.clear();this.backingBuffers.set(live.song+':'+(live.semitones||0),buffer);}catch(e){this.notify(e.message);}finally{this.preparing=false;this.onChange();}}
   if(this.closed||this.backgrounded)return;
   if(live.desktop){if(this.anchor?.performance!==live.id||this.anchor.epoch!==live.epoch)this.anchor={start:this.ctx.currentTime+(live.at-this.serverNow())/1000,position:0,epoch:live.epoch,performance:live.id};this.lease();this.onChange();return;}
   if(live.duet&&this.backingBuffers.has(live.song+':'+(live.semitones||0))){
    if(this.measurement&&!(live.user===this.user.id?live.duet.leadReady:live.duet.partnerReady))this.send({type:'duet-ready',performance:live.id});
    if(this.duetMode==='guide'&&!this.monitor.guide)this.setDuetMode('guide');
   }
   const pending=this.pendingState?.live;
   if(this.closed||this.pendingState&&(!pending||pending.id!==live.id||pending.epoch!==live.epoch||pending.playing!==live.playing))return;
   const key=live.id+':'+live.epoch+':'+live.playing;
   if(key!==this.backingKey){
    this.stopBacking();this.anchor=null;this.backingKey=null;
    if(live.playing){
     const buffer=this.backingBuffers.get(live.song+':'+(live.semitones||0));
     const now=this.serverNow(),ahead=Math.max(.04,(live.at-now)/1000),start=this.ctx.currentTime+ahead;
     const position=Math.max(0,live.position+Math.max(0,now+ahead*1000-live.at)/1000);
     if(buffer&&position<buffer.duration){
      const source=this.ctx.createBufferSource();source.buffer=buffer;source.connect(this.backingGain);source.start(start,position);
      this.backing=source;this.anchor={start,position,epoch:live.epoch,performance:live.id};this.backingKey=key;
     }
    }else{
     this.anchor={start:this.ctx.currentTime,position:live.position,epoch:live.epoch,performance:live.id};this.backingKey=key;
    }
   }
   this.syncGuide(live);
  }else{this.stopBacking();if(this.lastPerf){this.flushBatch(true);this.lastPerf='';this.monitor.guide=0;if(this.guideGain)this.guideGain.gain.setTargetAtTime(0,this.ctx.currentTime,.015);this.guideBuffers.clear();this.anchor=null;this.stopDesktop();}}
  if(state.party.status!=='active')this.stopBacking();
  this.lease();
  this.onChange();
 }
 stopBacking(){try{this.backing?.stop();}catch{}this.backing=null;this.stopGuide();}
 stopGuide(){this.guideGate?.disconnect();this.guideGate=null;try{this.guide?.stop();}catch{}this.guide=null;this.guideKey=null;}
 canGuide(live=this.state?.live){return !!(live&&!live.desktop&&performer(live,this.user.id)&&this.state?.songs?.find(song=>song.id===live.song)?.guide_ready);}
 async prepareGuide(live=this.state?.live){if(!this.canGuide(live))throw new Error('这首歌没有可用的原唱人声');if(this.guideBuffers.has(live.song))return this.guideBuffers.get(live.song);if(this.guideLoad?.performance===live.id)return this.guideLoad.promise;const load={performance:live.id};load.promise=(async()=>{const response=await fetch(new URL(`api/parties/${this.state.party.id}/songs/${live.song}/guide/audio?semitones=${live.semitones||0}`,this.base),{headers:{Authorization:'Bearer '+this.token}});if(!response.ok)throw new Error('原唱人声加载失败，请稍后重试');const buffer=await this.ctx.decodeAudioData(await response.arrayBuffer());if(!this.closed&&this.lastPerf===live.id&&this.guideLoad===load)this.guideBuffers.set(live.song,buffer);return buffer;})().finally(()=>{if(this.guideLoad===load)this.guideLoad=null;});this.guideLoad=load;return load.promise;}
 syncGuide(live=this.state?.live){if(this.closed||this.backgrounded||!this.canGuide(live)||!live.playing||!this.monitor.guide){this.stopGuide();return;}const buffer=this.guideBuffers.get(live.song);if(!buffer||this.anchor?.performance!==live.id||(this.anchor.epoch!=null&&this.anchor.epoch!==live.epoch))return;const key=live.id+':'+live.epoch;if(this.guideKey===key&&this.guide)return;this.stopGuide();const anchor=this.anchor;const start=Math.max(this.ctx.currentTime+.025,anchor.start),position=Math.max(0,anchor.position+start-anchor.start);if(position>=buffer.duration)return;const source=this.ctx.createBufferSource();source.buffer=buffer;if(live.duet){
   if(this.duetMode!=='guide')return;
   const gate=this.ctx.createGain();
   gate.gain.value=0;
   for(const span of guideSpans(live.duet,live.user===this.user.id)){
    if(span.end<=position)continue;
    const from=start+Math.max(0,span.start-position),to=start+span.end-position;
    const fade=Math.min(.012,(to-from)/3);
    gate.gain.setValueAtTime(0,from);
    gate.gain.linearRampToValueAtTime(1,from+fade);
    gate.gain.setValueAtTime(1,to-fade);
    gate.gain.linearRampToValueAtTime(0,to);
   }
   source.connect(gate);gate.connect(this.guideGain);
   this.guideGate=gate;
  }else source.connect(this.guideGain);
  source.start(start,position);this.guide=source;this.guideKey=key;source.onended=()=>{if(this.guide===source){this.guide=null;this.guideKey=null;}};}
 async setDuetMode(mode){
  const live=this.state?.live;
  if(!this.singer()||!live?.duet||!['live','guide'].includes(mode))return;
  this.duetMode=mode;
  this.listener.clearPartner();
  await this.setGuideMonitor(mode==='guide'?.8:0);
  if(this.state?.live?.id===live.id&&this.duetMode==='guide'&&!this.monitor.guide){
   this.duetMode='live';this.notify('原唱加载失败，已切换到听搭档');this.onChange();
  }
 }
 async setGuideMonitor(value){const level=Math.max(0,Math.min(1.5,Number(value)||0)),performance=this.state?.live?.id;if(level&&!this.canGuide())throw new Error('只有当前演唱者能开启本机原唱');this.monitor.guide=level;if(this.guideGain)this.guideGain.gain.setTargetAtTime(level,this.ctx.currentTime,.03);if(!level){this.stopGuide();this.onChange();return;}try{await this.prepareGuide();if(!this.closed&&this.state?.live?.id===performance&&this.lastPerf===performance)this.syncGuide();}catch(e){if(this.state?.live?.id===performance){this.monitor.guide=0;if(this.guideGain)this.guideGain.gain.setTargetAtTime(0,this.ctx.currentTime,.015);this.notify(e.message);}}this.onChange();}

 async prepareMicTest(){
  if(this.voice.current)throw new Error('请先停止语音或录音播放，再使用麦克风测试');
  if(this.preparingMicTest)throw new Error('请等待麦克风授权');
  this.preparingMicTest=true;
  try{await this.ensureMic(true);}
  finally{this.preparingMicTest=false;}
 }
 async startMicTest(){
  if(this.closed||this.singer())throw new Error('请下麦后再开始试麦');
  if(this.state?.queue.some(entry=>entry.user===this.user.id))throw new Error('请先取消排麦，再开始试麦');
  if(this.calibrating||this.testingMic)throw new Error('已有麦克风测试正在进行');
  await this.prepareMicTest();
  if(this.closed||this.backgrounded||this.singer()){this.updateTracks();throw new Error('请回到前台并下麦后再试麦');}
  this.testPriorMic=this.micOn;
  this.micOn=false;
  this.testingMic=true;
  this.analyser=this.mic.input?this.ctx.createAnalyser():null;
  if(this.analyser){this.analyser.fftSize=2048;this.mic.input.connect(this.analyser);}
  this.updateTracks();
  return this.analyser;
 }
 stopMicTest(){
  if(!this.testingMic)return;
  this.testingMic=false;
  this.onTestFrame=null;
  if(this.analyser)try{this.mic.input?.disconnect(this.analyser);}catch{}
  this.micOn=(this.testPriorMic&&this.role()==='host'&&!this.singer()||this.singing)&&!this.userMuted
   &&!this.state?.members.find(member=>member.id===this.user.id)?.muted&&this.state?.party.status==='active';
  this.updateTracks();
  this.lease();
 }
 async prepareDesktop(){if(this.desktopStream?.getAudioTracks().some(t=>t.readyState==='live'))return;const stream=await navigator.mediaDevices.getDisplayMedia({video:true,audio:{restrictOwnAudio:true,suppressLocalAudioPlayback:false},systemAudio:'include',selfBrowserSurface:'exclude'});if(!stream.getAudioTracks().length){stream.getTracks().forEach(t=>t.stop());throw new Error('没有采集到系统音频，请选择屏幕或音乐标签页并勾选共享音频');}try{await this.init();this.desktopStream=stream;this.desktopLatencyMs=Math.max(0,Math.min(1000,(stream.getAudioTracks()[0]?.getSettings().latency||0)*1000));this.desktopInput=this.ctx.createMediaStreamSource(stream);this.desktopCapture=new AudioWorkletNode(this.ctx,'han-capture',{numberOfOutputs:1,outputChannelCount:[2],channelCount:2,processorOptions:{channels:2},channelCountMode:'explicit',channelInterpretation:'speakers'});this.desktopInput.connect(this.desktopCapture);this.desktopZero=this.ctx.createGain();this.desktopZero.gain.value=0;this.desktopCapture.connect(this.desktopZero);this.desktopZero.connect(this.ctx.destination);this.desktopCapture.port.onmessage=e=>this.captureDesktop(e.data);for(const track of stream.getTracks())track.onended=()=>{if(this.desktopStream){this.stopDesktop();this.onChange();this.notify('本机音频共享已停止，请结束本次演唱或重新授权');}};}catch(e){stream.getTracks().forEach(t=>t.stop());this.desktopStream=null;throw e;}}
 stopDesktop(){const stream=this.desktopStream;this.desktopStream=null;for(const t of stream?.getTracks()||[])t.stop();this.desktopInput?.disconnect();this.desktopCapture?.port.postMessage('stop');this.desktopCapture?.disconnect();this.desktopCapture=null;this.desktopZero?.disconnect();}
 captureDesktop({pcm,audioTime,rate,frame,channels=2}){const live=this.state?.live;if(this.closed||this.backgrounded||!live?.desktop||!this.singer()||!live.playing||this.silencedPerformance===live.id)return;if(this.desktopPerf!==live.id){this.desktopPerf=live.id;this.desktopSeq=Number(sessionStorage.getItem('han-backing-seq:'+live.id)||0);}const pos=this.anchor?.performance===live.id?capturePosition(this.anchor,audioTime,this.desktopLatencyMs||0):(this.serverNow()-live.at)/1000+audioTime-this.ctx.currentTime,seq=this.desktopSeq++;sessionStorage.setItem('han-backing-seq:'+live.id,this.desktopSeq);const meta={kind:'backing',performance:live.id,epoch:live.epoch,seq,pos,at:this.serverNow()+(audioTime-this.ctx.currentTime)*1000,rate,deviceDelayMs:this.desktopLatencyMs||0};const payload=pcmPayload(pcm,live.recording?.backing?.packets>0&&live.recording.backing.format==='s16le',channels);Object.assign(meta,{format:payload.format,channels:payload.channels,captureFrame:frame});const b=packet(meta,payload.pcm);this.batch.push(b);if(this.ws?.readyState===1&&this.ws.bufferedAmount<128000)this.ws.send(b);if(this.batch.length>=50)this.flushBatch();}
 canToggle(){
  return !this.closed&&!this.backgrounded&&!this.testingMic&&!this.calibrating&&this.state?.party.status==='active'
   &&!this.state.members.some(m=>m.id===this.user.id&&m.muted)
   &&(this.singer()?!!this.state.live.playing:this.role()==='host');
 }
 async toggleMic(){
  if(!this.singer()){
   if(!this.canToggle())return;
   if(!this.voice.current)return this.joinVoice();
   if(!this.voice.current.clip)return this.setVoiceMuted(this.micOn);
   return;
  }
  if(this.micOn){
   this.cancelledInput=(this.cancelledInput||0)+1;
   this.micOn=false;
   this.userMuted=true;
   this.updateTracks();this.onChange();
   return;
  }
  if(!this.canToggle())return;
  const generation=this.cancelledInput;
  await this.ensureMic(true);
  if(generation!==this.cancelledInput||!this.canToggle()){this.updateTracks();return;}
  this.micOn=true;
  this.userMuted=false;
  this.updateTracks();this.lease();this.onChange();
 }
 voiceState(){return this.voice.state();}
 async joinVoice(){return this.voice.join();}
 async setVoiceMuted(muted){return this.voice.mute(muted);}
 leaveVoice(){this.voice.leave();}
 async playClip(blob,meta){return this.voice.play(blob,meta);}
 stopClip(){this.voice.stopClip();}
 async startTalk(){return this.voice.startTalk();}
 stopTalk(){this.voice.stopTalk();}
 talkAck(enabled,message){this.voice.ack(enabled,message);}
 syncVoiceSeats(voice){this.voice.syncSeats(voice);}
 lease(){this.voice.renew();}
 setMonitor(key,value){if(key==='guide')return this.setGuideMonitor(value);this.monitor[key]=value;if(key==='backing'&&this.backingGain)this.backingGain.gain.setTargetAtTime(value,this.ctx.currentTime,.03);if(key==='talk'&&this.talkGain)this.talkGain.gain.setTargetAtTime(value,this.ctx.currentTime,.03);if(key==='ear'&&this.earGain)this.earGain.gain.setTargetAtTime(value,this.ctx.currentTime,.03);if(key==='programme'&&this.master)this.master.gain.setTargetAtTime(value,this.ctx.currentTime,.03);}
 captureBlock({pcm,audioTime,rate,frame,hardware}){if(this.closed||this.backgrounded)return;
  if(this.testingMic){this.onTestFrame?.(new Float32Array(pcm),rate);return;}
  if(this.calibrating){this.calibrationFrames.push({pcm:new Float32Array(pcm),format:'f32le',audioTime});return;}
  if(this.voice?.current){
   if(this.talking)this.voice.frame({pcm,audioTime,rate});
   return;
  }
  if(!this.state||!this.micOn)return;
  const now=this.serverNow(),live=this.state.live;
  const at=now+(audioTime-this.ctx.currentTime)*1000;
  if(live?.playing&&this.singer()&&this.micOn){
   if(this.pendingState&&(!this.pendingState.live?.playing||this.pendingState.live.id!==live.id))return;
   if(this.silencedPerformance===live.id)return;
   // The first sample already carries the AudioContext clock. Use one
   // measurement for the performance, independent of pitch or arrival jitter.
   if(!this.measurement)return;
   if(this.stageTiming?.id!==live.id||this.stageTiming.key!==this.deviceDelayKey)
    this.stageTiming={id:live.id,key:this.deviceDelayKey,ms:this.measurement.milliseconds};
   const delay=this.stageTiming.ms;
   const aligned=vocalPosition(live,this.anchor,audioTime,delay);
   if(aligned===null||audioTime<this.anchor.start)return;
   const pos=aligned;
   const meta={kind:'vocal',performance:live.id,epoch:live.epoch,seq:this.seq++,pos,playing:aligned!==null,at,rate,deviceDelayMs:delay};sessionStorage.setItem('han-seq:'+live.id,this.seq);const payload=pcmPayload(pcm,live.recording?.packets>0&&live.recording.format==='s16le');Object.assign(meta,{format:payload.format,channels:1,captureFrame:frame,delaySource:this.delaySource,baseLatencyMs:this.delayInfo?.baseMs||0,outputLatencyMs:this.delayInfo?.outputMs||0,inputLatencyMs:this.delayInfo?.inputMs||0});const b=packet(meta,payload.pcm);this.batch.push(b);if(this.ws?.readyState===1&&this.ws.bufferedAmount<128000)this.ws.send(b);if(this.batch.length>=50)this.flushBatch();
  }
 }
 flushBatch(final=false){if((!this.batch.length&&!final)||!this.state||!this.lastPerf)return;const list=this.batch.splice(0),length=list.reduce((n,b)=>n+4+b.byteLength,0),buf=new Uint8Array(length),dv=new DataView(buf.buffer);let offset=0;for(const b of list){dv.setUint32(offset,b.byteLength,true);offset+=4;buf.set(new Uint8Array(b),offset);offset+=b.byteLength;}const item={id:crypto.randomUUID(),user:this.user.id,party:this.state.party.id,performance:this.lastPerf,data:buf.buffer,expected:this.seq,expectedBacking:this.desktopPerf===this.lastPerf?this.desktopSeq:undefined,final,at:Date.now()};this.backups.enqueue(item);}
 flushBackup(){return this.backups.drain(true);}
 async receive(buffer){
  if(this.closed||this.backgrounded||this.ctx?.state!=='running')return;
  const {meta,data}=parse(buffer);
  return this.listener.push(meta,data);
 }
 heardPosition(){const audible=playoutTime(this.ctx,this.masterLimiter?6:0);if(this.singer()&&this.anchor)return {performance:this.anchor.performance,position:this.anchor.position+(this.state.live?.playing?Math.max(0,audible-this.anchor.start):0)};const frame=this.heardTimeline.findLast(frame=>frame.contextTime<=audible);if(!frame)return null;return {performance:frame.performance,position:frame.position+Math.min(frame.duration,Math.max(0,audible-frame.contextTime))*(frame.rate||1)};}
 setDeviceDelay(result){
  const saved=readMeasurement(JSON.stringify(result));
  if(!saved||!this.deviceDelayKey)throw new Error('校准数据无效，请重试');
  localStorage.setItem(this.deviceDelayKey,JSON.stringify(saved));
  this.measurement=saved;this.stageTiming=null;
  this.delayOverride=this.deviceDelayMs=saved.milliseconds;this.delaySource='calibrated';
 }
 async calibrate(){if(this.calibrating||this.testingMic)throw new Error('已有麦克风测试正在进行');if(this.singer()&&this.state.live?.playing)throw new Error('先暂停伴奏再校准');await this.prepareMicTest();if(this.closed||this.backgrounded){this.updateTracks();throw new Error('校准已中断');}this.calibrating=true;this.calibrationFrames=[];this.updateTracks();const tone=calibrationTone(),buffer=this.ctx.createBuffer(1,tone.length,48000);buffer.copyToChannel(tone,0);const gain=this.ctx.createGain();gain.gain.value=1;gain.connect(this.master);const route=this.deviceDelayKey,now=this.ctx.currentTime,scheduled=calibrationDelays.map(delta=>now+delta),sources=[];try{for(const when of scheduled){const source=this.ctx.createBufferSource();source.buffer=buffer;source.connect(gain);source.start(when);sources.push(source);}await Promise.race([sleep(6700),new Promise((_,reject)=>{this.interruptCalibration=()=>reject(new Error('校准已中断，请回到前台重新校准'));})]);if(this.closed)throw new Error('已离开房间');this.refreshDeviceDelay(true);if(route!==this.deviceDelayKey)throw new Error('音频设备发生变化，请重新校准');const result=estimateDeviceDelay(this.calibrationFrames,tone,scheduled);this.setDeviceDelay(result);return result;}finally{this.interruptCalibration=null;this.calibrating=false;this.calibrationFrames=[];for(const source of sources)try{source.stop();}catch{}gain.disconnect();this.updateTracks();}}
 close(){if(this.closed)return;this.closed=true;this.cancelCheck?.();this.unwatchMobile?.();this.interruptCalibration?.();this.flushBatch(true);this.stopMicTest();this.stopDesktop();clearInterval(this.leaseTimer);this.stopBacking();this.voice.close();this.mic?.close();this.listener.close();this.ctx?.close();}
}
