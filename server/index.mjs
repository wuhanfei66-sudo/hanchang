import {roomSlots} from './room-idle.mjs';
import {AUDIO31} from './asr-models.mjs';
import {performer,sheet} from '../shared/duet.mjs';
import {PitchTracks, songAudioDir, validSemitones} from './pitch.mjs';
import {VERSION} from '../shared/version.mjs';

import {canDeleteSong,canEditSong,canRecoverSong} from '../shared/permissions.mjs';
import {needsSeparation,resetSongSeparation} from './reseparate.mjs';
import {installDirectory} from './room-directory.mjs';
import {installRecordings} from './recordings.mjs';
import {giftNotice,stickerLibrary,summarizeParty} from './social.mjs';
import {repairFilename} from './text.mjs';
import {aiSettings} from './ai-config.mjs';
import {installMicClips} from './mic-clips.mjs';
import {handleTalk, releaseVoice, clearVoice, voiceSnapshot, closeChatMic, setVoiceLevel} from './voice.mjs';
import {roomBroadcast,sendControl,sendAudio} from './room-broadcast.mjs';
import {ensureLyricTiming,finishImportedLyrics,importedLyricDetail,needsLrcWords} from './lyric-timing.mjs';
import {validLyricLanguage} from '../shared/lyric-languages.mjs';
import {parseLrc} from '../shared/lrc.mjs';
import {alignmentDetail} from './lyric-alignment.mjs';
import express from 'express';
import {WebSocketServer,WebSocket} from 'ws';
import Busboy from 'busboy';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {pipeline} from 'node:stream/promises';
import {createHash,timingSafeEqual,randomBytes,randomInt} from 'node:crypto';
import {Store,id,check} from './store.mjs';
import {AudioRoom,unpack,receiveBackup} from './audio.mjs';
import {Jobs,command,safeEndpoint} from './jobs.mjs';
import {SeparationHelpers} from './separation-helpers.mjs';
import {StorageGuard} from './storage-guard.mjs';
import {TrackCache} from './track-cache.mjs';
import {installStorage} from './storage.mjs';

const project=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export function createServer({dataDir=process.env.DATA_DIR||path.join(project,'data'),audio=true,idleMs,distDir=path.join(project,'dist')}={}){
 const store=new Store(dataDir),app=express(),server=http.createServer(app),rooms=new Map(),clients=new Set();
 try{store.claimRoomServer();}catch(error){store.close();throw error;}
 const guard=new StorageGuard(dataDir);
 const trackCache=new TrackCache({dataDir,store,guard});
 store.storageNotice=()=>guard.notice();
 const slots=roomSlots(store,clients,rooms,idleMs);
 const pitch=new PitchTracks(dataDir,command,{trackCache,guard});
 const uploads=path.join(dataDir,'songs');fs.mkdirSync(uploads,{recursive:true});fs.mkdirSync(path.join(dataDir,'downloads'),{recursive:true});
 // Enable only when the app port is private and the sole upstream is Caddy.
 const trustOneProxy=process.env.HAN_TRUST_ONE_PROXY==='1';
 const keyPath=path.join(dataDir,'admin-login.key');
 if(!fs.existsSync(keyPath)){
  const initialKey=trustOneProxy?randomBytes(32).toString('base64url'):String(randomInt(10000000,100000000));
  fs.writeFileSync(keyPath,initialKey,{mode:0o600,flag:'wx'});
 }
 const adminKey=fs.readFileSync(keyPath,'utf8').trim();
 function verifyAdmin(key){const a=createHash('sha256').update(String(key||'')).digest(),b=createHash('sha256').update(adminKey).digest();check(adminKey.length>0&&timingSafeEqual(a,b),'管理员Key不正确',403);}
 const rate=new Map();function limit(key,max=100){const now=Date.now(),r=rate.get(key)||{count:0,at:now};if(now-r.at>60000){r.count=0;r.at=now;}check(++r.count<=max,'操作过于频繁，请稍后重试',429);rate.set(key,r);}
 const rateTimer=setInterval(()=>{const now=Date.now();for(const [k,r]of rate)if(now-r.at>120000)rate.delete(k);},60000).unref();
 const nativeOrigins=new Set(['capacitor://localhost','https://localhost','http://localhost','file://','null']);
 const allowedOrigin=(origin,host)=>!origin||nativeOrigins.has(origin)||origin===`https://${host}`||origin===`http://${host}`;
 app.disable('x-powered-by');app.set('trust proxy',trustOneProxy?1:'loopback');
 app.use((req,res,next)=>{const origin=req.headers.origin;if(!allowedOrigin(origin,req.headers.host))return res.status(403).json({error:'不允许的来源'});if(origin){res.set('Access-Control-Allow-Origin',origin);res.set('Vary','Origin');res.set('Access-Control-Allow-Headers','Authorization,Content-Type,X-Recording-Expected,X-Recording-Final,X-Backing-Expected,X-Compute-Lease,Range');res.set('Access-Control-Expose-Headers','Content-Range,Accept-Ranges');res.set('Access-Control-Allow-Methods','GET,POST,PUT,DELETE,OPTIONS');}res.set('X-Content-Type-Options','nosniff');res.set('Referrer-Policy','no-referrer');if(req.method==='OPTIONS')return res.sendStatus(204);next();});
 app.use(express.json({limit:'512kb'}));
 const helpers=new SeparationHelpers(store,dataDir,guard);
 helpers.routes(app,limit);
 app.get('/api/health',(req,res)=>res.json({ok:true,version:VERSION,rooms:rooms.size,audio:audio?[...rooms.values()].every(r=>r.encoder.ready):false,now:Date.now()}));
 app.post('/api/identity',(req,res)=>{limit('identity:'+req.ip,20);if(req.body.admin)verifyAdmin(req.body.adminKey);const u=store.identity(req.body.name);if(req.body.admin)store.set('admin-user:'+u.id,true);res.json({...u,admin:!!req.body.admin});});
 app.use('/api',(req,res,next)=>{if(req.method==='GET'&&req.path==='/rooms')return next();if(/^\/(?:downloads(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?|stickers(?:\/[a-f0-9]{20}\.(?:gif|webp))?|avatars\/[a-f0-9-]{36}-[a-f0-9]{20}\.png|recording-media\/[A-Za-z0-9_-]{43})$/.test(req.path))return next();req.user=store.user((req.headers.authorization||'').replace(/^Bearer /,''));if(!req.user)return res.status(401).json({error:'请先登录'});limit('api:'+req.user.id,300);next();});
 installMicClips(app,{store,dataDir,limit});
 function room(party){if(!audio)return null;if(!rooms.has(party)){const r=new AudioRoom(store,party,dataDir,trackCache);r.on('recorded',id=>recordings.schedule(id));
   r.on('receipt',(user,performance,durable)=>{
    for(const c of clients)if(c.party===party&&c.user.id===user)send(c,{type:'recording-ack',performance,durable});
   });
   r.on('voice',voice=>{reportLoad(true);updates.voice(party,voice);});
   r.on('state',()=>{reportLoad(true);presence(party,0);if(!r.live)setTimeout(()=>advance(party),Math.max(0,(r.holdUntil||0)-Date.now())+30).unref();});r.on('audio',(data,meta)=>sendAudio(clients,party,r,data,meta));r.on('fault',message=>{for(const c of clients)if(c.party===party)send(c,{type:'notice',message});});
   r.on('recovered',()=>{if(rooms.get(party)===r)broadcast(party);});
   rooms.set(party,r);setTimeout(()=>advance(party),1600).unref();}return rooms.get(party);}
 const localOwner=(party,user)=>store.setting('member-room:'+party,false)&&!store.setting('admin-user:'+user,false)&&store.party(party).owner===user;
 const updates=roomBroadcast({store,clients,rooms,room});
 const {stateJson,broadcast,presence}=updates;
 function send(client,obj){sendControl(client,JSON.stringify(obj));}
 function broadcastLibrary(skip){
  for(const party of new Set([...clients].map(client=>client.party)))if(party!==skip)broadcast(party);
  for(const party of rooms.keys())prefetchParty(party);
 }
 const avatars=path.join(dataDir,'avatars'),avatarName=/^[a-f0-9-]{36}-[a-f0-9]{20}\.png$/;
 app.get('/api/avatars/:file',(req,res)=>{
  check(avatarName.test(req.params.file),'头像不存在',404);
  const file=path.join(avatars,req.params.file);
  check(fs.existsSync(file),'头像不存在',404);
  res.set('Cache-Control','public, max-age=86400').type('png').sendFile(file);
 });
 app.post('/api/me/name',(req,res)=>{
  const uid=req.user.id;
  const name=typeof req.body?.name==='string'?req.body.name.trim():'';
  check(name.length>0&&name.length<=20&&!/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)&&/[^\s\p{Cf}]/u.test(name),'请输入 1～20 个字的昵称');
  if(name!==req.user.name){
   limit('rename:'+uid,10);
   store.run('UPDATE users SET name=? WHERE id=?',name,uid);
   for(const c of clients)if(c.user.id===uid)c.user.name=name;
   const online=new Set([...clients].map(c=>c.party));
   for(const {party} of store.all('SELECT party FROM members WHERE user=?',uid))if(online.has(party))broadcast(party);
  }
  res.set('Cache-Control','no-store').json({id:uid,name});
 });
 app.post('/api/me/avatar',express.raw({type:'image/png',limit:'320kb'}),(req,res)=>{
  check(req.user,'请先登录',401);
  limit('avatar:'+req.user.id,8);
  const png=req.body;
  check(Buffer.isBuffer(png)&&png.length>=45&&png.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))&&
    png.readUInt32BE(8)===13&&png.toString('ascii',12,16)==='IHDR'&&png.readUInt32BE(16)===256&&
    png.readUInt32BE(20)===256&&png[24]===8,'请上传有效的头像图片');
  const avatar=req.user.id+'-'+createHash('sha256').update(png).digest('hex').slice(0,20)+'.png';
  fs.mkdirSync(avatars,{recursive:true,mode:0o700});
  const file=path.join(avatars,avatar),temporary=file+'.'+id()+'.next';
  try{fs.writeFileSync(temporary,png,{mode:0o600,flag:'wx'});fs.renameSync(temporary,file);}
  finally{fs.rmSync(temporary,{force:true});}
  store.run('UPDATE users SET avatar=? WHERE id=?',avatar,req.user.id);
  if(avatarName.test(req.user.avatar)&&req.user.avatar!==avatar)fs.rmSync(path.join(avatars,req.user.avatar),{force:true});
  broadcastLibrary();
  res.set('Cache-Control','no-store').json({avatar});
 });
 let lastBusy, deferUntil=0;
 const deferHeavy=()=>process.env.HAN_DEFER_EXPORTS==='1' && (lastBusy || Date.now()<deferUntil);
 const jobs=new Jobs(store,dataDir,()=>{
  for(const party of rooms.keys()){
   try{advance(party);}catch(error){console.warn('排麦推进失败:',error.message);}
  }
  broadcastLibrary();
 },helpers,deferHeavy,{guard,trackCache});
 const prefetchTokens=new Set(), preparingQueue=new Set();
 async function roomTracks(song,semitones=0,priority='playback'){
  if(!trackCache||!song||song.filename==='desktop-audio')return;
  try{await trackCache.ensure(song,semitones,null,{priority});}
  catch(error){
   if(error.code==='LOW_DISK')throw Object.assign(new Error('服务器正在整理空间，歌曲已加入等待队列，恢复后将自动继续'),{status:507});
   throw error;
  }
 }
 function prefetchParty(party){
  if(!trackCache||prefetchTokens.has(party))return;
  const items=[];
  const live=rooms.get(party)?.live;
  if(live){const s=store.get('SELECT * FROM songs WHERE id=?',live.song);if(s&&s.filename!=='desktop-audio')items.push({song:s,semitones:live.semitones||0});}
  for(const row of store.all("SELECT s.*,COALESCE(k.semitones,0) semitones FROM queue q JOIN songs s ON s.id=q.song LEFT JOIN queue_pitch k ON k.id=q.id WHERE q.party=? ORDER BY q.position LIMIT 4",party)){
   if(row.filename!=='desktop-audio')items.push({song:row,semitones:row.semitones||0});
  }
  const seen=new Set(),unique=items.filter(item=>{if(seen.has(item.song.id))return false;seen.add(item.song.id);return true;});
  if(!unique.length)return;
  prefetchTokens.add(party);
  (async()=>{
   try{
    for(const item of unique){
     if(item.semitones)continue;
     try{await trackCache.ensure(item.song,0,null,{priority:'background'});}
     catch(error){if(error.code==='LOW_DISK')break;}
    }
   }finally{prefetchTokens.delete(party);}
  })().catch(()=>{});
 }
 function catalogSong(song,party,{deleted=false}={}){
  return store.get(`SELECT * FROM songs WHERE id=? AND (party=? OR COALESCE(filename,'')<>'desktop-audio') ${deleted?'':'AND deleted_at IS NULL'}`,song,party);
 }
 function checkOffStage(song){
  check(![...rooms.values()].some(r=>r.live?.song===song),'请等这首歌唱完再编辑',409);
 }
 function queuedSong(party){
  return store.get('SELECT q.*,COALESCE(k.semitones,0) semitones,EXISTS(SELECT 1 FROM queue_duet d WHERE d.id=q.id) duet FROM queue q LEFT JOIN queue_pitch k ON k.id=q.id WHERE q.party=? ORDER BY q.position LIMIT 1',party);
 }
 function queueAlignment(song,detail='已加入歌词对齐队列'){
  store.run("UPDATE songs SET status='aligning',detail=?,alignment_retries=0,retry_at=? WHERE id=? AND deleted_at IS NULL",detail,Date.now(),song);
 }
 function normalizedLyrics(value){
  check(typeof value==='string'&&value.length<=128*1024,'歌词过长');
  const lines=value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  check(lines.length<=1000&&lines.every(line=>line.length<=300),'歌词最多1000行，每行最多300字');
  return lines.join('\n');
 }
 function readLyrics(value){
  check(typeof value==='string'&&value.length<=128*1024,'歌词过长');
  const imported=parseLrc(value);
  return {lyrics:normalizedLyrics(imported?imported.map(row=>row.text).join('\n'):value),imported};
 }
 const stickers=stickerLibrary(dataDir);
 app.post('/api/admin-login',(req,res)=>{limit('admin-login:'+req.ip,8);verifyAdmin(req.body.key);store.set('admin-user:'+req.user.id,true);res.json({ok:true});});
 app.post('/api/onboarding',(req,res)=>{
  check(['familiar','completed','skipped'].includes(req.body.result),'引导状态无效');
  store.set('onboarding:'+req.user.id,req.body.result);
  res.json({ok:true});
 });
 installDirectory(app,{clients,rooms,store,limit,stateJson,slots});
 app.use('/api/parties/:party',(req,res,next)=>{store.membership(req.params.party,req.user.id);req.party=req.params.party;next();});
 helpers.adminRoutes(app,limit);
 app.post('/api/compute/separation',(req,res)=>{
  limit('compute-separation:'+req.user.id,10);
  res.set('Cache-Control','no-store').json(helpers.selfClaim(req.user.id,req.body?.room,req.body?.song));
 });
 app.get('/api/compute/tasks',(req,res)=>{
  const uid=req.user.id,room=String(req.query.room||'');
  const inRoom=!!store.get(`SELECT 1 FROM members m JOIN parties p ON p.id=m.party
    WHERE m.party=? AND m.user=? AND p.status='active'`,room,uid);
  const songs=req.query.desktop==='1'?store.all(`SELECT id,title,status FROM songs WHERE source_mode='original'
    AND deleted_at IS NULL AND status IN ('queued','processing','separating') AND (owner=? OR ?=1)
    ORDER BY CASE WHEN status='separating' THEN 0 ELSE 1 END,created,id LIMIT 100`,uid,Number(inRoom||store.setting('admin-user:'+uid,false))).map(song=>helpers.desktopTask(song)):[];
  const movies=store.all(`SELECT m.performance,m.layout,m.status,json_extract(m.design,'$.ratio') ratio,s.title,r.status AS partyStatus
    FROM recording_movies m JOIN performances p ON p.id=m.performance JOIN songs s ON s.id=p.song JOIN parties r ON r.id=p.party
    WHERE p.user=? AND p.recording_deleted_at IS NULL AND p.ended>? AND m.status<>'ready'
    ORDER BY m.requested LIMIT 100`,uid,Date.now()-72*3600000);
  res.set('Cache-Control','no-store').json({songs,movies});
 });
 app.get('/api/parties/:party',(req,res)=>{store.membership(req.params.party,req.user.id);slots.wake(req.params.party);res.type('application/json').send(stateJson(req.params.party,req.user.id));});
 app.post('/api/parties/:party/action',async(req,res)=>{
  const p=req.params.party,result=await action(p,req.user,req.body);
  if(['queue','unqueue','skip','reorder','delete-song','start','finish','end','retry'].includes(req.body.action))prefetchParty(p);
  if(['close-chat-mic','voice-level','stage-level'].includes(req.body.action))return res.json({ok:true,result});
  if(req.body.action==='lyric-scroll'){
   for(const client of clients)if(client.party===p)send(client,{type:'lyric-scroll',performance:room(p).live.id,ratio:room(p).live.lyricScroll,at:room(p).live.lyricScrollAt});
   return res.json({ok:true});
  }
  let shared;
  if(['chat','sticker'].includes(req.body.action)){
   const message={...result,name:req.user.name};
   for(const c of clients)if(c.party===p&&c.messagesV1)send(c,{type:'message',message});
   shared=broadcast(p,true);
   if(req.body.delta===true)return res.json({ok:true,result:message});
  }else shared=broadcast(p);
  const body=stateJson(p,req.user.id,{},shared,req.body.knownCatalog);
  res.type('application/json').send(JSON.stringify({ok:true,result}).slice(0,-1)+',"state":'+body+'}');
 });
 let closing=false;function advance(p){
  if(closing||slots.sleeping(p))return null;
  const r=room(p);if(!r||r.live||store.party(p).status!=='active')return null;
  if(Date.now()<(r.holdUntil||0)){clearTimeout(r.advanceTimer);r.advanceTimer=setTimeout(()=>{r.advanceTimer=null;advance(p);},r.holdUntil-Date.now()+30);r.advanceTimer.unref();return null;}
  const q=queuedSong(p);if(!q)return null;
  const song=catalogSong(q.song,p);if(song?.status!=='ready')return null;
  if(q.duet&&!sheet(song))return null;
  if(trackCache&&!q.semitones&&!trackCache.ready(song)){
   const key=p+':'+song.id;
   if(!preparingQueue.has(key)){
    preparingQueue.add(key);prefetchParty(p);
    trackCache.ensure(song,0,null,{priority:'playback'}).then(()=>{
     preparingQueue.delete(key);
     try{advance(p);broadcast(p);}catch(error){console.warn('排麦推进失败:',error.message);}
    }).catch(error=>{
     preparingQueue.delete(key);
     if(error.code==='LOW_DISK'){
      clearTimeout(r.advanceTimer);
      r.advanceTimer=setTimeout(()=>{r.advanceTimer=null;advance(p);},5200);r.advanceTimer.unref();
     }else console.warn('播放音轨准备失败:',error.message);
    });
   }
   return null;
  }
  const perf=r.start(q.user,song,q.semitones,q.duet);
  store.run('DELETE FROM queue WHERE id=?',q.id);return perf;
 }
 async function action(p,user,input){check(input&&typeof input.action==='string','操作无效');const uid=user.id;const member=store.membership(p,uid);slots.wake(p);const r=room(p);
  function checkCalibration(){
   const c=input.calibration;
   check(c&&Number.isInteger(c.milliseconds)&&c.milliseconds>=0&&c.milliseconds<=2000&&
    Number.isFinite(c.confidence)&&c.confidence>=.28&&c.confidence<=1.001&&
    Number.isFinite(c.spreadMs)&&c.spreadMs>=0&&c.spreadMs<=40,
    '首次演唱请完成设备校准。旧版请刷新或使用新版网页。',409);
  }
  if(['play','duet-join'].includes(input.action))checkCalibration();
  if(['edit-song','delete-song','lyrics','align'].includes(input.action)&&localOwner(p,uid)){
   const song=catalogSong(input.song,p);
   check(song?.owner===uid,'房主只能修改自己上传的歌曲',403);
  }
  if(input.action==='close-chat-mic'||input.action==='voice-level'){
   store.active(p);store.admin(p,uid);
   check(typeof input.user==='string','请选择成员');store.membership(p,input.user);
   limit('voice-control:'+uid,180);
   if(input.action==='close-chat-mic'){
    check(uid!==input.user,'请使用关闭麦克风');
    closeChatMic(r,input.user,send);
   }else setVoiceLevel(r,input.user,input.level);
   return;
  }
  if(input.action==='stage-level'){
   store.active(p);store.admin(p,uid);limit('stage-level:'+uid,180);
   check(r?.live && r.live.id===input.performance,'这首歌已结束，请重新打开调音',409);
   const {channel,level}=input;
   const max=channel==='backing'?150:channel==='lead'||(channel==='partner'&&r.live.duet?.partner)?400:0;
   check(max>0&&Number.isInteger(level)&&level>=0&&level<=max,'调节的声道或音量无效');
   r.audienceLevels??={};
   r.audienceLevels[channel]=level;
   for(const c of clients)if(c.party===p)send(c,{type:'stage-level',performance:r.live.id,levels:r.audienceLevels});
   return r.audienceLevels;
  }
  if(input.action==='sticker'){store.active(p);limit('chat:'+uid,40);check(!member.muted,'你已被禁言',403);const sticker=stickers.find(item=>item.id===input.sticker);check(sticker,'表情不存在');return store.message(p,uid,JSON.stringify(sticker),'sticker');}
  if(input.action==='chat'){store.active(p);limit('chat:'+uid,40);check(!member.muted,'你已被禁言',403);return store.message(p,uid,String(input.text||''));}
  if(input.action==='gift'){limit('gift:'+uid,60);const prior=store.get('SELECT id FROM gifts WHERE id=?',input.id);const gift=store.gift(p,uid,input);if(!prior){const perf=store.get('SELECT u.name,s.title FROM performances p JOIN users u ON u.id=p.user JOIN songs s ON s.id=p.song WHERE p.id=?',gift.performance);store.message(p,null,giftNotice(perf.name,gift.kind,gift.id),'gift');}return gift;}
  if(input.action==='desktop-song'){store.active(p);const title=String(input.title||'').trim().slice(0,80);check(title,'请填写歌曲名');const song=id();store.run("INSERT INTO songs(id,party,owner,title,status,filename,duration,created) VALUES(?,?,?,?,'ready','desktop-audio',1800,?)",song,p,uid,title,Date.now());return {id:song};}
  if(input.action==='atmosphere-test'){store.admin(p,uid);store.active(p);check(Number.isInteger(input.level)&&input.level>=0&&input.level<=4,'特效档位无效');if(r?.live)check(input.performance===r.live.id,'演唱已变化，请重新操作',409);else check(!input.performance,'演唱已结束，请重新打开测试',409);const key=r?.live?'atmosphere-test:'+r.live.id:'atmosphere-test-room:'+p;store.set(key,input.level?{id:id(),level:input.level,at:Date.now()}:null);return;}

  if(input.action==='duet-parts'||input.action==='duet-join'){
   store.active(p);
   check(r?.live?.duet&&input.performance===r.live.id,'这场合唱已结束',409);
   if(input.action==='duet-parts')r.divide(uid,input.parts);
   else{
    check(!store.get('SELECT id FROM queue WHERE party=? AND user=?',p,uid),'请先取消自己的排麦',409);
    r.join(uid,input.revision);
   }
   return;
  }
  if(input.action==='guide'){store.active(p);check(!r?.live?.duet,'合唱只允许个人监听原唱',409);check(typeof input.enabled==='boolean'||Number.isFinite(input.volume),'原唱音量格式无效');if(input.volume!==undefined)check(Number.isFinite(input.volume)&&input.volume>=0&&input.volume<=1.5,'原唱音量需在0–150%之间');check(r?.live,'当前无人演唱',409);check(input.performance===r.live.id,'演唱已变化，请重新操作',409);check(r.live.user===uid||['admin','host'].includes(member.role),'只有演唱者或主持人、管理员能调整观众原唱',403);const song=store.get('SELECT guide_ready FROM songs WHERE id=?',r.live.song);check(song?.guide_ready,'这首歌的原唱人声尚未就绪',409);const current=store.setting('tuning:'+p,{}),guide=input.volume??(input.enabled?(current.guide||.65):0),values={...current,guide};store.set('tuning:'+p,values);r.tape(r.live.id).event({action:'tuning',reason:'guide',at:Date.now(),user:uid,values});return {enabled:guide>0,volume:guide};}
  if(input.action==='lyric-scroll'){check(r?.live?.user===uid,'只有演唱者能滚动歌词',403);check(Number.isFinite(input.ratio)&&input.ratio>=0&&input.ratio<=1,'歌词位置无效');r.live.lyricScroll=input.ratio;r.live.lyricScrollAt=Date.now();return;}
  if(input.action==='queue'){
   store.active(p);
   check(!performer(r?.live,uid),'你已在麦上');
   const song=catalogSong(input.song,p);
   check(song,'歌曲不存在');
   check(song.status==='ready','歌曲尚未就绪');
   checkCalibration();
   const duet=input.duet===true;if(duet)check(!member.muted&&sheet(song),'合唱需要开麦权限、逐句歌词和原唱人声');
   const semitones=input.semitones??0;
   check(validSemitones(semitones),'升降调范围为-6至+6个半音');
   check(!semitones||song.filename!=='desktop-audio','本机伴奏请在播放器中调整音调');
   if(semitones)await pitch.prepare(song,semitones);
   store.active(p);
   check(!performer(r?.live,uid),'你已在麦上');
   check(catalogSong(song.id,p)?.status==='ready','歌曲状态已变化，请重新选择',409);
   const existing=store.get('SELECT song FROM queue WHERE party=? AND user=?',p,uid);
   if(existing){check(existing.song===song.id,'你已排麦，请先取消原来的排麦');return {mode:'queued'};}
   const next=store.get('SELECT COALESCE(MAX(position),0)+1 p FROM queue WHERE party=?',p).p;
   const queueId=id();
   store.transaction(()=>{
    store.run('INSERT INTO queue VALUES(?,?,?,?,?)',queueId,p,uid,song.id,next);
    if(duet)store.run('INSERT INTO queue_duet VALUES(?)',queueId);
    if(semitones)store.run('INSERT INTO queue_pitch VALUES(?,?)',queueId,semitones);
   });
   const perf=advance(p);
   return {mode:perf?.user===uid?'live':'queued',performance:perf?.id};
  }
  if(input.action==='unqueue'){store.run('DELETE FROM queue WHERE party=? AND user=?',p,uid);return;}
  if(input.action==='start'){store.active(p);check(r,'声音服务未启用',503);const next=queuedSong(p);check(next,'请先选歌排麦');check(next.user===uid||member.role==='admin'||member.role==='host','还未轮到你');const singer=next.user,s=store.get('SELECT * FROM songs WHERE id=?',next.song);check(s.status==='ready','伴奏未就绪');await roomTracks(s,next.semitones,'playback');const perf=r.start(singer,s,next.semitones,next.duet);store.run('DELETE FROM queue WHERE id=?',next.id);return perf;}
  if(input.action==='play'||input.action==='pause'||input.action==='seek'){store.active(p);check(r?.live?.user===uid,'只有演唱者能控制伴奏',403);check(!input.performance||input.performance===r.live.id,'演唱已切换',409);if(r.live.duet&&input.action!=='pause')check(r.live.duet.leadReady&&r.live.duet.partnerReady,'请等待两位歌手准备好伴奏',409);r.control(input.action,input.position);return;}
  if(input.action==='finish'){check(r?.live,'当前无人演唱');check(!input.performance||input.performance===r.live.id,'演唱已切换',409);check(performer(r.live,uid)||['admin','host'].includes(member.role),'无权结束演唱',403);r.finish();return;}
  if(input.action==='role'){store.admin(p,uid);check(['host','audience'].includes(input.role),'角色无效');check(input.user!==store.party(p).owner,'房主身份不能移除');check(store.membership(p,input.user).role!=='admin','管理员身份由Key登录管理');if(input.role==='host')store.run("UPDATE members SET role='audience' WHERE party=? AND role='host'",p);store.run('UPDATE members SET role=? WHERE party=? AND user=?',input.role,p,input.user);return;}
  if(input.action==='mute'){store.manage(p,uid);store.membership(p,input.user);check(input.user!==store.party(p).owner||uid===input.user,'不能禁言房主');store.run('UPDATE members SET muted=? WHERE party=? AND user=?',input.muted?1:0,p,input.user);r?.talk(input.user,false);if(input.muted&&r?.live?.user===input.user)r.blocks.clear();if(input.muted&&r?.live?.duet?.partner===input.user)r.partnerBlocks.clear();return;}
  if(input.action==='skip'){store.manage(p,uid);store.run('DELETE FROM queue WHERE party=? AND id=?',p,input.id);advance(p);return;}
  if(input.action==='reorder'){store.manage(p,uid);const q=store.all('SELECT id FROM queue WHERE party=? ORDER BY position',p);check(Array.isArray(input.ids)&&input.ids.length===q.length&&new Set(input.ids).size===q.length&&q.every(x=>input.ids.includes(x.id)),'队列发生变化');store.transaction(()=>input.ids.forEach((qid,i)=>store.run('UPDATE queue SET position=? WHERE id=? AND party=?',i+1,qid,p)));return;}
  if(input.action==='tune'){store.manage(p,uid);const prior=store.setting('tuning:'+p,{}),bounds={vocal:[0,2],backing:[0,1.5],guide:[0,1.5],reverb:[0,.6],noise:[0,1],threshold:[-36,0],ratio:[1,8],attack:[1,100],release:[30,1000],highpass:[0,250],low:[-12,12],mid:[-12,12],high:[-12,12],limit:[.5,.98],offset:[-1000,1000]};const lease=store.setting('tuneLease:'+p,{until:0});check(!lease.user||lease.user===uid||lease.until<Date.now()||input.takeover,'另一位正在调音，可点击接管',409);for(const [k,v]of Object.entries(input.values||{})){check(bounds[k]&&Number.isFinite(v)&&v>=bounds[k][0]&&v<=bounds[k][1],'调音数值无效');if(k==='guide'&&v>0)check(!r?.live?.duet&&r?.live&&store.get('SELECT guide_ready FROM songs WHERE id=?',r.live.song)?.guide_ready,'当前没有可用的原唱人声',409);prior[k]=v;}store.set('tuning:'+p,prior);r?.mixClock?.setAdvance(prior.offset);store.set('tuneLease:'+p,{user:uid,until:Date.now()+12000});if(r?.live)r.tape(r.live.id).event({action:'tuning',at:Date.now(),user:uid,values:prior});return;}
  if(input.action==='end'){store.admin(p,uid);clearVoice(r);r?.finish();store.run("UPDATE parties SET status='ended',ended=? WHERE id=?",Date.now(),p);summarizeParty(store,p);store.set('final:'+p,store.snapshot(p,[],null));return;}
  if(input.action==='edit-song'){
   store.admin(p,uid);
   const song=catalogSong(input.song,p);
   check(song&&song.filename!=='desktop-audio','歌曲不存在',404);
   check(song.status==='ready','请等歌曲处理完再编辑',409);
   const bounded=(text,length)=>typeof text==='string'&&text.trim().length<=length;
   check(bounded(input.title,80)&&input.title.trim(),'请填写80字以内的曲名');
   check(bounded(input.artist,80)&&bounded(input.tags,120),'歌手或标签过长');
   check(validLyricLanguage(input.language),'歌词语言无效');
   const {lyrics,imported}=readLyrics(input.lyrics);
   const timingChanged=!!imported||lyrics!==normalizedLyrics(song.lyrics||'')||input.language!==song.lyric_language;
   let queued=false;
   if(timingChanged)checkOffStage(song.id);
   store.transaction(()=>{
    store.run('UPDATE songs SET title=?,artist=?,tags=?,lyric_language=? WHERE id=?',
     input.title.trim(),input.artist.trim(),input.tags.trim(),input.language,song.id);
    if(!timingChanged)return;
    if(imported){
     const rows=finishImportedLyrics(imported,song.duration);
     store.run('UPDATE songs SET lyrics=?,timed=?,detail=?,alignment_retries=0,retry_at=0 WHERE id=?',lyrics,JSON.stringify(rows),importedLyricDetail(rows),song.id);
     const settings=aiSettings(store,song.party);
     if(song.reference&&settings.key&&!settings.disabled&&rows.some(needsLrcWords)){
      queueAlignment(song.id,'等待补齐逐字时间');
      queued=true;
     }
     return;
    }
    let previous=[];
    try{previous=JSON.parse(song.timed);}catch{}
    const rows=lyrics?lyrics.split('\n').map((text,index)=>
     previous[index]?.text===text&&(previous[index].manual||input.language===song.lyric_language)
       ?previous[index]:{text,time:null,review:true}):[];
    store.run("UPDATE songs SET lyrics=?,timed=?,detail='' WHERE id=?",lyrics,JSON.stringify(rows),song.id);
    if(lyrics){queueAlignment(song.id);queued=true;}
   });
   broadcastLibrary(p);
   return {queued,imported:!!imported};
  }
  if(input.action==='lyrics'){const song=catalogSong(input.song,p);check(song&&(canEditSong(member.role,uid,song,p)),'无权编辑歌词',403);checkOffStage(song.id);check(song.status==='ready','请等歌词处理完成',409);check(Array.isArray(input.lines)&&input.lines.length<=1000,'歌词无效');let last=-1;for(const l of input.lines){check(typeof l.text==='string'&&l.text.length<=300&&(l.time===null||Number.isFinite(l.time)&&l.time>=last&&l.time<=song.duration),'歌词时间无效');if(l.time!==null)last=l.time;if(l.segments!==undefined){check(Array.isArray(l.segments)&&l.segments.length<=600&&l.segments.map(x=>x.text).join('')===l.text,'字级歌词无效');let end=0;for(const segment of l.segments){check(typeof segment.text==='string'&&segment.text.length<=300,'歌词字符无效');if(segment.start===null&&segment.end===null)continue;check(Number.isFinite(segment.start)&&Number.isFinite(segment.end)&&segment.start>=end-.001&&segment.end>=segment.start&&segment.end<=song.duration+.001,'字级时间无效');end=segment.start;}}}let previous=[];try{previous=JSON.parse(song.timed);}catch{}let saved=input.lines.map((line,i)=>({...line,estimated:line.text!==previous[i]?.text||line.time!==previous[i]?.time?false:!!line.estimated,timingSource:line.text!==previous[i]?.text||line.time!==previous[i]?.time?'manual':line.timingSource,manual:Number.isFinite(line.time)&&(!!previous[i]?.manual||line.text!==previous[i]?.text||line.time!==previous[i]?.time)}));saved=ensureLyricTiming(saved,song.duration);const language=input.language||song.lyric_language||'auto';check(validLyricLanguage(language),'歌词语言无效');store.run('UPDATE songs SET timed=?,lyrics=?,detail=?,lyric_language=? WHERE id=?',JSON.stringify(saved),saved.map(l=>l.text).join('\n'),alignmentDetail(saved),language,song.id);broadcastLibrary(p);return;}
  if(input.action==='align'){const song=catalogSong(input.song,p);check(song&&song.status==='ready','歌曲尚未就绪');check(canEditSong(member.role,uid,song,p),'无权调整这首歌的歌词',403);checkOffStage(song.id);check(song.reference&&song.lyrics,'请先提供原唱参考和歌词');store.set('alignment-force:'+song.id,true);queueAlignment(song.id);broadcastLibrary(p);return;}
  if(input.action==='retry'){
   store.active(p);check(canRecoverSong(member.role),'无权恢复处理',403);const song=catalogSong(input.song,p);check(song,'歌曲不存在',404);checkOffStage(song.id);
   if(song.status==='queued'&&!song.retry_at)return {alreadyQueued:true};
   check(song.status==='failed'||song.status==='queued'&&song.retry_at>Date.now(),'歌曲正在正常处理或已就绪，无需恢复',409);limit('retry-song:'+song.id,2);
   store.run("UPDATE songs SET status='queued',detail='已加入恢复队列',retry_at=0,processing_retries=0 WHERE id=?",song.id);broadcastLibrary(p);return;
  }
  if(input.action==='reseparate'){
   check(canRecoverSong(member.role),'无权重新分离',403);
   if(store.party(p).status!=='active')check(member.role==='admin','本场聚会已结束，需要管理员重新分离',409);
   const song=catalogSong(input.song,p);check(song,'歌曲不存在',404);check(needsSeparation(song),'这首歌已经分离完成，无需重新分离',409);checkOffStage(song.id);
   limit('reseparate-song:'+song.id,3);
   resetSongSeparation({store,dataDir,helpers,song});broadcastLibrary(p);return {queued:true,song:song.id};
  }
  if(input.action==='reseparate-batch'){
   store.admin(p,uid);
   check(Array.isArray(input.songs),'请选择要重新分离的歌曲');
   const ids=[...new Set(input.songs.filter(value=>typeof value==='string'))];
   check(ids.length>0,'请选择要重新分离的歌曲');check(ids.length<=100,'一次最多选择100首歌曲');
   limit('reseparate-batch:'+uid,6);
   const started=[],skipped=[];
   for(const songId of ids){
    const song=catalogSong(songId,p);
    if(!song){skipped.push({song:songId,reason:'not_found'});continue;}
    if(!needsSeparation(song)){skipped.push({song:songId,reason:'not_unseparated'});continue;}
    if([...rooms.values()].some(r=>r.live?.song===song.id)){skipped.push({song:songId,reason:'on_stage'});continue;}
    resetSongSeparation({store,dataDir,helpers,song});started.push(song.id);
   }
   broadcastLibrary(p);return {started,skipped};
  }
  if(input.action==='delete-song'){
   check(canDeleteSong(member.role),'只有管理员能删除歌曲',403);const song=catalogSong(input.song,p,{deleted:true});check(song,'歌曲不存在',404);if(song.deleted_at)return {deleted:true};checkOffStage(song.id);
   const folder=path.join(uploads,song.id);if(fs.existsSync(folder))fs.writeFileSync(path.join(folder,'.deleted'),String(Date.now()),{mode:0o600});
   store.transaction(()=>{store.run("UPDATE songs SET deleted_at=?,deleted_by=?,status='deleted',retry_at=0,detail='已从曲库移除' WHERE id=?",Date.now(),uid,song.id);store.run('DELETE FROM queue WHERE song=?',song.id);});
   for(const roomId of rooms.keys())advance(roomId);
   broadcastLibrary(p);return {deleted:true};
  }
  throw new Error('未知操作');
 }

 async function multipart(req,folder){
  const fields=Object.create(null),files=Object.create(null),writes=[];
  const bb=Busboy({headers:req.headers,defParamCharset:'utf8',
   limits:{files:4,fileSize:300*1024*1024,fields:8,fieldSize:128*1024}});
  let failure;
  const invalid=message=>{failure??=Object.assign(new Error(message),{status:400});};
  bb.on('field',(name,value,info)=>{
   if(info.valueTruncated)invalid('字段过长');
   fields[name]=value;
  });
  bb.on('file',(name,stream,info)=>{
   const ext=path.extname(info.filename||'').toLowerCase();
   if(!['original','backing','reference','key'].includes(name)||!/^[.a-z0-9]{0,16}$/.test(ext)){
    stream.resume();invalid('文件类型无效');return;
   }
   if(files[name]){stream.resume();invalid('文件重复');return;}
   // Conversion writes backing.flac/backing.m4a in this same folder.
   const stem=name==='key'?'key.'+id():name==='backing'?'source-backing':name;
   const file=path.join(folder,stem+ext);
   files[name]={file,name:repairFilename(info.filename||'').slice(0,150)};
   stream.on('limit',()=>invalid('单文件不能超过300MB'));
   writes.push(pipeline(stream,fs.createWriteStream(file,{flags:'wx',mode:0o600})).catch(error=>{
    failure??=error;
    bb.destroy(error);
   }));
  });
  bb.on('filesLimit',()=>invalid('文件数量过多'));
  bb.on('fieldsLimit',()=>invalid('表单字段过多'));
  const abort=()=>bb.destroy(new Error('上传已中断'));
  try{
   await new Promise((resolve,reject)=>{
    bb.once('error',reject);bb.once('close',resolve);
    req.once('aborted',abort);
    if(req.aborted)abort();else req.pipe(bb);
   });
  }finally{
   req.off('aborted',abort);
   await Promise.all(writes);
  }
  if(failure)throw failure;
  return {fields,files};
 }
 app.post('/api/parties/:party/upload',async(req,res)=>{
  store.active(req.params.party);
  limit('upload:'+req.user.id,10);
  const need=Math.max(320*1024**2,Number(req.headers['content-length'])||0);
  const lease=guard.reserve('upload',need,{ttl:600000,note:'song upload'});
  check(lease,'服务器正在整理空间，请稍后再上传',507);
  try{
  const song=id(),folder=path.join(uploads,song);
  fs.mkdirSync(folder,{mode:0o700});
  let imported;
  try{
   const {fields,files}=await multipart(req,folder);
   store.active(req.params.party);
   check(!!files.original!==!!files.backing,'请选择原唱文件或已有伴奏，二者选一');
   const source=files.original||files.backing,mode=files.original?'original':'backing';
   const title=(fields.title||path.parse(source.name).name).trim().slice(0,80),language=fields.language||'auto';
   check(validLyricLanguage(language),'歌词语言无效');
   const parsed=readLyrics(fields.lyrics||''),lyrics=parsed.lyrics;
   imported=parsed.imported;
   const artist=String(fields.artist||'').trim().slice(0,80);
   const autoLyrics=!lyrics && fields.autoLyrics==='1' && process.env.HAN_LYRICS_LOOKUP!=='0' ? 1 : 0;
   store.run('INSERT INTO songs(id,party,owner,title,status,original,filename,reference,lyrics,timed,created,source_mode,lyric_language,guide_ready,artist,auto_lyrics) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)',
   song,req.params.party,req.user.id,title,'queued',source.file,source.name,files.reference?.file||null,lyrics,JSON.stringify(imported||[]),Date.now(),mode,language,artist,autoLyrics);
  }catch(error){
   // Only the new, exclusively created upload folder exists before insertion.
   await fs.promises.rm(folder,{recursive:true,force:true,maxRetries:3});
   throw error;
  }
  broadcastLibrary();
  res.json({id:song,imported:!!imported});
  }finally{guard.release(lease.id);}
 });
 app.post('/api/parties/:party/songs/:song/key',async(req,res)=>{const s=catalogSong(req.params.song,req.params.party);check(s&&(!localOwner(req.params.party,req.user.id)||s.owner===req.user.id)&&canEditSong(store.membership(req.params.party,req.user.id).role,req.user.id,s,req.params.party),'无权补充密钥',403);check(s.status==='needs_key','该歌曲当前无需补充密钥',409);checkOffStage(s.id);const result=await multipart(req,path.join(uploads,s.id));check(result.files.key,'请选择密钥文件');store.run("UPDATE songs SET status='queued',detail='',processing_retries=0,retry_at=0 WHERE id=?",s.id);res.json({ok:true});broadcastLibrary();});
 app.get('/api/parties/:party/songs/:song/audio',(req,res)=>{sendSongAudio(req,res,'backing');});
 app.get('/api/parties/:party/songs/:song/guide/audio',(req,res)=>{sendSongAudio(req,res,'guide');});
 function sendSongAudio(req,res,track){
  const song=catalogSong(req.params.song,req.params.party);
  check(song&&['ready','aligning'].includes(song.status),'伴奏未就绪',404);
  if(track==='guide')check(song.guide_ready,'原唱人声尚未就绪',404);
  const semitones=Number(req.query.semitones??0);
  check(validSemitones(semitones),'升降调无效');
  const file=path.join(songAudioDir(dataDir,song.id,semitones),track+'.m4a');
  check(fs.existsSync(file),'音轨尚未就绪',404);
  res.sendFile(file);
 }
 app.get('/api/parties/:party/songs/:song/lyrics',(req,res)=>{
  const song=catalogSong(req.params.song,req.params.party);
  check(song,'歌曲不存在',404);
  res.json({lyrics:song.lyrics,timed:song.timed,hasReference:!!song.reference});
 });
 app.post('/api/parties/:party/ai',async(req,res)=>{store.admin(req.params.party,req.user.id);check(!localOwner(req.params.party,req.user.id),'需要站点管理员权限',403);const prior=aiSettings(store,req.params.party),local=store.setting('ai:'+req.params.party,{});const provider=req.body.provider||prior.provider||'openai';check(['openai','qwen-filetrans'].includes(provider),'音频服务无效');const cfg={provider,endpoint:String(req.body.endpoint||prior.endpoint||(provider==='qwen-filetrans'?'https://dashscope.aliyuncs.com/api/v1':'https://api.openai.com/v1/audio/transcriptions')),model:provider==='qwen-filetrans'?AUDIO31:String(req.body.model||prior.model||'whisper-1').slice(0,100),maxCalls:Math.max(1,Math.min(100,Number(req.body.maxCalls)||30)),referenceOffset:Math.max(-60,Math.min(60,Number(req.body.referenceOffset)||0)),key:req.body.key||((local.provider||'openai')===provider?local.key:'')||''};check(typeof cfg.key==='string'&&cfg.key.length<=1000,'Key格式无效');await safeEndpoint(cfg.endpoint);store.set('ai:'+req.params.party,cfg);res.json({ok:true,configured:!!aiSettings(store,req.params.party).key});broadcast(req.params.party);});
 // Bound simultaneous raw bodies before express allocates up to 4 MiB each.
 let activeBackups=0;
 function backupSlot(req,res,next){
  if(activeBackups>=6){
   res.set('Retry-After','2').status(503).json({error:'补传繁忙，请稍后重试'});
   return;
  }
  activeBackups++;
  function release(){
   res.off('finish',release);
   res.off('close',release);
   activeBackups--;
  }
  res.once('finish',release);
  res.once('close',release);
  next();
 }
 app.post('/api/parties/:party/performances/:performance/backup',backupSlot,
  express.raw({type:'application/octet-stream',limit:'4mb'}),(req,res)=>{
   const b=req.body??Buffer.alloc(0),isFinal=req.get('X-Recording-Final')==='1';
   const {performance,partner,tape,room:r}=receiveBackup(room,store,req.params.party,req.user.id,req.params.performance,b,{
    expected:req.get('X-Recording-Expected'), backing:req.get('X-Backing-Expected'), isFinal
   });
   const summary=r.recording(performance,true);
   store.run('UPDATE performances SET manifest=? WHERE id=?',JSON.stringify(summary),performance.id);
   if(performance.ended&&(isFinal||b.length))recordings.schedule(performance.id);
   res.json({ok:true,durable:tape.durable,recording:partner?summary.partner:summary});
  });
 const recordings=installRecordings(app,{store,dataDir,deferExports:deferHeavy,guard});
 const storage=installStorage(app,{store,dataDir,guard,trackCache});
 app.get('/api/stickers',(req,res)=>res.json({items:stickers}));
 app.get('/api/stickers/:asset',(req,res)=>{const match=/^([a-f0-9]{20})\.(gif|webp)$/.exec(req.params.asset);check(match&&stickers.some(s=>s.id===match[1]),'表情不存在',404);res.set('Cache-Control','public, max-age=31536000, immutable');res.sendFile(path.join(dataDir,'stickers',req.params.asset));});
 app.get('/api/parties/:party/results',(req,res)=>{store.admin(req.params.party,req.user.id);check(store.party(req.params.party).status==='ended','歌会结束后才整理统计',409);res.json(store.setting('results:'+req.params.party)||summarizeParty(store,req.params.party));});
 app.get('/api/downloads',(req,res)=>{const f=path.join(dataDir,'downloads','release.json');res.json(fs.existsSync(f)?JSON.parse(fs.readFileSync(f,'utf8')):{version:VERSION,files:[],ios:{available:false,reason:'等待苹果签名与TestFlight分发条件'}});});
 app.get('/api/downloads/:file',(req,res)=>{check(/^[A-Za-z0-9._-]+$/.test(req.params.file),'文件名无效');const f=path.join(dataDir,'downloads',req.params.file);check(fs.existsSync(f),'安装包尚未发布',404);res.download(f);});
 app.use(express.static(distDir,{etag:true,maxAge:0,index:'index.html'}));
 app.get('/',(req,res)=>res.sendFile(path.join(distDir,'index.html')));
 app.use((err,req,res,next)=>{if(res.headersSent)return next(err);res.status(err.status||400).json({error:String(err.message||'操作失败').slice(0,300)});});
 const wss=new WebSocketServer({noServer:true,maxPayload:16000,perMessageDeflate:false,handleProtocols:protocols=>protocols.has('han-sing')?'han-sing':false});
 server.on('upgrade',(req,socket,head)=>{try{const url=new URL(req.url,'http://localhost'),parts=String(req.headers['sec-websocket-protocol']||'').split(',').map(x=>x.trim());check(url.pathname==='/ws'&&allowedOrigin(req.headers.origin,req.headers.host),'连接无效',403);const user=store.user(parts[1]),party=url.searchParams.get('party'),deviceSession=url.searchParams.get('session');check(!deviceSession||/^[a-f0-9-]{36}$/i.test(deviceSession),'连接标识无效');check(user,'请先登录',401);store.membership(party,user.id);slots.wake(party);check([...clients].filter(c=>c.party===party).length<60,'房间连接数已满');wss.handleUpgrade(req,socket,head,ws=>{const previous=[...clients].filter(c=>c.party===party&&c.user.id===user.id);for(const c of previous){releaseVoice(rooms.get(party),c);c.ws.close(4001,'Identity opened on another device');}if(previous.some(c=>!deviceSession||c.deviceSession!==deviceSession)&&performer(rooms.get(party)?.live,user.id)){rooms.get(party).finish('interrupted');}const client={ws,user,party,deviceSession,voiceV1:url.searchParams.get('voice')==='1',awaitingState:true,lastCatalog:url.searchParams.get('knownCatalog'),catalogV1:url.searchParams.get('catalog')==='1',messagesV1:url.searchParams.get('updates')==='messages-v1',last:Date.now(),messages:0};clients.add(client);room(party);presence(party);ws.on('message',(data,isBinary)=>{if(ws.readyState!==1)return;try{client.last=Date.now();limit((isBinary?'ws-audio:':'ws-control:')+user.id,isBinary?10000:300);if(isBinary){const {meta,payload}=unpack(data);room(party)?.receive(user.id,meta,payload,{client});return;}const input=JSON.parse(data);if(input.type==='ping')return send(client,{type:'pong',id:input.id,clientAt:input.at,now:Date.now()});if(input.type==='duet-ready'){
   const r=room(party),p=r?.live;
   if(p?.duet&&input.performance===p.id&&performer(p,user.id)){
    const k=p.user===user.id?'leadReady':'partnerReady';
    if(!p.duet[k]){p.duet[k]=true;r.changed();}
   }
   return;
  }
  if(input.type==='talk')return send(client,handleTalk(room(party),client,input,rooms));}catch(e){send(client,{type:'error',message:e.message});}});ws.on('error',()=>{});ws.on('close',()=>{clients.delete(client);releaseVoice(rooms.get(party),client);presence(party);});});}catch{socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');}});
 const heartbeat=setInterval(()=>{for(const c of clients){if(Date.now()-c.last>30000)c.ws.terminate();else c.ws.ping();}},10000);heartbeat.unref();server.requestTimeout=300000;
 const loadFile=path.join(dataDir,'room-load.json');
 function reportLoad(transition=false){
  try{
   // Give heavy live conversation the same background-work protection
   // as singing. An open but quiet mic must never hold the job queue.
   const now=Date.now();
   let active=false, speaking=0;
   for(const r of rooms.values()){
    if(r.live){active=true;break;}
    for(const s of voiceSnapshot(r,now).seats){
     if(s.speaking && !s.muted && !s.clip) speaking++;
    }
    if(speaking>=8){active=true;break;}
   }
   if(transition&&lastBusy===active)return;
   if(lastBusy&&!active)deferUntil=Date.now()+10000;
   lastBusy=active;
   fs.writeFileSync(loadFile+'.next',JSON.stringify({at:Date.now(),active,deferUntil}),{mode:0o600});
   fs.renameSync(loadFile+'.next',loadFile);
  }catch(error){console.warn('Room resource report:',error.code||error.name);}
 };
 if(audio) reportLoad();
 const resourceTimer=audio?setInterval(reportLoad,4000):null;
 resourceTimer?.unref();
 const cleanup=setInterval(()=>{const now=Date.now();slots.sweep(now);for(const [party,r]of rooms){const present=[...clients].filter(c=>c.party===party&&c.ws.readyState===WebSocket.OPEN);if(r.live&&[r.live.user,r.live.duet?.partner].some(id=>id&&!present.some(c=>c.user.id===id))){r.singerAbsentSince??=now;if(now-r.singerAbsentSince>60000){r.finish('interrupted');}}else r.singerAbsentSince=null;if(!r.live&&!present.length){r.emptySince??=now;if(now-r.emptySince>60000){r.close();rooms.delete(party);}}else r.emptySince=null;}},10000);cleanup.unref();
 async function close(){closing=true;updates.close();clearInterval(rateTimer);recordings.close();storage.close();jobs.close();clearInterval(cleanup);clearInterval(heartbeat);clearInterval(resourceTimer);for(const c of clients)c.ws.terminate();for(const r of rooms.values()){clearTimeout(r.advanceTimer);r.close();}await Promise.all([new Promise(resolve=>server.close(resolve)),new Promise(resolve=>wss.close(resolve))]);trackCache.close();helpers.close();guard.close();store.close();}
 return {app,server,store,rooms,jobs,helpers,recordings,storage,guard,trackCache,broadcast,slots,close};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){const app=createServer();app.server.listen(Number(process.env.PORT)||3220,process.env.HOST||'127.0.0.1',()=>console.log(`Han Sing ${VERSION} listening`));for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>app.close().then(()=>process.exit(0)));}
