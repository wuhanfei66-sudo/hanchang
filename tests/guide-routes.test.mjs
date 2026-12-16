import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {Store,id} from '../server/store.mjs';
import {createServer} from '../server/index.mjs';

function directory(){return fs.mkdtempSync(path.join(os.tmpdir(),'han-guide-api-'));}
async function setup(audio=false){const app=createServer({dataDir:directory(),audio});app.jobs.close();const admin=app.store.identity('管理'),singer=app.store.identity('歌手'),viewer=app.store.identity('观众');const party=app.store.createParty(admin.id,'导唱验收');app.store.join(party.code,singer.id);app.store.join(party.code,viewer.id);await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+app.server.address().port+'/api/';const request=async(route,body,user=singer)=>{const r=await fetch(base+route,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+user.token,...(body&&!(body instanceof FormData)?{'Content-Type':'application/json'}:{})},body:body?(body instanceof FormData?body:JSON.stringify(body)):undefined});const type=r.headers.get('content-type')||'';return {status:r.status,body:type.includes('json')?await r.json():Buffer.from(await r.arrayBuffer())};};return {app,admin,singer,viewer,party,base,request};}

test('旧数据库自动补齐导唱列，保留歌曲、路径和状态，重复打开不重复迁移',()=>{
 const dir=directory(),file=path.join(dir,'han-sing.sqlite'),db=new DatabaseSync(file);
 db.exec("CREATE TABLE songs(id TEXT PRIMARY KEY,party TEXT,owner TEXT,title TEXT,status TEXT,detail TEXT DEFAULT '',original TEXT,filename TEXT,reference TEXT,lyrics TEXT DEFAULT '',timed TEXT DEFAULT '[]',duration REAL DEFAULT 0,sha256 TEXT,created INTEGER)");
 db.prepare('INSERT INTO songs(id,title,status,original,filename,created) VALUES(?,?,?,?,?,?)').run('old-song','旧歌曲','ready','/old/music.mp3','music.mp3',1);db.close();
 const store=new Store(dir);const song=store.get('SELECT * FROM songs WHERE id=?','old-song');assert.equal(song.source_mode,'backing');assert.equal(song.guide_ready,0);assert.equal(song.original,'/old/music.mp3');assert.equal(song.status,'ready');store.close();
 const reopened=new Store(dir);assert.equal(reopened.get('SELECT COUNT(*) n FROM songs').n,1);assert.equal(reopened.all('PRAGMA table_info(songs)').filter(c=>c.name==='source_mode').length,1);reopened.close();
});

test('单传原唱即可入队分离，伴奏旧方式兼容，源类型由文件决定并拒绝同时上传两种源',async()=>{
 const {app,singer,party,request}=await setup();try{const route=`parties/${party.id}/upload`;const original=new FormData();original.set('source_mode','backing');original.set('title','自动伴奏');original.set('original',new Blob(['synthetic-original']),'source.mp3');original.set('key',new Blob(['synthetic-test-key']),'song.key');original.set('lyrics','第一句\n第二句');const uploaded=await request(route,original);assert.equal(uploaded.status,200);const song=app.store.get('SELECT * FROM songs WHERE id=?',uploaded.body.id);assert.equal(song.source_mode,'original');assert.equal(song.guide_ready,0);assert.equal(song.status,'queued');assert.equal(path.basename(song.original),'original.mp3');assert.equal(song.filename,'source.mp3');assert.equal(song.reference,null);assert(fs.existsSync(song.original));assert(fs.readdirSync(path.dirname(song.original)).some(name=>name.startsWith('key.')));
 const backing=new FormData();backing.set('source_mode','original');backing.set('backing',new Blob(['synthetic-backing']),'backing.wav');backing.set('reference',new Blob(['synthetic-reference']),'reference.mp3');const legacy=await request(route,backing);assert.equal(legacy.status,200);const legacySong=app.store.get('SELECT * FROM songs WHERE id=?',legacy.body.id);assert.equal(legacySong.source_mode,'backing');assert(fs.existsSync(legacySong.reference));
 const both=new FormData();both.set('original',new Blob(['original']),'song.mp3');both.set('backing',new Blob(['backing']),'song.wav');assert.equal((await request(route,both)).status,400);assert.equal(app.store.get('SELECT COUNT(*) n FROM songs').n,2);
 const snapshot=(await request(`parties/${party.id}`)).body;const entry=snapshot.songs.find(s=>s.id===song.id);assert.equal(entry.source_mode,'original');assert.equal(entry.guide_ready,0);assert.equal(snapshot.tuning.guide,0);assert.equal(snapshot.songs.find(s=>s.id===legacySong.id).source_mode,'backing');
 }finally{await app.close();}
});

test('导唱音频按聚会归属与就绪状态返回，未分离和未加入者不能获取',async()=>{
 const {app,party,request}=await setup();try{const song=id(),folder=path.join(app.store.dir,'songs',song);fs.mkdirSync(folder);const bytes=Buffer.from('synthetic-guide-media');fs.writeFileSync(path.join(folder,'guide.m4a'),bytes);app.store.run("INSERT INTO songs(id,party,title,status,source_mode,guide_ready) VALUES(?,?,?,'ready','original',1)",song,party.id,'已分离');const route=`parties/${party.id}/songs/${song}/guide/audio`;const ready=await request(route);assert.equal(ready.status,200);assert.deepEqual(ready.body,bytes);const stranger=app.store.identity('未加入');assert.equal((await request(route,null,stranger)).status,403);app.store.run('UPDATE songs SET guide_ready=0 WHERE id=?',song);assert.equal((await request(route)).status,404);app.store.run("UPDATE songs SET guide_ready=1,status='separating' WHERE id=?",song);assert.equal((await request(route)).status,404);
 }finally{await app.close();}
});

test('观众原唱开关校验角色、布尔、当前演唱ID和导唱就绪，记录调音且不重处理正在唱的歌曲',async()=>{
 const {app,admin,singer,viewer,party,request}=await setup(true);const song=id(),performance=id(),events=[];app.store.run("INSERT INTO songs(id,party,owner,title,status,source_mode,guide_ready,duration) VALUES(?,?,?,?,'ready','original',1,120)",song,party.id,singer.id,'开关测试');
 const room={live:{id:performance,song,user:singer.id},encoder:{ready:true},current(){return this.live;},tape(){return {event(e){events.push(e);}};},close(){}};app.rooms.set(party.id,room);
 const action=(input,user=singer)=>request(`parties/${party.id}/action`,input,user);try{
 assert.equal((await action({action:'guide',performance,enabled:true},viewer)).status,403);assert.equal((await action({action:'guide',performance,enabled:'true'})).status,400);assert.equal((await action({action:'guide',performance:id(),enabled:true})).status,409);
 const on=await action({action:'guide',performance,enabled:true});assert.equal(on.status,200);assert.equal(on.body.state.tuning.guide,.65);assert.equal(events.at(-1).reason,'guide');assert.equal(events.at(-1).values.guide,.65);assert.equal(events.at(-1).user,singer.id);
 assert.equal((await action({action:'guide',performance,enabled:false},admin)).status,200);assert.equal(app.store.setting('tuning:'+party.id).guide,0);
 app.store.run("UPDATE members SET role='host' WHERE party=? AND user=?",party.id,viewer.id);assert.equal((await action({action:'guide',performance,enabled:true},viewer)).status,200);
 assert.equal((await action({action:'tune',values:{guide:1.6}},admin)).status,400);assert.equal((await action({action:'tune',values:{guide:1.2}},admin)).status,200);assert.equal(app.store.setting('tuning:'+party.id).guide,1.2);
 assert.equal((await action({action:'guide',performance,volume:.23},singer)).body.state.tuning.guide,.23);assert.equal((await action({action:'guide',performance,volume:1.5},admin)).body.state.tuning.guide,1.5);assert.equal((await action({action:'guide',performance,volume:0},singer)).body.state.tuning.guide,0);assert.equal((await action({action:'guide',performance,volume:1.51},singer)).status,400);assert.equal((await action({action:'guide',performance,volume:-.1},singer)).status,400);
 assert.equal((await action({action:'retry',song})).status,409);assert.equal(app.store.get('SELECT status FROM songs WHERE id=?',song).status,'ready');
 const key=new FormData();key.set('key',new Blob(['synthetic-key']),'new.key');assert.equal((await request(`parties/${party.id}/songs/${song}/key`,key)).status,409);
 app.store.run('UPDATE songs SET guide_ready=0 WHERE id=?',song);assert.equal((await action({action:'guide',performance,enabled:true})).status,409);room.live=null;assert.equal((await action({action:'guide',performance,enabled:false})).status,409);assert.equal((await action({action:'retry',song})).status,409);app.store.run("UPDATE songs SET status='failed' WHERE id=?",song);assert.equal((await action({action:'retry',song})).status,200);assert.equal(app.store.get('SELECT status FROM songs WHERE id=?',song).status,'queued');
 }finally{await app.close();}
});
