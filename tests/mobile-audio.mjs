// Real Chrome audio graph, fake microphone hardware, no remote calls.
import {build} from 'esbuild';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const {chromium}=createRequire(import.meta.url)(process.env.HAN_PLAYWRIGHT||'playwright');
const {outputFiles}=await build({stdin:{contents:"import {AudioEngine} from './client/audio.js';window.AudioEngine=AudioEngine;",resolveDir:process.cwd()},bundle:true,format:'esm',write:false});
const server=createServer((req,res)=>{
 if(req.url==='/'){res.setHeader('content-type','text/html');return res.end('<script type="module" src="/module.js"></script>');}
 res.setHeader('content-type','text/javascript');
 res.end(req.url==='/module.js'?outputFiles[0].contents:fs.readFileSync('client/capture-worklet.js'));
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const browser=await chromium.launch({executablePath:process.env.HAN_CHROME,headless:true,args:['--mute-audio','--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required']});
try{
 const p=await browser.newPage({userAgent:'Android Test'});
 const errors=[];p.on('pageerror',e=>errors.push(e.message));
 await p.addInitScript(()=>{
  const counters=window.counts={web:0,opens:0,stops:0,service:false};
  const gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia=async constraints=>{
   counters.web++;
   const s=await gum(constraints);
   window.lastTrack=s.getAudioTracks()[0];return s;
  };
  const headers=(name,methods)=>({name,methods:methods.map(name=>({name,rtype:'promise'})).concat(['addListener','removeListener'].map(name=>({name})))});
  window.androidBridge={};
  const events=window.nativeEvents={};
  window.Capacitor={
   PluginHeaders:[headers('MicInput',['listInputs','clock','startInput','stopInput']),headers('RoomAudio',['keepAlive'])],
   nativeCallback(_,method,{eventName},fn){if(method==='addListener')events[eventName]=fn;else delete events[eventName];return 'id';},
   async nativePromise(_,method,data){
    if(method==='clock')return {milliseconds:performance.now()};
    if(method==='listInputs')return {inputs:[{id:'builtin',label:'手机自带麦克风'}],outputs:['8:1:test']};
    if(method==='startInput'){
     if(data.device!=='builtin'||window.session)throw Error('bad device or overlapping mic');
     if(window.blockMic)throw Error('permission denied');
     if(window.delayed)await new Promise(resolve=>window.releaseOpen=resolve);
     counters.opens++;window.session=data.session;return {};
    }
    if(method==='stopInput'){if(data.session===window.session){window.session=null;counters.stops++;}return {};}
    if(method==='keepAlive'){counters.service=data.enabled;return data;}
    throw Error(method);
   }
  };
 });
 await p.goto('http://127.0.0.1:'+server.address().port);
 const basic=await p.evaluate(async()=>{
  window.notices=[];
  const e=window.engine=new AudioEngine({user:{id:'self'},base:new URL(location.href),notify:message=>notices.push(message),onChange(){}});
  await e.init();
  // Emulate the current voice protocol: only an open socket and an ACK
  // for the current lease may enable capture. No real room is contacted.
  e.attach({readyState:1,bufferedAmount:0,send(data){
   if(typeof data!=='string')return;
   const req=JSON.parse(data);
   if(req.type==='talk'&&req.enabled)queueMicrotask(()=>e.talkAck(!req.muted,{...req,seated:true}));
  }});
  window.room=(role='audience',live=null)=>({members:[{id:'self',role}],party:{id:'test',status:'active'},live,queue:[],songs:[]});
  window.song={id:'current',user:'self',song:'test',at:Date.now(),position:1,epoch:1,playing:true,recording:{}};
  e.backingBuffers.set('test:0',e.ctx.createBuffer(1,48000*90,48000));
  window.drain=async()=>{await e.mic?.tasks;await new Promise(resolve=>setTimeout(resolve,60));await e.mic?.tasks;};
  window.statusNow=()=>({...counts,track:window.lastTrack?.readyState||'none',native:!!window.session,ctx:e.ctx.state,backing:!!e.backing});
  window.hide=async value=>{Object.defineProperty(document,'hidden',{value,configurable:true});document.dispatchEvent(new Event('visibilitychange'));await drain();};
  await e.sync(room());
  const audience=statusNow();
  await e.sync(room('audience',song));await drain();
  const singing=statusNow();
  await e.sync(room());await drain();
  const after=statusNow();
  return {audience,singing,after,backing:e.backingGain.gain.value,master:e.master.gain.value};
 });
 console.log(JSON.stringify(basic));
 if(!process.env.HAN_BEFORE){
  assert.equal(basic.audience.web+basic.audience.opens,0);
  assert.equal(basic.singing.native,true);
  assert.equal(basic.singing.web,0);
  assert.equal(basic.singing.service,true);
  assert.equal(basic.after.native||basic.after.service,false);
  assert.equal(basic.master*basic.backing,1);
  const results=await p.evaluate(async()=>{
   const e=engine,report=[];
   const check=(name,ok)=>{if(!ok)throw Error(name+' '+JSON.stringify(statusNow()));report.push(name);};
   const idle=()=>!window.session&&!counts.service&&window.lastTrack?.readyState!=='live';
   const mic=e.microphone();
   check('native default appears in device menu',mic.selected==='native:builtin'&&(await mic.options()).some(o=>o.id===mic.selected));
   await e.ensureMic();await drain();check('queue preflight releases input',idle());
   await e.startTalk();await drain();check('press to talk uses built-in',window.session&&counts.service);
   e.stopTalk();await drain();check('button up releases input',idle());
   await e.startMicTest();await drain();
   let frames=0;e.onTestFrame=()=>frames++;
   const frame={session:window.session,frame:0,milliseconds:performance.now(),hardware:true,pcm:btoa('\0'.repeat(1920))};
   nativeEvents.inputFrame(frame);
   check('native PCM reaches practice',frames===1);
   e.stopMicTest();await drain();check('practice stops',idle());
   await e.sync(room('audience',song));await drain();
   await hide(true);check('hidden singer releases all',idle()&&!e.backing&&e.ctx.state==='suspended');
   nativeEvents.inputFrame(frame);
   check('stale capture ignored',frames===1);
   await e.sync(room('audience',song));await drain();check('hidden state cannot restart',idle()&&!e.backing);
   await hide(false);check('singer resumes at live position',window.session&&counts.service&&e.ctx.state==='running'&&e.backing&&e.anchor.position>1);
   await e.toggleMic();await drain();check('muting releases',idle());
   await hide(true);await hide(false);check('mute preserved',idle()&&e.backing);
   await e.toggleMic();await drain();
   await hide(true);await e.sync(room());await hide(false);check('lost role in background does not reopen',idle()&&!e.backing);
   await mic.select('');await drain();check('manual system input probe is closed',counts.web>0&&idle());
   check('system selection persists',localStorage.getItem('han.microphone-input')==='system');
   await e.startTalk();await drain();check('manual system input works',window.lastTrack.readyState==='live');
   e.stopTalk();await drain();check('web tracks stopped not disabled',idle()&&!mic.stream);
   await e.sync(room('host'));await drain();check('host waits for consent',idle());await e.toggleMic();await drain();check('host active',counts.service&&window.lastTrack.readyState==='live');
   await hide(true);check('host releases on lock',idle());
   await hide(false);check('ended chat lease stays closed on resume',idle());
   await e.toggleMic();await drain();check('explicitly join again',counts.service&&window.lastTrack.readyState==='live');
   await mic.select('native:builtin');await drain();check('device switch closes chat lease',idle());
   await e.toggleMic();await drain();check('change back to native',window.lastTrack.readyState==='ended'&&window.session);
   await e.sync(room());await drain();
   window.delayed=true;
   const start=e.startTalk().catch(()=>{});
   for(let i=0;i<50&&!window.releaseOpen;i++)await new Promise(r=>setTimeout(r,10));
   e.stopTalk();window.releaseOpen();await start;await drain();window.delayed=false;
   check('release during permission request',idle());
   window.blockMic=true;
   await e.startTalk().catch(()=>{});await drain();
   check('permission failure leaves no lease',idle()&&!e.wantTalk);
   window.blockMic=false;
   await e.sync(room('host'));await e.toggleMic();await drain();
   window.dispatchEvent(new Event('pagehide'));await drain();
   check('pagehide suspends audio even before visibilitychange',idle()&&e.ctx.state==='suspended');
   window.dispatchEvent(new Event('pageshow'));await drain();
   check('pageshow does not reopen chat',idle()&&e.ctx.state==='running');
   await e.sync(room('audience',song));await drain();
   check('active singer gets mic',window.session&&counts.service);
   const beforeStop=window.session;
   window.dispatchEvent(new Event('han-hidden'));await drain();
   check('native stop releases even without a DOM visibility change',idle());
   window.dispatchEvent(new Event('han-visible'));await drain();
   check('native resume acquires a fresh session',window.session&&window.session!==beforeStop&&counts.service);
   await hide(true);
   const muted=room('host');muted.members[0].muted=true;
   await e.sync(muted);await hide(false);
   check('muted in background stays off',idle());
   await e.sync(room());
   await e.startMicTest();await drain();
   await hide(true);await hide(false);
   check('background cancels practice',idle()&&!e.testingMic);
   await e.sync(room('host'));await e.toggleMic();await drain();
   await hide(true);await e.sync({...room('host'),party:{id:'test',status:'ended'}});await hide(false);
   check('ended party stays silent',idle()&&!e.micOn);
   await e.sync(room());await e.sync(room('host'));await e.toggleMic();await drain();
   check('switch back to phone mic persists',localStorage.getItem('han.microphone-input')==='native:builtin');
   e.close();await drain();
   check('leave with open mic',idle()&&e.ctx.state==='closed');
   return report;
  });
  console.log('PASS',results.length,results.join(', '));
  assert.deepEqual(errors,[]);
 }
}finally{await browser.close();server.close();}
