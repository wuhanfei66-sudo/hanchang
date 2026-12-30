// Exercise real forms and local room state with silent media. Never queue a separation job.
import {createRequire} from 'node:module';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createServer} from '../server/index.mjs';
import {id} from '../server/store.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hansing-upload-'));
const app=createServer({dataDir:dir});
const {store,server}=app;
const host=store.identity('测试用户'),party=store.createParty(host.id,'本地上传测试');
store.set('onboarding:'+host.id,'familiar');
const song=id(),folder=path.join(dir,'songs',song);
fs.mkdirSync(folder);
const wav=Buffer.alloc(44+48000*2*20);
wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
wav.writeUInt32LE(48000,24);wav.writeUInt32LE(96000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
for(const stem of ['backing','guide']){
 fs.writeFileSync(path.join(folder,stem+'.s16'),Buffer.alloc(48000*4*20));
 fs.writeFileSync(path.join(folder,stem+'.m4a'),wav);
}
store.run("INSERT INTO songs(id,party,owner,title,status,duration,created,guide_ready) VALUES(?,?,?,?,'ready',?,?,1)",song,party.id,host.id,'测试歌曲',20,Date.now());
server.listen(0,'127.0.0.1');await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port+'/';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,args:['--mute-audio','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required']});
const errors=[],posts=[];
const ctx=await browser.newContext({viewport:{width:390,height:844},locale:'zh-CN',permissions:['microphone']});
await ctx.addInitScript(u=>localStorage.setItem('han.identity',JSON.stringify(u)),host);
const page=await ctx.newPage();
const shot=async name=>{if(process.env.HAN_CONTROL_SHOTS)await page.screenshot({path:path.join(process.env.HAN_CONTROL_SHOTS,name+'.png'),animations:'disabled'});};
const q=selector=>page.locator(selector).first(),click=action=>q('[data-action="'+action+'"]:visible').click();
const sound={name:'测试.wav',mimeType:'audio/wav',buffer:wav.subarray(0,128)};
const mode=q('#upload-source-mode');
page.setDefaultTimeout(5200);
page.on('pageerror',e=>errors.push(e.message));
let guideFetch=0;
await page.route('**/guide/audio*',async r=>{guideFetch++;await r.fulfill({contentType:'audio/wav',body:wav});});
await page.route('**/upload',async r=>{
 const req=r.request(),data=await new Response(req.postDataBuffer(),{headers:{'content-type':req.headers()['content-type']}}).formData();
 posts.push(Object.fromEntries([...data].map(([k,v])=>[k,typeof v==='string'?v:v.name])));
 await r.fulfill({json:{imported:true}});
});
const verify=async original=>{
 assert.equal(await mode.inputValue(),original?'original':'backing');
 assert.equal(await q('#upload-source-file').getAttribute('name'),original?'original':'backing');
 assert.equal(await q('[name=reference]').isDisabled(),original);
 assert.equal(await q('#upload-reference-label').isHidden(),original);
 assert(await q('[data-lyric-file]').isVisible());
 assert(await q('textarea[name=lyrics]').isVisible());
 assert.equal(await q('details [data-lyric-file]').count(),0);
};
try{
 await page.goto(base);
 await q('[data-form=join] input').fill(party.code);
 await q('[data-form=join] button[type=submit]').click();
 await page.waitForSelector('.connection-dot:not(.offline)');
 const open=async()=>{if(!await q('[data-action=upload]').isVisible())await click('pick-songs');await click('upload');await mode.waitFor()};
 await open();
 for(const [width,height] of [[320,650],[360,780],[390,844],[1280,840]]){
  await page.setViewportSize({width,height});await page.waitForTimeout(180);
  await verify(true);
  const result=await page.evaluate(()=>{
   const rect=s=>document.querySelector(s).getBoundingClientRect(),box=document.querySelector('#panel-body');
   return {overflow:box.scrollWidth-box.clientWidth,sameRow:rect('[name=title]').y===rect('[name=artist]').y,lyricBottom:rect('[data-lyric-file]').bottom,inside:rect('[name=artist]').right<=innerWidth};
  });
  await shot('upload-'+width);
  assert(result.overflow<=1&&result.sameRow&&result.inside&&result.lyricBottom<=height,JSON.stringify(result));
  console.log('PASS',width,result);
 }
 await mode.selectOption('backing');await verify(false);
 await q('[name=artist]').fill('测试歌手');await click('close');await open();await verify(false);
 assert.equal(await q('[name=artist]').inputValue(),'测试歌手');
 await click('discard-upload');await verify(true);
 assert.equal(await q('[name=artist]').inputValue(),'');
 await q('[data-lyric-file]').setInputFiles({name:'导入.lrc',mimeType:'text/plain',buffer:Buffer.from('[00:01.00]测试文本')});
 await page.waitForFunction(()=>document.querySelector('[name=lyrics]')?.value.includes('测试文本'));
 await q('#upload-source-file').setInputFiles(sound);
 await q('form[data-form=upload] button.primary').click();
 await q('[data-action=upload]').waitFor();
 assert.equal(posts[0].source_mode,'original');assert.equal(posts[0].original,sound.name);
 assert(!posts[0].backing&&!posts[0].reference&&posts[0].lyrics.includes('测试文本'));
 await open();await mode.selectOption('backing');await verify(false);
 await q('#upload-source-file').setInputFiles(sound);await q('[name=reference]').setInputFiles(sound);
 await q('form[data-form=upload] button.primary').click();await q('[data-action=upload]').waitFor();
 assert.equal(posts[1].source_mode,'backing');assert(!posts[1].original&&posts[1].backing===sound.name&&posts[1].reference===sound.name);
 await open();await click('batch-upload');assert.equal(await q('[data-batch-mode]').inputValue(),'original');
 const batch=path.join(dir,'batch');fs.mkdirSync(batch);fs.writeFileSync(path.join(batch,'测试.wav'),sound.buffer);
 await q('[data-batch-folder]').setInputFiles(batch);
 await page.waitForFunction(()=>!document.querySelector('[data-batch-folder]').disabled&&document.querySelector('[data-batch-list] li'));
 assert.equal(posts[2]?.source_mode,'original');assert.equal(path.basename(posts[2].original),sound.name);
 console.log('PASS actual request bodies, LRC import, mode switching, folder upload, draft and reset');
 await click('close');
 if(!await q('[data-action=upload]').isVisible())await click('pick-songs');
 await click('song-options');await click('edit-song');
 await q('[data-form=edit-song]').waitFor();
 for(const [width,height] of [[320,650],[1280,840]]){
  await page.setViewportSize({width,height});await page.waitForTimeout(130);
  const title=await q('[name=title]').boundingBox(),artist=await q('[name=artist]').boundingBox();
  assert(title.y===artist.y&&title.x+title.width<=artist.x&&artist.x+artist.width<=width);
 }
 console.log('PASS song editor 320/1280 title and artist on one row');
 await click('close');
 if(await q('[data-action=upload]').isVisible())await click('close');
 await q('.layer').waitFor({state:'hidden'});
 const room=app.rooms.get(party.id);
 room.start(host.id,store.get('SELECT * FROM songs WHERE id=?',song));
 await click('guide-levels');
 await page.waitForFunction(()=>document.querySelector('[data-guide-personal-output]')?.textContent.trim()==='20%');
 assert.equal(Number(await q('[data-guide-personal]').inputValue()),.2);
 assert.equal(Number(await q('[data-guide-public]').inputValue()),0);
 await shot('guide-20');
 await q('[data-guide-personal]').evaluate(el=>{el.value=0;el.dispatchEvent(new Event('change',{bubbles:true}))});
 await click('close');await click('guide-levels');assert.equal(Number(await q('[data-guide-personal]').inputValue()),0);
 assert.equal(guideFetch,1);
 console.log('PASS personal 20%, audience 0%, manual mute preserved');
 assert.deepEqual(errors,[]);
} catch(e) {
 console.error((await page.innerText('body')).slice(-300),errors);
 await shot('upload-failed');
 throw e;
}finally{
 await browser.close();await app.close();
 fs.rmSync(dir,{recursive:true,force:true});
}
