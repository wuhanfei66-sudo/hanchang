// node tests/playout-browser.mjs <project directory> [path to playwright] [browser executable] [client directory]
// Set CHECK_LOW_LATENCY=1 to enforce latency ceilings. All frames are generated here.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(process.argv[2]||path.join(here,'..'));
const require=createRequire(path.join(root,'package.json'));
const {chromium}=require(process.argv[3]?path.resolve(process.argv[3]):'playwright');
const {build}=require('esbuild');
const {WebSocketServer}=require('ws');
const client=path.resolve(process.argv[5]||path.join(root,'client'));
const {outputFiles:[bundle]}=await build({entryPoints:[path.join(client,'audio.js')],bundle:true,
  nodePaths:[path.join(root,'node_modules')],format:'esm',platform:'browser',write:false});
// A silent output probe after the actual compressor. It only reports signal edges.
const probe=`
class SignalProbe extends AudioWorkletProcessor {
  on=false;
  process(inputs) {
    const a=inputs[0]?.[0];
    for(let i=0;i<128;i++){
      if(Math.abs(a?.[i]||0)>.005){
        if(!this.on){this.on=true;this.port.postMessage({on:true,time:(currentFrame+i)/sampleRate});}
        this.last=currentFrame+i;
      }else if(this.on&&currentFrame+i-this.last>=480){
        this.on=false;this.port.postMessage({on:false,time:(this.last+1)/sampleRate});
      }
    }
    return true; // Outputs remain zero.
  }
}
registerProcessor('signal-probe',SignalProbe);`;
const assets=new Map([['/', '<!doctype html><title>Local audio probe</title>'],
  ['/audio.js',bundle.contents],['/probe.js',probe]]);
for(const name of fs.readdirSync(client)){
  if(name.endsWith('worklet.js'))assets.set('/'+name,fs.readFileSync(path.join(client,name)));
}
const server=http.createServer((req,res)=>{
  if(!assets.has(req.url)){res.writeHead(404).end();return;}
  res.setHeader('Content-Type',req.url==='/'?'text/html':'text/javascript');
  res.end(assets.get(req.url));
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const host='127.0.0.1:'+server.address().port, base='http://'+host;
const sockets=new WebSocketServer({server,path:'/audio',maxPayload:8192,
  verifyClient:({origin})=>origin===base});
sockets.on('connection',socket=>socket.on('message',(data,binary)=>{if(binary)socket.send(data);}));

async function measure(){
  const {AudioEngine,packet}=await import('/audio.js');
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const errors=[],sampleRate=48000, size=960;
  const rounded=n=>Math.round(n*10)/10;
  const frames=[];
  const encoder=new AudioEncoder({output:chunk=>{
    const data=new Uint8Array(chunk.byteLength);chunk.copyTo(data);frames.push(data);
  },error:e=>errors.push(e.message)});
  encoder.configure({codec:'opus',sampleRate,numberOfChannels:2,bitrate:128000});
  for(let i=0;i<205;i++){
    const data=new Float32Array(size*2);
    for(let j=0;j<size;j++)data[2*j]=data[2*j+1]=.3*Math.sin(2*Math.PI*500*j/sampleRate);
    const frame=new AudioData({format:'f32',timestamp:i*20000,sampleRate,numberOfFrames:size,numberOfChannels:2,data});
    encoder.encode(frame);frame.close();
  }
  await encoder.flush();encoder.close();
  if(frames.length<205)throw Error('Opus generation failed '+errors.join(','));
  async function scenario(label,n){
    const talk=label==='talk', burst=label==='stall', seek=label==='seek', drop=label==='loss', suspend=label==='suspend';
    const engine=new AudioEngine({base:location.href,user:{id:'viewer'},token:null,
      notify:m=>errors.push(m),onChange(){}});
    await engine.init();
    const ctx=engine.ctx;
    await ctx.audioWorklet.addModule('/probe.js');
    const meter=new AudioWorkletNode(ctx,'signal-probe');
    const edges=[];
    meter.port.onmessage=e=>edges.push(e.data);
    engine.masterLimiter.disconnect();
    engine.masterLimiter.connect(meter);meter.connect(ctx.destination);
    const state={party:{id:'room',status:'active'},members:[{id:'viewer',role:'audience'}],
      live:talk?null:{id:'test',user:'singer',epoch:1,position:10,at:Date.now(),playing:true}};
    await engine.sync(state);
    const arrivals=[],lag=[],stale=[];
    let transition,firstFresh;
    let ws;
    async function connect(){
      ws?.close();
      const next=ws=new WebSocket('ws://'+location.host+'/audio');
      engine.attach(next);
      next.onmessage=e=>{
        if(ws!==next)return;
        const size=new DataView(e.data).getUint32(0,true);
        const meta=JSON.parse(new TextDecoder().decode(new Uint8Array(e.data,4,size)));
        arrivals.push({time:ctx.currentTime,seq:meta.seq,age:Date.now()-meta.at});
        engine.receive(e.data).catch(e=>errors.push(e.message));
      };
      await new Promise((resolve,reject)=>{next.onopen=resolve;next.onerror=()=>reject(Error('ws open failed'));});
    }
    await connect();
    await wait(100);
    const origin=performance.now(),stamp=Date.now();
    const sampler=setInterval(()=>{
      const pos=engine.heardPosition()?.position;
      if(!Number.isFinite(pos))return;
      const t=performance.now()-origin;
      if(transition!==undefined){
        if(pos<(seek?24:11.6)-.001){stale.push(t-transition);return;}
        firstFresh??=t-transition;
      }
      lag.push({t,value:t+1000*(10+(seek&&transition!==undefined?13:0)-pos)});
    },10);
    for(let i=0;i<n;i++){
      const scheduled=i*20;
      const target=burst&&i>=75?Math.max(2200,scheduled):scheduled+(drop?[0,13,2,11,5,8][i%6]:0);
      const dt=origin+target-performance.now();
      if(dt>0)await wait(dt);
      if(drop&&[23,57,58,83].includes(i))continue;
      if(seek&&i===50){
        transition=performance.now()-origin;
        await engine.sync({...state,live:{...state.live,epoch:2,position:24,at:Date.now()}});
      }
      if(suspend&&i===50)await ctx.suspend();
      if(suspend&&i===80){await ctx.resume();transition=performance.now()-origin;}
      if(seek&&i===95)await connect();
      const meta=talk?{stream:1,user:'speaker',kind:'talk',seq:0,epoch:0,at:stamp+scheduled}:
        {stream:0,kind:'programme',user:'singer',performance:'test',seq:i,epoch:seek&&i>=50?2:1,
          pos:10+scheduled/1000+(seek&&i>=50?13:0),at:stamp+scheduled};
      ws.send(packet(meta,frames[i]));
    }
    await wait(burst?1700:900);
    clearInterval(sampler);
    const first=edges.find(e=>e.on);
    const stats=(a,b)=>{
      const r=lag.filter(x=>x.t>=a&&x.t<b).map(x=>x.value).sort((a,b)=>a-b);
      const q=p=>rounded(r[Math.floor(p*(r.length-1))]);
      return r.length?{samples:r.length,median:q(.5),p95:q(.95)}:null;
    };
    const spans=[];
    for(const edge of edges){
      if(edge.on)spans.push({start:rounded(1000*(edge.time-arrivals[0].time))});
      else spans.at(-1).end=rounded(1000*(edge.time-arrivals[0].time));
    }
    const result={label,received:arrivals.length,
      arrivalToSignalMs:first?rounded((first.time-arrivals[0].time)*1000):null,
      spansMs:spans,peakPacketAgeMs:Math.max(...arrivals.map(a=>a.age))};
    if(!talk){
      result.initialLagMs=stats(650,seek||suspend?970:1450);
      result.finalLagMs=stats(burst?3000:seek||suspend?2600:1500,n*20-40);
    }
    if(seek||suspend){
      result.stalePositionMs=rounded(stale.at(-1)||0);
      result.firstFreshPositionMs=firstFresh===undefined?null:rounded(firstFresh);
    }
    ws.close();meter.disconnect();engine.close();return result;
  }
  const runs=[];
  for(const [name,n] of [['stall',195],['loss',110],['seek',165],['talk',60],['suspend',165]])runs.push(await scenario(name,n));
  return {errors,runs};
}
let browser;
try{
  browser=await chromium.launch({headless:true,executablePath:process.argv[4]||undefined,
    args:['--mute-audio','--autoplay-policy=no-user-gesture-required','--disable-background-networking']});
  const page=await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort());
  await page.goto(base);
  const report={browser:browser.version(),...await page.evaluate(measure)};
  report.errors.push(...errors);
  console.log(JSON.stringify(report,null,2));
  assert.deepEqual(report.errors,[]);
  const [stall,loss,seek,talk,suspend]=report.runs;
  for(const run of report.runs){
    assert.ok(run.arrivalToSignalMs>0,run.label+' silent');
    assert.ok(run.spansMs.at(-1)?.end>0,run.label+' did not end');
    if(run!==talk)assert.ok(run.finalLagMs,run.label+' lost timeline');
  }
  assert.equal(stall.received,195);assert.equal(loss.received,106);
  assert.equal(talk.received,60);assert.equal(seek.received,165);assert.equal(suspend.received,165);
  if(process.env.CHECK_LOW_LATENCY==='1'){
    for(const run of report.runs)assert.ok(run.arrivalToSignalMs<250,run.label+' startup');
    for(const run of [stall,loss,seek,suspend])assert.ok(run.finalLagMs.p95<300,run.label+' residual lag');
    for(const run of [seek,suspend]){
      assert.ok(run.stalePositionMs<250,run.label+' stale position');
      assert.ok(run.firstFreshPositionMs!==null&&run.firstFreshPositionMs<300,run.label+' time to fresh position');
    }
    assert.ok(talk.spansMs.at(-1).end-talk.spansMs[0].start>1100,'talk frames discarded');
  }
}finally{
  await browser?.close();for(const socket of sockets.clients)socket.terminate();sockets.close();server.close();
}
