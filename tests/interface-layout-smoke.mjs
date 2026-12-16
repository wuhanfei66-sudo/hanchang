import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

const [stage, release, playwrightRoot] = process.argv.slice(2);
const {chromium} = createRequire(path.join(playwrightRoot, 'qa.cjs'))('playwright');
const {createServer} = await import(pathToFileURL(path.join(release, 'server/index.mjs')));
const reference = JSON.parse(fs.readFileSync(path.join(stage, 'reference.json'), 'utf8'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hansing-layout-'));
const {server, store, close, jobs} = createServer({dataDir});
const report = {reference: reference.sha256, placements: {}, panels: {}, errors: []};
const assets = new Map(Object.entries({
  'app.js': 'text/javascript; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
  'effects/level-4.wav': 'audio/wav',
}));
const admin = store.identity('排布验收'), singer = store.identity('手机试唱'), viewer = store.identity('房间听众');
const party = store.createParty(admin.id, '按钮排布验收');
const song = crypto.randomUUID();
const songDir = path.join(dataDir, 'songs', song);
fs.mkdirSync(songDir, {recursive:true});
const lyrics = ['春天路过了街角', '歌声正好在风里', '唱给你听'].map((text,i)=>({text,time:i*3,end:i*3+3}));
function encodeTone(frequency, filename) {
  const format = filename.endsWith('.s16') ? ['-f','s16le'] : [];
  execFileSync('ffmpeg', ['-v','error','-nostdin','-f','lavfi','-i',`sine=frequency=${frequency}:sample_rate=48000`,'-ac','2','-t','12',...format,path.join(songDir,filename)]);
}
encodeTone(220, 'backing.m4a');
encodeTone(330, 'guide.m4a');
encodeTone(220, 'backing.s16');
store.run("INSERT INTO songs(id,party,owner,title,status,filename,duration,lyrics,timed,guide_ready,created) VALUES(?,?,?,?,'ready','fixture.wav',12,?,?,1,?)",
 song, party.id, admin.id, '布局测试曲', lyrics.map(row=>row.text).join('\n'), JSON.stringify(lyrics), Date.now());
store.run("INSERT INTO songs(id,party,owner,title,status,filename,created) VALUES(?,?,?,?,'needs_key','fixture.ncm',?)",
 crypto.randomUUID(), party.id, admin.id, '需要密钥的歌曲', Date.now());
store.run("INSERT INTO songs(id,party,owner,title,status,filename,created) VALUES(?,?,?,?,'failed','failed.wav',?)",
 crypto.randomUUID(), party.id, admin.id, '待恢复歌曲', Date.now());
for(const [user,role] of [[singer,'host'],[viewer,'audience']]){
 store.join(party.code,user.id);
 if(role==='host')store.run("UPDATE members SET role=? WHERE party=? AND user=?",role,party.id,user.id);
}
for(const user of [admin,singer,viewer])store.set('onboarding:'+user.id,'familiar');
jobs.close();
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base = 'http://127.0.0.1:'+server.address().port+'/';
const layer = '#layer';
const action = (name, where=layer) => `${where} [data-action="${name}"]`;
const panelBack = page => page.locator('#layer .layer-head button').click();
const clickStage = (page,name) => page.locator(action(name,'.stage-tools')).click();
const want = (device, screen, caption) => reference.devices[device].pages.find(page=>page.id===`${device}-${screen}`)
 .elements.filter(item=>item.label===caption).sort((a,b)=>a.y-b.y)[0];
const near = (actual, expected, tolerance, label) => assert(Math.abs(actual-expected)<=tolerance,`${label}: got ${actual}, expected ${expected} +/- ${tolerance}`);

async function bounds(page, target, relativeTo) {
 const box = await page.locator(target).first().boundingBox();
 assert(box, 'Invisible control '+target);
 const origin=relativeTo?await page.locator(relativeTo).boundingBox():{x:0,y:0};
 return {x:Math.round(box.x-origin.x),y:Math.round(box.y-origin.y),width:Math.round(box.width),height:Math.round(box.height)};
}
async function placement(page,device,screen,caption,target,axes,tolerance,relativeTo){
 const expected=want(device,screen,caption), actual=await bounds(page,target,relativeTo);
 report.placements[`${device}/${screen}/${caption}`]=actual;
 for(const axis of axes)near(actual[axis],expected[axis],tolerance,`${device} ${screen} ${caption} ${axis}`);
 return actual;
}
async function verticalOrder(page, screen, ...selectors){
 const boxes=await Promise.all(selectors.map(selector=>bounds(page,selector,layer)));
 for(let i=1;i<boxes.length;i++)assert(boxes[i-1].y<boxes[i].y,`${screen}: ${selectors[i-1]} should precede ${selectors[i]}`);
 report.panels[screen]=true;
}

let browser;
async function open(user, width, height, {dark=false,platform}={}){
 const context=await browser.newContext({viewport:{width,height},colorScheme:dark?'dark':'light',permissions:['microphone']});
 await context.addInitScript(({user,platform})=>{
  if(user)localStorage.setItem('han.identity',JSON.stringify(user));
  if(platform==='desktop')window.hanDesktop={};
  else if(platform==='android')window.androidBridge={};
  else if(platform==='ios')window.webkit={messageHandlers:{bridge:{}}};
  window.recordedAudioDurations=[];
  const start=AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start=function(...args){
   window.recordedAudioDurations.push(this.buffer?.duration);
   return start.apply(this,args);
  };
 },{user,platform});
 await context.route(base+'**',async route=>{
  const endpoint=new URL(route.request().url()).pathname.slice(1);
  if(assets.has(endpoint))return route.fulfill({path:path.join(stage,endpoint),contentType:assets.get(endpoint)});
  if(endpoint==='api/stickers')return route.fulfill({json:{items:[{id:'2'.repeat(20),name:'测试表情'}]}});
  if(endpoint.startsWith('api/stickers/'))return route.fulfill({path:path.join(release,'dist/effects/cheer.gif'),contentType:'image/gif'});
  if(endpoint==='api/downloads')return route.fulfill({json:{version:'0.1.13',files:[
   {name:'HanSing-test.apk',platform:'Android 安装版',size:5000000},
   {name:'HanSing-Setup.exe',platform:'Windows 安装版',size:160000000},
   {name:'HanSing-portable.zip',platform:'Windows 免安装版',size:160000000},
  ]}});
  if(endpoint==='api/recordings')return route.fulfill({json:{page:1,pages:1,total:1,singers:[],items:[{
   id:'test',name:'试唱',title:'录音布局',started:Date.now(),seconds:12,ended:true,complete:true,downloadable:true,hasBacking:true,
  }]}});
  if(endpoint==='api/recordings/test/sync')return route.fulfill({json:{confidence:'high',appliedMs:0}});
  if(endpoint==='api/recordings/test/mix.mp3')return route.fulfill({path:path.join(stage,'effects/level-4.wav'),contentType:'audio/wav'});
  return route.continue();
 });
 const page=await context.newPage();
 page.setDefaultTimeout(9000);
 page.on('pageerror',error=>report.errors.push(error.message));
 await page.goto(base);
 return page;
}
async function join(page){
 await page.locator('[data-form=join] input').fill(party.code);
 await page.locator('[data-form=join] button').click();
 await page.locator('#room').waitFor();
 await page.waitForFunction(()=>document.querySelector('.connection-dot:not(.offline)'));
}
async function picked(page, device){
 await page.locator(`input[name="song-choice"][value="${song}"]`).check();
 await page.locator(action('confirm-song')).click();
 await page.locator('#song-pitch').waitFor();
 await page.waitForTimeout(200);
 const confirm=await placement(page,device,'song-confirm','确认',action('confirm-enqueue'),['x','y'],10,layer);
 const cancel=await placement(page,device,'song-confirm','取消','#layer .confirm-actions [data-action=close]',['x','y'],10,layer);
 if(device==='desktop')assert(cancel.x+cancel.width<confirm.x);
 else assert(confirm.y+confirm.height<cancel.y);
 report.panels['song-confirm']=true;
}

try{
 browser=await chromium.launch({args:['--no-sandbox','--disable-gpu','--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required']});
 const desktop=await open(admin,1160,850);
 assert.equal(await desktop.locator(action('downloads','body')).count(),1);
 await placement(desktop,'desktop','home','下载','.home-logo [data-action=downloads]',['x','y','width','height'],1);
 await join(desktop);
 await placement(desktop,'desktop','room','下载','.topbar [data-action=downloads]',['x','y'],4);
 await placement(desktop,'desktop','room','离开','.desktop-leave',['x','y'],4);
 await placement(desktop,'desktop','room','我要上麦','.desktop-join button',['x','y','width'],12);
 await placement(desktop,'desktop','room','表情','.inline-chat-form .chat-stickers',['x','y','width'],7);
 await placement(desktop,'desktop','room','聊天输入框','.inline-chat-form input',['x','y','width'],7);
 await placement(desktop,'desktop','room','发送','.inline-chat-form button[type=submit]',['x','y','width'],7);
 await placement(desktop,'desktop','room','麦','#mic-button',['x','y','width'],2);
 await placement(desktop,'desktop','room','赠礼','.gift-dock',['x','y','width'],2);
 assert.equal(await desktop.locator('.chat-dock:visible').count(),0);
 assert.equal(await desktop.locator('.waiting .queue-seat:visible').count(),4);
 assert.equal(await desktop.locator('.desktop-tools input[type=range]').count(),2);
 await desktop.screenshot({path:path.join(stage,'desktop-room.png')});
 await desktop.locator('.inline-chat-form input').fill('原有草稿');
 await desktop.locator('.inline-chat-form .chat-stickers').click();
 await desktop.locator('#layer.stickers-layer').waitFor();
 const emoji=await desktop.locator('.emoji-toolbar button').all();
 assert.equal(emoji.length,6);
 const first=await emoji[0].boundingBox(),third=await emoji[2].boundingBox(),fourth=await emoji[3].boundingBox();
 assert(first.y===third.y&&fourth.y>first.y);
 assert.equal(await desktop.locator('#send-sticker').textContent(),'发送表情包');
 await emoji[0].click();
 assert.equal(await desktop.locator('.inline-chat-form input').inputValue(),'原有草稿😊');
 await desktop.locator('.inline-chat-form button[type=submit]').click();
 await desktop.locator('#preview-messages').getByText('原有草稿😊').waitFor();
 report.panels.stickers=true;
 const tuneResponse=desktop.waitForResponse(response=>response.url().endsWith('/action')&&response.request().postDataJSON()?.action==='tune');
 await desktop.locator('.desktop-tools [name=vocal]').evaluate(slider=>{
  slider.value='1.1';slider.dispatchEvent(new Event('change',{bubbles:true}));
 });
 assert((await tuneResponse).ok());
 assert.equal(store.setting('tuning:'+party.id).vocal,1.1);
 assert.equal(await desktop.locator('.desktop-tools [name=backing]').inputValue(),'0.65');

 await desktop.locator('.desktop-join button').click();
 await verticalOrder(desktop,'songs',action('upload'),'#layer #song-search','#layer .desktop-option','#layer .song-item',action('confirm-song'));
 await picked(desktop,'desktop');
 await desktop.locator('.confirm-actions [data-action=close]').click();
 await desktop.locator(action('upload')).click();
 await verticalOrder(desktop,'desktop-upload','#upload-source-mode','#layer [name=title]','#upload-source-file','#layer [name=language]','#layer textarea','#layer [data-form=upload] .primary');
 await panelBack(desktop);
 await clickStage(desktop,'menu');
 assert.equal(await desktop.locator(action('downloads')).count(),0);
 assert.equal(await desktop.locator('[data-action=downloads]').count(),1);
 await verticalOrder(desktop,'more',action('atmosphere-test'),action('invite'),action('library'),action('ai'),action('endparty'),action('identity'),action('leave'));
 await desktop.locator(action('library')).click();
 assert.equal(await desktop.locator(action('retry')).count(),1);
 await desktop.locator(action('key')).click();
 await verticalOrder(desktop,'key','#layer input[type=file]','#layer [data-form=key] button[type=submit], #layer [data-form=key] button.primary');
 await panelBack(desktop);
 await clickStage(desktop,'menu');
 await desktop.locator(action('library')).click();
 await desktop.locator(action('delete-song')).first().click();
 assert.equal(await desktop.locator(action('confirm-delete-song')).count(),1);
 await panelBack(desktop);
 await desktop.locator('#layer.songs-layer').waitFor();
 report.panels['song-delete']=true;
 await desktop.locator(action('lyrics')).first().click();
 await desktop.waitForSelector('.lyrics-layer');
 await verticalOrder(desktop,'lyrics','#layer select','#lyric-audio',action('shiftlyrics'),'#layer .lyric-edit-line','#layer [data-form=lyrics] .primary',action('align'));
 await panelBack(desktop);
 await clickStage(desktop,'tune');
 const singerRange=await bounds(desktop,'#layer .mix-vocal input',layer), backingRange=await bounds(desktop,'#layer .mix-backing input',layer);
 assert(singerRange.x<backingRange.x&&singerRange.y===backingRange.y);
 report.panels['desktop-tune']=true;
 await panelBack(desktop);
 await clickStage(desktop,'monitor');
 await verticalOrder(desktop,'listen','#layer [data-monitor=programme]','#layer [data-monitor=backing]','#layer [data-monitor=talk]',action('mictest'),action('calibrate'),'#device-delay',action('savedevice'),action('resumesound'));
 await desktop.locator(action('mictest')).click();
 await verticalOrder(desktop,'test','#mic-wave','#layer [data-practice=record]',action('finish-mic-practice'));
 await desktop.locator(action('finish-mic-practice')).click();
 await panelBack(desktop);
 await desktop.locator('.audience-button').click();
 const people=await desktop.locator('.person-grid button').all();
 const topRow=await Promise.all(people.map(person=>person.boundingBox()));
 assert(topRow.every((rect,index)=>!index||rect.x>topRow[index-1].x&&rect.y===topRow[0].y));
 report.panels.people=true;
 await desktop.locator(`#layer [data-action=person][data-user="${viewer.id}"]`).click();
 await verticalOrder(desktop,'person','#layer [data-form=role] [type=submit]',action('muteperson'));
 await panelBack(desktop);
 for(const [entry,check,controls] of [
  ['ai','ai',['#layer [name=provider]','#layer [name=endpoint]','#layer [name=model]','#layer [name=key]','#layer [name=referenceOffset]','#layer [data-form=ai] button.primary']],
  ['identity','identity',['#layer .notice',action('copyidentity')]],
  ['endparty','end',['#layer p',action('confirmend')]],
 ]){
  await clickStage(desktop,'menu');
  await desktop.locator(action(entry)).click();
  await verticalOrder(desktop,check,...controls);
  await panelBack(desktop);
 }

 const phone=await open(singer,390,844,{dark:true,platform:'android'});
 assert.equal(await phone.locator('[data-action=downloads]').count(),1);
 await placement(phone,'phone','home','下载','.home-logo [data-action=downloads]',['x','y','width','height'],1);
 await join(phone);
 await placement(phone,'phone','room','下载','.topbar [data-action=downloads]',['x','y'],2);
 await placement(phone,'phone','room','按键说话','#mic-button',['x','y','width'],3);
 await placement(phone,'phone','room','聊天','.chat-dock',['x','y','width'],3);
 await phone.locator('.waiting [data-action=queue]').click();
 const choose=await bounds(phone,action('pick-songs'));
 near(choose.y+choose.height/2,422,68,'empty queue action centered');
 await phone.locator(action('pick-songs')).click();
 await picked(phone,'phone');
 await phone.locator('.confirm-actions [data-action=close]').click();
 await phone.locator(action('upload')).click();
 await verticalOrder(phone,'phone-upload','#layer [name=title]','#upload-source-mode','#upload-source-file','#layer [name=language]','#layer textarea','#layer [data-form=upload] .primary');
 await panelBack(phone);
 await phone.locator('.waiting [data-action=queue]').click();
 await phone.locator(action('pick-songs')).click();
 await picked(phone,'phone');
 await phone.locator(action('confirm-enqueue')).click();
 await phone.locator('.room.am-singing').waitFor();
 assert.equal(await phone.locator('#layer').count(),0);
 assert.equal(await phone.locator('.waiting:visible,.audience-button:visible').count(),0);
 assert.equal(await phone.locator('.dock button:visible').count(),1);
 assert.equal(await phone.locator('.chat-dock:visible').count(),1);
 await placement(phone,'phone','singing-dark','聊天','.chat-dock',['x','y','width'],3);
 assert((await bounds(phone,'.chat-preview')).height>260);
 await phone.screenshot({path:path.join(stage,'phone-singing.png')});
 await phone.locator('.chat-dock').click();
 const chatInput=await bounds(phone,'#layer [name=message]',layer), send=await bounds(phone,'#layer [data-form=chat] button[type=submit]',layer);
 assert(chatInput.x+chatInput.width<send.x);
 report.panels.chat=true;
 await panelBack(phone);
 await phone.setViewportSize({width:320,height:568});
 await clickStage(phone,'monitor');
 await phone.locator('#lyric-count').selectOption('7');
 await panelBack(phone);
 assert((await bounds(phone,'.chat-preview')).height>40);
 assert.equal(await phone.evaluate(()=>document.documentElement.scrollWidth),320);
 await desktop.locator('.room.performing').waitFor();
 assert.equal(await desktop.locator('.waiting:visible,.inline-chat-form:visible').count(),0);
 assert.equal(await desktop.locator('.dock button:visible').count(),3);
 await placement(desktop,'desktop','singing','麦','#mic-button',['x','y','width','height'],1);
 await placement(desktop,'desktop','singing','赏','.gift-dock',['x','y','width','height'],1);
 await placement(desktop,'desktop','singing','聊','.chat-dock',['x','y','width','height'],1);
 assert.equal(await desktop.locator('.desktop-tools input[type=range]').count(),4);
 await desktop.screenshot({path:path.join(stage,'desktop-singing.png')});
 await desktop.locator('.gift-dock').click();
 await verticalOrder(desktop,'gifts','#gift-target','#layer .gift-choice','#layer .gift-submit button');
 await panelBack(desktop);
 await clickStage(desktop,'menu');
 await desktop.locator(action('atmosphere-test')).click();
 await verticalOrder(desktop,'atmosphere',...Array.from({length:4},(_,i)=>`#layer button[data-level="${i+1}"]`),'#layer button[data-level="0"]');
 const previous=await desktop.evaluate(()=>recordedAudioDurations.length);
 await desktop.locator('#layer button[data-level="4"]').click();
 await desktop.waitForFunction(previous=>recordedAudioDurations.slice(previous).some(duration=>Math.abs(duration-.9)<.01),previous);
 assert.equal(await desktop.evaluate(()=>recordedAudioDurations.filter(duration=>Math.abs(duration-.9)<.01).length),1);
 await desktop.locator('.topbar [data-action=downloads]').click();
 await desktop.locator('#layer .record-card').waitFor();
 assert.match(await desktop.locator('#download-version').textContent(),/0\.1\.13/);
 await verticalOrder(desktop,'recordings','#layer [data-tab=recordings]','#layer [name=q]',action('record-reset'),action('recordfile'),action('record-sync'));
 await desktop.locator(action('record-sync')).click();
 await verticalOrder(desktop,'record-sync','#layer audio','#layer [name=mode]','#layer [name=offsetMs]','#layer [data-form=record-sync] .primary',action('recordings'));
 assert.equal(await desktop.locator('[data-action=downloads]').count(),1);
 await desktop.locator(action('recordings')).click();
 await desktop.locator(action('downloadtab')+'[data-tab=software]').click();
 assert.equal(await desktop.locator('[data-tab=software][aria-selected=true]').count(),1);
 await verticalOrder(desktop,'software','#layer a[download$=".apk"]','#layer a[download$=".exe"]','#layer a[download$=".zip"]');
 await panelBack(desktop);
 await phone.locator('#room .playback [data-action=finish]').click();
 assert.equal(await phone.locator(action('confirmfinish')).count(),1);
 await phone.locator(action('confirmfinish')).click();
 await desktop.locator('.room-idle').waitFor();
 report.panels.finish=true;
 await clickStage(desktop,'menu');
 await desktop.locator(action('endparty')).click();
 await desktop.locator(action('confirmend')).click();
 await desktop.waitForFunction(()=>document.querySelector('.singer-name').textContent==='本场已结束');
 await clickStage(desktop,'menu');
 await desktop.locator(action('stats')).click();
 await verticalOrder(desktop,'stats',action('export-stats'),'#layer .notice');

 for(const platform of ['desktop','ios']){
  const p=await open(null,platform==='desktop'?1160:375,platform==='desktop'?850:667,{platform});
  await p.locator('.home-actions [data-action=restore]').click();
  await verticalOrder(p,'restore','#layer [name=token]','#layer [data-form=restore] button.primary');
  await panelBack(p);
  assert.equal(await p.locator('[data-action=downloads]').count(),1);
  assert.equal(await p.locator('.download-entry span').textContent(),'下载');
  await p.locator('.download-entry').click();
  assert.equal(await p.locator('[data-tab=software]').count(),0);
  await p.context().close();
 }
 assert.deepEqual(report.errors,[]);
 report.ok=true;
}catch(error){
 report.failure=String(error.stack);
 process.exitCode=1;
}finally{
 console.log(JSON.stringify(report));
 await browser?.close();
 await close();
 fs.rmSync(dataDir,{recursive:true,force:true});
}
