// Local-only verification. No real account, recordings or network services.
import {createRequire} from 'node:module';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createServer} from '../server/index.mjs';
import {id} from '../server/store.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hansing-control-'));
const app=createServer({dataDir:dir});
const {store,server}=app;
const host=store.identity('当前管理员'),member=store.identity('在线成员甲'),gone=store.identity('已离开的成员'),other=store.identity('在线成员乙');
const party=store.createParty(host.id,'调音测试');
for(const person of [member,gone,other])store.join(party.code,person.id);
for(const user of [host,member,other])store.set('onboarding:'+user.id,'familiar');
const song=id(),folder=path.join(dir,'songs',song);
fs.mkdirSync(folder);
fs.writeFileSync(path.join(folder,'backing.s16'),Buffer.alloc(48000*4*20));
store.run("INSERT INTO songs(id,party,owner,title,status,duration,created) VALUES(?,?,?,?,'ready',?,?)",song,party.id,host.id,'演唱音量和聊天麦克风联测',20,Date.now());
server.listen(0,'127.0.0.1');await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port+'/';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required']});
let h,v;
const errors=[];
async function open(user,width){
 const ctx=await browser.newContext({viewport:{width,height:820},permissions:['microphone']});
 await ctx.addInitScript(u=>localStorage.setItem('han.identity',JSON.stringify(u)),user);
 if(user.id===host.id)await ctx.addInitScript(()=>{
  const orig=AudioContext.prototype.createDynamicsCompressor;
  AudioContext.prototype.createDynamicsCompressor=function(){
   const bus=orig.call(this);
   if(!window.testLoop){
    const delay=this.createDelay(1);delay.delayTime.value=.46;
    const output=this.createMediaStreamDestination();
    bus.connect(delay).connect(output);
    window.testLoop=output;
    navigator.mediaDevices.getUserMedia=async()=>output.stream.clone();
    const connect=bus.connect.bind(bus);
    bus.connect=(target,...args)=>target===this.destination?target:connect(target,...args);
   }
   return bus;
  };
 });
 const page=await ctx.newPage();
 page.setDefaultTimeout(5500);
 page.on('pageerror',e=>errors.push(e.message));
 await page.goto(base);
 await page.locator('[data-form=join] input').fill(party.code);
 await page.locator('[data-form=join] button[type=submit]').click();
 await page.waitForSelector('.connection-dot:not(.offline)');
 return page;
}
async function request(user,action,data={},expected=200){
 const r=await fetch(base+'api/parties/'+party.id+'/action',{method:'POST',headers:{Authorization:'Bearer '+user.token,'Content-Type':'application/json'},body:JSON.stringify({action,...data})});
 const json=await r.json();assert.equal(r.status,expected,action+' '+json.error);return json;
}
const wait=async(fn)=>{for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,25));}throw Error('timeout '+fn)};
async function slide(input,val){
 await input.evaluate((el,val)=>{el.value=val;el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));},val);
}
const back=p=>p.locator('.layer-head button').first().click();
async function shot(page,name){
 await page.waitForTimeout(300);
 const d=process.env.HAN_CONTROL_SHOTS;
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1||[...document.querySelectorAll('.layer-body,.chat-control,.stage-levels,.now-playing')].some(el=>el.clientWidth>0&&el.scrollWidth>el.clientWidth+2));
 assert.equal(overflow,false,'overflow '+name);
 if(d)await page.screenshot({path:path.join(d,name+'.png')});
}
try{
 h=await open(host,390);v=await open(member,1200);
 const room=app.rooms.get(party.id);
 await h.locator('[data-action=people]:visible').first().click();
 await h.locator('.person').filter({hasText:member.name}).waitFor();
 assert.equal(await h.locator('.person').count(),2);
 await shot(h,'members');await back(h);
 const join=()=>v.locator('#voice-strip [data-action=voice-join]').click();
 await join();await wait(()=>room.talkers.has(member.id));
 await h.locator('#voice-strip .voice-summary').click();
 const ctrl=h.locator('.chat-control [data-level=voice]');
 await ctrl.waitFor();
 await shot(h,'voice');
 await slide(ctrl,65);await wait(()=>room.voiceLevels?.get(member.id)===65);
 for(const action of ['close-chat-mic','voice-level','stage-level'])await request(member,action,{user:host.id,level:35},403);
 await request(host,'voice-level',{user:member.id,level:222},400);
 await h.locator('.chat-control .chat-close').click();
 await wait(()=>!room.talkers.has(member.id));await v.waitForSelector('#voice-strip [data-action=voice-join]');
 assert(!store.membership(party.id,member.id).muted);
 await request(member,'chat',{text:'已闭麦，仍可聊天'});
 const hold=v.locator('#mic-button');
 await hold.hover();await v.mouse.down();await wait(()=>room.talkers.get(member.id)?.continuous===false);
 await v.mouse.up();await wait(()=>!room.talkers.has(member.id));
 await join();await wait(()=>room.talkers.has(member.id));
 await back(h);await h.locator('[data-action=people]:visible').first().click();
 await h.locator('.person').filter({hasText:member.name}).click();
 await h.locator('.person-actions .chat-close').click();
 await wait(()=>!room.talkers.has(member.id));await back(h);
 await h.waitForSelector('.people-layer');await back(h);
 await request(host,'queue',{song},409);
 await request(host,'queue',{song,calibration:{milliseconds:5,confidence:0,spreadMs:200}},409);
 await h.locator('[data-action=pick-songs]:visible').first().click();
 await h.locator('[data-action=enqueue]').first().click();
 const confirm=h.locator('[data-action=confirm-enqueue]');
 await confirm.click();await h.waitForSelector('#measure-device');
 await shot(h,'calibrate');await h.locator('#cancel-check').click();
 assert(!room.live);
 await confirm.click();await h.locator('#measure-device').click();
 await h.waitForFunction(()=>document.querySelector('#measure-device')?.textContent==='继续',null,{timeout:11000});
 const check=await h.locator('.device-check [role=status]').textContent();
 console.log(check);assert(Number(check.match(/\d+/)[0])>=450);
 await h.locator('#measure-device').click();await wait(()=>room.live?.user===host.id);
 await request(host,'play',{},409);
 room.finish();await wait(()=>Date.now()>room.holdUntil);
 await h.locator('[data-action=pick-songs]:visible').first().click();
 await h.locator('[data-action=enqueue]').first().click();await confirm.click();
 await wait(()=>room.live?.user===host.id);assert.equal(await h.locator('#measure-device').count(),0);
 room.finish();await wait(()=>Date.now()>room.holdUntil);
 const p=room.start(other.id,store.get('SELECT * FROM songs WHERE id=?',song));
 await h.locator('[data-action=stage-levels]').waitFor();
 assert.equal(await v.locator('[data-action=stage-levels]').count(),0);
 await shot(h,'stage');
 for(const width of [320,1280,390]){
  await h.setViewportSize({width,height:width===320?676:820});
  await h.waitForTimeout(170);await shot(h,'stage'+width);
 }
 await h.locator('[data-action=stage-levels]').click();
 await slide(h.locator('[data-level=lead]'),225);
 await slide(h.locator('[data-level=backing]'),40);
 await wait(()=>room.audienceLevels?.lead===225&&room.audienceLevels?.backing===40);
 await shot(h,'levels');
 await request(host,'stage-level',{performance:id(),channel:'lead',level:20},409);
 await request(host,'stage-level',{performance:p.id,channel:'partner',level:100},400);
 await h.locator('[data-action=stage-reset]').click();await wait(()=>room.audienceLevels.backing===100&&room.audienceLevels.lead===100);
 await request(host,'stage-level',{performance:p.id,channel:'backing',level:10});
 room.finish();
 await h.locator('.stage-levels').waitFor({state:'detached'});
 await v.close();await h.locator('[data-action=people]:visible').first().click();
 await h.waitForFunction(()=>document.querySelectorAll('.person').length===1);
 await wait(()=>Date.now()>room.holdUntil);
 room.start(other.id,store.get('SELECT * FROM songs WHERE id=?',song));assert.deepEqual(room.audienceLevels,{});
 assert.deepEqual(errors,[]);
 console.log('PASS active list, disconnect, revoke, reopen, roles, levels, stale song, reset, 320/390/1280, no page errors');
}catch(e){
 console.error(e.message,errors);
 for(const p of [h,v])if(p&&!p.isClosed())console.error((await p.innerText('body')).slice(-280));
 process.exitCode=1;
}finally{
 await browser.close();await app.close();
 fs.rmSync(dir,{recursive:true,force:true});
}
