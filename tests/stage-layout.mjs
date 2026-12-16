// Headless smoke test. Local temporary server, mock microphone, three independent clients.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {createServer} from '../server/index.mjs';
import {id} from '../server/store.mjs';
const {chromium}=createRequire(import.meta.url)(process.env.HAN_PLAYWRIGHT||'playwright');
const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'han-stage-browser-'));
if(process.env.HAN_TEST_OPUS_DLL){
 fs.copyFileSync(process.env.HAN_TEST_OPUS_DLL,path.join(dataDir,'opus.dll'));
 process.env.PATH=dataDir+path.delimiter+process.env.PATH;
}
const baseline = process.env.HAN_STAGE_BASELINE;
const published = process.env.HAN_STAGE_VERIFIED;
assert(!(baseline && published));
const app=createServer({dataDir}),s=app.store;
// Serve downloaded public assets from the same loopback origin as the temporary room.
const served=new Set();
if(published) {
 const files = new Map([['/','index.html'],['/app.js','app.js'],['/app.css','app.css'],['/style.css','style.css']]);
 app.server.off('request',app.app);
 app.server.on('request',(req,res)=>{
  const file=files.get(new URL(req.url,'http://127.0.0.1').pathname);
  if(!file)return app.app(req,res);
  served.add(file);
  res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html; charset=utf-8');
  res.end(fs.readFileSync(path.join(published,file)));
 });
}
const pages=[],errors=[];
const browser=await chromium.launch({headless:true,executablePath:process.env.HAN_CHROME,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required','--mute-audio','--disable-background-timer-throttling','--disable-renderer-backgrounding']});
try {
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 const base='http://127.0.0.1:'+app.server.address().port;
 const users=['小满','小夏','云朵'].map(n=>s.identity(n));
 const party=s.createParty(users[0].id,'周末好声音');
 const song=id(),folder=path.join(dataDir,'songs',song);
 fs.mkdirSync(folder);
 const lines = ['我走过街角','听见了夏天','看云从屋顶飘远','你说再等一会儿','风吹过小小的花园','我们在这里遇见','把心愿写成诗篇','唱给明天','唱给明天','雨落在窗外的夜色里人群穿过长街我们把那首歌从头再唱一遍'];
 const timed = lines.map((text,i) => {
  const time = i + 1;
  const segments = [...text].map((text,j,a)=>({text,start:time+j/a.length,end:time+(j+1)/a.length}));
  return {text,time,end:time+1,segments};
 });
 const parts = [2,1,2,1,3,2,1,2,3,1];
 const out = process.env.HAN_STAGE_OUTPUT;
 if (out) fs.mkdirSync(out,{recursive:true});
 s.set('admin-user:'+users[0].id,true);
 for (const t of ['晚上好','想听这首','来啦！','这首歌好适合你们','好听！','期待下一首','配合得真好','下次我也来合唱']) s.message(party.id,users[2].id,t);
 s.run("INSERT INTO songs(id,party,owner,title,status,filename,duration,created,guide_ready,timed,lyrics) VALUES(?,?,?,?,'ready','song.wav',12,?,1,?,?)",song,party.id,users[0].id,'风吹过的夏天',Date.now(),JSON.stringify(timed),timed.map(r=>r.text).join('\n'));
 for(const name of ['backing','guide']){
  const pcm=Buffer.alloc(48000*12*4),wav=Buffer.alloc(44);
  wav.write('RIFF');wav.writeUInt32LE(36+pcm.length,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(2,22);wav.writeUInt32LE(48000,24);wav.writeUInt32LE(192000,28);wav.writeUInt16LE(4,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(pcm.length,40);
  fs.writeFileSync(path.join(folder,name+'.s16'),pcm);
  fs.writeFileSync(path.join(folder,name+'.m4a'),Buffer.concat([wav,pcm]));
 }
 for(const [i,user] of users.entries()){
  s.set('onboarding:'+user.id,true);
  const page=await browser.newPage({viewport:i===1?{width:390,height:844}:{width:1280,height:850}});
  pages.push(page);
  page.setDefaultTimeout(7000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(user=>localStorage.setItem('han.identity',JSON.stringify(user)),user);
  if(baseline)await page.route(/\/app\.(js|css)\?ui=/,route=>route.fulfill({path:path.join(baseline,path.basename(new URL(route.request().url()).pathname))}));
  await page.goto(base+'/?room='+party.code);
  await page.locator('#join-party button[type=submit]').click();
  await page.locator('#room').waitFor();
  await page.locator('.connection-dot:not(.offline)').waitFor();
 }
 if(published)assert.equal(served.size,4);
 const [a,b,c]=pages;
 const click=async (p,key)=>p.locator('[data-action="'+key+'"]:visible').first().click();
 const room=app.rooms.get(party.id);
 const songRow = s.get('SELECT * FROM songs WHERE id=?',song);
 const metrics = [];
 const shot = async(p,name) => { if (out) await p.screenshot({path:path.join(out,name+'.png')}); };
 const settle = p => p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
 const close = async p => { await p.locator('#layer [data-action=close]').first().click(); await p.locator('#layer').waitFor({state:'hidden'}); };
 const setCount = async (p,n) => {
  await click(p,'monitor');
  await p.locator('#lyric-count').selectOption(String(n));
  await close(p);
  if(!baseline)await p.locator('#room[data-lines="'+n+'"]').waitFor();
  assert.equal(await p.evaluate(()=>localStorage.getItem('han.lyric-count')),String(n));
 };
 async function measure(p,width,height,n,name,duet=true){
  await p.setViewportSize({width,height});await settle(p);
  const result=await p.evaluate(()=>{
   const rect = el=>{const r=el.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,w:r.width,h:r.height};};
   const box = s=>rect(document.querySelector(s));
   const overlaps=(x,y)=>x.left<y.right-.5&&x.right>y.left+.5&&x.top<y.bottom-.5&&x.bottom>y.top+.5;
   const outside=(a,b)=>a.top<b.top-1||a.bottom>b.bottom+1||a.left<b.left-1||a.right>b.right+1;
   const screen={top:0,left:0,right:innerWidth,bottom:innerHeight};
   const stage=box('.stage'),lyrics=box('#lyrics'),chat=box('.chat-preview'),messages=box('#preview-messages'),dock=box('.dock');
   const rows=[...document.querySelectorAll('.lyric-line')],issues=[];
   for (const [key,r] of Object.entries({stage,lyrics,chat,messages,dock})) if(outside(r,screen)||r.h<1) issues.push(key+' not visible');
   if(overlaps(stage,chat)||overlaps(stage,dock)||overlaps(chat,dock)) issues.push('overlapping panels');
   if(outside(lyrics,stage)||overlaps(lyrics,box('.stage-head'))||overlaps(lyrics,box('.stage-timeline'))) issues.push('lyrics overlap');
   const list=document.querySelector('#preview-messages');
   if(list.scrollHeight-list.clientHeight-list.scrollTop>2)issues.push('bottom message clipped '+JSON.stringify([list.clientHeight,list.lastHeight,list.scrollTop,list.scrollHeight,list.followLatest]));
   if(messages.h<80||outside(messages,chat)) issues.push('chat too small');
   for(const el of document.querySelectorAll('.stage button,.stage-timeline,.dock button,.stage-head')){
    const r=rect(el);
    if (r.w && (outside(r,el.closest('.dock')?dock:stage)||el.scrollWidth>el.clientWidth+1)) issues.push(el.className+' or '+el.dataset.action+' clipped');
   }
   for(const row of rows){
    const r=rect(row);
    if(outside(r,lyrics))issues.push('row outside lyrics');
    for(const el of row.children){
     if(outside(rect(el),r))issues.push(el.className+' taller than row');
    }
    const marker=row.querySelector('.part-label');
    if(marker&&overlaps(rect(marker),rect(row.lastElementChild)))issues.push('badge overlap');
   }
   const labels=rows.map(row=>row.querySelector('.part-label')?.textContent||'');
   return {issues,labels,lines:rows.length,lyrics:Math.round(lyrics.h),chat:Math.round(messages.h),smallest:Math.round(Math.min(...rows.map(r=>rect(r).h)))};
  });
  metrics.push({width,height,n,view:pages.indexOf(p),...result});
  if(name||result.issues.length)await shot(p,name||('problem-'+width+'-'+n));
  assert.deepEqual(result.issues,[],JSON.stringify(metrics.at(-1)));
  assert.equal(result.lines,n);
  const expected = parts.slice(4-(n-1)/2,5+(n-1)/2).map(part=>!duet?'':part===3?'合唱':p===c?users[part-1].name:pages.indexOf(p)===part-1?'我唱':'搭档');
  assert.deepEqual(result.labels,expected);
 }
 room.start(users[0].id,songRow,0,true);
 room.divide(users[0].id,parts);
 await click(b,'duet-sheet');
 if(!baseline)assert.deepEqual(await b.locator('.duet-row b').allTextContents(),parts.map(x=>['','搭档','我唱','合唱'][x]));
 await b.locator('.duet-submit button').click();
 await a.locator('[data-action=play]').waitFor();
 if(baseline){
  room.control('seek',5.52);room.control('pause');
  await b.waitForTimeout(1500);
  for(const n of [5,7]){
   await setCount(b,n);
   for(const [width,height] of [[360,800],[320,568],[390,844],[1366,768]]){
    await b.setViewportSize({width,height});await settle(b);
    const result=await b.evaluate(()=>{
     const height=s=>Math.round(document.querySelector(s).getBoundingClientRect().height);
     return {lyrics:height('#lyrics'),chat:height('#preview-messages')};
    });
    metrics.push({n,width,height,...result});
   }
  }
  console.log('Original layout',metrics);
  if(out)fs.writeFileSync(path.join(out,'baseline.json'),JSON.stringify(metrics,null,2));
 }else{
 await a.locator('#duet-turn').getByText('首句 · 搭档').waitFor();
 for (const p of pages) assert.equal(await p.locator('#room').getAttribute('data-lines'),'5');
 const seek=pos=>{room.control('seek',pos);room.control('pause');};
 seek(5.52);
 for(const p of pages)await p.locator('.is-current .lyric-main').getByText(lines[4]).first().waitFor();
 for (const p of pages) await p.locator('#toast').waitFor({state:'hidden'});
 await measure(a,1366,768,5,'desktop');
 await measure(b,390,844,5,'phone');
 await measure(c,412,915,5,'audience');
 assert.equal(await a.locator('#duet-turn').textContent(),'下句 · 搭档');
 assert.equal(await b.locator('#duet-turn').textContent(),'下句 · 我唱');
 for(const p of pages) {
  for(const n of [7,3,1,5]) {
   await setCount(p,n);
   for(const [width,height] of [[360,800],[320,568],[320,480],[390,844],[375,667],[430,932],[768,1024],[568,320],[844,390],[900,600],[1366,768],[1920,1080]]){
    let photo;
    if(n===7&&p===a)photo=height===480?'compact':({360:'phone-seven',320:'short',844:'landscape',568:'landscape-short',1366:'desktop-seven'})[width];
    await measure(p,width,height,n,photo);
   }
  }
 }
 await b.setViewportSize({width:390,height:844});
 room.control('seek',6.1);
 await b.locator('.is-current[data-voice=self] .lyric-main').getByText(lines[5]).first().waitFor();
 await b.locator('.now-playing.active').waitFor();
 await b.waitForFunction(()=>document.querySelector('.is-current[data-voice=self]') && parseFloat(document.querySelectorAll('.is-current .lyric-char')[2]?.style.getPropertyValue('--sung'))===100);
 await shot(b,'singing');
 seek(5.52);
 await b.locator('.is-current[data-voice=both]').waitFor();
 await b.setViewportSize({width:360,height:800});
 await settle(b);
 await b.locator('#preview-messages').evaluate(el=>{el.scrollTop=0;});
 await settle(b);
 await b.setViewportSize({width:360,height:720});
 await settle(b);
 assert.equal(await b.locator('#preview-messages').evaluate(el=>el.scrollTop),0,'keep scroll position while browsing old messages');
 await b.locator('#preview-messages').evaluate(el=>{el.scrollTop=el.scrollHeight;});
 await settle(b);
 await click(b,'toggle-theme');
 await setCount(b,7);
 await measure(b,360,800,7,'dark');
 await click(b,'chat');
 await b.locator('#chat-messages').waitFor();
 await close(b);
 await click(b,'duet-sheet');
 assert.equal(await b.locator('.duet-row[data-voice=self]').count(),parts.filter(x=>x===2).length);
 await close(b);
 await click(a,'tune'); await a.locator('.tuning-form').waitFor();await close(a);
 await a.locator('button.online-pill').click();await a.locator('.people-layer').waitFor();await close(a);
 seek(8.3);
 await b.waitForFunction(()=>document.querySelector('.is-current .part-label')?.textContent==='我唱');
 seek(9.3);
 await b.waitForFunction(()=>document.querySelector('.is-current .part-label')?.textContent==='合唱');
 seek(10.8);
 await b.locator('.is-current .long-line').waitFor();
 assert.equal(await b.locator('.is-current .part-label').textContent(),'搭档');
 assert.match(await b.locator('.is-current .lyric-track').evaluate(el=>el.style.transform),/translateX\(-/);
 await shot(b,'long');
 room.finish();
 await a.locator('.stage.idle').waitFor();
 await a.waitForTimeout(Math.max(10,room.holdUntil-Date.now()+80));
 room.start(users[0].id,songRow);
 await a.locator('[data-action=guide-levels]').waitFor();
 seek(5.52);
 await a.locator('.is-current .lyric-track').waitFor();
 await measure(a,375,667,5,'solo',false);
 await click(a,'guide-levels');
 await a.locator('[data-guide-personal]').waitFor();
 await a.locator('[data-guide-public]').waitFor();
 await close(a);
 assert.deepEqual(errors,[]);
 if(out)fs.writeFileSync(path.join(out,'layout.json'),JSON.stringify(metrics,null,2));
 console.log('PASS',metrics.length,'layouts. Verified all roles, repeated words, intro, long line, solo, public and personal sliders, member list, monitor, tuning and chat.');
 }
} catch(e) {
 console.log('browser errors',errors);
 for(const [i,p] of pages.entries()) {
  if (process.env.HAN_STAGE_OUTPUT) await p.screenshot({path:path.join(process.env.HAN_STAGE_OUTPUT,'failed-'+i+'.png')}).catch(()=>{});
 }
 throw e;
} finally {await browser.close();await app.close();await fs.promises.rm(dataDir,{recursive:true,force:true,maxRetries:12,retryDelay:150});}
