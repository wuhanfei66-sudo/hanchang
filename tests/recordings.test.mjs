import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {createServer} from '../server/index.mjs';
import {id} from '../server/store.mjs';
import {movie,nextMovie,processMovie} from '../server/mv-jobs.mjs';

async function fixture(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'han-recordings-')),app=createServer({dataDir:dir,audio:false}),s=app.store;
 const admin=s.identity('管理员'),a=s.identity('歌手甲'),b=s.identity('歌手乙'),host=s.identity('主持人'),viewer=s.identity('观众'),outsider=s.identity('外人');const party=s.createParty(admin.id,'录音权限测试');for(const u of [a,b,host,viewer])s.join(party.code,u.id);s.run("UPDATE members SET role='host' WHERE party=? AND user=?",party.id,host.id);
 function take(user,title='航向你的海岛',options={}){const song=id(),perf=id(),started=Date.now()-10000,ended=options.live?null:started+1500;const folder=path.join(dir,'recordings',perf),sf=path.join(dir,'songs',song);fs.mkdirSync(folder,{recursive:true});fs.mkdirSync(sf,{recursive:true});s.run("INSERT INTO songs(id,party,owner,title,status,filename,duration,created) VALUES(?,?,?,?,'ready',?,2,?)",song,party.id,user.id,title,options.desktop?'desktop-audio':'song.wav',started);s.run("INSERT INTO performances(id,party,user,song,status,started,ended,manifest) VALUES(?,?,?,?,?,?,?,?)",perf,party.id,user.id,song,options.live?'singing':'ended',started,ended,JSON.stringify({captureComplete:true,missing:0,packets:75,expected:75}));const pcm=Buffer.alloc(75*1920);for(let n=0;n<pcm.length/2;n++)pcm.writeInt16LE(Math.round(Math.sin(n/48000*440*2*Math.PI)*1500),n*2);fs.writeFileSync(path.join(folder,'vocal-original.pcm'),pcm);const stereo=Buffer.alloc(48000*4*2);for(let n=0;n<stereo.length/2;n++)stereo.writeInt16LE(Math.round(Math.sin(n/48000*220*Math.PI)*1200),n*2);fs.writeFileSync(path.join(sf,'backing.s16'),stereo);fs.writeFileSync(path.join(sf,'backing.flac'),'fixture-backing');if(spawnSync('ffmpeg',['-version'],{stdio:'ignore'}).status===0)spawnSync('ffmpeg',['-nostdin','-v','error','-y','-f','s16le','-ar','48000','-ac','2','-i',path.join(sf,'backing.s16'),'-c:a','flac',path.join(sf,'backing.flac')]);if(options.desktop)fs.writeFileSync(path.join(folder,'backing-original.pcm'),pcm);const rows=[{kind:'event',action:options.desktop?'prepare':'play',desktop:!!options.desktop,playing:true,epoch:1,position:0,at:started}];for(let seq=0;seq<75;seq++){rows.push({kind:'vocal',seq,epoch:1,pos:seq*.02,at:started+seq*20});if(options.desktop)rows.push({kind:'backing',seq,epoch:1,pos:seq*.02,at:started+seq*20});}rows.push({kind:'event',action:'finish',at:ended||started+1500});fs.writeFileSync(path.join(folder,'timing.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n'));return {id:perf,song,folder};}
 const ta=take(a),tb=take(b,'晚风'),th=take(host,'主持人的歌'),live=take(a,'正在唱',{live:true});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+app.server.address().port+'/api/';const get=(route,user)=>fetch(base+route,{headers:user?{Authorization:'Bearer '+user.token}:{}});
 return {dir,app,s,admin,a,b,host,viewer,outsider,party,ta,tb,th,live,get,take,async close(){app.server.closeAllConnections();await app.close();fs.rmSync(dir,{recursive:true,force:true});}};
}
test('录音只向本人和管理员开放，主持人、观众及跨房间用户不能越权',async()=>{const f=await fixture();try{
 assert.equal((await f.get('recordings')).status,401);
 assert.equal((await f.get('recordings',f.admin)).status,200);
 assert.equal((await (await f.get('recordings',f.admin)).json()).total,4);
 assert.deepEqual((await (await f.get('recordings',f.b)).json()).items.map(x=>x.id),[f.tb.id]);
 assert.deepEqual((await (await f.get('recordings',f.host)).json()).items.map(x=>x.id),[f.th.id]);
 assert.equal((await (await f.get('recordings',f.viewer)).json()).total,0);
 for(const user of [f.b,f.host,f.viewer,f.outsider]){
  for(const file of ['manifest.json','backing.flac','vocal-original.flac','mix.mp3','timing.jsonl'])assert.equal((await f.get(`recordings/${f.ta.id}/${file}`,user)).status,403);
  assert.equal((await f.get(`parties/${f.party.id}/recordings/${f.ta.id}/backing.flac`,user)).status,403);
 }
 assert.equal((await f.get(`recordings/${f.ta.id}/backing.flac`,f.a)).status,200);
 assert.equal((await f.get(`recordings/${f.ta.id}/backing.flac`,f.admin)).status,200);
 assert.equal((await f.get(`recordings/${f.live.id}/vocal-original.flac`,f.a)).status,409);
 assert.equal((await f.get(`recordings/${f.ta.id}/anything`,f.a)).status,404);
 f.s.set('admin-user:'+f.outsider.id,true);assert.equal((await (await f.get('recordings',f.outsider)).json()).total,4);
}finally{await f.close();}});
test('普通房主权限限于本场，不能读取来宾录音或修改他人曲目',async()=>{
 const f=await fixture();
 try{
  f.s.set('member-room:'+f.party.id,true);
  assert.equal((await f.get('recordings/'+f.ta.id+'/timing.jsonl',f.admin)).status,403);
  assert.equal((await (await f.get('recordings',f.admin)).json()).total,0);
  const route='http://127.0.0.1:'+f.app.server.address().port+'/api/parties/'+f.party.id+'/action';
  for(const action of ['edit-song','delete-song','lyrics','align']){
   const response=await fetch(route,{method:'POST',headers:{Authorization:'Bearer '+f.admin.token,'Content-Type':'application/json'},body:JSON.stringify({action,song:f.ta.song})});
   assert.equal(response.status,403);
  }
 }finally{await f.close();}
});

test('曲目和演唱者可以组合筛选，分页和筛选选项都遵守权限',async()=>{const f=await fixture();try{
 const query='recordings?q='+encodeURIComponent('海岛')+'&singer='+f.a.id;
 const own=await(await f.get(query,f.a)).json();assert.equal(own.total,1);assert.equal(own.items[0].id,f.ta.id);assert(own.singers.every(x=>x.id===f.a.id));
 assert.equal((await(await f.get('recordings?singer='+f.b.id,f.a)).json()).total,0);
 assert.equal((await(await f.get('recordings?q='+encodeURIComponent("' OR 1=1 --"),f.admin)).json()).total,0);
 for(let n=0;n<22;n++)f.take(f.a,'分页歌曲');const first=await(await f.get('recordings?q='+encodeURIComponent('分页'),f.admin)).json(),last=await(await f.get('recordings?q='+encodeURIComponent('分页')+'&page=2',f.admin)).json();assert.equal(first.items.length,20);assert.equal(last.items.length,2);assert.equal(first.pages,2);assert(!last.items.some(x=>first.items.some(y=>x.id===y.id)));
 assert.equal((await f.get('recordings?singer=bad',f.admin)).status,400);
}finally{await f.close();}});
const mediaAvailable=spawnSync('ffmpeg',['-version'],{stdio:'ignore'}).status===0;
test('自定义 MV 要确认缺失的头像，保存背景与版式并导出正确画幅',{skip:!mediaAvailable},async()=>{
 const f=await fixture();
 try{
  const base='http://127.0.0.1:'+f.app.server.address().port+'/api/';
  const route='recordings/'+f.ta.id;
  const post=(body,user=f.a)=>fetch(base+route+'/mv/wide',{method:'POST',
   headers:{Authorization:'Bearer '+user.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const output=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','color=blue:s=96x64',
   '-frames:v','1','-threads:v','1','-c:v','mjpeg','-f','image2pipe','-']);
  assert.equal(output.status,0,String(output.stderr));
  const image='data:image/jpeg;base64,'+output.stdout.toString('base64');
  const design={ratio:'7:5',background:'image',wave:'bars',avatar:false,lyrics:false,accent:'#f20ca0',progress:true,placements:{progress:{x:.5,y:.5,scale:.75},wave:{x:.5,y:.82,scale:.8}}};
  assert.equal((await post({design,image})).status,409);
  assert.equal((await post({design,image,avatarConfirmed:true},f.b)).status,403);
  const accepted=await post({design,image,avatarConfirmed:true});
  assert.equal(accepted.status,202,await accepted.clone().text());
  const {layout}=await accepted.json();
  assert.match(layout,/^design-[a-f0-9]{24}$/);
  assert.equal((await (await post({design,image,avatarConfirmed:true})).json()).layout,layout);
  f.s.run("UPDATE parties SET status='ended' WHERE id=?",f.party.id);
  await processMovie(f.s,f.dir,nextMovie(f.s,Date.now()+20000));
  const history=await(await f.get(route+'/movies',f.a)).json();
  assert.deepEqual(history.jobs,[{layout,status:'ready',ratio:'7:5'}]);
  const response=await f.get(route+'/mv-'+layout+'.mp4',f.a);
  assert.equal(response.status,200,await response.clone().text().catch(()=>null));
  const video=path.join(f.dir,'custom.mp4');
  fs.writeFileSync(video,Buffer.from(await response.arrayBuffer()));
  const probe=spawnSync('ffprobe',['-v','error','-show_entries','stream=codec_name,width,height','-of','json',video],{encoding:'utf8'});
  assert.equal(probe.status,0,probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout).streams,[{codec_name:'h264',width:1280,height:914},{codec_name:'aac'}]);
  const progress=t=>{
    const f=spawnSync('ffmpeg',['-v','error','-ss',String(t),'-i',video,'-frames:v','1','-vf','crop=1280:12:0:450','-pix_fmt','rgb24','-f','rawvideo','-']);
    assert.equal(f.status,0);let red=0;
    for(let x=0;x<1280;x++)if(f.stdout[(6*1280+x)*3]>100)red++;
    return red;
  };
  const early=progress(.25),late=progress(1.25);
  assert(early>45&&early<220&&late>530&&late<720,'progress width '+early+' '+late);
 }finally{await f.close();}
});
test('本人可上传头像、按 Range 试听并导出横竖屏 MV，其他成员无法取得播放链接',{skip:!mediaAvailable},async()=>{
 const f=await fixture();
 try{
  const base='http://127.0.0.1:'+f.app.server.address().port+'/api/';
  const post=(url,user,body={})=>fetch(base+url,{method:'POST',headers:{Authorization:'Bearer '+user.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const picture=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','color=red:s=256x256','-frames:v','1','-threads:v','1','-c:v','png','-f','image2pipe','-']);
  assert.equal(picture.status,0,String(picture.stderr));
  const save=await fetch(base+'me/avatar',{method:'POST',headers:{Authorization:'Bearer '+f.a.token,'Content-Type':'image/png'},body:picture.stdout});
  assert.equal(save.status,200);
  const {avatar}=await save.json();
  const photo=await f.get('avatars/'+avatar);
  assert.equal(photo.status,200);
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()),picture.stdout);
  assert.equal(f.s.snapshot(f.party.id).members.find(row=>row.id===f.a.id).avatar,avatar);

  const route='recordings/'+f.ta.id;
  assert.equal((await post(route+'/preview',f.b)).status,403);
  const preview=await post(route+'/preview',f.a,{track:'mix'});
  assert.equal(preview.status,200,await preview.clone().text());
  const {route:audio}=await preview.json();
  const audioBytes=await fetch(base+audio,{headers:{Range:'bytes=0-127'}});
  assert.equal(audioBytes.status,206);
  assert.equal((await audioBytes.arrayBuffer()).byteLength,128);
  assert.equal(audioBytes.headers.get('content-type'),'audio/mpeg');

  f.s.run('UPDATE songs SET lyrics=?,timed=? WHERE id=?','第一行\n第二行',JSON.stringify([{time:0,text:'第一行'},{time:.8,text:'第二行'}]),f.ta.song);
  assert.equal((await post(route+'/mv/wide',f.a)).status,202);
  assert.equal((await (await f.get(route+'/mv/wide',f.a)).json()).status,'queued');
  assert.equal(nextMovie(f.s),undefined);
  assert.equal(nextMovie(f.s,Date.now()+20000),undefined);
  assert.equal((await post(route+'/mv/portrait',f.a)).status,202);
  const whileOpen=await post(route+'/mv/portrait/local',f.a);
  assert.equal(whileOpen.status,202);
  const activeJob=nextMovie(f.s,Date.now()+20000,true);
  assert.equal(activeJob.status,'local-preparing');
  await processMovie(f.s,f.dir,activeJob);
  assert.equal(movie(f.s,f.ta.id,'portrait').status,'local-ready');
  assert.equal(nextMovie(f.s,Date.now()+20000),undefined);
  f.s.run("UPDATE recording_movies SET status='queued',lease=NULL,owner=NULL,expires=NULL,run=NULL WHERE performance=? AND layout='portrait'",f.ta.id);
  f.s.run("UPDATE parties SET status='ended' WHERE id=?",f.party.id);
  for(const [layout,width,height] of [['wide',1280,720],['portrait',720,1280]]){
   const endpoint=route+'/mv/'+layout;
   assert.equal((await post(endpoint,f.b)).status,403);
   assert.equal((await post(endpoint,f.a)).status,202);
   await processMovie(f.s,f.dir,nextMovie(f.s,Date.now()+20000));
   let status;
   for(let i=0;i<120;i++){
    status=await(await f.get(endpoint,f.a)).json();
    if(status.status!=='running')break;
    await new Promise(resolve=>setTimeout(resolve,250));
   }
   assert.equal(status.status,'ready',status.error);
   const nativeDownload=await f.get(route+'/mv-'+layout+'.mp4',f.a);
   assert.equal(nativeDownload.status,200);
   const nativeFile=Buffer.from(await nativeDownload.arrayBuffer());
   assert.equal((await f.get(route+'/mv-'+layout+'.mp4',f.b)).status,403);
   const result=await f.get(status.route+'?download=1');
   assert.equal(result.status,200);
   assert.match(result.headers.get('content-disposition'),/attachment/);
   assert.equal(result.headers.get('content-type'),'video/mp4');
   const video=path.join(f.dir,layout+'.mp4');
   assert.deepEqual(Buffer.from(await result.arrayBuffer()),nativeFile);
   fs.writeFileSync(video,nativeFile);
   const probed=spawnSync('ffprobe',['-v','error','-show_entries','stream=codec_name,width,height','-of','json',video],{encoding:'utf8'});
   assert.equal(probed.status,0,probed.stderr);
   assert.deepEqual(JSON.parse(probed.stdout).streams,[{codec_name:'h264',width,height},{codec_name:'aac'}]);
   if(layout==='portrait'){
    f.s.run("UPDATE recording_movies SET status='rendering' WHERE performance=? AND layout=?",f.ta.id,layout);
    assert.equal((await post(endpoint+'/local',f.admin)).status,403);
    const claim=await post(endpoint+'/local',f.a);
    assert.equal(claim.status,202);
    const {lease}=await claim.json();
    assert.equal(movie(f.s,f.ta.id,layout).status,'local-preparing');
    await processMovie(f.s,f.dir,nextMovie(f.s,Date.now()+20000));
    const local=(name,options={})=>fetch(base+endpoint+'/local/'+name,{method:'POST',...options,
      headers:{Authorization:'Bearer '+f.a.token,'X-Compute-Lease':lease,...options.headers}});
    const staged=await local('status');
    assert.equal(staged.status,200);
    const {status,audio:localAudio}=await staged.json();
    assert.equal(status,'ready');
    assert.equal((await fetch(base+localAudio,{headers:{Range:'bytes=0-99'}})).status,206);
    assert.equal((await local('chunk?offset=0',{method:'PUT',headers:{'Content-Type':'application/octet-stream'},body:nativeFile})).status,200);
    assert.equal((await local('complete')).status,200);
    const finished=await f.get(route+'/mv-'+layout+'.mp4',f.a);
    assert.equal(finished.status,200);
    assert.deepEqual(Buffer.from(await finished.arrayBuffer()),nativeFile);
    assert.equal((await fetch(base+localAudio)).status,409);
   }
  }
  f.s.run('UPDATE performances SET ended=? WHERE id=?',Date.now()-73*3600000,f.ta.id);
  assert.equal((await f.get(audio)).status,410);
 }finally{await f.close();}
});
test('合成MP3可播放、原始FLAC无损、缓存复用、补传更新后重新生成；桌面伴奏也可下载',{skip:!mediaAvailable},async()=>{const f=await fixture();try{
 const download=async(take,file)=>{const response=await f.get(`recordings/${take.id}/${file}`,f.a);assert.equal(response.status,200);assert.match(response.headers.get('content-disposition'),/attachment/);assert.equal(response.headers.get('cache-control'),'private, no-store');return Buffer.from(await response.arrayBuffer());};
 const mp3=await download(f.ta,'mix.mp3');assert(mp3.length>1000);
 const exported=path.join(f.ta.folder,'download-v2','mix.mp3'),before=fs.statSync(exported).mtimeMs;await download(f.ta,'mix.mp3');assert.equal(fs.statSync(exported).mtimeMs,before);
 const flac=await download(f.ta,'vocal-original.flac');assert.equal(flac.subarray(0,4).toString(),'fLaC');const decoded=spawnSync('ffmpeg',['-v','error','-i',path.join(f.ta.folder,'download-v2','vocal-original.flac'),'-f','s16le','-'],{maxBuffer:2e6});assert.deepEqual(decoded.stdout,fs.readFileSync(path.join(f.ta.folder,'vocal-original.pcm')));
 fs.appendFileSync(path.join(f.ta.folder,'timing.jsonl'),'\n'+JSON.stringify({kind:'event',action:'captured',expected:75,final:true}));await download(f.ta,'mix.mp3');assert.notEqual(fs.statSync(exported).mtimeMs,before);
 const desktop=f.take(f.a,'本机伴奏',{desktop:true});assert((await download(desktop,'mix.mp3')).length>1000);assert.equal((await download(desktop,'backing.flac')).subarray(0,4).toString(),'fLaC');
}finally{await f.close();}});

test('超过72小时录音不可下载或修改同步，历史信息仍可查看',async()=>{const f=await fixture();try{f.s.run('UPDATE performances SET ended=? WHERE id=?',Date.now()-73*3600000,f.ta.id);const list=await(await f.get('recordings',f.a)).json(),expired=list.items.find(x=>x.id===f.ta.id);assert(expired.expired);assert.equal(expired.downloadable,false);for(const file of ['mix.mp3','mix.flac','vocal-original.wav','manifest.json','sync'])assert.equal((await f.get('recordings/'+f.ta.id+'/'+file,f.a)).status,410);const r=await fetch('http://127.0.0.1:'+f.app.server.address().port+'/api/recordings/'+f.ta.id+'/alignment',{method:'POST',headers:{Authorization:'Bearer '+f.a.token,'Content-Type':'application/json'},body:JSON.stringify({mode:'manual',offsetMs:100})});assert.equal(r.status,410);assert(f.s.get('SELECT id FROM performances WHERE id=?',f.ta.id));}finally{await f.close();}});
