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
const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'han-duet-browser-'));
if(process.env.HAN_TEST_OPUS_DLL){
 fs.copyFileSync(process.env.HAN_TEST_OPUS_DLL,path.join(dataDir,'opus.dll'));
 process.env.PATH=dataDir+path.delimiter+process.env.PATH;
}
const app=createServer({dataDir}),s=app.store;
const pages=[],errors=[];
const browser=await chromium.launch({headless:true,executablePath:process.env.HAN_CHROME,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required','--mute-audio','--disable-background-timer-throttling','--disable-renderer-backgrounding']});
try {
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 const base='http://127.0.0.1:'+app.server.address().port;
 const users=['测试甲','测试乙','测试丙'].map(n=>s.identity(n));
 const party=s.createParty(users[0].id,'双人演唱');
 const song=id(),folder=path.join(dataDir,'songs',song);
 fs.mkdirSync(folder);
 const timed=['第一句','第二句','一起唱'].map((text,i)=>({text,time:i*3,end:3*(i+1)}));
 s.run("INSERT INTO songs(id,party,owner,title,status,filename,duration,created,guide_ready,timed,lyrics) VALUES(?,?,?,?,'ready','song.wav',12,?,1,?,?)",song,party.id,users[0].id,'合唱测试',Date.now(),JSON.stringify(timed),timed.map(r=>r.text).join('\n'));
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
  await page.goto(base+'/?room='+party.code);
  await page.locator('#join-party button[type=submit]').click();
  await page.locator('#room').waitFor();
 }
 const [a,b,c]=pages;
 const click=async (p,key)=>p.locator('[data-action="'+key+'"]:visible').first().click();
 await click(a,'pick-songs');
 await a.locator('.song-item input[name="song-choice"]').check();
 await click(a,'confirm-song');
 await a.locator('#song-mode').selectOption('duet');
 await click(a,'confirm-enqueue');
 await click(a,'duet-sheet');
 await a.locator('[data-part-index="0"]').click();
 await a.locator('[data-part-index="2"]').click({clickCount:2});
 await a.locator('.duet-submit button').click();
 await click(b,'duet-sheet');
 await b.locator('.duet-submit button').click();
 await a.locator('[data-action=play]').waitFor();
 const room=app.rooms.get(party.id);
 assert.deepEqual(room.live.duet.parts,[1,2,3]);
 await click(a,'play');
 await b.waitForTimeout(1600);
 await click(b,'duet-mode');
 await b.getByText('听搭档 ⇄',{exact:true}).waitFor();
 assert((await a.locator('.duet-bar').innerText()).includes('原唱代唱'));
 assert.equal(await c.locator('[data-action=duet-mode]').count(),0);
 assert.equal(await b.locator('#seek').count(),0);
 await click(b,'duet-mode');
 await b.getByText('原唱代唱 ⇄',{exact:true}).waitFor();
 await click(a,'pause');
 await a.locator('[data-action=play]').waitFor();
 const report=room.recording(room.live);
 assert(report.packets>0&&report.partner.packets>0);
 assert.deepEqual(errors,[]);
 console.log('PASS, 3 browser contexts incl. 390px, role selection, countdown, mode changes, pause, recorded blocks',report.packets,report.partner.packets);
} catch(e){
 console.log('browser errors',errors);
 for(const page of pages)console.log((await page.locator('body').innerText().catch(()=>'')).slice(-270));
 throw e;
} finally{await browser.close();await app.close();await fs.promises.rm(dataDir,{recursive:true,force:true,maxRetries:12,retryDelay:150});}
