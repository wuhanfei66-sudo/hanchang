import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {check, hash} from './store.mjs';
import {readJob, writeJob} from './jobs.mjs';
import {StorageGuard, MIN_FREE as GUARD_MIN_FREE} from './storage-guard.mjs';

const LEASE_MS = 75000;
const HANDOFF_MS = 90000;
const ONLINE_MS = 22000;
const CODE_MS = 15 * 60000;
const MAX_JOB_MS = 2 * 3600000;
const CHUNK_BYTES = 4 * 1024 * 1024;
const MIN_FREE = 3 * 1024 ** 3;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ACTIVE = "status IN ('queued','processing','separating') AND source_mode='original' AND deleted_at IS NULL";
const STAGES = new Set(['downloading', 'separating', 'uploading']);
const MODEL = process.env.UVR_MODEL || '/opt/han-sing/uvr/models/UVR_MDXNET_Main.onnx';
const CONFIG = new URL('./uvr/settings.json', import.meta.url);

// Windows helper packages contain the same settings file with CRLF line endings.
function configHash(config) {
 const text = config.toString('utf8').replace(/\r\n?/g, '\n');
 return hash(Buffer.from(text.replace(/\n/g, '\r\n')));
}

function wavFrames(file) {
 const fd = fs.openSync(file, 'r');
 try {
  const size = fs.fstatSync(fd).size;
  const header = Buffer.alloc(Math.min(65536, size));
  fs.readSync(fd, header, 0, header.length, 0);
  const tag = at => header.toString('ascii', at, at + 4);
  check(size >= 44 && tag(0) === 'RIFF' && header.readUInt32LE(4) === size - 8 && tag(8) === 'WAVE', '音频文件头无效', 422);
  let pcm = false;
  for (let at = 12; at + 8 <= header.length;) {
   const type = tag(at), length = header.readUInt32LE(at + 4);
   at += 8;
   if (type === 'fmt ' && length >= 16 && at + 16 <= header.length) {
    pcm = header.readUInt16LE(at) === 1 && header.readUInt16LE(at + 2) === 2 &&
      header.readUInt32LE(at + 4) === 44100 && header.readUInt32LE(at + 8) === 176400 &&
      header.readUInt16LE(at + 12) === 4 && header.readUInt16LE(at + 14) === 16;
   }
   if (type === 'data') {
    check(pcm && length > 0 && !(length % 4) && length <= 44100 * 1800 * 4 && at + length === size,
      '音频应为完整的 44.1 kHz 双声道 PCM16', 422);
    return length / 4;
   }
   at += length + (length % 2);
  }
  check(false, '缺少音频数据', 422);
 } finally {
  fs.closeSync(fd);
 }
}

export class SeparationHelpers {
 constructor(store, dataDir, guard = null) {
  this.store = store;
  this.dataDir = path.resolve(dataDir);
  this.ownsGuard = !guard;
  this.guard = guard || new StorageGuard(dataDir);
  this.spool = path.join(this.dataDir, 'uvr-jobs');
  fs.mkdirSync(this.spool, {recursive:true, mode:0o700});
  this.db = new DatabaseSync(path.join(this.spool, 'coordination.sqlite'));
  this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
  this.db.exec(fs.readFileSync(new URL('./separation-coordination.sql', import.meta.url), 'utf8'));
  const config = fs.readFileSync(CONFIG);
  this.settings = JSON.parse(config);
  this.configHash = configHash(config);
  this.uploads = new Set();
  this.timer = setInterval(() => {
   try { this.cleanExpired(); } catch (error) { console.warn('清理分离协作缓存:', error.code || error.name); }
  }, 15000);
  this.timer.unref();
 }
 get(sql, ...args) { return this.db.prepare(sql).get(...args); }
 all(sql, ...args) { return this.db.prepare(sql).all(...args); }
 run(sql, ...args) { return this.db.prepare(sql).run(...args); }
 transaction(work) {
  this.db.exec('BEGIN IMMEDIATE');
  try { const result = work(); this.db.exec('COMMIT'); return result; }
  catch (error) { this.db.exec('ROLLBACK'); throw error; }
 }
 close() { clearInterval(this.timer); this.db.close(); if (this.ownsGuard) this.guard.close(); }
 jobFile(song) { return path.join(this.spool, song + '.json'); }
 folder(song) { return path.join(this.dataDir, 'songs', song); }
 source(song) { return path.join(this.folder(song), 'separation-source.wav'); }
 stage(song, run) { return path.join(this.folder(song), '.helper-' + run); }
 song(song) {
  return UUID.test(song) && this.store.get('SELECT id,party,status,title FROM songs WHERE id=? AND ' + ACTIVE, song);
 }
 eligible(worker, party) { return worker.party === '*' || worker.party === party; }
 ownsJob(song) {
  return this.get("SELECT * FROM separation_leases WHERE song=? AND (worker='server' OR expires>?)", song, Date.now());
 }
 cancelSong(song) {
  // Used when an admin or member restarts separation: helper leases and
  // handoffs are revoked, and the server worker sees its lease disappear.
  if (!UUID.test(song)) return;
  this.transaction(() => {
   for (const row of this.all('SELECT run FROM separation_leases WHERE song=?', song)) {
    this.run('DELETE FROM disk_reservations WHERE ref=?', row.run);
   }
   this.run('DELETE FROM separation_leases WHERE song=?', song);
   this.run('DELETE FROM separation_handoffs WHERE song=?', song);
  });
 }
 online(party) {
  // The Windows app requests a new one-song token on each iteration.
  // A token alone proves nothing. Only a current, heartbeating lease counts.
  const now=Date.now();
  return !!this.get("SELECT 1 FROM separation_helpers h WHERE h.revoked IS NULL AND h.config=? AND h.last_seen>? "+
    "AND (h.party='*' OR h.party=?) AND (h.available=1 OR EXISTS "+
    "(SELECT 1 FROM separation_leases l WHERE l.worker=h.id AND l.expires>?)) LIMIT 1",
    this.configHash,now-ONLINE_MS,party,now);
 }
 desktopTask(song) {
  const worker=this.ownsJob(song.id)?.worker;
  const assigned=worker==='server'?'server':worker?'device':null;
  if(assigned==='device')return {...song,assigned,claimable:false};
  const job=song.status==='separating'?readJob(this.jobFile(song.id)):null;
  const ready=job?.song===song.id && (job.state==='queued'||(assigned==='server'&&job.state==='running'));
  const reserved=ready&&this.get('SELECT 1 FROM separation_handoffs WHERE song=? AND expires>?',song.id,Date.now());
  const claimable=!!(ready&&!reserved);
  return {...song,assigned,claimable,finishing:job?.state==='ready'};
 }
 progress(song) {
  const lease = this.ownsJob(song);
  if (!lease || lease.worker === 'server') {
   return !!this.get("SELECT 1 FROM separation_handoffs WHERE song=? AND target<>'server' AND expires>?", song, Date.now())
     ? '正在转交给分离助手' : '';
  }
  const stage = {downloading:'接收原唱', separating:'正在分轨', uploading:'回传音轨'}[lease.stage] || '正在处理';
  return '分离助手 · ' + stage + ' · ' + Math.round(lease.progress * 100) + '%';
 }
 createCode(party) {
  return this.transaction(() => {
   const now = Date.now();
   check(this.get('SELECT COUNT(*) n FROM separation_pair_codes WHERE party=? AND expires>?', party, now).n < 10,
     '有效配对码过多，请稍后再试', 429);
   const code = randomBytes(12).toString('base64url'), expires = now + CODE_MS;
   this.run('INSERT INTO separation_pair_codes(code_hash,party,expires) VALUES(?,?,?)', hash(code), party, expires);
   return {code, expires};
  });
 }
 pair(input) {
  const code = typeof input?.code === 'string' ? input.code.trim() : '';
  check(/^[A-Za-z0-9_-]{16}$/.test(code), '配对码无效或已使用', 401);
  return this.transaction(() => {
   const now = Date.now(), key = hash(code);
   const row = this.get('SELECT party FROM separation_pair_codes WHERE code_hash=? AND expires>?', key, now);
   check(row, '配对码无效或已使用', 401);
   check(this.get('SELECT COUNT(*) n FROM separation_helpers WHERE party=? AND revoked IS NULL', row.party).n < 24,
     '此范围的协作电脑已满，请管理员取消不用的设备', 429);
   const token = randomBytes(32).toString('base64url'), id = randomUUID();
   const name = typeof input.name === 'string' ? input.name.trim().slice(0, 48) : '';
   this.run('INSERT INTO separation_helpers(id,token_hash,party,name,created) VALUES(?,?,?,?,?)', id, hash(token), row.party, name || '分离助手', now);
   this.run('DELETE FROM separation_pair_codes WHERE code_hash=?', key);
   return {token, id, ...this.modelInfo()};
  });
 }
 modelInfo() {
  return {protocol:1, modelSha256:this.settings.model_sha256, configSha256:this.configHash};
 }
 selfClaim(user, room, songId) {
  return this.transaction(()=>{
   const song=this.song(songId);
   check(song,'这首歌已完成或不在待分离列表',404);
   const own=this.store.get('SELECT owner FROM songs WHERE id=?',song.id)?.owner===user;
   const member=UUID.test(room||'')&&this.store.get(`SELECT 1 FROM members m JOIN parties p ON p.id=m.party
    WHERE m.party=? AND m.user=? AND p.status='active'`,room,user);
   check(own||member||this.store.setting('admin-user:'+user,false),'请先进入歌房或选择自己上传的歌曲',403);
   const now=Date.now(),id=randomUUID(),token=randomBytes(32).toString('base64url');
   this.run('INSERT INTO separation_helpers(id,token_hash,party,name,created) VALUES(?,?,?,?,?)',id,hash(token),song.party,'自助分离',now);
   this.run('INSERT INTO separation_self_claims(worker,song,expires) VALUES(?,?,?)',id,song.id,now+MAX_JOB_MS+10*60000);
   return {token,...this.modelInfo()};
  });
 }
 authenticate(req) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('Authorization') || '')?.[1];
  const worker = token && this.get('SELECT * FROM separation_helpers WHERE token_hash=? AND revoked IS NULL', hash(token));
  check(worker, '配对已失效，请重新配对', 401);
  const manual=this.get('SELECT song,expires FROM separation_self_claims WHERE worker=?',worker.id);
  check(!manual||manual.expires>Date.now(),'本次自助分离已过期',401);
  if(manual)worker.manualSong=manual.song;
  return worker;
 }
 activeLease(worker, song, run) {
  const row = this.song(song), lease = this.ownsJob(song);
  check(row && this.eligible(worker, row.party) && lease?.worker === worker.id && lease.run === run,
    '这首歌已收回或转交', 409);
  return lease;
 }
 enoughDisk(reserve = 0) {
  const stat = fs.statfsSync(this.dataDir);
  return stat.bavail * stat.bsize >= MIN_FREE + reserve && stat.bavail * stat.bsize >= GUARD_MIN_FREE && this.guard.canReserve(reserve);
 }
 rawDiskFree() { const stat = fs.statfsSync(this.dataDir); return stat.bavail * stat.bsize; }
 poll(worker, input) {
  return this.transaction(() => {
   const now = Date.now();
   const matching = input?.configSha256 === this.configHash && input?.protocol === 1;
   const available = matching && input.ready === true;
   const device = typeof input?.device === 'string' ? input.device.slice(0, 120) : '';
   this.run('UPDATE separation_helpers SET config=?,available=?,gpu=?,device=?,last_seen=? WHERE id=?',
    matching ? this.configHash : '', Number(available&&!worker.manualSong), Number(input?.gpu === true), device, now, worker.id);
   check(matching, '请下载与服务器设置一致的新版分离助手', 426);
   if (!available || this.get('SELECT 1 FROM separation_leases WHERE worker=? AND expires>?', worker.id, now)) return null;
   const reserved = this.get('SELECT song FROM separation_handoffs WHERE target=? AND expires>?', worker.id, now);
   if(worker.manualSong){
    const song=this.song(worker.manualSong);
    check(song,'这首歌已完成或不再等待分离',409);
    const current=this.ownsJob(song.id),handoff=this.get('SELECT target FROM separation_handoffs WHERE song=? AND expires>?',song.id,now);
    check(!handoff||handoff.target===worker.id,'这首歌正在转交给其他设备',409);
    check(!current||current.worker==='server','另一台电脑已接领这首歌',409);
    if(current?.worker==='server'){
     this.run('INSERT OR REPLACE INTO separation_handoffs(song,target,expires) VALUES(?,?,?)',song.id,worker.id,now+HANDOFF_MS);
     return null;
    }
   }
   const candidates = worker.manualSong||reserved
    ? [this.song(worker.manualSong||reserved.song)].filter(Boolean)
    : this.store.all("SELECT id,party,status,title FROM songs WHERE " + ACTIVE +
      " AND (?='*' OR party=?) ORDER BY created,id", worker.party, worker.party);
   for (const song of candidates) {
    if (!this.eligible(worker, song.party) || this.ownsJob(song.id)) continue;
    const handoff = this.get('SELECT target FROM separation_handoffs WHERE song=? AND expires>?', song.id, now);
    if (handoff && handoff.target !== worker.id) continue;
    const job = readJob(this.jobFile(song.id));
    if (job?.song !== song.id || job.state !== 'queued' || !/^[a-f0-9]{64}$/.test(job.inputSha256 || '')) continue;
    let frames, size;
    try { frames = wavFrames(this.source(song.id)); size = fs.statSync(this.source(song.id)).size; }
    catch { continue; }
    if (!this.enoughDisk(3 * size)) return null;
    const run = randomUUID(), expires = now + LEASE_MS;
    const diskLease = this.guard.reserveIn(this.db, 'helper', 3 * size, {ttl: MAX_JOB_MS + 10 * 60000, note:'helper separation ' + song.id});
    if (!diskLease) return null;
    this.run("INSERT OR REPLACE INTO separation_leases(song,worker,run,expires,deadline,stage) VALUES(?,?,?,?,?,'downloading')",
      song.id, worker.id, run, expires, now + MAX_JOB_MS);
    this.run('UPDATE disk_reservations SET ref=? WHERE id=?', run, diskLease.id);
    this.run('INSERT INTO separation_staging(song,run) VALUES(?,?)', song.id, run);
    this.run('DELETE FROM separation_handoffs WHERE song=?', song.id);
    return {song:song.id, title:song.title, run, frames, size, sha256:job.inputSha256, leaseSeconds:LEASE_MS/1000};
   }
   return null;
  });
 }
 heartbeat(worker, song, run, input) {
  return this.transaction(() => {
   const lease = this.activeLease(worker, song, run), now = Date.now();
   const expires = Math.min(now + LEASE_MS, lease.deadline);
   check(expires > now, '这次处理已超时', 409);
   const progress = Number.isFinite(input?.progress) ? Math.max(lease.progress, Math.min(1, input.progress)) : lease.progress;
   const stage = STAGES.has(input?.stage) ? input.stage : lease.stage;
   this.run('UPDATE separation_leases SET expires=?,progress=?,stage=? WHERE song=? AND run=?', expires, progress, stage, song, run);
   this.run('UPDATE separation_helpers SET last_seen=? WHERE id=?', now, worker.id);
   return {leaseSeconds:(expires - now)/1000};
  });
 }
 release(worker, song, run) {
  this.transaction(() => {
   this.activeLease(worker, song, run);
   this.run('DELETE FROM separation_leases WHERE song=? AND run=?', song, run);
   this.run('DELETE FROM disk_reservations WHERE ref=?', run);
   this.run("INSERT OR REPLACE INTO separation_handoffs(song,target,expires) VALUES(?,'server',?)", song, Date.now() + HANDOFF_MS);
   this.run('UPDATE separation_helpers SET available=0 WHERE id=?', worker.id);
  });
  this.cleanStage(song, run);
 }
 async upload(worker, song, run, stem, offset, bytes) {
  this.activeLease(worker, song, run);
  check(['backing','guide'].includes(stem) && Number.isSafeInteger(offset) && offset >= 0 &&
    Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= CHUNK_BYTES, '分轨片段格式无效');
  const key = run + ':' + stem, folder = this.stage(song, run), file = path.join(folder, stem + '.wav');
  check(!this.uploads.has(key), '同一分轨正在上传，稍后重试', 409);
  const max = wavFrames(this.source(song)) * 4 + 65536;
  check(offset + bytes.length <= max, '分轨超过原唱时长', 413);
  check(this.rawDiskFree() >= GUARD_MIN_FREE + bytes.length, '服务器空间不足，无法接收分轨', 507);
  this.uploads.add(key);
  try {
   fs.mkdirSync(folder, {mode:0o700, recursive:true});
   const track = await fs.promises.open(file, 'a+', 0o600);
   try {
    const prior = (await track.stat()).size;
    if (offset < prior && offset + bytes.length <= prior) return {received:prior};
    check(offset === prior, '分轨片段顺序有误', 409);
    try { await track.writeFile(bytes); }
    catch (error) { await track.truncate(prior); throw error; }
   } finally { await track.close(); }
   this.activeLease(worker, song, run);
   return {received:offset + bytes.length};
  } finally { this.uploads.delete(key); }
 }
 complete(worker, song, run) {
  this.transaction(() => {
   this.activeLease(worker, song, run);
   check(!['backing','guide'].some(stem => this.uploads.has(run + ':' + stem)), '请先等分轨上传完成', 409);
   const frames = wavFrames(this.source(song)), stage = this.stage(song, run), file = this.jobFile(song), job = readJob(file);
   check(job?.state === 'queued', '当前分离任务已结束', 409);
   const stems = ['backing.wav','guide.wav'];
   check(stems.every(stem => fs.existsSync(path.join(stage, stem)) && wavFrames(path.join(stage, stem)) === frames),
     '两个分轨必须与原唱长度一致', 422);
   const output = path.join(this.folder(song), 'separated');
   fs.mkdirSync(output, {recursive:true, mode:0o700});
   fs.rmSync(path.join(output, 'worker-cache.json'), {force:true});
   for (const stem of stems) fs.renameSync(path.join(stage, stem), path.join(output, stem));
   const report = {engine:'UVR-MDX-Net-Helper', provider:worker.gpu ? 'DirectML' : 'CPU',
    model_sha256:this.settings.model_sha256, source_sha256:job.inputSha256, frames, sample_rate:44100,
    channels:2, duration:frames / 44100};
   writeJob(path.join(output, 'separation.json'), report);
   writeJob(path.join(output, 'worker-cache.json'), {version:1, configSha256:this.configHash,
    sourceSha256:job.inputSha256, modelSha256:this.settings.model_sha256});
   writeJob(file, {...job, state:'ready', stage:'ready', progress:1, finished:Date.now(), worker:'helper', report});
   this.run('DELETE FROM separation_leases WHERE song=? AND run=?', song, run);
   this.run('DELETE FROM disk_reservations WHERE ref=?', run);
  });
  this.cleanStage(song, run);
 }
 cleanStage(song, run) {
  if (!UUID.test(song) || !UUID.test(run) || ['backing','guide'].some(stem => this.uploads.has(run + ':' + stem))) return;
  const stage = this.stage(song, run);
  if (fs.existsSync(stage) && !fs.lstatSync(stage).isSymbolicLink()) {
   for (const stem of ['backing.wav','guide.wav']) fs.rmSync(path.join(stage, stem), {force:true});
   fs.rmdirSync(stage);
  }
  this.run('DELETE FROM separation_staging WHERE run=?', run);
 }
 cleanExpired() {
  const now = Date.now();
  for (const row of this.all("SELECT run FROM separation_leases WHERE worker<>'server' AND expires<=?", now)) this.run('DELETE FROM disk_reservations WHERE ref=?', row.run);
  this.run("DELETE FROM separation_leases WHERE worker<>'server' AND expires<=?", now);
  this.run('DELETE FROM disk_reservations WHERE expires<=?', now);
  this.run('DELETE FROM separation_handoffs WHERE expires<=?', now);
  this.run('DELETE FROM separation_pair_codes WHERE expires<=?', now);
  this.run('DELETE FROM separation_helpers WHERE id IN (SELECT worker FROM separation_self_claims WHERE expires<=?)',now);
  this.run('DELETE FROM separation_self_claims WHERE expires<=?',now);
  for (const record of this.all('SELECT song,run FROM separation_staging WHERE run NOT IN (SELECT run FROM separation_leases)'))
   this.cleanStage(record.song, record.run);
 }
 devices(party, global) {
  const now = Date.now();
  const workers = this.all("SELECT id,party,name,device,gpu,available,last_seen FROM separation_helpers WHERE revoked IS NULL AND (?=1 OR party=?) ORDER BY created DESC",
    Number(global), party);
  const leases = this.all("SELECT song,worker,progress FROM separation_leases WHERE worker='server' OR expires>?", now);
  const reserved = this.all("SELECT song,target FROM separation_handoffs WHERE target<>'server' AND expires>?", now);
  const visible = song => song && (global || song.party === party);
  const decorated = workers.map(worker => {
   const current = leases.find(row => row.worker === worker.id);
   const destination = reserved.find(row => row.target === worker.id);
   const song = this.song(current?.song || destination?.song || '');
   return {id:worker.id, name:worker.name, device:worker.device, gpu:!!worker.gpu, global:worker.party==='*',
    online:worker.last_seen > now - ONLINE_MS, ready:!!worker.available && !current && !destination,
    busy:!!(current || destination), title:visible(song) ? song.title : '', progress:current?.progress || 0};
  });
  const local = leases.filter(row => row.worker === 'server').map(row => {
   const song = this.song(row.song);
   const job = song && readJob(this.jobFile(song.id));
   return visible(song) && {id:song.id,title:song.title,progress:job?.progress || 0,
    transferring:reserved.some(item => item.song === song.id),
    targets:decorated.filter((worker, index) => worker.online && worker.ready && worker.gpu &&
      this.eligible(workers[index], song.party)).map(worker => worker.id)};
  }).filter(Boolean);
  return {workers:decorated, local, global};
 }
 transfer(party, global, songId, workerId) {
  this.transaction(() => {
   const song = this.song(songId), now = Date.now();
   check(song && (global || song.party === party), '找不到可转交的曲目', 404);
   check(this.ownsJob(songId)?.worker === 'server' && readJob(this.jobFile(songId))?.state === 'running',
     '服务器已停止处理这首歌，请刷新列表', 409);
   const worker = this.get('SELECT * FROM separation_helpers WHERE id=? AND revoked IS NULL', String(workerId || ''));
   check(worker && worker.config === this.configHash && worker.gpu && worker.available && this.eligible(worker, song.party) &&
    worker.last_seen > now - ONLINE_MS &&
    !this.get('SELECT 1 FROM separation_leases WHERE worker=? AND expires>?', worker.id, now) &&
    !this.get('SELECT 1 FROM separation_handoffs WHERE (target=? OR song=?) AND expires>?', worker.id, songId, now),
    '请选择空闲且已连接的显卡助手', 409);
   this.run('INSERT OR REPLACE INTO separation_handoffs(song,target,expires) VALUES(?,?,?)', songId, worker.id, now + HANDOFF_MS);
  });
 }
 revoke(party, global, id) {
  this.transaction(() => {
   const worker = this.get('SELECT id,party FROM separation_helpers WHERE id=? AND revoked IS NULL', id);
   check(worker && (global || worker.party === party), '找不到这台电脑', 404);
   this.run('UPDATE separation_helpers SET revoked=?,available=0 WHERE id=?', Date.now(), id);
   this.run('DELETE FROM separation_handoffs WHERE target=?', id);
   // New requests stop immediately. Keep the lease until the last safe deadline
   // so an in-flight model has time to see the revoked credential and exit.
  });
 }
 routes(app, limit) {
  const api = express.Router();
  api.use((req,res,next) => { res.set('Cache-Control', 'no-store'); next(); });
  api.post('/pair', (req,res) => {
   limit('helper-pair:' + req.ip, 12);
   res.json(this.pair(req.body));
  });
  api.use((req,res,next) => {
   req.helper = this.authenticate(req);
   limit('helper:' + req.helper.id, 360);
   next();
  });
  api.get('/info', (req,res) => res.json(this.modelInfo()));
  api.get('/model', (req,res) => {
   check(fs.existsSync(MODEL), '服务器的分离模型仍未就绪', 503);
   res.sendFile(path.resolve(MODEL), {acceptRanges:false, cacheControl:false});
  });
  api.post('/poll', (req,res) => res.json({job:this.poll(req.helper, req.body)}));
  api.use('/jobs/:song', (req,res,next) => {
   req.songId = req.params.song;
   req.runId = req.get('X-Worker-Run') || '';
   this.activeLease(req.helper, req.songId, req.runId);
   next();
  });
  api.get('/jobs/:song/source', (req,res) => res.sendFile(this.source(req.songId), {acceptRanges:false, cacheControl:false}));
  api.post('/jobs/:song/heartbeat', (req,res) => res.json(this.heartbeat(req.helper, req.songId, req.runId, req.body)));
  api.put('/jobs/:song/stems/:stem', express.raw({type:'application/octet-stream',limit:CHUNK_BYTES,inflate:false}), async (req,res) => {
   res.json(await this.upload(req.helper, req.songId, req.runId, req.params.stem, Number(req.query.offset), req.body));
  });
  api.post('/jobs/:song/complete', (req,res) => { this.complete(req.helper, req.songId, req.runId); res.json({ok:true}); });
  api.post('/jobs/:song/release', (req,res) => { this.release(req.helper, req.songId, req.runId); res.json({ok:true}); });
  app.use('/api/separation-worker', api);
 }
 adminRoutes(app, limit) {
  const context = req => {
   const party = req.params.party;
   this.store.admin(party, req.user.id);
   check(!this.store.setting('member-room:'+party,false)||this.store.setting('admin-user:'+req.user.id,false),'需要站点管理员权限',403);
   return {party, global:!!this.store.setting('admin-user:' + req.user.id, false)};
  };
  const base = '/api/parties/:party/separation-helpers';
  app.get(base, (req,res) => {
   const {party, global} = context(req);
   res.json(this.devices(party, global));
  });
  app.post(base + '/pair-code', (req,res) => {
   const {party, global} = context(req);
   limit('helper-code:' + req.user.id, 10);
   check(req.body?.global !== true || global, '只有站点管理员能授权公共曲库', 403);
   res.set('Cache-Control', 'no-store').json(this.createCode(req.body?.global === true ? '*' : party));
  });
  app.post(base + '/transfer', (req,res) => {
   const {party, global} = context(req);
   this.transfer(party, global, req.body?.song, req.body?.worker);
   res.json({ok:true});
  });
  app.delete(base + '/:helper', (req,res) => {
   const {party, global} = context(req);
   this.revoke(party, global, req.params.helper);
   res.json({ok:true});
  });
 }
}
