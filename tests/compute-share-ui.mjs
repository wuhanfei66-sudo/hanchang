import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {createServer} from '../server/index.mjs';

const require=createRequire(import.meta.url);
const {chromium}=createRequire(import.meta.url)(process.env.HAN_PLAYWRIGHT||'playwright');
const out=process.env.OUT||path.join(process.cwd(),'compute-share-test');
fs.mkdirSync(out,{recursive:true});
const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'hc-share-ui-'));
const app=createServer({dataDir,audio:false});
app.jobs.close();
const store=app.store;
const user=store.identity('持续共享验收');
const party=store.createParty(user.id,'共享测试');
for(const [i,title] of ['第一首','第二首'].entries()){
 store.run("INSERT INTO songs(id,party,owner,title,status,filename,duration,created,source_mode) VALUES(?,?,?,?,'queued','mock.wav',30,?,'original')",
  crypto.randomUUID(),party.id,user.id,title,Date.now()+i);
}
store.set('onboarding:'+user.id,'completed');
app.server.listen(0,'127.0.0.1');
await once(app.server,'listening');
const base='http://127.0.0.1:'+app.server.address().port+'/';
const browser=await chromium.launch({
 headless:true,
 executablePath:process.env.HAN_CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe',
 args:['--disable-background-timer-throttling','--disable-renderer-backgrounding','--autoplay-policy=no-user-gesture-required','--mute-audio'],
});
const context=await browser.newContext({viewport:{width:1280,height:850},permissions:['microphone']});
await context.addInitScript(user=>{
 localStorage.setItem('han.identity',JSON.stringify(user));
 window.__compute={runs:[],stops:0};
 window.hanDesktop={
  runSeparation:async({token})=>{
   window.__compute.runs.push(token);
   await new Promise(resolve=>setTimeout(resolve,120));
  },
  stopSeparation:async()=>{window.__compute.stops++;},
  onComputeStatus:callback=>{
   window.__compute.onStatus=callback;
   return ()=>{};
  },
 };
},user);
const page=await context.newPage();
page.setDefaultTimeout(10000);
const errors=[];
page.on('pageerror',error=>errors.push(error.message));
try{
 await page.goto(base);
 await page.locator('[data-action="compute"]').first().click();
 await page.locator('#compute-share-stop').waitFor({state:'visible'});
 await page.waitForFunction(()=>window.__compute.runs.length>=1);
 console.log('PASS 点击算力共享后自动开始，并已接取第一首');
 await page.screenshot({path:path.join(out,'sharing-running.png')});
 await page.locator('#layer .layer-head button').first().click();
 await page.waitForFunction(()=>window.__compute.runs.length>=2);
 console.log('PASS 关闭面板后仍继续接取下一首');
 await page.locator('[data-action="compute"]').first().click();
 await page.locator('#compute-share-stop').waitFor({state:'visible'});
 await page.locator('#compute-share-stop').click();
 await page.locator('#compute-share-start').waitFor({state:'visible'});
 const before=await page.evaluate(()=>window.__compute.runs.length);
 await page.waitForTimeout(900);
 const after=await page.evaluate(()=>window.__compute.runs.length);
 const stops=await page.evaluate(()=>window.__compute.stops);
 assert.equal(after,before,'停止后不应继续接取任务');
 assert(stops>=1,'停止按钮应中断当前本机分离');
 assert.equal(errors.length,0,'页面不应报错');
 console.log('PASS 手动停止后不再接取任务', {runs:after,stops});
 await page.screenshot({path:path.join(out,'sharing-stopped.png')});
}catch(error){
 console.error('FAIL',error.message);
 console.error('page errors',errors);
 console.error((await page.locator('body').innerText().catch(()=>'' )).slice(0,1200));
 process.exitCode=1;
}finally{
 await browser.close();
 await app.close();
 fs.rmSync(dataDir,{recursive:true,force:true});
}
