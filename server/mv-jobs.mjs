import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {hash, check} from './store.mjs';
import {recordingExpired, RECORDING_TTL_MS} from '../shared/recording-policy.mjs';
import {movieScene} from '../shared/mv-design.mjs';
import {StorageGuard} from './storage-guard.mjs';

export const leaseMs = 90000;
export const maxMovieBytes = 320 * 1024 ** 2;
export const uploadChunk = 2 * 1024 ** 2;

export function initMovies(store) {
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store.db.exec(`CREATE TABLE IF NOT EXISTS recording_movies (
    performance TEXT NOT NULL, layout TEXT NOT NULL, status TEXT NOT NULL,
    requested INTEGER NOT NULL, updated INTEGER NOT NULL, run TEXT, owner TEXT, lease TEXT,
    expires INTEGER, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(performance,layout)
    )`);
    if (!store.all('PRAGMA table_info(recording_movies)').some(column=>column.name==='design')) {
      store.db.exec('ALTER TABLE recording_movies ADD COLUMN design TEXT');
    }
    store.db.exec('COMMIT');
  } catch(error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}

export function movie(store, id, layout) {
  return store.get('SELECT * FROM recording_movies WHERE performance=? AND layout=?', id, layout);
}

export function movieFolder(dataDir, id, layout) {
  return path.join(dataDir, 'recordings', id, 'movie-' + layout);
}

export function queueMovie(store, id, layout, design=null) {
  const now = Date.now();
  store.run(`INSERT INTO recording_movies(performance,layout,status,requested,updated,design)
    VALUES(?,?,'queued',?,?,?) ON CONFLICT(performance,layout) DO UPDATE
    SET status='queued',requested=excluded.requested,updated=excluded.updated,error=NULL,run=NULL,attempts=0
    WHERE recording_movies.status='failed'`, id, layout, now, now, design && JSON.stringify(design));
  return movie(store, id, layout);
}

export function claimMovie(store, p, layout, user) {
  check(p.user===user,'只有演唱者可以把自己的录音交给本机处理',403);
  const now = Date.now(), secret = randomBytes(32).toString('base64url');
  const previous = movie(store,p.id,layout);
  check(previous && ['queued','rendering','ready'].includes(previous.status),'请先生成或刷新任务状态',409);
  check(previous.status!=='ready','该 MV 已经生成',409);
  const result = store.run(`UPDATE recording_movies SET status='local-preparing',owner=?,lease=?,expires=?,updated=?
    WHERE performance=? AND layout=? AND status IN ('queued','rendering') AND lease IS NULL
    AND NOT EXISTS(SELECT 1 FROM recording_movies active WHERE active.owner=? AND active.expires>?)`,
    user,hash(secret),now+leaseMs,now,p.id,layout,user,now);
  check(result.changes===1,'任务已被接领，请刷新',409);
  return secret;
}

export function activeMovieLease(store, p, layout, req, extend=true) {
  const task=movie(store,p.id,layout);
  const token=req.get('X-Compute-Lease')||'';
  check(task?.owner===req.user.id && task.lease && task.lease===hash(token) && task.expires>Date.now()
    && task.status.startsWith('local-'),'本地任务已失效，请重新接单',409);
  if(extend) store.run('UPDATE recording_movies SET expires=? WHERE performance=? AND layout=? AND lease=?',
    Date.now()+leaseMs,p.id,layout,task.lease);
  return task;
}

export function returnMovie(store,p,layout,task) {
  store.run(`UPDATE recording_movies SET status='queued',owner=NULL,lease=NULL,expires=NULL,updated=?
    WHERE performance=? AND layout=? AND lease=?`,Date.now(),p.id,layout,task.lease);
}

export function cleanupMovies(store, dataDir) {
  const now = Date.now();
  for (const task of store.all(`SELECT performance,layout,lease FROM recording_movies
    WHERE expires<=? AND lease IS NOT NULL`,now)) {
    const result=store.run(`UPDATE recording_movies SET status='queued',owner=NULL,lease=NULL,expires=NULL,updated=?
      WHERE performance=? AND layout=? AND expires<=?`,now,task.performance,task.layout,now);
    if(result.changes) fs.rmSync(path.join(movieFolder(dataDir,task.performance,task.layout),'incoming-'+task.lease.slice(0,24)+'.mp4'),{force:true});
  }
  store.run(`DELETE FROM recording_movies WHERE performance IN
    (SELECT id FROM performances WHERE recording_deleted_at IS NOT NULL OR ended<=?)`,now-RECORDING_TTL_MS);
}

export function movieInput(store,id) {
  return store.get(`SELECT p.id,p.user,p.party,p.song,p.semitones,p.ended,p.recording_deleted_at,
    u.name,s.title,s.duration,s.filename,s.lyrics,s.timed,u.avatar
    FROM performances p JOIN users u ON u.id=p.user JOIN songs s ON s.id=p.song WHERE p.id=?`,id);
}

const absolute = name=>fileURLToPath(new URL(name,import.meta.url));
export function movieCommand(executable,args,{timeout=300000,abort=()=>false}={}) {
  return new Promise((resolve,reject)=>{
    const unix=process.platform!=='win32';
    const child=spawn(executable,args,{stdio:['ignore','pipe','pipe'],detached:unix});
    const started=Date.now();
    let stdout='',stderr='',stopped=false;
    const stop=()=>{
      if(stopped||child.exitCode!==null||child.signalCode!==null||!child.pid)return;
      stopped=true;
      try{unix?process.kill(-child.pid,'SIGKILL'):child.kill();}catch(error){if(error.code!=='ESRCH')throw error;}
    };
    const timer=setInterval(()=>{if(Date.now()-started>timeout||abort())stop();},300);
    child.stdout.on('data',b=>{if(stdout.length<2e6)stdout+=b;});
    child.stderr.on('data',b=>{if(stderr.length<16000)stderr+=b;});
    child.once('error',error=>{clearInterval(timer);reject(error);});
    child.once('close',code=>{
      clearInterval(timer);
      code===0?resolve(stdout):reject(Object.assign(new Error(stderr||'MV process stopped'),{stopped}));
    });
  });
}

export async function prepareMovie(store,dataDir,job) {
  const p=movieInput(store,job.performance);
  check(p&&!recordingExpired(p),'录音已过期',410);
  const disk=fs.statfsSync(dataDir);
  check(disk.bavail*disk.bsize>1024**3,'服务器剩余空间不足',507);
  const recording=path.join(dataDir,'recordings',p.id),dir=movieFolder(dataDir,p.id,job.layout);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const request={id:p.id,song:p.song,duration:p.duration,semitones:p.semitones,ended:p.ended,desktop:p.filename==='desktop-audio'};
  const raw=await movieCommand(process.env.RECORDING_PYTHON||process.env.PYTHON||'python3',
    [absolute('record_export.py'),dataDir,JSON.stringify(request)]);
  const ready=JSON.parse(raw.trim().split('\n').at(-1));
  let timed=[];
  try{timed=JSON.parse(p.timed||'[]');}catch{}
  if(!Array.isArray(timed))timed=[];
  const photo=path.join(dir,'avatar.png');
  const avatar=/^[a-f0-9-]{36}-[a-f0-9]{20}\.png$/.test(p.avatar||'')?path.join(dataDir,'avatars',p.avatar):null;
  fs.copyFileSync(avatar&&fs.existsSync(avatar)?avatar:absolute('../dist/icon-512.png'),photo);
  const config={format:job.layout,photo,title:p.title,name:p.name,duration:p.duration,ended:p.ended,
    lyrics:p.lyrics||'',timed,timing:path.join(recording,'timing.jsonl'),mixed:!!ready.files['mix.flac'],
    audio:path.join(recording,'download-v2',ready.files['mix.flac']||ready.files['vocal-original.flac'])};
  if (job.design) {
    config.design=JSON.parse(job.design);
    config.scene=movieScene(config.design);
    if(config.design.background==='image')config.background=path.join(dir,'background.jpg');
  }
  const configFile=path.join(dir,'request.json');
  fs.writeFileSync(configFile,JSON.stringify(config),{mode:0o600});
  await movieCommand(process.env.PYTHON||'python3',[absolute('record_mv.py'),configFile,'--plan']);
  return {dir,configFile};
}

export async function processMovie(store,dataDir,job) {
  const now=Date.now(),run=randomBytes(16).toString('hex');
  const result=store.run(`UPDATE recording_movies SET run=?,updated=?,attempts=attempts+1,status=CASE WHEN status='queued' THEN 'rendering' ELSE status END
    WHERE performance=? AND layout=? AND status=?`,run,now,job.performance,job.layout,job.status);
  if(!result.changes)return;
  const guard=new StorageGuard(dataDir);
  const lease=guard.reserve('mv-job',512*1024**2,{ttl:1300000,note:'movie '+job.performance});
  if(!lease){
    store.run(`UPDATE recording_movies SET status='queued',error='waiting space',run=NULL,attempts=MAX(0,attempts-1),updated=?
      WHERE performance=? AND layout=? AND run=?`,Date.now(),job.performance,job.layout,run);
    guard.close();
    return;
  }
  try {
    const {dir,configFile}=await prepareMovie(store,dataDir,job);
    const changes=store.run(`UPDATE recording_movies SET status='local-ready',updated=?
      WHERE performance=? AND layout=? AND status='local-preparing' AND run=? AND expires>?`,
      Date.now(),job.performance,job.layout,run,Date.now());
    if(changes.changes)return;
    const stillOurs=()=>{const current=movie(store,job.performance,job.layout);
      return current?.status==='rendering'&&current.run===run;};
    if(!stillOurs())return;
    await movieCommand(process.env.PYTHON||'python3',[absolute('record_mv.py'),configFile],
      {timeout:1150000,abort:()=>!stillOurs()});
    if(!stillOurs())return;
    fs.renameSync(path.join(dir,'mv.mp4'),path.join(dir,'finished.mp4'));
    store.run(`UPDATE recording_movies SET status='ready',updated=? WHERE performance=? AND layout=? AND status='rendering' AND run=?`,
      Date.now(),job.performance,job.layout,run);
  }catch(error){
    if(error.status===507){
      store.run(`UPDATE recording_movies SET status='queued',error='waiting space',updated=?,lease=NULL,expires=NULL,owner=NULL,attempts=MAX(0,attempts-1)
        WHERE performance=? AND layout=? AND run=? AND status IN ('rendering','local-preparing')`,Date.now(),job.performance,job.layout,run);
    }else store.run(`UPDATE recording_movies SET status='failed',error=?,updated=?,lease=NULL,expires=NULL,owner=NULL
      WHERE performance=? AND layout=? AND run=? AND (status='rendering' OR (status='local-preparing' AND ?=0))`,
      error.status?error.message:'MV 生成失败，请重试',Date.now(),job.performance,job.layout,run,Number(!!error.stopped));
    if(!error.stopped&&error.status!==507)console.warn('MV worker:',String(error.message).slice(0,220));
  }finally{
    guard.release(lease.id);guard.close();
    fs.rmSync(path.join(movieFolder(dataDir,job.performance,job.layout),'mv.mp4'),{force:true});
  }
}

export function nextMovie(store,now=Date.now(),localOnly=false) {
  return store.get(`SELECT m.* FROM recording_movies m JOIN performances p ON p.id=m.performance
    JOIN parties r ON r.id=p.party WHERE ((m.status='local-preparing' AND m.expires>?)
      OR (?=0 AND m.status='queued' AND r.status='ended')) AND p.ended>0 AND p.ended<? AND p.recording_deleted_at IS NULL
    ORDER BY CASE WHEN m.status='local-preparing' THEN 0 ELSE 1 END,m.requested LIMIT 1`,now,Number(localOnly),now-15000);
}
