import test from 'node:test';
import assert from 'node:assert/strict';
import {AudioEngine} from '../client/audio.js';
import {routeKey,readMeasurement} from '../client/device-check.js';
import {unpack} from '../server/audio.mjs';

test('旧估值不能当实测，换麦克风或输出后重新校准',()=>{
 const base={id:'one',outputKey:'wired'};
 assert.notEqual(routeKey(base),routeKey({...base,id:'two'}));
 assert.notEqual(routeKey(base),routeKey({...base,outputKey:'speaker'}));
 const result={milliseconds:500,confidence:.87,spreadMs:3};
 for(const x of [500,null,{...result,confidence:0},{...result,spreadMs:80},{...result,milliseconds:-1}]){
  assert.equal(readMeasurement(JSON.stringify(x)),null);
 }
 assert.deepEqual(readMeasurement(JSON.stringify(result)),result);
});
test('真实采集函数只扣一次实测声路，保留抢拍和拖拍，不跟随系统估值、音高和发包时间',()=>{
 const old=globalThis.sessionStorage;
 globalThis.sessionStorage={setItem(){}};
 try{
  const live={id:'song',playing:true,epoch:1},anchor={performance:live.id,start:3,position:0,epoch:1};
  const e={ctx:{currentTime:9},serverNow:()=>98765432,micOn:true,singer:()=>true,state:{live},anchor,deviceDelayKey:'loop',batch:[],seq:0};
  const send=(when,freq)=>AudioEngine.prototype.captureBlock.call(e,{pcm:Float32Array.from({length:960},(_,i)=>Math.sin(2*Math.PI*i*freq/48000)).buffer,audioTime:when,rate:48000});
  send(3.5,120);assert.equal(e.batch.length,0);
  for(const ms of [0,49,240,500,800]){
   e.stageTiming=null;e.measurement={milliseconds:ms};
   for(const error of [-.15,0,.09,.5]){
    e.deviceDelayMs=error<0?500:0;
    send(anchor.start+ms/1000+2+error,error<0?660:290);
    const {meta}=unpack(Buffer.from(e.batch.at(-1)));
    assert(Math.abs(meta.pos-2-error)<1e-8);
    assert.equal(meta.deviceDelayMs,ms);
    e.measurement.milliseconds=999;
   }
  }
 }finally{globalThis.sessionStorage=old;}
});
