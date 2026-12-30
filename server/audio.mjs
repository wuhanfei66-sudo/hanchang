import {sheet,validParts} from '../shared/duet.mjs';
import {MixClock} from './mix-clock.mjs';
import {LivePosition,writeSamples} from './live-position.mjs';
import {capturePacket,MAX_PACKETS,PacketSet,Tape} from './tape.mjs';
import {songAudioDir} from './pitch.mjs';
import {beginAtmosphere} from './atmosphere.mjs';
export {Tape} from './tape.mjs';
import {decodeInput} from './pcm.mjs';
import {clearVoice,currentTalkPacket,receiveTalk,setTalk,tickVoice} from './voice.mjs';
import {LinkedLimiter} from './limiter.mjs';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { id,check } from './store.mjs';

export function pack(meta,payload){const header=Buffer.from(JSON.stringify(meta));const b=Buffer.alloc(4);b.writeUInt32LE(header.length);return Buffer.concat([b,header,payload]);}
export function unpack(buffer){check(buffer.length>=4&&buffer.length<128000,'音频包大小无效');const size=buffer.readUInt32LE();check(size>0&&size<=2048&&size+4<buffer.length,'音频头无效');let meta;try{meta=JSON.parse(buffer.subarray(4,size+4));}catch{throw new Error('音频头无效');}return {meta,payload:buffer.subarray(4+size)};}

function checkTime(meta){
 check(Number.isFinite(meta.at)&&Math.abs(meta.at-Date.now())<86400000,'音频时间无效');
}

function authorizeRecording(store,party,user,performanceId,live=false,backing=false){
 // One indexed read for an active packet. Check permissions against the
 // current DB row, never a cached mute flag or a previous duet assignment.
 const p=live?store.get(`SELECT p.id,p.user,p.ended,m.user AS member,m.muted,
   CASE WHEN p.user<>? THEN (SELECT json_extract(value,'$.partner')
     FROM settings WHERE key='duet:'||p.id) END AS duetPartner,
   CASE WHEN ? THEN (SELECT filename FROM songs WHERE id=p.song) END AS filename
   FROM performances p LEFT JOIN members m ON m.party=p.party AND m.user=?
   WHERE p.id=? AND p.party=?`,user,Number(backing),user,performanceId,party)
  :store.get('SELECT id,party,user,song,ended FROM performances WHERE id=? AND party=?',performanceId,party);
 const partner=p&&p.user!==user;
 check(p&&(!partner||(live?p.duetPartner:store.setting('duet:'+p.id,null)?.partner)===user),'无权上传这次演唱',403);
 check(!p.ended||Date.now()-p.ended<86400000,'补传期限已过');
 if(backing)check((live?p.filename:store.get('SELECT filename FROM songs WHERE id=?',p.song)?.filename)==='desktop-audio','当前未使用本机伴奏');
 return {performance:p,partner};
}

// A repair request contains frames for one singer on one take. Its permission
// snapshot is scoped to this synchronous batch and cannot be supplied by a caller.
export function receiveBackup(roomGetter,store,party,user,performanceId,b,{expected,backing,isFinal=false}={}){
 const {performance,partner}=authorizeRecording(store,party,user,performanceId);
 const room=roomGetter(party);
 check(room,'声音服务不可用',503);
 check(Buffer.isBuffer(b)&&(b.length>0||expected!==undefined),'录音补传格式无效');
 for(const [value,message] of [[expected,'录音总段数无效'],[backing,'伴奏总段数无效']]){
  if(value===undefined)continue;
  const count=Number(value);
  check(Number.isInteger(count)&&count>=0&&count<=MAX_PACKETS,message);
 }
 let tape,backingChecked=false;
 for(let offset=0;offset<b.length;){
  check(offset+4<=b.length,'补传数据不完整');
  const n=b.readUInt32LE(offset);offset+=4;
  check(n>0&&n<16000&&offset+n<=b.length,'补传片段无效');
  const {meta,payload}=unpack(b.subarray(offset,offset+n));
  check((meta?.kind==='vocal'||meta?.kind==='backing')&&meta.performance===performanceId,'演唱记录不匹配');
  checkTime(meta);
  if(meta.kind==='backing'&&!backingChecked){
   check(store.get('SELECT filename FROM songs WHERE id=?',performance.song)?.filename==='desktop-audio','当前未使用本机伴奏');
   backingChecked=true;
  }
  tape??=room.tape(performanceId,partner);
  capturePacket(tape,meta,payload);
  offset+=n;
 }
 // A final count-only repair has no audio body, but must still mark its tape.
 tape??=room.tape(performanceId,partner);
 if(expected!==undefined)tape.markExpected(Number(expected),isFinal);
 if(backing!==undefined)tape.markBackingExpected(Number(backing),isFinal);
 return {performance,partner,tape,room};
}

class Encoder extends EventEmitter{
 constructor(){super();this.pending=new Map();this.failures=0;this.start();}
 start(){
  if(this.closed)return;
  this.pending.clear();
  this.buffer=Buffer.alloc(0);
  const child=this.child=spawn(process.env.PYTHON||'python3',[fileURLToPath(new URL('./opus_worker.py',import.meta.url))],{stdio:['pipe','pipe','pipe']});
  let failed=false;
  const fail=()=>{
   if(failed||this.closed||child!==this.child)return;
   failed=true;this.ready=false;this.pending.clear();
   clearTimeout(this.probeTimer);
   if(child.exitCode==null&&!child.killed)child.kill();
   const wait=Math.min(30000,300*2**Math.min(7,this.failures++));
   this.restart=setTimeout(()=>this.start(),wait);
   this.restart.unref();
   if(this.failures===1)this.emit('fault','直播声音中断，正在自动恢复');
   if(this.failures===6)this.emit('fault','直播声音仍未恢复，请联系房主');
  };
  child.on('error',fail);
  child.stdin.on('error',fail);
  child.once('exit',fail);
  child.stderr.resume();
  child.stdout.on('data',b=>{
   if(failed||this.closed||child!==this.child)return;
   this.buffer=Buffer.concat([this.buffer,b]);
   while(this.buffer.length>=8){
    const stream=this.buffer.readUInt32LE(),size=this.buffer.readUInt32LE(4);
    if(!size||size>4000)return fail();
    if(this.buffer.length<8+size)return;
    const data=this.buffer.subarray(8,8+size);
    this.buffer=this.buffer.subarray(8+size);
    const queue=this.pending.get(stream),m=queue?.shift();
    if(queue&&!queue.length)this.pending.delete(stream);
    if(m?.probe){
     clearTimeout(this.probeTimer);this.ready=true;this.failures=0;
     this.emit('recovered');
    }else if(m)this.emit('packet',pack(m,data),m);
   }
  });
  this.ready=true;
  if(this.failures){
   // Wait for a real encoded packet before reporting a recovered room.
   this.write(0,Buffer.alloc(960*2*2),{probe:true});
   this.ready=false;
   this.probeTimer=setTimeout(fail,5000);this.probeTimer.unref();
  }
 }
 // One bounded write for all mono buses of a single conversation frame.
 // Reject the complete group on backpressure, never just the last talkers.
 writeGroup(blocks) {
  if (!this.ready || this.child.stdin.destroyed || this.child.stdin.writableLength>96000 ||
      blocks.length>61 || blocks.some(b=>this.pending.get(b.stream)?.length>=10)) return false;
  const bytes=Buffer.allocUnsafe(blocks.length*3852);
  let offset=0;
  for (const {stream,pcm,meta} of blocks) {
   if (pcm.length!==3840) throw new Error('invalid voice frame');
   bytes.writeUInt32LE(stream,offset);
   bytes.writeUInt32LE(1,offset+4);
   bytes.writeUInt32LE(pcm.length,offset+8);
   pcm.copy(bytes,offset+12);
   offset+=3852;
   const queue=this.pending.get(stream)||[];
   queue.push(meta);
   this.pending.set(stream,queue);
  }
  this.child.stdin.write(bytes);
  return true;
 }
 write(stream,pcm,meta){if(!this.ready||this.child.stdin.destroyed||this.child.stdin.writableLength>96000)return false;const q=this.pending.get(stream)||[];if(q.length>=10)return false;q.push(meta);this.pending.set(stream,q);const b=Buffer.alloc(12);b.writeUInt32LE(stream);b.writeUInt32LE(stream===0?2:1,4);b.writeUInt32LE(pcm.length,8);this.child.stdin.write(Buffer.concat([b,pcm]));return true;}
 close(){
  this.closed=true;this.ready=false;
  clearTimeout(this.restart);clearTimeout(this.probeTimer);
  this.pending.clear();this.child.kill();
 }
}

// Reused buffers must return silence beyond the last sample of a track.
function readTrack(fd,buffer,start){
 const n=fs.readSync(fd,buffer,0,buffer.length,start*4);
 if(n<buffer.length)buffer.fill(0,n);
}

function trimBlocks(blocks,epoch,oldest){
 if(!blocks)return;
 for(const key of blocks.keys()){
  const colon=key.indexOf(':'),e=Number(key.slice(0,colon));
  if(e<epoch||e===epoch&&Number(key.slice(colon+1))<oldest)blocks.delete(key);
 }
}

export class AudioRoom extends EventEmitter{
 constructor(store,party,dataDir,trackCache=null){super();this.store=store;this.party=party;this.dataDir=dataDir;this.trackCache=trackCache;this.live=null;this.encoder=new Encoder();this.encoder.on('packet',(p,m)=>{
  if(Date.now()-m.at<=220&&(m.kind!=='talk'||currentTalkPacket(this,m)))this.emit('audio',p,m);
 });this.encoder.on('fault',m=>this.emit('fault',m));this.encoder.on('recovered',()=>this.emit('recovered'));this.blocks=new Map();this.partnerBlocks=new Map();this.backingBlocks=new Map();this.tapes=new Map();this.talkers=new Map();this.talkStreams=new Map();this.nextStream=1;this.timer=setInterval(()=>this.tick(),10);this.timer.unref();this.fx={last:0,hp:0,low:0,env:0};this.reverb=new Float32Array(24000);this.reverbPos=0;this.seq=0;this.history=[];this.mixClock=new MixClock();this.liveSeen=new PacketSet(4*MAX_PACKETS);this.talkSeq=new Map();this.limiter=new LinkedLimiter();}
 get delay(){return this.mixClock.delay;}
 tape(performance,partner=false){
  const key=performance+(partner?':partner':'');
  const cached=this.tapes.get(key);
  if(cached)return cached;
  // Pin both singers through the final mix tail. Older tracks can be rebuilt
  // from their journals if a client sends a delayed repair, even hours later.
  if(this.tapes.size>=8){
   for(const [oldKey,tape] of this.tapes){
    const id=oldKey.split(':',1)[0];
    if(id===this.playback?.id||id===performance)continue;
    tape.close();
    this.tapes.delete(oldKey);
    break;
   }
  }
  const tape=new Tape(this.dataDir,performance,partner);
  this.tapes.set(key,tape);
  return tape;
 }
 divide(user,parts){
  const p=this.live,d=p?.duet;
  check(d&&p.user===user&&!d.partner&&!p.prepared,'当前不能更改分句',409);
  check(validParts(parts,d.times.length-1),'每句都要分配，两位歌手都要有演唱部分');
  d.parts=parts.slice();d.revision++;
  this.changed();
 }
 join(user,revision){
  const p=this.live,d=p?.duet;
  check(d?.parts&&d.revision===revision&&!d.partner&&p.user!==user&&!p.prepared,'分句已变更或搭档已就位，请刷新',409);
  check(!this.store.membership(this.party,user).muted,'已被禁言',403);
  this.store.set('duet:'+p.id,{partner:user,parts:d.parts,times:d.times});
  d.partner=user;
  this.monitorStreams=[this.nextStream++,this.nextStream++];
  this.tape(p.id,true);
  this.tape(p.id).event({action:'duet',at:Date.now(),partner:user,parts:d.parts});
  this.changed();
 }
 recording(p,flush=false){
  const summary=partner=>this.tape(p.id,partner)[flush?'flush':'summary']();
  const main=summary(false);
  if(p.duet?.partner||this.store.setting('duet:'+p.id,null)?.partner){
   main.partner=summary(true);
   main.captureComplete=main.captureComplete&&main.partner.captureComplete;
  }
  if(p.desktop||p.filename==='desktop-audio'||main.backing.expected>0){
   main.captureComplete=main.captureComplete&&main.backing.captureComplete;
  }
  return main;
 }
 start(user,song,semitones=0,duet=false){const lines=duet?sheet(song):null;check(!duet||lines,'合唱需要逐句歌词和原唱人声');const space=fs.statfsSync(this.dataDir);check(space.bavail*space.bsize>=512*1024**2,'录音空间不足，请先整理存储');check(!this.live,'已有演唱者',409);check(Date.now()>=(this.holdUntil||0),'上一首正在收尾，请稍候',409);const audioDir=songAudioDir(this.dataDir,song.id,semitones);const desktop=song.filename==='desktop-audio';if(!desktop){const backingFile=path.join(audioDir,'backing.s16');check(fs.existsSync(backingFile),'伴奏音轨正在准备，请稍候再开始',409);if(song.guide_ready)check(fs.existsSync(path.join(audioDir,'guide.s16')),'原唱音轨正在准备，请稍候再开始',409);}if(this.fd!==undefined)fs.closeSync(this.fd);if(this.guideFd!==undefined)fs.closeSync(this.guideFd);this.guideFd=undefined;this.cachePin=desktop?null:this.trackCache?.pin(song.id,semitones)||null;const tuning=this.store.setting('tuning:'+this.party,{});if(tuning.guide)this.store.set('tuning:'+this.party,{...tuning,guide:0});this.previousMix=undefined;this.blocks.clear();this.partnerBlocks.clear();this.backingBlocks.clear();this.history=[];const p={id:id(),semitones,party:this.party,user,song:song.id,status:'preparing',started:Date.now(),epoch:1,position:0,at:Date.now()+1800,playing:song.filename==='desktop-audio',prepared:song.filename==='desktop-audio',desktop:song.filename==='desktop-audio'};if(duet)p.duet={partner:null,parts:null,revision:0,times:[...lines.map(row=>row.time),song.duration]};if(p.desktop){p.at=Date.now();p.status='singing';}this.store.run('INSERT INTO performances(id,party,user,song,status,started,semitones) VALUES(?,?,?,?,?,?,?)',p.id,this.party,user,song.id,p.status,p.started,semitones);beginAtmosphere(this.store,this.party,p.id);this.live=p;this.playback=p;this.audienceLevels={};this.liveSeen.clear();this.positionClocks={};this.mixClock=new MixClock();if(p.desktop)this.mixClock.begin(p,tuning.offset);this.history.push({...p,at:Date.now()});this.song=song;this.fd=undefined;if(!p.desktop)this.fd=fs.openSync(path.join(audioDir,'backing.s16'),'r');const guideFile=path.join(audioDir,'guide.s16');if(!p.desktop&&song.guide_ready&&fs.existsSync(guideFile))this.guideFd=fs.openSync(guideFile,'r');this.tape(p.id).event({action:'prepare',...p,backingSha256:song.sha256,initialTuning:this.store.setting('tuning:'+this.party,{vocal:1,backing:.65,offset:0})});this.changed();return p;}
 control(action,position){check(this.live,'当前无人演唱');check(!this.live.desktop,'本机伴奏由电脑上的播放器控制');const p=this.live,now=Date.now();check(!p.duet||p.duet.partner,'请先分句并等待搭档上麦',409);const previous={...p};if(action==='play'&&p.playing||action==='pause'&&!p.playing)return;if(action==='play'||action==='seek'){const pos=action==='seek'?Number(position):this.position(now);check(Number.isFinite(pos)&&pos>=0&&pos<this.song.duration,'进度无效');p.epoch++;p.position=pos;p.at=now+700;p.playing=true;p.status='singing';p.prepared=true;}else if(action==='pause'){p.position=this.position(now);p.at=now;p.playing=false;p.status='paused';}else throw new Error('播放操作无效');if(action==='seek'&&previous.playing)this.history.push({...previous,at:now,playing:false});if(previous.playing)this.mixClock.end(previous.epoch,now);
  if(p.playing)this.mixClock.begin(p,this.store.setting('tuning:'+this.party,{}).offset);
  this.tape(p.id).event({action,...p,issuedAt:now});this.history.push({...p});this.store.run('UPDATE performances SET status=? WHERE id=?',p.status,p.id);this.changed();}
 position(at=Date.now()){if(!this.live)return 0;return Math.max(0,Math.min(this.song.duration,this.live.position+(this.live.playing?Math.max(0,at-this.live.at)/1000:0)));}
 current(){return this.live?{...this.live,levels:this.audienceLevels,positionNow:this.position(),duration:this.song.duration,delay:this.delay,recording:this.recording(this.live)}:null;}
 changed(){tickVoice(this,Date.now());this.emit('state');}
 finish(reason='ended'){if(!this.live)return;const p={...this.live},finalPosition=this.position();this.live=null;this.mixClock.end(p.epoch,Date.now());this.holdUntil=Date.now()+this.delay+300;this.history.push({...p,playing:false,at:Date.now(),position:finalPosition,end:true});this.tape(p.id).event({action:'finish',at:Date.now(),reason});const summary=this.recording(p,true);this.store.run('UPDATE performances SET status=?,ended=?,manifest=? WHERE id=?',reason,Date.now(),JSON.stringify(summary),p.id);if(this.cachePin){this.trackCache?.unpin(this.cachePin);this.cachePin=null;}this.emit('recorded',p.id);this.changed();return p.id;}
 receive(user,meta,data,{backup=false,client}={}){
  checkTime(meta);
  if(meta.kind==='vocal'||meta.kind==='backing'){
   const live=!backup&&this.live?.id===meta.performance;
   const {performance:p,partner}=authorizeRecording(this.store,this.party,user,meta.performance,live,meta.kind==='backing');
   const tape=this.tape(p.id,partner);
   if(!backup&&!tape.onDurable)tape.onDurable=durable=>this.emit('receipt',user,p.id,durable);
   const {fresh,decoded}=capturePacket(tape,meta,data);
   // The reliable upload may reach disk before the live socket. Dedupe
   // live frames separately, including those not eligible for public mixing.
   if(backup||this.playback?.id!==p.id)return;
   // Singer and channel each own a separate sequence space per performance.
   const track=(partner?2:0)+(meta.kind==='backing'?1:0);
   const liveKey=track*MAX_PACKETS+meta.seq;
   if(this.liveSeen){
    if(this.liveSeen.has(liveKey))return;
    this.liveSeen.add(liveKey);
   }else if(!fresh)return;
   const segment=meta.playing===true?this.history.find(h=>h.epoch===meta.epoch&&h.playing):this.history.findLast(h=>h.at<=meta.at);
   if(meta.playing===false)return;
   if(live)check(p.member,'请先进入聚会',403);
   const muted=live?p.muted:this.store.membership(this.party,user).muted;
   if(!muted&&segment?.epoch===meta.epoch&&segment.playing){
    check(Number.isFinite(meta.pos)&&meta.pos>=-3&&meta.pos<=this.song.duration+2,'音频位置无效');
    this.mixClock?.observe(meta,Date.now(),partner);
    if(segment.duet?.partner&&this.live?.epoch===meta.epoch&&this.live.playing&&Math.abs(Date.now()-meta.at)<500){
     const stream=this.monitorStreams[partner?1:0],to=partner?segment.user:segment.duet.partner;
     this.encoder.write(stream,Buffer.from(decoded.values.buffer,decoded.values.byteOffset,decoded.values.byteLength),
       {stream,kind:'duet-monitor',user,to,performance:p.id,epoch:meta.epoch,seq:meta.seq,talkSeq:meta.seq,at:Date.now()});
    }
    const key=meta.kind==='backing'?'backing':partner?'partner':'lead';
    const blocks=key==='backing'?this.backingBlocks:partner?this.partnerBlocks:this.blocks;
    this.positionClocks??={};
    const clock=this.positionClocks[key]??=new LivePosition();
    writeSamples(blocks,clock,meta,segment,decoded);
   }
  }else if(meta.kind==='talk'){
   if(!backup)receiveTalk(this,user,meta,data,client);
  }else throw new Error('未知音频类型');
 }
 talk(user,enabled,continuous=false){return setTalk(this,user,enabled,continuous);}
 tick(){const now=Date.now();tickVoice(this,now);
  this.mixClock.drain(now,(at,skip)=>{
   if(skip){this.seq+=skip;this.mixEpoch=null;}
   this.mix(at);
  });
 }
 mix(at){
  const p=this.history.findLast(h=>h.at<=at);
  if(!p||!p.playing||!p.desktop&&this.fd===undefined)return;
  if(this.mixEpoch!==p.id+':'+p.epoch){
   this.mixEpoch=p.id+':'+p.epoch;
   this.reverb.fill(0);
   this.limiter.reset();
   this.previousMix=undefined;
   this.fx={last:0,hp:0,low:0,env:0};
  }
  const pos=Math.max(0,Math.min(this.song.duration,p.position+(at-p.at)/1000));
  if(pos>=this.song.duration){
   if(this.live?.id===p.id&&this.live.epoch===p.epoch)this.finish();
   return;
  }

  const start=Math.round(pos*48000);
  const settings=this.store.setting('tuning:'+this.party,{});
  const levels=this.audienceLevels||{};
  const gainV=settings.vocal??1,gainB=(settings.backing??.65)*(levels.backing??100)/100;
  const leadGain=(levels.lead??100)/100,partnerGain=(levels.partner??100)/100;
  const gainG=!p.duet&&this.guideFd!==undefined?settings.guide??0:0;
  const wet=settings.reverb??.15,limit=settings.limit??.92;
  const previous=this.previousMix||{vocal:0,backing:0,guide:0,wet:0};

  // The limiter consumes the scratch samples synchronously and returns its
  // own output. No scratch buffer escapes to the encoder or to another room.
  const output=this.mixOutput??=new Float32Array(1920);
  let back,guide;
  if(!p.desktop){
   back=this.mixBacking??=Buffer.alloc(3840);
   try{readTrack(this.fd,back,start);}catch{return;}
  }
  if(this.guideFd!==undefined&&(gainG||previous.guide)){
   guide=this.mixGuide??=Buffer.alloc(3840);
   try{readTrack(this.guideFd,guide,start);}catch{guide=undefined;}
  }
  this.previousMix={vocal:gainV,backing:gainB,guide:gainG,wet,leadGain,partnerGain};
  const fromLead=previous.leadGain??leadGain,fromPartner=previous.partnerGain??partnerGain;

  // Coefficients are constant over the 20 ms frame, including during a fade.
  const hpA=Math.exp(-2*Math.PI*(settings.highpass??80)/48000);
  const lowA=1-Math.exp(-2*Math.PI*250/48000),noise=(settings.noise??0)*.015;
  const eqLow=10**((settings.low??0)/20)-1,eqHigh=10**((settings.high??0)/20)-1;
  const eqMid=10**((settings.mid??0)/40),threshold=10**((settings.threshold??-18)/20);
  const attack=1-Math.exp(-1/(48*(settings.attack??20)));
  const release=1-Math.exp(-1/(48*(settings.release??120)));
  const compression=1-1/(settings.ratio??2);
  const advance=Math.round(Math.max(-1000,Math.min(1000,Number(settings.offset)||0))*48);
  const segmentStart=Math.round(p.position*48000);
  let sumSquares=0,leadBlock,partnerBlock,desktopBlock;
  for(let i=0;i<960;i++){
   // A frame spans at most two blocks per input. A seek can start inside a
   // block, and negative mic offsets must not leak samples before that point.
   const absolute=start+i+advance,vIndex=absolute%960,bIndex=(start+i)%960;
   if(absolute>=segmentStart&&(i===0||vIndex===0||absolute===segmentStart)){
    const key=p.epoch+':'+Math.floor(absolute/960);
    leadBlock=this.blocks.get(key);
    if(p.duet)partnerBlock=this.partnerBlocks.get(key);
   }
   if(p.desktop&&(i===0||bIndex===0)){
    desktopBlock=this.backingBlocks.get(p.epoch+':'+Math.floor((start+i)/960));
   }
   const lead=leadBlock?.[vIndex]||0;
   const second=partnerBlock?.[vIndex]||0;
   const a=lead*(fromLead+(leadGain-fromLead)*(i+1)/960);
   const b=second*(fromPartner+(partnerGain-fromPartner)*(i+1)/960);
   const raw=p.duet?(a+b)*Math.SQRT1_2:a;
   let vocal=raw;
   this.fx.hp=hpA*(this.fx.hp+vocal-this.fx.last);
   this.fx.last=vocal;
   vocal=this.fx.hp;
   this.fx.low+=lowA*(vocal-this.fx.low);
   vocal+=this.fx.low*eqLow;
   vocal+=(vocal-this.fx.low)*eqHigh;
   vocal*=eqMid;
   if(noise){
    this.fx.noiseEnv=(this.fx.noiseEnv||0)+.005*(Math.abs(vocal)-(this.fx.noiseEnv||0));
    const desired=Math.min(1,Math.max(.12,(this.fx.noiseEnv/noise)**2));
    this.fx.gate=(this.fx.gate??1)+.001*(desired-(this.fx.gate??1));
    vocal*=this.fx.gate;
   }
   const peak=Math.abs(vocal),coefficient=peak>this.fx.env?attack:release;
   this.fx.env+=coefficient*(peak-this.fx.env);
   if(this.fx.env>threshold)vocal*=Math.pow(threshold/this.fx.env,compression);
   const r=this.reverb[this.reverbPos],r2=this.reverb[(this.reverbPos+13001)%this.reverb.length];
   this.reverb[this.reverbPos]=vocal+r*.28;
   this.reverbPos=(this.reverbPos+1)%this.reverb.length;
   const blend=i/960;
   vocal=(vocal+(r+r2*.5)*(previous.wet+(wet-previous.wet)*blend))*(previous.vocal+(gainV-previous.vocal)*blend);
   sumSquares+=raw*raw;
   const backingLevel=previous.backing+(gainB-previous.backing)*i/960;
   const guideLevel=previous.guide+(gainG-previous.guide)*i/960;
   for(let c=0;c<2;c++){
    const backing=p.desktop?(desktopBlock?.[bIndex*2+c]||0):back.readInt16LE(i*4+c*2)/32768;
    const reference=guide?guide.readInt16LE(i*4+c*2)/32768:0;
    output[i*2+c]=backing*backingLevel+reference*guideLevel+vocal;
   }
  }
  const currentBlock=Math.floor(start/960);
  trimBlocks(this.backingBlocks,p.epoch,currentBlock-5);
  trimBlocks(this.blocks,p.epoch,currentBlock-55);
  trimBlocks(this.partnerBlocks,p.epoch,currentBlock-55);
  const limited=this.limiter.process(output,Math.min(.92,limit));this.encoder.write(0,Buffer.from(limited.buffer),{stream:0,kind:'programme',partner:p.duet?.partner,performance:p.id,user:p.user,epoch:p.epoch,pos:Math.max(0,pos-this.limiter.lookahead/48000),originAt:at,at:Date.now(),seq:this.seq++,rms:Math.sqrt(sumSquares/960)});
 }
 close(){clearInterval(this.timer);clearVoice(this);this.finish('interrupted');if(this.cachePin){this.trackCache?.unpin(this.cachePin);this.cachePin=null;}for(const tape of this.tapes.values())tape.close();if(this.fd!==undefined)fs.closeSync(this.fd);if(this.guideFd!==undefined)fs.closeSync(this.guideFd);this.encoder.close();}
}
