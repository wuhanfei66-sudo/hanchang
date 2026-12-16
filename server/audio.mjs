import {sheet,validParts} from '../shared/duet.mjs';
import {MixClock} from './mix-clock.mjs';
import {LivePosition,writeSamples} from './live-position.mjs';
import {Tape} from './tape.mjs';
import {songAudioDir} from './pitch.mjs';
import {beginAtmosphere} from './atmosphere.mjs';
export {Tape} from './tape.mjs';
import {decodeInput} from './pcm.mjs';
import {LinkedLimiter} from './limiter.mjs';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { id,check } from './store.mjs';

export function pack(meta,payload){const header=Buffer.from(JSON.stringify(meta));const b=Buffer.alloc(4);b.writeUInt32LE(header.length);return Buffer.concat([b,header,payload]);}
export function unpack(buffer){check(buffer.length>=4&&buffer.length<128000,'音频包大小无效');const size=buffer.readUInt32LE();check(size>0&&size<=2048&&size+4<buffer.length,'音频头无效');let meta;try{meta=JSON.parse(buffer.subarray(4,size+4));}catch{throw new Error('音频头无效');}return {meta,payload:buffer.subarray(4+size)};}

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
    const m=this.pending.get(stream)?.shift();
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
 write(stream,pcm,meta){if(!this.ready||this.child.stdin.destroyed||this.child.stdin.writableLength>96000)return false;const q=this.pending.get(stream)||[];if(q.length>=10)return false;q.push(meta);this.pending.set(stream,q);const b=Buffer.alloc(12);b.writeUInt32LE(stream);b.writeUInt32LE(stream===0?2:1,4);b.writeUInt32LE(pcm.length,8);this.child.stdin.write(Buffer.concat([b,pcm]));return true;}
 close(){
  this.closed=true;this.ready=false;
  clearTimeout(this.restart);clearTimeout(this.probeTimer);
  this.pending.clear();this.child.kill();
 }
}

export class AudioRoom extends EventEmitter{
 constructor(store,party,dataDir){super();this.store=store;this.party=party;this.dataDir=dataDir;this.live=null;this.encoder=new Encoder();this.encoder.on('packet',(p,m)=>{if(Date.now()-m.at<=220)this.emit('audio',p,m);});this.encoder.on('fault',m=>this.emit('fault',m));this.encoder.on('recovered',()=>this.emit('recovered'));this.blocks=new Map();this.partnerBlocks=new Map();this.backingBlocks=new Map();this.tapes=new Map();this.talkers=new Map();this.talkStreams=new Map();this.nextStream=1;this.timer=setInterval(()=>this.tick(),10);this.timer.unref();this.fx={last:0,hp:0,low:0,env:0};this.reverb=new Float32Array(24000);this.reverbPos=0;this.seq=0;this.history=[];this.mixClock=new MixClock();this.liveSeen=new Set();this.talkSeq=new Map();this.limiter=new LinkedLimiter();}
 get delay(){return this.mixClock.delay;}
 tape(performance,partner=false){
  const key=performance+(partner?':partner':'');
  if(!this.tapes.has(key))this.tapes.set(key,new Tape(this.dataDir,performance,partner));
  return this.tapes.get(key);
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
 start(user,song,semitones=0,duet=false){const lines=duet?sheet(song):null;check(!duet||lines,'合唱需要逐句歌词和原唱人声');const space=fs.statfsSync(this.dataDir);check(space.bavail*space.bsize>=512*1024**2,'录音空间不足，请先整理存储');check(!this.live,'已有演唱者',409);check(Date.now()>=(this.holdUntil||0),'上一首正在收尾，请稍候',409);if(this.fd!==undefined)fs.closeSync(this.fd);if(this.guideFd!==undefined)fs.closeSync(this.guideFd);this.guideFd=undefined;const tuning=this.store.setting('tuning:'+this.party,{});if(tuning.guide)this.store.set('tuning:'+this.party,{...tuning,guide:0});this.previousMix=undefined;this.blocks.clear();this.partnerBlocks.clear();this.backingBlocks.clear();this.history=[];const audioDir=songAudioDir(this.dataDir,song.id,semitones);const p={id:id(),semitones,party:this.party,user,song:song.id,status:'preparing',started:Date.now(),epoch:1,position:0,at:Date.now()+1800,playing:song.filename==='desktop-audio',prepared:song.filename==='desktop-audio',desktop:song.filename==='desktop-audio'};if(duet)p.duet={partner:null,parts:null,revision:0,times:[...lines.map(row=>row.time),song.duration]};if(p.desktop){p.at=Date.now();p.status='singing';}this.store.run('INSERT INTO performances(id,party,user,song,status,started,semitones) VALUES(?,?,?,?,?,?,?)',p.id,this.party,user,song.id,p.status,p.started,semitones);beginAtmosphere(this.store,this.party,p.id);this.live=p;this.playback=p;this.liveSeen.clear();this.positionClocks={};this.mixClock=new MixClock();if(p.desktop)this.mixClock.begin(p,tuning.offset);this.history.push({...p,at:Date.now()});this.song=song;this.fd=undefined;if(!p.desktop)this.fd=fs.openSync(path.join(audioDir,'backing.s16'),'r');const guideFile=path.join(audioDir,'guide.s16');if(!p.desktop&&song.guide_ready&&fs.existsSync(guideFile))this.guideFd=fs.openSync(guideFile,'r');this.tape(p.id).event({action:'prepare',...p,backingSha256:song.sha256,initialTuning:this.store.setting('tuning:'+this.party,{vocal:1,backing:.65,offset:0})});this.changed();return p;}
 control(action,position){check(this.live,'当前无人演唱');check(!this.live.desktop,'本机伴奏由电脑上的播放器控制');const p=this.live,now=Date.now();check(!p.duet||p.duet.partner,'请先分句并等待搭档上麦',409);const previous={...p};if(action==='play'&&p.playing||action==='pause'&&!p.playing)return;if(action==='play'||action==='seek'){const pos=action==='seek'?Number(position):this.position(now);check(Number.isFinite(pos)&&pos>=0&&pos<this.song.duration,'进度无效');p.epoch++;p.position=pos;p.at=now+700;p.playing=true;p.status='singing';p.prepared=true;}else if(action==='pause'){p.position=this.position(now);p.at=now;p.playing=false;p.status='paused';}else throw new Error('播放操作无效');if(action==='seek'&&previous.playing)this.history.push({...previous,at:now,playing:false});if(previous.playing)this.mixClock.end(previous.epoch,now);
  if(p.playing)this.mixClock.begin(p,this.store.setting('tuning:'+this.party,{}).offset);
  this.tape(p.id).event({action,...p,issuedAt:now});this.history.push({...p});this.store.run('UPDATE performances SET status=? WHERE id=?',p.status,p.id);this.changed();}
 position(at=Date.now()){if(!this.live)return 0;return Math.max(0,Math.min(this.song.duration,this.live.position+(this.live.playing?Math.max(0,at-this.live.at)/1000:0)));}
 current(){return this.live?{...this.live,positionNow:this.position(),duration:this.song.duration,delay:this.delay,recording:this.recording(this.live)}:null;}
 changed(){this.emit('state');}
 finish(reason='ended'){if(!this.live)return;const p={...this.live},finalPosition=this.position();this.live=null;this.mixClock.end(p.epoch,Date.now());this.holdUntil=Date.now()+this.delay+300;this.history.push({...p,playing:false,at:Date.now(),position:finalPosition,end:true});this.tape(p.id).event({action:'finish',at:Date.now(),reason});const summary=this.recording(p,true);this.store.run('UPDATE performances SET status=?,ended=?,manifest=? WHERE id=?',reason,Date.now(),JSON.stringify(summary),p.id);this.emit('recorded',p.id);this.changed();return p.id;}
 receive(user,meta,data,{backup=false}={}){
  const decoded=decodeInput(meta,data);check(Number.isFinite(meta.at)&&Math.abs(meta.at-Date.now())<86400000,'音频时间无效');
  if(meta.kind==='vocal'||meta.kind==='backing'){
   const p=this.store.get('SELECT * FROM performances WHERE id=? AND party=?',meta.performance,this.party);const partner=p&&p.user!==user;
   check(p&&(!partner||this.store.setting('duet:'+p.id,null)?.partner===user),'无权上传这次演唱',403);check(!p.ended||Date.now()-p.ended<86400000,'补传期限已过');
   if(meta.kind==='backing')check(this.store.get('SELECT filename FROM songs WHERE id=?',p.song)?.filename==='desktop-audio','当前未使用本机伴奏');
   // Older clients send numbered non-song frames while paused. Preserve
   // their sequence slots for repair without persisting private conversation.
   const contents=meta.kind==='vocal'&&meta.playing===false?Buffer.alloc(data.length):data;
   const tape=this.tape(p.id,partner);
   if(!backup&&!tape.onDurable)tape.onDurable=durable=>this.emit('receipt',user,p.id,durable);
   const fresh=meta.kind==='backing'?tape.writeBacking(meta,contents):tape.write(meta,contents);
   // The reliable upload may reach disk before the live socket. Dedupe
   // live frames separately, including those not eligible for public mixing.
   if(backup||this.playback?.id!==p.id)return;
   const liveKey=user+':'+meta.kind+':'+meta.seq;
   if(this.liveSeen){
    if(this.liveSeen.has(liveKey))return;
    this.liveSeen.add(liveKey);
   }else if(!fresh)return;
   const segment=meta.playing===true?this.history.find(h=>h.epoch===meta.epoch&&h.playing):this.history.findLast(h=>h.at<=meta.at);
   if(meta.playing!==false&&!this.store.membership(this.party,user).muted&&segment?.epoch===meta.epoch&&segment.playing){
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
   const member=this.store.membership(this.party,user);check(!member.muted,'已被禁言',403);let t=this.talkers.get(user);check(t&&t.until>Date.now(),'请先开启讲话',403);const pcm=Buffer.from(decoded.values.buffer);
   const seq=(this.talkSeq.get(t.stream)||0)+1;
   this.talkSeq.set(t.stream,seq);
   this.encoder.write(t.stream,pcm,{stream:t.stream,user,at:Date.now(),seq,talkSeq:seq,epoch:0,kind:'talk'});
  }else throw new Error('未知音频类型');
 }
 talk(user,enabled,continuous=false){if(!enabled||continuous&&(this.live?.user===user||this.live?.duet?.partner===user)){this.talkers.delete(user);return false;}const member=this.store.membership(this.party,user);check(!member.muted,'已被禁言',403);if(!['host','admin'].includes(member.role)&&this.live?.user!==user)check([...this.talkers.values()].filter(t=>!t.privileged).length<2||this.talkers.has(user),'当前已有两人讲话');let stream=this.talkStreams.get(user);if(stream===undefined){stream=this.nextStream++;this.talkStreams.set(user,stream);}const t=this.talkers.get(user)||{stream,privileged:['host','admin'].includes(member.role)||this.live?.user===user};t.until=Date.now()+(continuous&&(member.role==='host'||this.live?.user===user)?15000:2500);this.talkers.set(user,t);}
 tick(){const now=Date.now();for(const [u,t]of this.talkers)if(t.until<now)this.talkers.delete(u);
  this.mixClock.drain(now,(at,skip)=>{
   if(skip){this.seq+=skip;this.mixEpoch=null;}
   this.mix(at);
  });
 }
 mix(at){
  const p=[...this.history].reverse().find(h=>h.at<=at);if(!p||!p.playing||!p.desktop&&this.fd===undefined)return;if(this.mixEpoch!==p.id+':'+p.epoch){this.mixEpoch=p.id+':'+p.epoch;this.reverb.fill(0);this.limiter.reset();this.previousMix=undefined;this.fx={last:0,hp:0,low:0,env:0};}const pos=Math.max(0,Math.min(this.song.duration,p.position+(at-p.at)/1000));if(pos>=this.song.duration){if(this.live?.id===p.id&&this.live.epoch===p.epoch)this.finish();return;}
  const start=Math.round(pos*48000),back=Buffer.alloc(3840);if(!p.desktop)try{fs.readSync(this.fd,back,0,3840,start*4);}catch{return;}
  const desktopBack=new Float32Array(1920);if(p.desktop)for(let i=0;i<960;i++){const k=start+i,b=this.backingBlocks.get(p.epoch+':'+Math.floor(k/960));desktopBack[i*2]=b?.[(k%960)*2]||0;desktopBack[i*2+1]=b?.[(k%960)*2+1]||0;}const output=new Float32Array(1920),settings=this.store.setting('tuning:'+this.party,{}),gainV=settings.vocal??1,gainB=settings.backing??.65,gainG=!p.duet&&this.guideFd!==undefined?settings.guide??0:0,wet=settings.reverb??.15,threshold=10**((settings.threshold??-18)/20),ratio=settings.ratio??2,limit=settings.limit??.92;
  const previous=this.previousMix||{vocal:0,backing:0,guide:0,wet:0};const guide=Buffer.alloc(3840);if(this.guideFd!==undefined&&(gainG||(previous.guide||0)))try{fs.readSync(this.guideFd,guide,0,3840,start*4);}catch{}this.previousMix={vocal:gainV,backing:gainB,guide:gainG,wet};const hpA=Math.exp(-2*Math.PI*(settings.highpass??80)/48000),lowA=1-Math.exp(-2*Math.PI*250/48000),noise=(settings.noise??0)*.015;let sumSquares=0;
  const advance=Math.round(Math.max(-1000,Math.min(1000,Number(settings.offset)||0))*48);
  const segmentStart=Math.round(p.position*48000);
  for(let i=0;i<960;i++){
   const absolute=start+i+advance,block=absolute>=segmentStart?this.blocks.get(p.epoch+':'+Math.floor(absolute/960)):null,lead=block?.[absolute%960]||0;
   const second=p.duet&&absolute>=segmentStart?this.partnerBlocks.get(p.epoch+':'+Math.floor(absolute/960))?.[absolute%960]||0:0;
   const raw=p.duet?(lead+second)*Math.SQRT1_2:lead;let vocal=raw;
   this.fx.hp=hpA*(this.fx.hp+vocal-this.fx.last);this.fx.last=vocal;vocal=this.fx.hp;this.fx.low+=lowA*(vocal-this.fx.low);vocal+=this.fx.low*((10**((settings.low??0)/20))-1);vocal+=(vocal-this.fx.low)*((10**((settings.high??0)/20))-1);vocal*=10**((settings.mid??0)/40);
   if(noise){this.fx.noiseEnv=(this.fx.noiseEnv||0)+(.005)*(Math.abs(vocal)-(this.fx.noiseEnv||0));const desired=Math.min(1,Math.max(.12,(this.fx.noiseEnv/noise)**2));this.fx.gate=(this.fx.gate??1)+.001*(desired-(this.fx.gate??1));vocal*=this.fx.gate;}
   const peak=Math.abs(vocal),coefficient=peak>this.fx.env?1-Math.exp(-1/(48*(settings.attack??20))):1-Math.exp(-1/(48*(settings.release??120)));this.fx.env+=coefficient*(peak-this.fx.env);if(this.fx.env>threshold)vocal*=Math.pow(threshold/this.fx.env,1-1/ratio);
   const r=this.reverb[this.reverbPos],r2=this.reverb[(this.reverbPos+13001)%this.reverb.length];this.reverb[this.reverbPos]=vocal+r*.28;this.reverbPos=(this.reverbPos+1)%this.reverb.length;const blend=i/960;vocal=(vocal+(r+r2*.5)*(previous.wet+(wet-previous.wet)*blend))*(previous.vocal+(gainV-previous.vocal)*blend);sumSquares+=raw*raw;
   for(let c=0;c<2;c++){let v=(p.desktop?desktopBack[i*2+c]:back.readInt16LE(i*4+c*2)/32768)*(previous.backing+(gainB-previous.backing)*i/960)+guide.readInt16LE(i*4+c*2)/32768*((previous.guide||0)+(gainG-(previous.guide||0))*i/960)+vocal;output[i*2+c]=v;}
  }
  const currentBlock=Math.floor(start/960);for(const key of this.backingBlocks.keys()){const [epoch,k]=key.split(':').map(Number);if(epoch<p.epoch||epoch===p.epoch&&k<currentBlock-5)this.backingBlocks.delete(key);}for(const blocks of [this.blocks,this.partnerBlocks].filter(Boolean))for(const key of blocks.keys()){const [epoch,k]=key.split(':').map(Number);if(epoch<p.epoch||epoch===p.epoch&&k<currentBlock-55)blocks.delete(key);}
  const limited=this.limiter.process(output,Math.min(.92,limit));this.encoder.write(0,Buffer.from(limited.buffer),{stream:0,kind:'programme',partner:p.duet?.partner,performance:p.id,user:p.user,epoch:p.epoch,pos:Math.max(0,pos-this.limiter.lookahead/48000),originAt:at,at:Date.now(),seq:this.seq++,rms:Math.sqrt(sumSquares/960)});
 }
 close(){clearInterval(this.timer);this.finish('interrupted');for(const tape of this.tapes.values())tape.close();if(this.fd!==undefined)fs.closeSync(this.fd);if(this.guideFd!==undefined)fs.closeSync(this.guideFd);this.encoder.close();}
}
