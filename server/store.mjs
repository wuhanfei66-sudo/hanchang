import {publicGiftText} from './social.mjs';
import {aiSettings} from './ai-config.mjs';
import {GIFTS} from '../shared/gifts.mjs';
import {recordAtmosphere} from './atmosphere.mjs';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const id = () => randomUUID();
export const token = () => randomBytes(24).toString('base64url');
export const hash = value => createHash('sha256').update(value).digest('hex');
export const check = (condition, message, status=400) => { if(!condition)throw Object.assign(new Error(message),{status}); };
export class Store {
 constructor(directory){
  this.dir=directory;fs.mkdirSync(directory,{recursive:true,mode:0o700});
  this.db=new DatabaseSync(path.join(directory,'han-sing.sqlite'));
  this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS parties(id TEXT PRIMARY KEY,code TEXT UNIQUE,name TEXT,owner TEXT REFERENCES users(id),status TEXT,created INTEGER,ended INTEGER);
CREATE TABLE IF NOT EXISTS members(party TEXT REFERENCES parties(id),user TEXT REFERENCES users(id),role TEXT DEFAULT 'audience',balance INTEGER DEFAULT 1000 CHECK(balance>=0),joined INTEGER, muted INTEGER DEFAULT 0, PRIMARY KEY(party,user));
CREATE TABLE IF NOT EXISTS songs(id TEXT PRIMARY KEY,party TEXT REFERENCES parties(id),owner TEXT REFERENCES users(id),title TEXT,status TEXT,detail TEXT DEFAULT '',original TEXT,filename TEXT,reference TEXT,lyrics TEXT DEFAULT '',timed TEXT DEFAULT '[]',duration REAL DEFAULT 0,sha256 TEXT,created INTEGER,source_mode TEXT NOT NULL DEFAULT 'backing' CHECK(source_mode IN ('original','backing')),guide_ready INTEGER NOT NULL DEFAULT 0 CHECK(guide_ready IN (0,1)));
CREATE TABLE IF NOT EXISTS queue(id TEXT PRIMARY KEY,party TEXT REFERENCES parties(id),user TEXT REFERENCES users(id),song TEXT REFERENCES songs(id),position INTEGER,UNIQUE(party,user));
CREATE TABLE IF NOT EXISTS queue_duet(id TEXT PRIMARY KEY REFERENCES queue(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS queue_pitch(id TEXT PRIMARY KEY REFERENCES queue(id) ON DELETE CASCADE, semitones INTEGER NOT NULL CHECK(semitones BETWEEN -6 AND 6));
CREATE TABLE IF NOT EXISTS performances(id TEXT PRIMARY KEY,party TEXT REFERENCES parties(id),user TEXT REFERENCES users(id),song TEXT REFERENCES songs(id),status TEXT,started INTEGER,ended INTEGER,manifest TEXT DEFAULT '{}');
CREATE TABLE IF NOT EXISTS gifts(id TEXT PRIMARY KEY,party TEXT REFERENCES parties(id),sender TEXT REFERENCES users(id),performance TEXT REFERENCES performances(id),kind INTEGER,cost INTEGER,created INTEGER);
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,party TEXT REFERENCES parties(id),user TEXT REFERENCES users(id),text TEXT,type TEXT,created INTEGER);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);
CREATE INDEX IF NOT EXISTS msg_party ON messages(party,created); CREATE INDEX IF NOT EXISTS gift_party ON gifts(party,performance);
CREATE INDEX IF NOT EXISTS gift_performance_sender ON gifts(performance,sender);CREATE INDEX IF NOT EXISTS performance_party_user ON performances(party,user);
`);
  const userColumns=new Set(this.db.prepare('PRAGMA table_info(users)').all().map(column=>column.name));
  if(!userColumns.has('avatar'))this.db.exec("ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT ''");
  const songColumns=new Set(this.db.prepare('PRAGMA table_info(songs)').all().map(column=>column.name));
  if(!songColumns.has('auto_lyrics'))this.db.exec("ALTER TABLE songs ADD COLUMN auto_lyrics INTEGER NOT NULL DEFAULT 0 CHECK(auto_lyrics IN (0,1))");
  if(!songColumns.has('source_mode'))this.db.exec("ALTER TABLE songs ADD COLUMN source_mode TEXT NOT NULL DEFAULT 'backing' CHECK(source_mode IN ('original','backing'))");
  if(!songColumns.has('guide_ready'))this.db.exec("ALTER TABLE songs ADD COLUMN guide_ready INTEGER NOT NULL DEFAULT 0 CHECK(guide_ready IN (0,1))");
  for(const [name,type] of [['deleted_at','INTEGER'],['deleted_by','TEXT'],['processing_retries','INTEGER NOT NULL DEFAULT 0'],['retry_at','INTEGER NOT NULL DEFAULT 0'],['lyric_language',"TEXT NOT NULL DEFAULT 'auto'"],['artist',"TEXT NOT NULL DEFAULT ''"],['tags',"TEXT NOT NULL DEFAULT ''"],['alignment_retries','INTEGER NOT NULL DEFAULT 0']])if(!songColumns.has(name))this.db.exec(`ALTER TABLE songs ADD COLUMN ${name} ${type}`);
  const performanceColumns=new Set(this.db.prepare('PRAGMA table_info(performances)').all().map(column=>column.name));
  if(!performanceColumns.has('recording_deleted_at'))this.db.exec('ALTER TABLE performances ADD COLUMN recording_deleted_at INTEGER');
  if(!performanceColumns.has('semitones'))this.db.exec('ALTER TABLE performances ADD COLUMN semitones INTEGER NOT NULL DEFAULT 0');
 }
 // Only the main room server owns recovery. Workers may open the same database
 // many times while a performance is live. SQLite releases this separate
 // writer lock on process exit without blocking the song database.
 claimRoomServer(){
  if(this.ownerLock)return;
  const lock=new DatabaseSync(path.join(this.dir,'room-owner.sqlite'));
  try{
   lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
   const now=Date.now();
   this.transaction(()=>{
    this.run("UPDATE performances SET status='interrupted',ended=? WHERE status IN ('singing','paused','preparing')",now);
    this.run("UPDATE songs SET status='queued',detail='恢复处理中' WHERE status IN ('processing','separating')");
    this.run("UPDATE songs SET detail='正在恢复歌词识别',retry_at=? WHERE status='aligning' AND retry_at<=?",now+2000,now);
   });
   this.ownerLock=lock;
  }catch(error){
   lock.close();
   if(error.errcode===5)throw new Error('歌房服务正在使用此数据目录，请勿重复启动');
   throw error;
  }
 }
 // Audio and repair packets execute the same short queries many times a second.
 statements=new Map();
 statement(sql){
  let stmt=this.statements.get(sql);
  if(!stmt){
   stmt=this.db.prepare(sql);
   if(this.statements.size>=96)this.statements.delete(this.statements.keys().next().value);
   this.statements.set(sql,stmt);
  }
  return stmt;
 }
 run(sql,...params){return this.statement(sql).run(...params);}
 get(sql,...params){return this.statement(sql).get(...params);}
 all(sql,...params){return this.statement(sql).all(...params);}
 transaction(fn){this.db.exec('BEGIN IMMEDIATE');try{const x=fn();this.db.exec('COMMIT');return x;}catch(e){this.db.exec('ROLLBACK');throw e;}}
 user(secret){return secret?this.get('SELECT id,name,avatar FROM users WHERE token_hash=?',hash(secret)):null;}
 identity(name){check(typeof name==='string'&&name.trim().length>0&&name.trim().length<=20,'昵称需为1～20个字');const secret=token(),user={id:id(),name:name.trim()};this.run('INSERT INTO users(id,name,token_hash,created) VALUES(?,?,?,?)',user.id,user.name,hash(secret),Date.now());return {...user,token:secret};}
 membership(party,user){const m=this.get('SELECT * FROM members WHERE party=? AND user=?',party,user);check(m,'请先进入聚会',403);return m;}
 manage(party,user){const m=this.membership(party,user);check(['admin','host'].includes(m.role),'需要主持人或管理员权限',403);return m;}
 admin(party,user){const m=this.membership(party,user);check(m.role==='admin','需要管理员权限',403);return m;}
 party(party){const p=this.get('SELECT * FROM parties WHERE id=?',party);check(p,'聚会不存在',404);return p;}
 active(party){const p=this.party(party);check(p.status==='active','本场聚会已结束',409);return p;}
 createParty(user,name){const party=id(),code=randomBytes(5).toString('hex');this.transaction(()=>{this.run('INSERT INTO parties VALUES(?,?,?,?,?,?,NULL)',party,code,name||'今晚一起唱',user,'active',Date.now());this.run('INSERT INTO members(party,user,role,joined) VALUES(?,?,?,?)',party,user,'admin',Date.now());});return this.party(party);}
 join(code,user){const p=this.get('SELECT * FROM parties WHERE code=?',code);check(p,'邀请不存在',404);check(p.status==='active'||this.get('SELECT 1 FROM members WHERE party=? AND user=?',p.id,user),'本场已结束',409);check(this.get('SELECT COUNT(*) n FROM members WHERE party=?',p.id).n<60||this.get('SELECT 1 FROM members WHERE party=? AND user=?',p.id,user),'本场人数已满');this.run('INSERT OR IGNORE INTO members(party,user,joined) VALUES(?,?,?)',p.id,user,Date.now());return p;}
 message(party,user,text,type='chat'){check(typeof text==='string'&&text.trim().length>0&&text.length<=300,'消息需为1～300个字');const msg={id:id(),party,user,text:text.trim(),type,created:Date.now()};this.run('INSERT INTO messages VALUES(?,?,?,?,?,?)',msg.id,party,user,msg.text,type,msg.created);return msg;}
 gift(party,user,input){
  check(typeof input.id==='string'&&/^[\w-]{8,80}$/.test(input.id),'交易编号无效');
  check(Number.isInteger(input.kind)&&GIFTS[input.kind],'礼物不存在');
  return this.transaction(()=>{const prior=this.get('SELECT * FROM gifts WHERE id=?',input.id);if(prior){check(prior.sender===user&&prior.party===party&&prior.performance===input.performance&&prior.kind===input.kind,'交易编号冲突',409);return prior;}this.active(party);
   const m=this.membership(party,user),p=this.get('SELECT * FROM performances WHERE id=? AND party=?',input.performance,party);check(p,'演唱记录不存在');check(p.user!==user,'不能给自己送礼');const cost=GIFTS[input.kind].cost;check(m.balance>=cost,'憨币不足');this.run('UPDATE members SET balance=balance-? WHERE party=? AND user=?',cost,party,user);this.run('INSERT INTO gifts VALUES(?,?,?,?,?,?,?)',input.id,party,user,p.id,input.kind,cost,Date.now());recordAtmosphere(this,party,p.id);return this.get('SELECT * FROM gifts WHERE id=?',input.id);
  });
 }
 set(key,value){this.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',key,JSON.stringify(value));}
 setting(key,fallback=null){const r=this.get('SELECT value FROM settings WHERE key=?',key);return r?JSON.parse(r.value):fallback;}
 songList(party,liveSong=null,heardSong=null){
  return this.all('SELECT id,party,owner,title,artist,tags,status,detail,duration,CASE WHEN id=? OR id=? THEN timed END timed,CASE WHEN id=? OR id=? THEN lyrics END lyrics,filename,source_mode,guide_ready,lyric_language,created,retry_at,processing_retries FROM songs WHERE deleted_at IS NULL AND (party=? OR COALESCE(filename,\'\')<>\'desktop-audio\') ORDER BY created DESC',liveSong,heardSong,liveSong,heardSong,party);
 }
 snapshot(party,online=[],live=null,heardSong=null,{includeSongs=true}={}){
  const p=this.party(party);return {party:p,live,members:this.all('SELECT m.user id,u.name,u.avatar,m.role,m.joined,m.muted FROM members m JOIN users u ON m.user=u.id WHERE m.party=? ORDER BY joined',party).map(m=>({...m,online:online.includes(m.id)})),wallets:this.all('SELECT user,balance FROM members WHERE party=?',party),songs:includeSongs?this.songList(party,live?.song??null,heardSong):undefined,storageNotice:typeof this.storageNotice==='function'?this.storageNotice():null,queue:this.all('SELECT q.*,COALESCE(k.semitones,0) semitones,EXISTS(SELECT 1 FROM queue_duet d WHERE d.id=q.id) duet,u.name,s.title FROM queue q LEFT JOIN queue_pitch k ON k.id=q.id JOIN users u ON q.user=u.id JOIN songs s ON s.id=q.song WHERE q.party=? ORDER BY position',party),performances:this.all('SELECT p.*,u.name,s.title FROM performances p JOIN users u ON p.user=u.id JOIN songs s ON p.song=s.id WHERE p.party=? ORDER BY p.started DESC',party),messages:this.all("SELECT m.id,m.party,CASE WHEN m.type='gift' THEN NULL ELSE m.user END user,m.text,m.type,m.created,CASE WHEN m.type='gift' THEN '' ELSE u.name END name FROM messages m LEFT JOIN users u ON u.id=m.user WHERE m.party=? ORDER BY m.created DESC LIMIT 100",party).reverse().map(m=>m.type==='gift'?{...m,text:publicGiftText(m.text)}:m),tuning:{guide:0,...this.setting('tuning:'+party,{vocal:1,backing:.65,reverb:.15,noise:0,threshold:-18,ratio:2,attack:20,release:120,highpass:80,low:0,mid:0,high:0,limit:.92,offset:0})},aiConfigured:!!aiSettings(this,party).key};
 }
 close(){this.statements.clear();try{this.db.close();}finally{this.ownerLock?.close();this.ownerLock=null;}}
}
