import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {createServer} from '../server/index.mjs';

test('开放歌房范围、口令、过期隐藏和历史保留',async t=>{
 const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'han-directory-'));
 const app=createServer({dataDir,audio:false}),s=app.store;
 t.after(async()=>{await app.close();fs.rmSync(dataDir,{recursive:true,force:true});});
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 const base='http://127.0.0.1:'+app.server.address().port+'/api/';
 const admin=s.identity('房主'),guest=s.identity('听众');s.set('admin-user:'+admin.id,true);
 async function api(url,body,user=admin,status=200){
  const res=await fetch(base+url,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',Authorization:user?'Bearer '+user.token:''},body:JSON.stringify(body)});
  const value=await res.json();assert.equal(res.status,status,JSON.stringify(value).slice(0,120));return value;
 }
 const legacy=s.createParty(admin.id,'旧房');
 const room=await api('parties',{name:'测试'});
 const lock=await api('parties',{visibility:'count',password:'仅供测试'});
 const small=await api('parties',{visibility:'basic'});
 const secret=await api('parties',{visibility:'private',password:'无需公开'});
 const {rooms}=await api('rooms',undefined,null);
 assert.equal(rooms.length,3);
 assert.deepEqual(rooms.find(r=>r.id===room.id).names,[]);
 assert.deepEqual(Object.keys(rooms.find(r=>r.id===small.id)).sort(),['id','locked','name']);
 assert(!('names' in rooms.find(r=>r.id===lock.id)));
 assert(!JSON.stringify(rooms).includes(lock.code));
 assert(!JSON.stringify(rooms).includes('仅供测试'));
 await api('join',{roomId:legacy.id},guest,404);
 await api('join',{roomId:secret.id,password:'无需公开'},guest,404);
 await api('join',{roomId:lock.id},guest,428);
 await api('join',{code:lock.code,password:'错误'},guest,428);
 assert.equal(s.get('SELECT count(*) AS n FROM members WHERE user=?',guest.id).n,0);
 await api('join',{roomId:lock.id,password:'仅供测试'},guest);
 await api('join',{code:secret.code,password:'无需公开'},guest);
 await api('join',{roomId:room.id},guest);
 s.run("UPDATE parties SET status='ended',ended=? WHERE id=?",Date.now()-86400000,lock.id);
 s.run("UPDATE parties SET status='ended',ended=? WHERE id=?",Date.now()-86399000,secret.id);
 const me=await api('me',undefined,guest);
 assert.deepEqual(me.parties.map(p=>p.id).sort(),[secret.id,room.id].sort());
 assert.equal(s.get('SELECT count(*) AS n FROM members WHERE user=?',guest.id).n,3);
 assert.equal((await api('rooms')).rooms.length,2);
});
