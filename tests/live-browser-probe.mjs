// Optional third, independent listener in the real local room. The origin
// is restricted to the ephemeral test server and all probe outputs are zero.
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const probe=`
class Marker extends AudioWorkletProcessor {
 process(inputs){
  const [left,right]=inputs[0]||[];
  if(!left||!right)return true;
  for(let i=0;i<left.length;i++){
   const v=(left[i]+right[i])**2,b=(left[i]-right[i])**2,t=currentFrame+i;
   if(v+b>.00001){
    if(!this.marker)this.marker={tv:0,tb:0,v:0,b:0};
    const m=this.marker;m.tv+=t*v;m.tb+=t*b;m.v+=v;m.b+=b;this.last=t;
   }else if(this.marker&&t-this.last>=4800){
    const m=this.marker;
    if(m.v>1&&m.b>1)this.port.postMessage([m.tv/m.v/sampleRate,m.tb/m.b/sampleRate]);
    this.marker=null;
   }
  }
  return true;
 }
}
registerProcessor('marker',Marker);`;

export async function openBrowser(app,host,party,who){
 assert.match(host,/^127\.0\.0\.1:\d+$/);
 const require=createRequire(import.meta.url);
 const {chromium}=require(process.env.HAN_PLAYWRIGHT||'playwright');
 const debug=(...a)=>{if(process.env.DEBUG_PROBE)console.error(...a)};
 const browser=await chromium.launch({headless:true,executablePath:process.env.HAN_CHROME||undefined,
  args:['--mute-audio','--autoplay-policy=no-user-gesture-required','--disable-background-networking']});
 try{
  const page=await browser.newPage(),base='http://'+host;
  page.on('console',msg=>debug(msg.type(),msg.text().slice(0,100)));
  page.on('pageerror',err=>debug(err.message));
  const bundle=await build({entryPoints:['client/audio.js'],bundle:true,platform:'browser',format:'esm',write:false});
  const assets={'/':'<!doctype html>','/audio.js':bundle.outputFiles[0].text,
   '/capture-worklet.js':fs.readFileSync(path.resolve('client/capture-worklet.js')),'/probe.js':probe};
  // AudioWorklet module requests can bypass browser request interception.
  for(const [name,body] of Object.entries(assets)){
   app.get('/probe'+name,(_,res)=>res.type(name==='/'?'html':'js').send(body));
  }
  await page.route('**/*',route=>route.request().url().startsWith(base+'/probe/')?route.continue():route.abort());
  await page.goto(base+'/probe/',{timeout:7000});debug('loaded');
  const bootstrap=page.evaluate(async({id,token,party})=>{
   const {AudioEngine}=await import('/probe/audio.js');
   console.debug('imported');const errors=[],events=[];
   const engine=new AudioEngine({user:{id},base:location.href,notify:e=>errors.push(e),onChange(){}});
   await engine.init();console.debug('running');
   const ctx=engine.ctx;
   await ctx.audioWorklet.addModule('/probe/probe.js');console.debug('probe');
   const monitor=new AudioWorkletNode(ctx,'marker',{channelCount:2,channelCountMode:'explicit'});
   engine.masterLimiter.disconnect();
   engine.masterLimiter.connect(monitor);monitor.connect(ctx.destination);
   monitor.port.onmessage=({data:[v,b]})=>{
    const origin=Date.now()-ctx.currentTime*1000;
    events.push({wall:origin+1000*v,delta:1000*(v-b),stats:engine.listeningStats?.()});
   };
   const ws=new WebSocket('ws://'+location.host+'/ws?party='+party,['han-sing',token]);
   engine.attach(ws);
   // Server and renderer share the host wall clock in this test.
   engine.clockSynced=true;
   ws.onmessage=e=>{
    if(typeof e.data!=='string')return engine.receive(e.data).catch(err=>errors.push(err.message));
    const m=JSON.parse(e.data);
    if(m.type==='state')engine.sync(m.state).catch(err=>errors.push(err.message));
    if(m.type==='error')errors.push(m.message);
   };
   window.result={events,errors};
   await new Promise((ok,bad)=>{
    const timer=setTimeout(()=>bad(new Error('Listener did not connect')),5000);
    ws.onopen=()=>{clearTimeout(timer);ok();};ws.onerror=()=>bad(new Error('WebSocket failed'));
   });
  },{id:who.id,token:who.token,party});
  let timer;
  try{
   await Promise.race([bootstrap,new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error('Browser setup timed out')),10000);
   })]);
  }finally{clearTimeout(timer);}
  debug('connected');
  return {
   async report(start,markers,baseline){
    await page.waitForFunction(n=>window.result.events.length>=n,markers.length,{timeout:4000});
    const {events,errors}=await page.evaluate(()=>window.result);
    assert.deepEqual(errors,[]);assert.equal(events.length,markers.length);
    const delays=events.map((m,i)=>Math.round(m.wall-start-markers[i]));
    const differences=events.map(m=>Number(m.delta.toFixed(3)));
    assert(differences.every(ms=>Math.abs(ms)<3),'Voice and backing differ in browser');
    assert(delays.every(ms=>baseline?ms>3000:ms>0&&ms<800),'Unexpected playout delay');
    return {browser:browser.version(),markerToRenderMs:delays,vocalMinusBackingMs:differences,
     clocks:events.map(m=>m.stats??null),
     scope:'Synthetic song markers at the output of Web Audio compressor, before physical output'};
   },
   close:()=>browser.close()
  };
 }catch(error){await browser.close();throw error;}
}
