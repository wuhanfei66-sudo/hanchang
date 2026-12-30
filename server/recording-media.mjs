import fs from 'node:fs/promises';
import {closeSync,fstatSync,openSync,writeSync} from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import express from 'express';
import {check} from './store.mjs';
import {songAudioDir} from './pitch.mjs';
import {recordingExpired,recordingExpiry} from '../shared/recording-policy.mjs';
import {normalizeMovieDesign,validMovieLayout} from '../shared/mv-design.mjs';
import {masterRevision} from './record-cache.mjs';
import {activeMovieLease,movieInput,claimMovie,initMovies,maxMovieBytes,movie,movieCommand,movieFolder,queueMovie,returnMovie,uploadChunk} from './mv-jobs.mjs';
import {markRecordingAccess} from './recording-inuse.mjs';

function backgroundImage(value) {
 if (typeof value!=='string'||value.length>400000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value))return null;
 const bytes=Buffer.from(value.slice(23),'base64');
 if (bytes.length<12||bytes.readUInt16BE(0)!==0xffd8||bytes.readUInt16BE(bytes.length-2)!==0xffd9)return null;
 for(let at=2;at+5<bytes.length;){
  if(bytes[at]!==0xff)return null;
  const type=bytes[at+1],length=bytes.readUInt16BE(at+2);
  if(length<2||at+2+length>bytes.length)return null;
  if(type===0xc0||type===0xc2){
   if(length<8)return null;
   const height=bytes.readUInt16BE(at+5),width=bytes.readUInt16BE(at+7);
   return width&&height&&width<=1280&&height<=1280?bytes:null;
  }
  if(type===0xda||type===0xd9)return null;
  at+=2+length;
 }
 return null;
}

export function installRecordingMedia(app,{store,dataDir,performance,summary,prepare}){
 initMovies(store);
 const passes=new Map();
 const folder=p=>path.join(dataDir,'recordings',p.id);
 const valid=p=>{
  check(!recordingExpired(p),'录音已超过72小时保留期',410);
  check(summary(p).downloadable,'演唱结束并保存录音后即可操作',409);
 };
 const ticket=(p,file,filename,type,lease=null)=>{
  const now=Date.now();
  for(const [key,value] of passes)if(value.until<=now)passes.delete(key);
  if(passes.size>=512)passes.delete(passes.keys().next().value);
  const key=randomBytes(32).toString('base64url');
  passes.set(key,{performance:p.id,file,filename,type,lease,until:Math.min(recordingExpiry(p),now+(lease?10:45)*60000)});
  return 'recording-media/'+key;
 };
 const title=p=>`${p.name}-${p.title}-${new Date(p.started).toISOString().slice(0,19)}`.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_');
 app.get('/api/recording-media/:token',(req,res)=>{
  const pass=passes.get(req.params.token);
  check(pass&&pass.until>Date.now(),'试听或下载链接已过期，请重新打开录音',404);
  const saved=store.get('SELECT ended,recording_deleted_at FROM performances WHERE id=?',pass.performance);
  check(saved&&!recordingExpired(saved),'录音已过期',410);
  if(pass.lease){
   const live=store.get(`SELECT 1 FROM recording_movies WHERE performance=? AND lease=? AND expires>? AND status='local-ready'`,pass.performance,pass.lease,Date.now());
   check(live,'本地任务已失效',409);
  }
  res.set('Cache-Control','private, no-store').type(pass.type);
  const folder=path.join(dataDir,'recordings',pass.performance);
  if(path.resolve(pass.file).startsWith(path.resolve(folder)+path.sep))markRecordingAccess(folder,res);
  if(req.query.download==='1')res.download(pass.file,pass.filename);
  else res.sendFile(pass.file);
 });
 app.post('/api/recordings/:performance/preview',async(req,res)=>{
  const p=performance(req);valid(p);
  const track=req.body?.track||'mix';
  check(['mix','vocal','backing'].includes(track),'音轨无效');
  const ready=track==='backing'&&p.filename!=='desktop-audio'?null:await prepare(p);
  valid(p);
  let choice=track==='backing'?'backing.flac':track==='mix'&&ready.files['mix.mp3']?'mix.mp3':'vocal-original.flac';
  const file=choice==='backing.flac'&&p.filename!=='desktop-audio'
   ?path.join(songAudioDir(dataDir,p.song,p.semitones),choice)
   :ready.files[choice]&&path.join(folder(p),'download-v2',ready.files[choice]);
  check(file&&await fs.stat(file).then(s=>s.isFile(),()=>false),'这段录音没有可试听的伴奏',409);
  res.set('Cache-Control','no-store').json({route:ticket(p,file,title(p)+'-'+choice,choice.endsWith('.mp3')?'audio/mpeg':'audio/flac'),
   label:choice==='mix.mp3'?'混音':track==='backing'?'伴奏':'原始人声'});
 });
 const context=req=>{
  const p=performance(req),layout=req.params.layout;
  valid(p);check(validMovieLayout(layout),'MV 版式无效',400);
  const suffix={wide:'横屏',portrait:'竖屏'}[layout]||'自定义';
  const dir=movieFolder(dataDir,p.id,layout),name=title(p)+'-'+suffix+'MV.mp4';
  return {p,layout,dir,name};
 };
 const asset=ctx=>path.join(ctx.dir,'finished.mp4');
 function report(ctx,task){
  if(!task)return {status:'idle'};
  if(task.status==='ready')return {status:'ready',layout:ctx.layout,route:ticket(ctx.p,asset(ctx),ctx.name,'video/mp4')};
  const status=task.status==='rendering'?'running':task.status.startsWith('local-')?'local':task.status;
  return {status,layout:ctx.layout,error:task.error,canClaim:['queued','running'].includes(status)};
 }
 const base='/api/recordings/:performance/mv/:layout';
 app.get('/api/recordings/:performance/movies',(req,res)=>{
  const p=performance(req);valid(p);
  const jobs=store.all('SELECT layout,status,design FROM recording_movies WHERE performance=? ORDER BY updated DESC',p.id);
  res.set('Cache-Control','no-store').json({jobs:jobs.map(({layout,status,design})=>({
   layout,status,ratio:design?JSON.parse(design).ratio:layout==='wide'?'16:9':'9:16',
  }))});
 });
 app.get(base,(req,res)=>{
  const ctx=context(req);
  res.set('Cache-Control','no-store').json(report(ctx,movie(store,ctx.p.id,ctx.layout)));
 });
 app.get('/api/recordings/:performance/mv-:layout.mp4',(req,res)=>{
  const ctx=context(req);
  check(movie(store,ctx.p.id,ctx.layout)?.status==='ready','请先生成这版 MV',409);
  res.set('Cache-Control','private, no-store').type('video/mp4').download(asset(ctx),ctx.name);
 });
 app.post(base,async(req,res)=>{
  let ctx=context(req),design=null;
  if(req.body?.design){
   design=normalizeMovieDesign(req.body.design);
   check(design,'请输入 1:3 至 3:1 之间的有效画面比例',400);
   check(!!ctx.p.avatar||req.body.avatarConfirmed===true,'当前未上传头像，是否继续生成？',409);
   const bytes=design.background==='image'?backgroundImage(req.body.image):null;
   check(design.background!=='image'||bytes,'背景图无效，请重新选择图片',400);
   const source=movieInput(store,ctx.p.id);
   const revision=masterRevision(dataDir,source);
   const key=createHash('sha256').update(JSON.stringify([
    design,source.avatar||'',source.name,source.title,source.lyrics,source.timed,revision
   ])).update(bytes||'').digest('hex').slice(0,24);
   const layout='design-'+key,dir=movieFolder(dataDir,ctx.p.id,layout);
   ctx={...ctx,layout,dir};
   if(bytes){
    await fs.mkdir(dir,{recursive:true,mode:0o700});
    const file=path.join(dir,'background.jpg'),temp=file+'.'+randomBytes(8).toString('hex');
    try{await fs.writeFile(temp,bytes,{mode:0o600});await fs.rename(temp,file);}
    finally{await fs.rm(temp,{force:true});}
   }
  }else check(!ctx.layout.startsWith('design-'),'请从 MV 编辑器提交版式',400);
  const task=queueMovie(store,ctx.p.id,ctx.layout,design);
  res.status(task.status==='ready'?200:202).json(report(ctx,task));
 });
 app.post(base+'/local',(req,res)=>{
  const ctx=context(req);
  check(ctx.p.ended>0,'这首歌唱完并保存后即可在本机生成',409);
  const lease=claimMovie(store,ctx.p,ctx.layout,req.user.id);
  res.status(202).json({lease});
 });
 const local=req=>{
  const ctx=context(req);
  return {...ctx,task:activeMovieLease(store,ctx.p,ctx.layout,req)};
 };
 const incoming=ctx=>path.join(ctx.dir,'incoming-'+ctx.task.lease.slice(0,24)+'.mp4');
 app.post(base+'/local/status',async(req,res)=>{
  const ctx=local(req);
  if(ctx.task.status!=='local-ready')return res.json({status:'preparing'});
  const plan=JSON.parse(await fs.readFile(path.join(ctx.dir,'plan.json'),'utf8'));
  const config=JSON.parse(await fs.readFile(path.join(ctx.dir,'request.json'),'utf8'));
  res.set('Cache-Control','no-store').json({status:'ready',plan,
   audio:ticket(ctx.p,config.audio,'录音.flac','audio/flac',ctx.task.lease),
   photo:ticket(ctx.p,config.photo,'头像.png','image/png',ctx.task.lease),
   background:config.background ? ticket(ctx.p,config.background,'背景.jpg','image/jpeg',ctx.task.lease) : null});
 });
 app.put(base+'/local/chunk',express.raw({type:'application/octet-stream',limit:uploadChunk,inflate:false}),async(req,res)=>{
  const ctx=local(req);
  check(ctx.task.status==='local-ready','请等待录音准备完成',409);
  const offset=Number(req.query.offset),body=req.body;
  check(Number.isSafeInteger(offset)&&offset>=0&&Buffer.isBuffer(body)&&body.length>0&&offset+body.length<=maxMovieBytes,'视频分片无效',400);
  const file=incoming(ctx);
  const handle=openSync(file,'a+',0o600);
  try{
   check(fstatSync(handle).size===offset,'视频上传进度已变化',409);
   for(let written=0;written<body.length;){
    const count=writeSync(handle,body,written,body.length-written);
    check(count>0,'写入失败，请重试',507);
    written+=count;
   }
  }finally{closeSync(handle);}
  res.json({offset:offset+body.length});
 });
 app.post(base+'/local/complete',async(req,res)=>{
  const ctx=local(req);
  check(ctx.task.status==='local-ready','请等待录音准备完成',409);
  const file=incoming(ctx);
  check((await fs.stat(file).catch(()=>({size:0}))).size>=512,'没有收到视频',422);
  const checking=store.run(`UPDATE recording_movies SET status='local-checking' WHERE performance=? AND layout=? AND lease=? AND status='local-ready'`,ctx.p.id,ctx.layout,ctx.task.lease);
  check(checking.changes===1,'视频正在校验，请稍等',409);
  try{
   const result=await movieCommand('ffprobe',['-v','error','-protocol_whitelist','file','-f','mov','-show_entries','format=duration:stream=codec_type,codec_name,width,height','-of','json',file],{timeout:20000});
   const info=JSON.parse(result),vf=info.streams.find(s=>s.codec_type==='video'),af=info.streams.find(s=>s.codec_type==='audio');
   const plan=JSON.parse(await fs.readFile(path.join(ctx.dir,'plan.json'),'utf8'));
   const {width,height}=plan.design||{width:ctx.layout==='wide'?1280:720,height:ctx.layout==='wide'?720:1280};
   check(info.streams.length===2&&vf?.codec_name==='h264'&&af?.codec_name==='aac'
     && vf.width===width&&vf.height===height
     && Math.abs(Number(info.format.duration)-plan.duration)<=2,'视频格式或时长不符',422);
   activeMovieLease(store,ctx.p,ctx.layout,req);
   await fs.rename(file,asset(ctx));
   store.run(`UPDATE recording_movies SET status='ready',owner=NULL,lease=NULL,expires=NULL,updated=?
     WHERE performance=? AND layout=? AND status='local-checking' AND lease=?`,Date.now(),ctx.p.id,ctx.layout,ctx.task.lease);
   res.json({ok:true});
  }catch(error){returnMovie(store,ctx.p,ctx.layout,ctx.task);await fs.rm(file,{force:true});throw error;}
 });
 app.post(base+'/local/release',async(req,res)=>{
  const ctx=local(req);
  returnMovie(store,ctx.p,ctx.layout,ctx.task);
  await fs.rm(incoming(ctx),{force:true});
  res.json({ok:true});
 });
}

