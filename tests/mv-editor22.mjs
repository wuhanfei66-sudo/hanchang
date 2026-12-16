import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {createServer} from '../server/index.mjs';
import {id} from '../server/store.mjs';
const {chromium}=createRequire(import.meta.url)(process.env.HAN_PLAYWRIGHT||'playwright');
const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'han-editor22-'));
const app=createServer({dataDir,audio:false}),s=app.store;
const browser=await chromium.launch({headless:true,executablePath:process.env.HAN_CHROME,args:['--mute-audio']});
try{
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 const base='http://127.0.0.1:'+app.server.address().port;
 const host=s.identity('小满'),party=s.createParty(host.id,'测试'),song=id(),take=id(),now=Date.now();
 const folder=path.join(dataDir,'recordings',take);fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,'vocal-original.pcm'),Buffer.alloc(96000));
 s.run("INSERT INTO songs(id,party,owner,title,status,filename,duration,created) VALUES(?,?,?,'风吹过的夏天','ready','test.wav',1,?)",song,party.id,host.id,now-3600);
 s.run("INSERT INTO performances(id,party,user,song,status,started,ended,manifest) VALUES(?,?,?,?,'ended',?,?,?)",take,party.id,host.id,song,now-2000,now-1000,'{}');
 for(const width of [1280,390,320]){
  const page=await browser.newPage({viewport:{width,height:width===320?670:844},hasTouch:width<500});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());
  page.setDefaultTimeout(6000);
  await page.addInitScript(u=>localStorage.setItem('han.identity',JSON.stringify(u)),host);
  await page.goto(base);await page.click('[data-action=downloads]');await page.click('[data-action=record-mv]');
  await page.waitForSelector('.mv-studio canvas');
  assert(!await page.isVisible('[name=ratio]'));
  await page.screenshot({path:'../mv22-'+width+'.png'});
  await page.click('.mv-advanced summary');await page.waitForSelector('canvas.editable');
  const canvas=page.locator('.mv-studio canvas');
  await canvas.scrollIntoViewIfNeeded();
  const r=await canvas.boundingBox();
  await page.mouse.move(r.x+.245*r.width,r.y+.32*r.height);await page.mouse.down();await page.mouse.move(r.x+.18*r.width,r.y+.42*r.height,{steps:6});await page.mouse.up();
  assert.equal(await page.inputValue('[data-part]'),'avatar');
  assert(Math.abs(Number(await page.inputValue('[data-coord=x]'))-18)<=1);
  for(const k of ['avatar','wave','lyrics','title','singer','progress']){
   await page.selectOption('[data-part]',k);
   await page.locator('[data-coord=scale]').fill('86');
   if(k==='progress')await page.locator('[data-coord=y]').fill('87');
  }
  await page.selectOption('[name=ratio]','9:16');await page.waitForFunction(()=>document.querySelector('.mv-studio canvas').height===1280);
  await page.screenshot({path:'../mv22-more-'+width+'.png'});
  assert.equal(await page.evaluate(()=>document.querySelector('.layer-body').scrollWidth-document.querySelector('.layer-body').clientWidth),0);
  const wait=page.waitForResponse(r=>r.url().endsWith('/mv/wide')&&r.request().method()==='POST');
  await page.click('[data-form=record-mv] [type=submit]');const response=await wait;
  assert.equal(response.status(),202);
  const {layout}=await response.json();
  const design=JSON.parse(s.get('SELECT design FROM recording_movies WHERE layout=?',layout).design);
  assert.equal(design.ratio,'9:16');assert.equal(design.progress,true);
  for(const k of ['avatar','wave','lyrics','title','singer','progress'])assert.equal(design.placements[k].scale,.86);
  assert.equal(design.placements.progress.y,.87);assert.deepEqual(errors,[]);await page.close();
  console.log('PASS: drag, scale, toggle, submit, layout',width);
 }
}finally{await browser.close();await app.close();fs.rmSync(dataDir,{force:true,recursive:true});}
