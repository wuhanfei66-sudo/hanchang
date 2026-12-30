import {cachedMaster,masterInput} from './record-cache.mjs';
import {songAudioDir} from './pitch.mjs';
import {captureInfo} from './pcm.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {check} from './store.mjs';
import {command} from './jobs.mjs';
import {recordingExpired,recordingExpiry,RECORDING_RETENTION_HOURS} from '../shared/recording-policy.mjs';
import {installRecordingMedia} from './recording-media.mjs';
import {markRecordingAccess} from './recording-inuse.mjs';

const columns='p.id,p.party,p.user,p.song,p.status,p.started,p.ended,p.manifest,p.recording_deleted_at,p.semitones,u.name,u.avatar,s.title,s.duration,s.filename';
const joined='FROM performances p JOIN users u ON u.id=p.user JOIN songs s ON s.id=p.song';
const uuid=/^[a-f0-9-]{36}$/i;
export function installRecordings(app,{store,dataDir,deferExports=()=>false,guard=null}){
 const running=new Map(),timers=new Map(),queue=[];
 let busy=false,closed=false;
 function schedule(id,delay=650){
  if(closed)return;
  clearTimeout(timers.get(id));
  timers.set(id,setTimeout(()=>{
   timers.delete(id);
   try{
    const p=store.get('SELECT '+columns+' '+joined+' WHERE p.id=?',id);
    if(!p?.ended||recordingExpired(p))return;
    const info=summary(p);
    if(!info.downloadable||cachedMaster(dataDir,p))return;
    if(!info.complete&&Date.now()-p.ended<5000){schedule(id);return;}
    if(running.has(id)){
     running.get(id).catch(()=>schedule(id));
     return;
    }
    const stat=fs.statfsSync(dataDir);
    if(stat.bavail*stat.bsize<3*1024**3||info.seconds>900)return;
    if(guard&&(guard.low()||!guard.canReserve(256*1024**2))){schedule(id,30000);return;}
    if(deferExports()){schedule(id,15000);return;}
    prepare(p,true).catch(error=>{
     if(error.deferred)schedule(id,15000);
    }); // foreground retry remains available
   }catch{/* recording removed */}
  },delay).unref());
 }
 async function pump(){
  if(busy||closed||!queue.length)return;
  busy=true;
  const {p,resolve,reject}=queue.shift();
  try{
   check(!recordingExpired(p),'录音已过期',410);
   const ready=cachedMaster(dataDir,p)||await render(p);
   // Discard any result overtaken by a repair upload or settings change.
   check(cachedMaster(dataDir,p)?.revision===ready.revision,'录音正在补传，请稍后重试',409);
   resolve(ready);
  }catch(e){reject(e);}
  finally{running.delete(p.id);busy=false;pump();}
 }
 function access(user){return {sql:"(p.user=? OR ?=1 OR EXISTS(SELECT 1 FROM members m WHERE m.party=p.party AND m.user=? AND m.role='admin' AND NOT EXISTS(SELECT 1 FROM settings WHERE key='member-room:'||p.party)))",args:[user.id,store.setting('admin-user:'+user.id,false)?1:0,user.id]};}
 function performance(req){check(uuid.test(req.params.performance),'录音不存在',404);const scope=access(req.user);const row=store.get(`SELECT ${columns} ${joined} WHERE p.id=? AND ${scope.sql}`,...[req.params.performance,...scope.args]);check(row&&(!req.params.party||req.params.party===row.party),'无权下载这段录音',403);return row;}
 function summary(p){let m={};try{m=JSON.parse(p.manifest);}catch{}const folder=path.join(dataDir,'recordings',p.id);const vi=captureInfo(folder),bi=captureInfo(folder,'backing'),vocal=vi.file,backing=bi.file;const size=fs.existsSync(vocal)?fs.statSync(vocal).size:0;
  const ready=p.ended&&size&&!recordingExpired(p)?cachedMaster(dataDir,p):null;
  const missing=(m.missing||0)+(m.partner?.missing||0)+(m.backing?.missing||0);
  return {id:p.id,party:p.party,user:p.user,song:p.song,name:p.name,title:p.title,started:p.started,ended:p.ended,status:p.status,avatar:p.avatar||null,captureFormat:vi.format,seconds:size/(48000*vi.bytes*vi.channels)||(m.expected||0)*.02,expiresAt:recordingExpiry(p),expired:recordingExpired(p),complete:!!m.captureComplete&&!missing,missing,
   alignment:ready?.alignment||null,mixReady:!!ready?.files['mix.mp3'],mixPending:running.has(p.id)||timers.has(p.id),
   downloadable:!!p.ended&&size>0&&!recordingExpired(p),hasBacking:p.filename==='desktop-audio'?fs.existsSync(backing)&&fs.statSync(backing).size>0:fs.existsSync(path.join(songAudioDir(dataDir,p.song,p.semitones),'backing.flac'))};}
 function list(req,res){const scope=access(req.user),where=[scope.sql],args=[...scope.args];if(req.params.party){where.push('p.party=?');args.push(req.params.party);}const q=String(req.query.q||'').trim().slice(0,100),singer=String(req.query.singer||'');if(q){where.push('instr(lower(s.title),lower(?))>0');args.push(q);}if(singer){check(uuid.test(singer),'演唱者无效');where.push('p.user=?');args.push(singer);}const page=Math.max(1,Math.min(10000,Number.parseInt(req.query.page,10)||1)),size=20;const filter=where.join(' AND ');const total=store.get(`SELECT COUNT(*) n ${joined} WHERE ${filter}`,...args).n;const items=store.all(`SELECT ${columns} ${joined} WHERE ${filter} ORDER BY p.started DESC,p.id LIMIT ? OFFSET ?`,...args,size,(page-1)*size).map(summary);const singers=store.all(`SELECT DISTINCT p.user id,u.name ${joined} WHERE ${scope.sql} ORDER BY u.name,p.user`,...scope.args);res.set('Cache-Control','no-store').json({items,singers,total,page,pages:Math.max(1,Math.ceil(total/size))});}
 async function prepare(p,background=false){
  const hit=cachedMaster(dataDir,p);
  if(hit)return hit;
  if(running.has(p.id))return running.get(p.id);
  check(queue.length<16,'录音准备队列已满，请稍后重试',429);
  const job=new Promise((resolve,reject)=>queue[background?'push':'unshift']({p,resolve,reject}));
  running.set(p.id,job);
  pump();
  return job;
 }
 function deferred(){
  return Object.assign(new Error('当前正在演唱或处理其他媒体，请稍后再试'),{status:409,deferred:true});
 }
 async function render(p){
  if(deferExports())throw deferred();
  const lease=guard?.reserve('recording-export',256*1024**2,{ttl:900000,emergency:true,note:p.id});
  if(guard&&!lease)throw Object.assign(new Error('服务器正在整理空间，录音稍后自动准备'),{status:409,deferred:true});
  try{
   const input=masterInput(p);
   const text=await command(process.env.RECORDING_PYTHON||process.env.PYTHON||'python3',
    [fileURLToPath(new URL('./record_export.py',import.meta.url)),dataDir,JSON.stringify(input)],300000);
   return JSON.parse(text.trim().split('\n').at(-1));
  }catch(e){
   if(e.code===75)throw deferred();
   if(e.output?.trim())try{const result=JSON.parse(e.output.trim().split('\n').at(-1));throw Object.assign(new Error(result.error),{status:409});}catch(inner){if(inner.status)throw inner;}
   throw Object.assign(new Error('录音暂未准备好，请稍后重试'),{status:409});
  }finally{if(lease)guard.release(lease.id);}
 }
 async function file(req,res){
  const p=performance(req),info=summary(p);check(!recordingExpired(p),'录音已超过72小时保留期，无法下载',410);check(info.downloadable,p.ended?'这段演唱尚未收到人声':'演唱结束后即可下载',409);const folder=path.join(dataDir,'recordings',p.id),file=req.params.file;check(['mix.mp3','mix.flac','vocal-original.wav','vocal-aligned.flac','vocal-original.flac','backing.flac','vocal-original.pcm','timing.jsonl','manifest.json'].includes(file),'文件不存在',404);
  res.set('Cache-Control','private, no-store');
  if(file==='manifest.json')return res.json({performance:{...p,manifest:undefined},recording:JSON.parse(p.manifest||'{}')});
  let source;
  if(['mix.mp3','mix.flac','vocal-original.wav','vocal-aligned.flac','vocal-original.flac'].includes(file)||file==='backing.flac'&&p.filename==='desktop-audio'){const ready=await prepare(p);check(ready.files[file],'这段演唱没有播放伴奏，请下载原始人声',409);source=path.join(folder,'download-v2',ready.files[file]);}
  else source=file==='backing.flac'?path.join(songAudioDir(dataDir,p.song,p.semitones),file):file==='vocal-original.pcm'?captureInfo(folder).file:path.join(folder,file);
  check(!recordingExpired(p),'录音已超过72小时保留期，无法下载',410);check(source&&fs.existsSync(source),'录音文件尚未就绪',404);
  if(file!=='manifest.json'&&!file.endsWith('.jsonl'))markRecordingAccess(folder,res);
  const label={'mix.mp3':'合成录音.mp3','mix.flac':'无损混音.flac','vocal-original.wav':'原始人声.wav','vocal-aligned.flac':'对齐人声.flac','vocal-original.flac':'原始人声.flac','backing.flac':'伴奏.flac','vocal-original.pcm':'原始人声.pcm','timing.jsonl':'时间记录.jsonl'}[file];const stamp=new Date(p.started).toISOString().replace(/[:.]/g,'-').slice(0,19);const name=`${p.name}-${p.title}-${stamp}-${label}`.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_');res.download(source,name);
 }
 app.get('/api/recordings/:performance/sync',async(req,res)=>{const p=performance(req);check(!recordingExpired(p),'录音已超过72小时保留期',410);check(summary(p).downloadable,'录音尚未就绪',409);const result=await prepare(p);res.set('Cache-Control','no-store').json(result.alignment);});
 app.post('/api/recordings/:performance/alignment',(req,res)=>{const p=performance(req);check(!recordingExpired(p),'录音已超过72小时保留期',410);check(summary(p).downloadable,'录音尚未就绪',409);check(!running.has(p.id),'录音正在生成，请稍候',409);const mode=req.body.mode;check(['auto','manual','original'].includes(mode),'同步模式无效');const offsetMs=req.body.offsetMs===undefined?0:Number(req.body.offsetMs);check(Number.isFinite(offsetMs)&&offsetMs>=-2000&&offsetMs<=2000,'人声提前量需在-2000到2000毫秒');const settings={mode,offsetMs:Math.round(offsetMs)};
  if(mode==='manual'&&req.body.partnerOffsetMs!==undefined){
   const partner=req.body.partnerOffsetMs;
   check(typeof partner==='number'&&Number.isFinite(partner)&&Math.abs(partner)<=2000,'合唱搭档提前量需在-2000到2000毫秒');
   check(fs.existsSync(path.join(dataDir,'recordings',p.id,'partner','capture-format.json')),'这段录音没有搭档分轨');
   settings.partnerOffsetMs=Math.round(partner);
  }
  const file=path.join(dataDir,'recordings',p.id,'alignment-settings.json'),tmp=file+'.next';
  fs.writeFileSync(tmp,JSON.stringify(settings),{mode:0o600});fs.renameSync(tmp,file);schedule(p.id);res.json({ok:true});});
 installRecordingMedia(app,{store,dataDir,performance,summary,prepare});
 app.get('/api/recordings',list);
 app.get('/api/recordings/:performance/:file',file);
 app.get('/api/parties/:party/recordings',list);
 app.get('/api/parties/:party/recordings/:performance/:file',file);
 return {schedule,close(){closed=true;for(const timer of timers.values())clearTimeout(timer);for(const job of queue.splice(0))job.reject(new Error('服务正在退出'));}};
}
