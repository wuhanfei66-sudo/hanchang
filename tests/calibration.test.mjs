import test from 'node:test';
import assert from 'node:assert/strict';
import {calibrationTone,estimateDeviceDelay} from '../client/calibration.js';

function simulate(delays){const tone=calibrationTone(),scheduled=[.2,1.3,2.4],samples=new Int16Array(48000*4);for(let j=0;j<3;j++){const start=Math.round((scheduled[j]+delays[j])*48000);for(let i=0;i<tone.length;i++)samples[start+i]=Math.round(tone[i]*14000);}const frames=[];for(let n=0;n<samples.length;n+=960)frames.push({pcm:samples.slice(n,n+960),audioTime:n/48000});return {tone,scheduled,frames};}
test('设备校准识别输出和输入合计延迟，不把网络往返时间当补偿',()=>{for(const milliseconds of [24,128,240,312,500,880]){const fixture=simulate(Array(3).fill(milliseconds/1000));const result=estimateDeviceDelay(fixture.frames,fixture.tone,fixture.scheduled);assert(Math.abs(result.milliseconds-milliseconds)<=1);assert(result.confidence>.95);}});
test('没有回声或三次延迟不稳定时拒绝自动应用补偿',()=>{const silent=simulate([.05,.05,.05]);silent.frames.forEach(f=>f.pcm.fill(0));assert.throws(()=>estimateDeviceDelay(silent.frames,silent.tone,silent.scheduled),/未测到/);const unstable=simulate([.03,.15,.28]);assert.throws(()=>estimateDeviceDelay(unstable.frames,unstable.tone,unstable.scheduled),/差异/);});
