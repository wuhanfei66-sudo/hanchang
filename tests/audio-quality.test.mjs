import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import vm from 'node:vm';
import {LinkedLimiter} from '../server/limiter.mjs';import {Tape} from '../server/tape.mjs';import {AudioRoom} from '../server/audio.mjs';import {decodeInput,captureInfo} from '../server/pcm.mjs';import {latencyEstimate,capturePosition,playoutTime,vocalPosition} from '../client/audio-timing.js';import {validate} from '../desktop/recording-download.cjs';
test('前瞻限幅保持立体声比例、峰值受控，比硬截断显著减少稳态失真',()=>{
 const input=new Float32Array(48000*2);for(let i=0;i<48000;i++){input[i*2]=2*Math.sin(2*Math.PI*100*i/48000);input[i*2+1]=input[i*2]/2;}const limiter=new LinkedLimiter(),out=limiter.process(input,.89);assert(Math.max(...out.map(Math.abs))<=.890001);let error=0,hardError=0,power=0;for(let i=4800;i<48000;i++){const expected=input[(i-limiter.lookahead)*2]*.445,value=out[i*2];assert(Math.abs(value-out[i*2+1]*2)<1e-6);error+=(value-expected)**2;hardError+=(Math.max(-.89,Math.min(.89,input[(i-limiter.lookahead)*2]))-expected)**2;power+=expected**2;}assert(error/power<.001);assert(error<hardError/100);
});
test('浮点麦克风与立体声伴奏原样保存，拒绝无效样本并可从日志恢复',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'han-float-')),pid=crypto.randomUUID(),tape=new Tape(dir,pid);const voice=new Float32Array(960).fill(1.125),stereo=new Float32Array(1920);for(let i=0;i<960;i++){stereo[i*2]=.12345;stereo[i*2+1]=-.54321;}const meta={kind:'vocal',format:'f32le',channels:1,seq:0,rate:48000};tape.write(meta,Buffer.from(voice.buffer));tape.writeBacking({...meta,kind:'backing',channels:2},Buffer.from(stereo.buffer));tape.markExpected(1,true);tape.markBackingExpected(1,true);assert.equal(tape.summary().format,'f32le');assert.equal(tape.summary().backing.channels,2);const folder=tape.dir;tape.close();assert.deepEqual(fs.readFileSync(captureInfo(folder).file),Buffer.from(voice.buffer));assert.deepEqual(fs.readFileSync(captureInfo(folder,'backing').file),Buffer.from(stereo.buffer));const restored=new Tape(dir,pid);assert(restored.summary().captureComplete);restored.close();voice[0]=NaN;assert.throws(()=>decodeInput(meta,Buffer.from(voice.buffer)),/无效样本/);fs.rmSync(dir,{recursive:true,force:true});
});
test('采集工作线程输出精确采样帧和浮点立体声，不提前压成16位',()=>{
 const packets=[];let Capture;const context=vm.createContext({AudioWorkletProcessor:class{constructor(){this.port={postMessage:p=>packets.push(p)};}},registerProcessor:(name,cls)=>{Capture=cls;},Float32Array,currentTime:0,currentFrame:0,sampleRate:48000});vm.runInContext(fs.readFileSync(new URL('../client/capture-worklet.js',import.meta.url),'utf8'),context);const capture=new Capture({processorOptions:{channels:2}});for(let i=0;i<16;i++){context.currentFrame=i*128;context.currentTime=i*128/48000;capture.process([[new Float32Array(128).fill(.1234567),new Float32Array(128).fill(-.7654321)]]);}assert.equal(packets.length,2);assert.equal(packets[0].frame,0);assert.equal(packets[1].frame,960);assert.equal(packets[0].channels,2);assert.equal(new Float32Array(packets[0].pcm)[1],Math.fround(-.7654321));
});
test('设备延迟采用输入、输出和图处理时延；采样坐标允许负的预备段',()=>{const estimate=latencyEstimate({baseLatency:.01,outputLatency:.25},{getSettings:()=>({latency:.14})});assert.equal(estimate.milliseconds,406);assert(Math.abs(capturePosition({position:0,start:10},9.9,400)+.5)<1e-9);const ctx={currentTime:10,baseLatency:.01,outputLatency:.2};assert(Math.abs(playoutTime(ctx,6)-9.784)<1e-9);});
test('桌面无损流式保存只接受本站录音地址，不接受跳转或凭据注入',()=>{const input={url:'https://47.100.163.186/sing/api/recordings/'+crypto.randomUUID()+'/mix.flac',token:'a'.repeat(32),filename:'演唱录音.flac'};assert.equal(validate(input),'演唱录音.flac');for(const url of [input.url+'?token=x',input.url+'#x',input.url.replace('47.100.163.186','example.com'),input.url.replace('mix.flac','secret.key')])assert.throws(()=>validate({...input,url}));});

test('500ms 的采集错位可在混音中对齐，调音提前只作用于人声',()=>{
 const at=Date.now()-2000,stage={id:'performance',song:'song',epoch:2,at,position:0,playing:true,desktop:true};
 const anchor={performance:stage.id,epoch:2,start:10,position:0};
 for(const manualMs of [0,500]){
  let stereo;
  const room=Object.assign(Object.create(AudioRoom.prototype),{
   party:'party',playback:stage,history:[stage],song:{duration:30},blocks:new Map(),backingBlocks:new Map(),
   seq:0,fx:{last:0,hp:0,low:0,env:0},reverb:new Float32Array(24000),reverbPos:0,
   limiter:{lookahead:0,reset(){},process(samples){return samples;}},
   encoder:{write(stream,bytes){stereo=new Float32Array(bytes.buffer,bytes.byteOffset,1920);}},
   store:{get:sql=>sql.includes('performances')?{id:stage.id,song:'song',user:'singer'}:{filename:'desktop-audio'},
    membership:()=>({muted:false}),setting:()=>({offset:manualMs,backing:1,vocal:1,highpass:0,reverb:0,threshold:0})},
   tape:()=>({write:()=>true,writeBacking:()=>true}),
  });
  const meta={format:'f32le',rate:48000,performance:stage.id,epoch:2,at:at+1500};
  const backing=new Float32Array(1920);backing[400]=.25;
  const voice=new Float32Array(960);voice[200]=.25;
  const pos=vocalPosition(stage,anchor,11.5,500-manualMs);
  room.receive('singer',{...meta,kind:'backing',channels:2,pos:1},Buffer.from(backing.buffer));
  room.receive('singer',{...meta,kind:'vocal',playing:true,channels:1,pos},Buffer.from(voice.buffer));
  room.mix(at+1000);
  assert.equal(stereo.findIndex((x,i)=>i%2===1&&x>.01),401);
  assert.equal(stereo.findIndex((x,i)=>i%2===0&&x-stereo[i+1]>.01),400);
 }
});
