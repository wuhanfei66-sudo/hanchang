import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Jobs,writeJob } from '../server/jobs.mjs';
import {needsMainMediaPriority} from '../server/media-priority.mjs';
const fixture = t => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voice-queue-'));
 const db=new DatabaseSync(':memory:');
 db.exec("CREATE TABLE songs(id TEXT PRIMARY KEY,party TEXT,source_mode TEXT DEFAULT 'original',status TEXT,retry_at INTEGER DEFAULT 0,created INTEGER DEFAULT 1,deleted_at INTEGER,detail TEXT)");
 const store={all:(q,...a)=>db.prepare(q).all(...a),get:(q,...a)=>db.prepare(q).get(...a),run:(q,...a)=>db.prepare(q).run(...a)};
 const add=(id,status='queued',party='a')=>store.run('INSERT INTO songs(id,party,status) VALUES(?,?,?)',id,party,status);
 let busy=false;
 const helpers={online:p=>p==='a',ownsJob:id=>id==='owned',progress:()=>''};
 const jobs=new Jobs(store,dir,()=>{},helpers,()=>busy);clearInterval(jobs.timer);
 t.after(()=>{jobs.close();db.close();fs.rmSync(dir,{recursive:true,force:true})});
 return {dir,db,store,add,jobs,setBusy:v=>busy=v};
};
test('电脑可在歌词对齐期间领取下一首，不抢其他房间，也不重复备料',async t=>{
 const {jobs,dir,add,store,setBusy}=fixture(t);
 add('other','queued','b');add('next');add('last');
 store.run("UPDATE songs SET created=2 WHERE id='last'");
 fs.mkdirSync(path.join(dir,'songs','next'),{recursive:true});
 jobs.running=jobs.aligning=true;
 let calls=0,done;
 jobs.prepareSeparation=()=>{calls++;return new Promise(r=>done=r)};
 setBusy(true);await jobs.pump();assert.equal(calls,0);setBusy(false);
 const first=jobs.pump();
 assert.equal(calls,1);await jobs.pump();assert.equal(calls,1);
 done({state:'queued'});await first;
 assert(jobs.running&&jobs.aligning&&!jobs.preparing);
 assert.equal(store.get("SELECT status FROM songs WHERE id='next'").status,'separating');
 assert.equal(store.get("SELECT status FROM songs WHERE id='other'").status,'queued');
});
test('留两首空闲输入，正在领用和已完成的歌曲不占备料数',t=>{
 const {jobs,dir,add}=fixture(t);add('new');
 for(const id of ['owned','done','available']){
  add(id,'separating');writeJob(path.join(dir,'uvr-jobs',id+'.json'),{state:id==='done'?'ready':'queued',song:id});
 }
 assert.equal(jobs.nextHelperInput().id,'new');
 add('second','separating');writeJob(path.join(dir,'uvr-jobs','second.json'),{state:'queued',song:'second'});
 assert.equal(jobs.nextHelperInput(),null);
});
test('延后重试的歌词任务不抢占分离，已到期的对齐任务有优先权',t=>{
 const {store,add,dir}=fixture(t);add('x','aligning');
 store.run('UPDATE songs SET retry_at=?',Date.now()+20000);assert(!needsMainMediaPriority(store,dir));
 store.run('UPDATE songs SET retry_at=0');assert(needsMainMediaPriority(store,dir));
});
