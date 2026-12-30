// node tests/live-room-loopback.mjs [--baseline]  (Node 24, PYTHON + libopus)
// Windows: set HAN_TEST_OPUS_DLL if the library isn't already named opus.dll on PATH.
// All fixtures are synthetic. There is intentionally no remote URL option.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {OpusDecoder} from 'opus-decoder';
import {createServer} from '../server/index.mjs';
import {id} from '../server/store.mjs';
import {pack,unpack} from '../server/audio.mjs';
import {vocalPosition} from '../client/audio-timing.js';

const baseline=process.argv.includes('--baseline');
const rate=48000, stepMs=20, samples=960, deviceMs=Number(process.env.HAN_LOOP_DELAY||120), uplinkMs=20;
const markers=[500,1220,2020], duration=5;
const until=async at=>{while(Date.now()<at)await sleep(at-Date.now());};
const tone=(sample,hz)=>{
 const ms=sample/48, distance=Math.min(...markers.map(t=>Math.abs(ms-t)));
 if(distance>50)return 0;
 return .22*Math.cos(Math.PI*distance/100)**2*Math.sin(2*Math.PI*hz*sample/rate);
};

// L-R isolates the backing and L+R isolates the voice. Compare their energy
// centres after the actual limiter, Opus worker, socket and client decoder.
function analyse(frames){
 return markers.map(marker=>{
  let backing=0, voice=0, bTime=0, vTime=0;
  for(const {pos,left,right} of frames){
   if(Math.abs(pos*1000-marker)>130)continue;
   for(let j=0;j<samples;j++){
    const at=pos*1000+j/48;
    if(Math.abs(at-marker)>100)continue;
    const b=((left[j]-right[j])*.5)**2, v=((left[j]+right[j])*.5)**2;
    backing+=b;voice+=v;bTime+=b*at;vTime+=v*at;
   }
  }
  assert(backing>3&&voice>3,'Missing backing or vocal marker at '+marker+' ms');
  const delta=vTime/voice-bTime/backing;
  assert(Math.abs(delta)<3,'Marker mismatch '+delta+' ms');
  assert(Math.abs(bTime/backing-marker)<20,'Unexpected programme timeline');
  return Number(delta.toFixed(3));
 });
}

const tmp=fs.realpathSync(os.tmpdir()), dataDir=fs.mkdtempSync(path.join(tmp,'han-live-'));
const oldPath=process.env.PATH;
const sockets=[],errors=[],frames=[],raw=[];
let app,decoder,listener;
try{
 if(process.platform==='win32'&&process.env.HAN_TEST_OPUS_DLL){
  fs.copyFileSync(process.env.HAN_TEST_OPUS_DLL,path.join(dataDir,'opus.dll'));
  process.env.PATH=dataDir+path.delimiter+oldPath;
 }
 app=createServer({dataDir});
 app.server.listen(0,'127.0.0.1');
 await once(app.server,'listening');
 const host='127.0.0.1:'+app.server.address().port;
 const singer=app.store.identity('测试演唱'), audience=app.store.identity('测试收听');
 const party=app.store.createParty(singer.id,'本地合成音频');
 app.store.join(party.code,audience.id);
 const song=id(), folder=path.join(dataDir,'songs',song);
 fs.mkdirSync(folder);
 const backing=Buffer.alloc(rate*duration*4);
 for(let j=0;j<rate*duration;j++){
  const amplitude=Math.round(32767*tone(j,440));
  backing.writeInt16LE(amplitude,4*j);backing.writeInt16LE(-amplitude,4*j+2);
 }
 fs.writeFileSync(path.join(folder,'backing.s16'),backing);
 app.store.run("INSERT INTO songs(id,party,owner,title,status,duration,created) VALUES(?,?,?,?,'ready',?,?)",
  song,party.id,singer.id,'自动对齐测试',duration,Date.now());
 app.store.set('tuning:'+party.id,{backing:1,vocal:1,offset:0,reverb:0,highpass:0,threshold:0});
 const action=async (name,params={})=>{
  const response=await fetch('http://'+host+'/api/parties/'+party.id+'/action',{
   method:'POST',headers:{Authorization:'Bearer '+singer.token,'Content-Type':'application/json'},
   body:JSON.stringify({calibration:{milliseconds:deviceMs,confidence:.92,spreadMs:1},action:name,...params}),signal:AbortSignal.timeout(5000)
  });
  const result=await response.json();
  assert(response.ok,result.error);
  return result.state.live;
 };
 decoder=new OpusDecoder({channels:2,sampleRate:rate});await decoder.ready;
 function open(who){
  const socket=new WebSocket('ws://'+host+'/ws?party='+party.id,['han-sing',who.token],{handshakeTimeout:3000});
  sockets.push(socket);
  socket.on('error',error=>errors.push(error.message));
  socket.on('message',(data,binary)=>{
   try{
    if(!binary){
     const message=JSON.parse(data);
     if(['error','notice','audioGap'].includes(message.type))errors.push(message.message||message.type);
     return;
    }
    const at=Date.now(), {meta,payload}=unpack(data);
    assert.equal(who,audience,'Singer received a delayed self-monitor');
    assert.equal(meta.kind,'programme');
    const decoded=decoder.decodeFrame(new Uint8Array(payload));
    assert.equal(decoded.samplesDecoded,samples);assert.equal(decoded.errors.length,0);
    const [left,right]=decoded.channelData;
    frames.push({at,pos:meta.pos,seq:meta.seq,encodedAt:meta.at,left:left.slice(),right:right.slice()});
   }catch(error){errors.push(error.message);}
  });
  return socket;
 }
 if(process.argv.includes('--browser')){
  const viewer=app.store.identity('独立浏览器收听');
  app.store.join(party.code,viewer.id);
  const {openBrowser}=await import('./live-browser-probe.mjs');
  listener=await openBrowser(app.app,host,party.id,viewer);
 }
 const input=open(singer);
 open(audience);
 await Promise.all(sockets.map(socket=>once(socket,'open')));
 await action('queue',{song});
 const live=await action('play');
 const anchor={start:1,position:0,epoch:live.epoch,performance:live.id};
 // Keep the complete last marker in the capture even on long audio paths.
 for(let capture=-400,seq=0;capture<2320+deviceMs;capture+=stepMs,seq++){
  const pos=vocalPosition(live,anchor,anchor.start+capture/1000,deviceMs);
  const pcm=new Float32Array(samples);
  for(let j=0;j<samples;j++)pcm[j]=tone(Math.round(pos*rate)+j,880);
  const payload=Buffer.from(pcm.buffer);raw.push(payload);
  await until(live.at+capture+stepMs+uplinkMs);
  input.send(pack({kind:'vocal',performance:live.id,epoch:live.epoch,seq,pos,playing:true,
   at:live.at+capture,rate,format:'f32le',channels:1,deviceDelayMs:deviceMs},payload));
 }
 const beforePause=frames.length;
 const paused=await action('pause');
 const stopAt=Date.now()+5000;
 while(!errors.length&&Date.now()<stopAt&&(!frames.length||frames.at(-1).pos+.045<paused.position))await sleep(20);
 assert.deepEqual(errors,[]);
 assert(frames.length>100,'No complete programme. Check PYTHON and libopus.');
 assert(frames.length>beforePause,'Pre-pause frames did not drain');
 await sleep(100);
 const afterDrain=frames.length;
 await sleep(300);
 assert.deepEqual(errors,[]);
 assert.equal(frames.length,afterDrain,'Programme continued while paused');
 const tail=frames.at(-1).pos+.020-paused.position;
 assert(Math.abs(tail)<.05,'Incorrect pre-pause tail '+tail+' s');
 for(let i=1;i<frames.length;i++){
  assert.equal(frames[i].seq,frames[i-1].seq+1);
  const jump=frames[i].pos-frames[i-1].pos;
  assert(jump>.014&&jump<.021,'Programme skipped or repeated samples');
 }
 const original=fs.readFileSync(path.join(dataDir,'recordings',live.id,'vocal-original.f32'));
 assert(original.equals(Buffer.concat(raw)),'Recording changed or lost input samples');
 const delays=frames.map(frame=>frame.at-live.at-1000*frame.pos).sort((a,b)=>a-b);
 const percentile=q=>Math.round(delays[Math.floor((delays.length-1)*q)]);
 const firstMs=frames[0].at-live.at;
 const report={mode:baseline?'baseline':'candidate',deviceMs,uplinkMs,packetMs:stepMs,
  firstProgrammeReceivedMs:firstMs,programmeToReceiverP50Ms:percentile(.5),
  programmeToReceiverP95Ms:percentile(.95),maxEncoderAndSocketMs:Math.max(...frames.map(f=>f.at-f.encodedAt)),
  decodedFrames:frames.length,drainedFrames:frames.length-beforePause,
  endMinusPauseMs:Math.round(tail*1000),
  vocalMinusBackingMs:analyse(frames),rawFramesUnmodified:raw.length,
  scope:'Loopback WebSocket + Opus, excluding listener playout and hardware'};
 if(listener)report.browserProbe=await listener.report(live.at,markers,baseline);
 console.log(JSON.stringify(report,null,2));
 if(baseline)assert(firstMs>=3000,'Expected the original 0.1.18 mixer');
 else assert(firstMs<800&&percentile(.95)<800,'Too much wait on a local link');
}finally{
 await listener?.close();
 for(const socket of sockets)socket.terminate();
 if(app)await app.close();
 decoder?.free();
 process.env.PATH=oldPath;
 if(path.dirname(dataDir)===tmp&&path.basename(dataDir).startsWith('han-live-')){
  fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:8,retryDelay:100});
 }
}
