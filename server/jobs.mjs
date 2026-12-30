import {AUDIO31,PRIMARY_ASR} from './asr-models.mjs';
import {aiSettings} from './ai-config.mjs';
import {temporarySeparationError,recoveryPlan} from './song-recovery.mjs';
import {alignWithRecovery,alignmentDetail,lyricQuality,mergeAlignment} from './lyric-alignment.mjs';
import {ensureLyricTiming,finishImportedLyrics,importedLyricDetail,recognitionRows,needsLrcWords} from './lyric-timing.mjs';
import {createLyricLookup,readEmbeddedTags,embeddedLyrics,titleBeforeArtist} from './lyric-lookup.mjs';
import {spawn} from 'node:child_process';
import {setPriority} from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {lookup} from 'node:dns/promises';
import {createHash} from 'node:crypto';
import {check} from './store.mjs';
import {deepseekReviewKey,reviewLyricsWithDeepSeek} from './deepseek-lyric-review.mjs';
import {MAIN_PRIORITY_FILE,syncMainMediaPriority} from './media-priority.mjs';
import {lowDiskError} from './storage-guard.mjs';
import {healthyFlac,referencePath,wavHeader,cleanupIntermediates} from './media-files.mjs';

export function command(exe,args,timeout=300000,env=process.env){return new Promise((resolve,reject)=>{const child=spawn(exe,args,{env,stdio:['ignore','pipe','pipe']});
 // A conversion that is already running when the room gets busy should
 // yield CPU to realtime audio. Priority is best effort, not a dependency.
 if(process.platform==='linux' && env.HAN_DEFER_EXPORTS==='1' && exe==='ffmpeg' && child.pid){
  try{setPriority(child.pid,10);}catch{/* process exited or priority unavailable */}
 }
 let out='',err='';child.stdout.on('data',b=>{if(out.length<2e6)out+=b;});child.stderr.on('data',b=>{if(err.length<16000)err+=b;});const timer=setTimeout(()=>child.kill('SIGKILL'),timeout);child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('close',code=>{clearTimeout(timer);code===0?resolve(out):reject(Object.assign(new Error(err||'处理失败'),{output:out,code}));});});}
export async function safeEndpoint(endpoint){const u=new URL(endpoint);check(u.protocol==='https:'&&!u.username&&!u.password&&!u.port,'AI地址需要使用标准HTTPS');const addresses=await lookup(u.hostname,{all:true});check(addresses.length&&addresses.every(({address:a})=>!(/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::|fc|fd|fe80|::ffff:)/i.test(a))),'AI地址不能指向内网');return u;}
export async function fileHash(file){const digest=createHash('sha256');for await(const block of fs.createReadStream(file))digest.update(block);return digest.digest('hex');}
export function readJob(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}}
export function writeJob(file,value){fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});const tmp=file+'.next-'+process.pid;fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600});fs.renameSync(tmp,file);}
export class Jobs{
 constructor(store,dir,onChange,helpers,deferHeavy=()=>false,storage={}){
  this.store=store;this.dir=dir;this.onChange=onChange;this.running=false;this.closed=false;
  this.helpers=helpers;
  this.deferHeavy=deferHeavy;
  this.guard=storage.guard||null;
  this.trackCache=storage.trackCache||null;
  this.shutdown=new AbortController();
  this.lookupLyrics=createLyricLookup();
  this.syncPriority();
  this.timer=setInterval(()=>{
   this.syncPriority();
   this.pump().catch(error=>console.error('歌曲后台任务:',error.message));
  },2000);
  this.timer.unref();
 }
 syncPriority(){
  if(typeof this.store?.all!=='function')return false;
  try{return syncMainMediaPriority(this.store,this.dir);}
  catch(error){console.warn('主媒体优先级:',error.code||error.name);return false;}
 }
 isActive(id){return !this.store.get?.('SELECT deleted_at FROM songs WHERE id=?',id)?.deleted_at;}
 status(s,detail){
  if(this.closed)return;
  // Repeated worker progress must not invalidate the catalogue for every room.
  const result=this.store.run('UPDATE songs SET detail=? WHERE id=? AND deleted_at IS NULL AND detail IS NOT ?',detail,s.id,detail);
  if(result.changes)this.onChange(s.party);
 }
 async convert(input,folder,extra=[]){let need=256*1024**2;try{need=Math.max(need,fs.statSync(input).size*3);}catch{}const lease=this.guard?.reserve('job-convert',need,{ttl:600000,note:'transcode'});if(this.guard&&!lease)throw lowDiskError();try{const output=await command(process.env.PYTHON||'python3',[fileURLToPath(new URL('./convert.py',import.meta.url)),input,folder,...extra],300000,{...process.env,HAN_MEDIA_DIR:this.dir});return JSON.parse(output.trim().split('\n').at(-1));}finally{if(lease)this.guard.release(lease.id);}}
 referenceOf(s,folder=null){return referencePath(s,folder||path.join(this.dir,'songs',s.id));}
 lowDetail(){return this.guard?.low()?'等待服务器释放空间':null;}
 async ensureSeparationWav(folder,sourceSha256){const wav=path.join(folder,'separation-source.wav'),flac=path.join(folder,'separation-source.flac');if(fs.existsSync(wav)){const info=wavHeader(wav);if(info)return wav;}const header=healthyFlac(flac,{rate:44100,channels:2,bits:16});if(!header)return null;const need=Math.max(64*1024**2,header.frames*4+8*1024**2);const lease=this.guard?.reserve('job-separation-wav',need,{ttl:300000,note:'decode reference wav'});if(this.guard&&!lease)throw lowDiskError();const temp=path.join(folder,'.separation-source.wav.'+process.pid+'.tmp');try{await command('ffmpeg',['-nostdin','-v','error','-y','-threads','1','-i',flac,'-map','0:a:0','-ar','44100','-ac','2','-c:a','pcm_s16le',temp],120000);const info=wavHeader(temp);if(!info||info.frames!==header.frames||info.channels!==2||info.rate!==44100)throw new Error('参考音频解码校验失败');fs.renameSync(temp,wav);return wav;}finally{try{fs.rmSync(temp,{force:true});}catch{}if(lease)this.guard.release(lease.id);}}
 localWorkerOnline(spool, maxAge){
  const heartbeat=readJob(path.join(spool,'worker.json'));
  return heartbeat&&heartbeat.state!=='stopping'&&Date.now()-heartbeat.updated<maxAge;
 }
 async prepareSeparation(s,folder,keyArgs){
  const spool=path.join(this.dir,'uvr-jobs'),jobFile=path.join(spool,s.id+'.json'),input=path.join(folder,'separation-source.wav');
  const sourceSha256=await fileHash(s.original);let job=readJob(jobFile);
  const validInput=job?.sourceSha256===sourceSha256&&fs.existsSync(input)&&job.inputSha256===await fileHash(input);
  const reusable=validInput&&['queued','running','ready'].includes(job.state);
  if(!reusable){
   if(!validInput){
    this.status(s,'正在解码原唱');
    if(!fs.existsSync(input)&&healthyFlac(path.join(folder,'separation-source.flac'),{rate:44100,channels:2,bits:16}))await this.ensureSeparationWav(folder,sourceSha256);
    else if(s.original&&fs.existsSync(s.original))await this.convert(s.original,folder,[...keyArgs,'--prepare-original']);
    else await this.ensureSeparationWav(folder,sourceSha256);
    if(!fs.existsSync(input))throw temporarySeparationError('原唱预处理暂未完成，等待自动恢复');
   }if(this.closed||!this.isActive(s.id))return null;
   const helperOnline=this.helpers?.online(s.party);
   if(!helperOnline&&!this.localWorkerOnline(spool,20000))throw temporarySeparationError('原唱分离服务暂未启动，等待自动恢复');
   job={version:1,song:s.id,state:'queued',created:Date.now(),inputSha256:await fileHash(input),sourceSha256,
    deferCpuUntil:helperOnline?Date.now()+12000:0};
   if(this.closed||!this.isActive(s.id))return null;
   writeJob(jobFile,job);
  }
  return job;
 }
 separationState(s,job){
  if(!job||job.song!==s.id)throw temporarySeparationError('分离任务记录丢失');
  if(job.state==='ready'||job.state==='cancelled')return job.state;
  if(job.state==='waiting_space'){
   return job.spaceStage==='cleaning'?'正在整理可回收缓存':job.spaceStage==='resuming'?'空间已恢复，等待继续处理':job.spaceStage==='admin'?'空间持续不足，需要管理员处理':'等待服务器释放空间';
  }
  if(job.state==='queued'&&job.spaceStage==='resuming')return '空间已恢复，等待继续处理';
  if(job.state==='failed')throw job.retryable===false?new Error(job.error||'原唱文件无法分离，请检查文件'):temporarySeparationError(job.error||'分离进程中断');
  if(this.guard?.low()&&job.state==='queued')return '等待服务器释放空间';
  const helperDetail=this.helpers?.progress(s.id);
  if(!helperDetail&&!this.helpers?.online(s.party)&&!this.localWorkerOnline(path.join(this.dir,'uvr-jobs'),30000)){
   throw temporarySeparationError('原唱分离服务已中断');
  }
  return helperDetail||(job.state==='queued'?'正在等待分离':
   '正在分离伴奏与人声'+(Number.isFinite(job.progress)?' · '+Math.round(Math.max(0,Math.min(1,job.progress))*100)+'%':''));
 }
  // The same job record is still the active attempt for a song that is still separating.
  // A 重新分离 reset replaces or removes the job file and re-queues the song.
  separationAttemptCurrent(s,job){
   const latest=readJob(path.join(this.dir,'uvr-jobs',s.id+'.json'));
   if(!job||!latest||latest.song!==s.id||latest.created!==job.created)return false;
   if(typeof this.store.get==='function'){
    const row=this.store.get('SELECT status FROM songs WHERE id=?',s.id);
    if(row&&row.status!=='separating')return false;
   }
   return true;
  }
 async finishSeparation(s,folder,job){
  if(this.closed||!this.isActive(s.id)||!this.separationAttemptCurrent(s,job))return null;
  const input=path.join(folder,'separation-source.wav'),jobFile=path.join(this.dir,'uvr-jobs',s.id+'.json');
  this.status(s,'正在生成播放音轨');const separated=path.join(folder,'separated');
  const backingFile=path.join(separated,'backing.wav'),guideFile=path.join(separated,'guide.wav');
  let meta;
  try{
   meta=await this.convert(backingFile,folder);
   if(this.closed||!this.isActive(s.id)||!this.separationAttemptCurrent(s,job))return null;
   const guide=await this.convert(guideFile,folder,['--guide']);
   if(this.closed||!this.isActive(s.id)||!this.separationAttemptCurrent(s,job))return null;
   if(Math.abs(meta.duration-guide.duration)>=.025){
    fs.rmSync(path.join(separated,'worker-cache.json'),{force:true});
    throw new Error('分离音轨长度不一致');
   }
  }catch(error){
   if(error.code===75)throw error;
   if(this.closed||!this.isActive(s.id)||!this.separationAttemptCurrent(s,job))return null;
   if(!fs.existsSync(backingFile)||!fs.existsSync(guideFile)||!fs.existsSync(path.join(separated,'worker-cache.json'))){
    writeJob(jobFile,{...job,state:'failed',retryable:true,error:'分离产物需重新生成'});
   }
   throw temporarySeparationError('生成播放音轨失败，稍后自动重试');
  }
  if(!this.separationAttemptCurrent(s,job))return null;
  const reference=healthyFlac(path.join(folder,'separation-source.flac'),{rate:44100,channels:2,bits:16})?path.join(folder,'separation-source.flac'):(fs.existsSync(input)?input:s.reference);
  this.store.run('UPDATE songs SET guide_ready=1,reference=? WHERE id=? AND deleted_at IS NULL',reference,s.id);
  try{
   const cleaned=cleanupIntermediates(folder,{...s,guide_ready:1,duration:(Number.isFinite(meta.duration)?meta.duration:s.duration)}, {reference});
   if(cleaned.bytes)fs.appendFileSync(path.join(this.dir,'storage','events.jsonl'),JSON.stringify({at:Date.now(),action:'separation-intermediates',song:s.id,...cleaned})+'\n',{mode:0o600});
  }catch{}
  return {...meta,sha256:job.sourceSha256};
 }
 // Do not let a long transcription request drain the desktop's work queue.
 // Keep at most two unclaimed inputs per eligible party, with a global cap.
 nextHelperInput(){
  if(!this.helpers?.online || this.closed || this.deferHeavy() || this.guard?.low())return null;
  const count=this.store.get("SELECT count(*) n FROM songs WHERE status='separating' AND deleted_at IS NULL");
  if(count.n>=6)return null;
  const pools=this.store.all("SELECT party,MIN(created) oldest FROM songs WHERE deleted_at IS NULL AND source_mode='original' AND status='queued' AND retry_at<=? GROUP BY party ORDER BY oldest",Date.now());
  for(const {party} of pools){
   if(!this.helpers.online(party))continue;
   const prepared=this.store.all("SELECT id FROM songs WHERE party=? AND status='separating' AND deleted_at IS NULL",party);
   const pending=prepared.filter(({id})=>{
    const job=readJob(path.join(this.dir,'uvr-jobs',id+'.json'));
    return job?.state==='queued'&&!this.helpers.ownsJob?.(id);
   });
   if(pending.length>=2)continue;
   const song=this.store.get("SELECT * FROM songs WHERE party=? AND deleted_at IS NULL AND source_mode='original' AND status='queued' AND retry_at<=? ORDER BY created,id LIMIT 1",party,Date.now());
   if(song)return song;
  }
  return null;
 }
 async pump(){
  if(this.closed||this.preparing)return;
  // Only the lyrics lane can overlap a prepare operation. No second
  // recognizer, key import, finish conversion, or duplicate claim.
  if(this.running&&!this.aligning)return;
  if(!this.deferHeavy()){
   const next=this.nextHelperInput();
   if(next){await this.processSong(next,null,true);return;}
  }
  if(this.running)return;
  const low=!!this.guard?.low();
  const separating=this.store.all("SELECT * FROM songs WHERE status='separating' AND deleted_at IS NULL ORDER BY created");
  for(const s of separating){
   if(s.retry_at>Date.now())continue;
   const job=readJob(path.join(this.dir,'uvr-jobs',s.id+'.json'));
   let detail;
   try{detail=this.separationState(s,job);}
   catch(error){this.failSong(s,error);this.onChange(s.party);continue;}
   // Keep observing running workers and terminal errors even while conversion
   // of completed tracks is deferred. Recheck after callbacks can start a song.
   if(detail==='ready'){
    if(this.deferHeavy())continue;
    if(low){if(s.detail!=='等待服务器释放空间')this.status(s,'等待服务器释放空间');continue;}
    await this.processSong(s,job);return;
   }
   if(detail==='cancelled'){
    if(this.isActive(s.id)){this.failSong(s,temporarySeparationError('分离任务已中止'));this.onChange(s.party);}
   }else if(s.detail!==detail){this.status(s,detail);}
  }
  // Leave queued rows and retry budgets untouched until the room is idle.
  // The process-level media lock still handles contention after this check.
  if(this.deferHeavy()||low)return;
  const pending=this.store.get("SELECT id,party FROM songs WHERE status='aligning' AND retry_at>0 AND retry_at<=? AND deleted_at IS NULL ORDER BY retry_at LIMIT 1",Date.now());
  if(pending){
   this.running=this.aligning=true;
   const forceKey='alignment-force:'+pending.id;
   try{
    await this.align(pending.id,{retry:!!this.store.setting(forceKey,false)});
    if(!this.closed&&this.store.get('SELECT status FROM songs WHERE id=?',pending.id)?.status!=='aligning')this.store.set(forceKey,false);
   }catch(error){
    if(!this.closed)this.rescheduleAlignment(pending.id,error);
   }finally{this.running=this.aligning=false;if(!this.closed)this.onChange(pending.party);}
   return;
  }
  const s=this.store.get("SELECT * FROM songs WHERE status='queued' AND deleted_at IS NULL AND retry_at<=? AND (source_mode IS NOT 'original' OR ?<4) ORDER BY created LIMIT 1",Date.now(),separating.length);
  if(s)await this.processSong(s);
 }
 async processSong(s,job,prefetch=false){
  const flag=prefetch?'preparing':'running';
  this[flag]=true;
  try{
   if(!job){
    const claim=this.store.run("UPDATE songs SET status='processing',detail='正在转换',retry_at=0 WHERE id=? AND status='queued' AND deleted_at IS NULL",s.id);
    if(claim?.changes===0)return;
    this.onChange(s.party);
   }
   const folder=path.join(this.dir,'songs',s.id);
   let meta,sourceTags;const labels={};
   if(job){meta=await this.finishSeparation(s,folder,job);}
   else{
    const key=fs.readdirSync(folder).filter(n=>n.startsWith('key.')).sort((a,b)=>fs.statSync(path.join(folder,b)).mtimeMs-fs.statSync(path.join(folder,a)).mtimeMs)[0];
    const keyArgs=key?['--key-file',path.join(folder,key)]:[];
    if(s.source_mode==='original'){
     const prepared=await this.prepareSeparation(s,folder,keyArgs);
     if(prepared&&!this.closed&&this.isActive(s.id))
      this.store.run("UPDATE songs SET status='separating',detail='正在等待分离' WHERE id=? AND deleted_at IS NULL",s.id);
     return;
    }
    // Older uploads can share a filename with the transcoder output, which drops metadata.
    if(!s.lyrics&&s.original&&/^backing\.(flac|m4a)$/i.test(path.basename(s.original))){
     sourceTags=await readEmbeddedTags(s.original,this.shutdown.signal,labels);
     if(this.closed||!this.isActive(s.id))return;
    }
    meta=await this.convert(s.original,folder,keyArgs);
   }
   if(this.closed||!meta||!this.isActive(s.id))return;
   let rows;
   try{rows=JSON.parse(s.timed||'[]');}catch{}
   if(Array.isArray(rows)&&rows.some(row=>row?.timingSource==='lrc')){
    const timed=finishImportedLyrics(rows,meta.duration);
    const settings=aiSettings(this.store,s.party);
    const enhance=(s.source_mode==='original'||this.referenceOf(s))&&settings.key&&!settings.disabled&&timed.some(needsLrcWords);
    this.store.run("UPDATE songs SET status=?,detail=?,duration=?,sha256=?,timed=?,processing_retries=0,alignment_retries=0,retry_at=? WHERE id=? AND deleted_at IS NULL",
     enhance?'aligning':'ready',enhance?'等待补齐逐字时间':importedLyricDetail(timed),meta.duration,meta.sha256,JSON.stringify(timed),enhance?Date.now():0,s.id);
    return;
   }
   if(!s.lyrics&&Array.isArray(rows)&&!rows.length){
    const decoded=path.join(folder,'decoded.audio');
    const source=fs.existsSync(decoded)?decoded:s.original;
    sourceTags??=source&&fs.existsSync(source)?await readEmbeddedTags(source,this.shutdown.signal,labels):[];
    let found=embeddedLyrics(sourceTags,meta.duration);
    if(this.closed||!this.isActive(s.id))return;
    let detail='暂无歌词，可手动导入';
    if(!found&&s.auto_lyrics===1&&process.env.HAN_LYRICS_LOOKUP!=='0'){
     this.status(s,'正在查找歌词');
     detail='未找到匹配歌词，可手动导入';
     try{
      const titleFirst=titleBeforeArtist(s.title,s.artist,labels);
      found=await this.lookupLyrics({title:s.title,artist:s.artist,duration:meta.duration,titleFirst},this.shutdown.signal);
     }catch{detail='歌词服务暂不可用，可手动导入';}
    }
    if(this.closed)return;
    // Text-only auto matches can use local vocal energy. Searching by
    // title alone never opts someone into a new paid upload of audio.
    if(found?.lyrics && found.timed?.length && found.timed.every(row=>row.estimated&&!row.manual&&row.timingSource!=='lrc') && !this.deferHeavy()){
     try{
      const ref=job?{...s,guide_ready:1,reference:referencePath(s,folder)||s.reference}:s;
      const activity=await this.lyricActivity(ref);
      if(activity){
       found.timed=ensureLyricTiming(recognitionRows(found.timed),meta.duration,{activity});
       found.detail='已匹配歌词，按人声活动估算时间';
      }
     }catch{/* A usable audio file must survive an unavailable analyser. */}
    }
    if(this.closed)return;
    // A failed search must never fail the playable audio or start a paid ASR job.
    this.store.run("UPDATE songs SET status='ready',detail=?,duration=?,sha256=?,lyrics=?,timed=?,processing_retries=0,alignment_retries=0,retry_at=0 WHERE id=? AND deleted_at IS NULL AND status IN ('processing','separating') AND lyrics IS ? AND timed IS ?",
     found?.detail||detail,meta.duration,meta.sha256,found?.lyrics||'',JSON.stringify(found?.timed||[]),s.id,s.lyrics,s.timed);
    return;
   }
   this.store.run("UPDATE songs SET status=?,detail=?,duration=?,sha256=?,processing_retries=0,alignment_retries=0,retry_at=? WHERE id=? AND deleted_at IS NULL",
    s.lyrics?'aligning':'ready',s.lyrics?'等待自动对齐歌词':'',meta.duration,meta.sha256,s.lyrics?Date.now():0,s.id);}
  catch(error){
   if(job&&!this.separationAttemptCurrent(s,job)){
    // 重新分离 replaced this attempt; leave the new queue entry untouched.
   }else if(error.code===75){
    // Slot contention never consumes a song's failure or retry budget.
    if(!this.closed)this.store.run('UPDATE songs SET status=?,detail=?,retry_at=? WHERE id=? AND deleted_at IS NULL',
      job?'separating':'queued','演唱或后台任务进行中，稍后自动转码',Date.now()+12000,s.id);
   }else if(error.code==='LOW_DISK'){
    // Disk pressure pauses work without spending the song's retry budget.
    if(!this.closed)this.store.run('UPDATE songs SET status=?,detail=?,retry_at=? WHERE id=? AND deleted_at IS NULL',
      job?'separating':'queued',this.lowDetail()||'等待服务器释放空间',Date.now()+12000,s.id);
   }else this.failSong(s,error);
  }
  finally{this[flag]=false;if(!this.closed)this.onChange(s.party);}
 }
 failSong(s,e){
   if(this.closed||!this.isActive(s.id))return;
   let info;
   try{info=JSON.parse(e.output?.trim().split('\n').at(-1)||'{}');}catch{}
   const retryable=info?.retryable||e.code==='EAGAIN'||e.code==='EIO'||e.code===null;
   const recovery=recoveryPlan(s,retryable&&!info?.missingKey?temporarySeparationError(e.message):e);
   if(recovery){
    this.store.run('UPDATE songs SET status=?,detail=?,retry_at=?,processing_retries=? WHERE id=? AND deleted_at IS NULL',
     recovery.status,recovery.detail,recovery.retryAt,recovery.retries,s.id);return;
   }
   this.store.run('UPDATE songs SET status=?,detail=? WHERE id=? AND deleted_at IS NULL',info?.missingKey?'needs_key':'failed',
    info?.error||(s.source_mode==='original'?String(e.message).slice(0,200):'音频处理失败，请检查格式后重试'),s.id);
 }
 rescheduleAlignment(songId,error){
  const song=this.store.get('SELECT * FROM songs WHERE id=? AND deleted_at IS NULL',songId);
  if(!song?.lyrics||song.status!=='aligning')return false;
  const tries=(song.alignment_retries||0)+1;
  const limitHit=/调用.*上限/.test(error.message);
  if(tries<3&&!limitHit){
   this.store.run("UPDATE songs SET detail=?,alignment_retries=?,retry_at=? WHERE id=?",
    `歌词处理遇到问题，将自动重试（${tries}/2）`,tries,Date.now()+tries*10000,songId);
   return true;
  }
  this.estimateLyrics(songId,limitHit?'识别额度不足，剩余时间已估算':'已尝试识别，剩余时间已估算');
  return false;
 }
 estimateLyrics(songId,reason=''){
  if(this.closed)return;const s=this.store.get('SELECT * FROM songs WHERE id=? AND deleted_at IS NULL',songId);if(!s?.lyrics||s.duration<=0||!['ready','aligning'].includes(s.status))return;
  const plain=s.lyrics.split(/\r?\n/).map(text=>text.trim()).filter(Boolean);let rows=[];try{rows=JSON.parse(s.timed);}catch{}
  if(rows.length!==plain.length||rows.some((r,i)=>r.text!==plain[i]))rows=plain.map(text=>({text,time:null,coverage:0,review:true,segments:[]}));
  const evidence=readJob(path.join(this.dir,'songs',s.id,'lyric-activity.json')),reference=readJob(path.join(this.dir,'songs',s.id,'reference-alignment.json'));
  rows=ensureLyricTiming(rows,s.duration,{activity:evidence,offset:(reference&&!reference.review?reference.offset:0)+(aiSettings(this.store,s.party).referenceOffset||0)});this.store.run("UPDATE songs SET timed=?,status='ready',detail=?,retry_at=0 WHERE id=? AND timed=? AND lyrics=? AND deleted_at IS NULL",JSON.stringify(rows),alignmentDetail(rows,{interrupted:reason}),s.id,s.timed,s.lyrics);this.onChange(s.party);return rows;
 }
 async align(songId,{retry=false}={}){
  const folder=path.join(this.dir,'songs',songId),lock=path.join(folder,'.lyric-align.lock');let fd,heartbeat;
  try{
   try{fd=fs.openSync(lock,'wx',0o600);}catch(error){
    if(error.code!=='EEXIST')throw error;
    const owner=Number(fs.readFileSync(lock,'utf8'));
    let abandoned=Date.now()-fs.statSync(lock).mtimeMs>20*60*1000;
    if(Number.isInteger(owner)&&owner>0&&owner!==process.pid){
     try{process.kill(owner,0);}catch(probe){if(probe.code==='ESRCH')abandoned=true;}
    }
    if(!abandoned)throw error;
    fs.unlinkSync(lock);
    fd=fs.openSync(lock,'wx',0o600);
   }
   fs.writeSync(fd,String(process.pid));heartbeat=setInterval(()=>{try{const now=new Date();fs.futimesSync(fd,now,now);}catch{}},30000);heartbeat.unref();
   const lease=this.guard?.reserve('job-align',128*1024**2,{ttl:900000,note:'lyrics alignment'});
   if(this.guard&&!lease){this.store.run("UPDATE songs SET status='aligning',detail=?,retry_at=? WHERE id=? AND deleted_at IS NULL",'等待服务器释放空间',Date.now()+12000,songId);return;}
   try{return await this.alignUnlocked(songId,{retry});}finally{if(lease)this.guard.release(lease.id);}
  }finally{
   clearInterval(heartbeat);if(fd!==undefined){try{if(fs.existsSync(lock)&&fs.statSync(lock).ino===fs.fstatSync(fd).ino)fs.unlinkSync(lock);}finally{fs.closeSync(fd);}}
  }
 }
 async lyricActivity(s){
  const folder=path.join(this.dir,'songs',s.id),vocal=path.join(folder,'guide.flac'),file=s.guide_ready&&fs.existsSync(vocal)?vocal:this.referenceOf(s,folder);
  if(!file||!fs.existsSync(file))return null;const stat=fs.statSync(file),source=file===vocal?'separated-vocal':'reference-energy',fingerprint=JSON.stringify([1,file,stat.size,stat.mtimeMs,source]),cache=path.join(folder,'lyric-activity.json'),prior=readJob(cache);
  if(prior?.fingerprint===fingerprint)return prior;
  const evidence=JSON.parse(await command(process.env.PYTHON||'python3',[fileURLToPath(new URL('./lyric_activity.py',import.meta.url)),file,source]));writeJob(cache,{...evidence,fingerprint});return evidence;
 }
 recordQwenCall(s){return this.store.transaction(()=>{check(!this.closed&&this.isActive(s.id),'歌词任务已停止');const usage=this.store.setting('ai-usage:'+s.party,{calls:0});this.store.set('ai-usage:'+s.party,{calls:usage.calls+1});});}
 async alignQwen(s,settings,{onSubmit,retry=false}={}){
  const folder=path.join(this.dir,'songs',s.id),vocal=path.join(folder,'guide.flac'),reference=this.referenceOf(s,folder);
  const source=s.source_mode==='original'&&s.guide_ready&&fs.existsSync(vocal)?vocal:reference;
  if(!source)throw new Error('原唱参考文件不存在');
  const sources=[{name:source===vocal?'vocal':'reference',file:source}];
  if(source===vocal&&reference&&path.resolve(source)!==path.resolve(reference))sources.push({name:'original',file:reference});
  const probe=JSON.parse(await command('ffprobe',['-v','error','-show_entries','format=duration','-of','json',source]));const referenceDuration=Math.min(1800,Number(probe.format?.duration)||s.duration);
  let alignment={offset:0,review:false};if(s.source_mode!=='original'){
   alignment=JSON.parse((await command(process.env.PYTHON||'python3',[fileURLToPath(new URL('./align_reference.py',import.meta.url)),folder,source])).trim());
  }
  let currentTimed=s.timed,best;const offset=(alignment.review?0:alignment.offset)+(settings.referenceOffset||0);let manualRows=[];try{manualRows=JSON.parse(s.timed);}catch{}
  const commit=rows=>{
   if(this.closed)throw Error('歌词任务已停止');best=rows.map(r=>alignment.review?{...r,review:true}:r);const next=JSON.stringify(best);
   const update=this.store.run('UPDATE songs SET timed=? WHERE id=? AND lyrics=? AND reference=? AND timed=? AND deleted_at IS NULL',next,s.id,s.lyrics,s.reference,currentTimed);
   if(!update.changes)throw Object.assign(Error('歌词已在处理中被修改，请重新对齐'),{code:'LYRIC_EDIT_CONFLICT'});currentTimed=next;
  };
  const prepare=async({source,file,start,end})=>{
   if(this.closed||!this.isActive(s.id))throw Object.assign(Error('歌词任务已停止'),{code:'LYRIC_STOPPED'});
   await command('ffmpeg',['-nostdin','-y','-v','error','-threads','1','-protocol_whitelist','file,pipe','-ss',String(start),'-i',source,'-t',String(end-start),'-map','0:a:0','-ar','16000','-ac','1','-af','loudnorm=I=-18:TP=-2:LRA=11','-c:a','pcm_s16le',file]);
  };
  const reviewKey=deepseekReviewKey(this.dir);
  const reviewSentences=reviewKey?options=>reviewLyricsWithDeepSeek({...options,key:reviewKey,prepare,folder:path.join(folder,'lyric-v2','deepseek-review')}):undefined;
  const result=await alignWithRecovery({folder,models:[AUDIO31,PRIMARY_ASR,AUDIO31],lyrics:s.lyrics,language:s.lyric_language||'auto',duration:s.duration,referenceDuration,offset,sources,manualRows,key:settings.key,keys:settings.keys||[],endpoint:settings.endpoint,signal:this.shutdown.signal,retry,reviewSentences,
   getActivity:()=>this.lyricActivity(s),
   onProgress:detail=>this.status(s,detail),onSubmit:onSubmit||(()=>this.recordQwenCall(s)),onBest:commit,
   prepare,match:async data=>{const input=path.join(folder,'lyric-match-input.json');fs.writeFileSync(input,JSON.stringify(data),{mode:0o600});return JSON.parse((await command(process.env.PYTHON||'python3',[fileURLToPath(new URL('./align_lyrics.py',import.meta.url)),input])).trim());}
  });
  if(this.closed)return;
  this.store.run("UPDATE songs SET status='ready',detail=? WHERE id=? AND lyrics=? AND timed=? AND deleted_at IS NULL",alignmentDetail(best||result.rows,{referenceReview:alignment.review,interrupted:result.warning}),s.id,s.lyrics,currentTimed);this.onChange(s.party);
 }
 async alignUnlocked(songId,{retry=false}={}){const s=this.store.get('SELECT * FROM songs WHERE id=? AND deleted_at IS NULL',songId);if(!s||!s.lyrics)return;const settings=aiSettings(this.store,s.party);const reference=this.referenceOf(s);
  if(!settings.key||!reference||settings.disabled){try{await this.lyricActivity(s);}catch{}this.estimateLyrics(songId,!settings.key?'未配置识别服务，已生成估算时间':!reference?'未提供原唱，已生成估算时间':'识别服务已停用，已生成估算时间');return;}
  const spent=this.store.setting('ai-usage:'+s.party,{calls:0});
  this.store.run("UPDATE songs SET status='aligning',detail='正在对齐歌词',retry_at=0 WHERE id=? AND deleted_at IS NULL",s.id);this.onChange(s.party);
  try{if(settings.provider==='qwen-filetrans'){
   await this.alignQwen(s,settings,{retry});
   const saved=!this.closed&&this.store.get('SELECT timed FROM songs WHERE id=?',s.id);
   if(saved&&lyricQuality(JSON.parse(saved.timed)).missing)this.estimateLyrics(s.id);
   return;
  }
   let old=[];
   try{old=recognitionRows(JSON.parse(s.timed));}catch{}
   const hasImported=old.some(row=>row.timingSource==='lrc');
   const url=await safeEndpoint(settings.endpoint||'https://api.openai.com/v1/audio/transcriptions');const ref=path.join(this.dir,'songs',s.id,'reference.mp3');await command('ffmpeg',['-nostdin','-y','-v','error','-protocol_whitelist','file,pipe','-format_whitelist','aac,ac3,aiff,amr,ape,asf,au,caf,dsf,dts,eac3,flac,iff,matroska,webm,mov,mp3,ogg,tta,wav,wv','-i',reference,'-map','0:a:0','-t','1800','-ar','16000','-ac','1','-b:a','64k',ref]);const alignment=JSON.parse((await command(process.env.PYTHON||'python3',[fileURLToPath(new URL('./align_reference.py',import.meta.url)),path.dirname(ref),ref])).trim());const cacheKey=createHash('sha256').update(fs.readFileSync(ref)).update(s.lyrics).update(settings.model||'whisper-1').update(settings.endpoint||'default').update(String(settings.referenceOffset||0)).digest('hex');const cache=this.store.setting('alignment-cache:'+s.id,{});if(!hasImported&&!retry&&cache.key===cacheKey&&Array.isArray(cache.lines)&&!lyricQuality(cache.lines).missing){this.store.run("UPDATE songs SET timed=?,status='ready',detail='已载入歌词缓存' WHERE id=? AND deleted_at IS NULL",JSON.stringify(cache.lines),s.id);this.onChange(s.party);return;}const form=new FormData();form.set('file',new Blob([fs.readFileSync(ref)],{type:'audio/mpeg'}),'reference.mp3');form.set('model',settings.model||'whisper-1');form.set('response_format','verbose_json');form.append('timestamp_granularities[]','word');form.set('prompt',s.lyrics.slice(0,1000));check(spent.calls<(settings.maxCalls||30),'本场AI调用次数已到上限');this.store.set('ai-usage:'+s.party,{calls:spent.calls+1});const response=await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+settings.key},body:form,redirect:'error',signal:AbortSignal.timeout(180000)});check(response.ok,'AI对齐失败，请检查服务、模型和额度');const data=await response.json();fs.writeFileSync(path.join(this.dir,'songs',s.id,'alignment-source.json'),JSON.stringify(data));const words=(Array.isArray(data.words)?data.words:[]).filter(word=>typeof word.word==='string'&&Number.isFinite(word.start)&&Number.isFinite(word.end)&&word.start>=0&&word.end>=word.start&&word.end<=1800);check(words.length,'服务未返回逐词时间戳，请使用支持该能力的模型');const norm=x=>x.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');let text='',times=[];for(const word of words){const w=norm(word.word||'');for(let i=0;i<w.length;i++){text+=w[i];times.push(Number(word.start)+(Number(word.end)-Number(word.start))*i/w.length);}}
   let cursor=0;let timed=s.lyrics.split(/\r?\n/).map(line=>line.trim()).filter(Boolean).map(line=>{const needle=norm(line),index=needle?text.indexOf(needle,cursor):-1;if(index<0)return {text:line,time:null,review:true};cursor=index+needle.length;const time=times[index]+(alignment.review?0:alignment.offset)+(settings.referenceOffset||0);return Number.isFinite(time)&&time>=0&&time<=s.duration?{text:line,time,review:!!alignment.review}:{text:line,time:null,review:true};});
   if(old.some(needsLrcWords)){
    const input=path.join(path.dirname(ref),'lyric-match-input.json');
    fs.writeFileSync(input,JSON.stringify({lyrics:s.lyrics,words,duration:s.duration,offset:(alignment.review?0:alignment.offset)+(settings.referenceOffset||0)}),{mode:0o600});
    timed=JSON.parse((await command(process.env.PYTHON||'python3',[fileURLToPath(new URL('./align_lyrics.py',import.meta.url)),input])).trim());
   }
   const base=timed.map((row,i)=>old[i]?.text===row.text?old[i]:{text:row.text,time:null});
   const merged=mergeAlignment(base,timed).rows;
   this.store.run('UPDATE songs SET timed=? WHERE id=? AND lyrics=? AND deleted_at IS NULL',JSON.stringify(merged),s.id,s.lyrics);
   if(lyricQuality(merged).missing)throw new Error('部分歌词未识别到时间');
   if(!hasImported)this.store.set('alignment-cache:'+s.id,{key:cacheKey,lines:merged,alignment});
   this.estimateLyrics(s.id,alignment.review?'原唱与伴奏版本需核对':'');
  }catch(error){
   if(this.closed)return;
   if(error.code==='ASR_PENDING'){
    this.store.run("UPDATE songs SET status='aligning',detail='云端识别仍在处理，稍后继续查询原任务',retry_at=? WHERE id=? AND deleted_at IS NULL",Date.now()+10000,s.id);
   }else{
    this.rescheduleAlignment(s.id,error);
   }
  }finally{
   if(!this.closed)this.onChange(s.party);
  }
 }
 close(){this.closed=true;this.shutdown.abort();clearInterval(this.timer);try{fs.rmSync(path.join(this.dir,MAIN_PRIORITY_FILE),{force:true});}catch{}}
}
