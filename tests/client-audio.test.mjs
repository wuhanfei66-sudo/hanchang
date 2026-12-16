import test from 'node:test';
import assert from 'node:assert/strict';
import {AudioEngine} from '../client/audio.js';
import {effectiveDelay,vocalPosition} from '../client/audio-timing.js';
import {browserInputs,microphoneConstraints} from '../client/microphone.js';

test('观众时间轴跟已播放的音频帧，暂停后不会继续滚动歌词',()=>{
 const engine={singer:()=>false,ctx:{currentTime:1.01},heardTimeline:[{performance:'a',position:10,contextTime:1,duration:.02},{performance:'a',position:10.02,contextTime:1.02,duration:.02}]};
 assert(Math.abs(AudioEngine.prototype.heardPosition.call(engine).position-10.01)<1e-8);
 engine.ctx.currentTime=10;
 assert.equal(AudioEngine.prototype.heardPosition.call(engine).position,10.04);
 engine.ctx.currentTime=.9;
 assert.equal(AudioEngine.prototype.heardPosition.call(engine),null);
});

test('快速连续状态更新串行处理，缓冲下载期间只保留最新状态',async()=>{
 const seen=[];const engine={closed:false,notify:message=>assert.fail(message),async syncState(state){seen.push(state);await new Promise(resolve=>setTimeout(resolve,20));},sync:AudioEngine.prototype.sync};
 const task=engine.sync('开始');engine.sync('中间已过时');engine.sync('最新暂停');await task;
 assert.deepEqual(seen,['开始','最新暂停']);
});

test('自己关麦后切换为主持人，不会擅自重新开启麦克风',async()=>{
 let requested=false;const engine={state:null,lastRole:'audience',userMuted:true,micOn:false,user:{id:'self'},singer:()=>false,role:()=> 'host',updateTracks(){},stopBacking(){},lease(){},onChange(){},async ensureMic(){requested=true;}};
 await AudioEngine.prototype.syncState.call(engine,{members:[{id:'self',role:'host'}],party:{status:'active'},live:null});
 assert.equal(engine.micOn,false);assert.equal(requested,false);
});

test('选择独立输入会精确指定设备，默认输入和输出路由均保持系统管理',()=>{
 const devices=browserInputs([{kind:'audioinput',deviceId:'default'},{kind:'audioinput',deviceId:'phone',label:'内置麦克风'},{kind:'audiooutput',deviceId:'phones'}]);
 assert.deepEqual(devices,[{id:'web:phone',label:'内置麦克风'}]);
 assert.deepEqual(microphoneConstraints(devices[0].id).audio.deviceId,{exact:'phone'});
 assert.equal(microphoneConstraints('').audio.deviceId,undefined);
});

test('实际播放时钟能修正报告值过小的500ms声路延迟，跳转时不发旧锚点的音频',()=>{
 const ctx={currentTime:10.5,getOutputTimestamp:()=>({contextTime:10,performanceTime:5000})};
 const delay=effectiveDelay(ctx,{baseMs:10,outputMs:30,inputMs:0},{now:5001});
 assert.equal(delay,505);
 const live={id:'song',epoch:2,playing:true},anchor={start:5,position:0,performance:'song',epoch:2};
 assert(Math.abs(vocalPosition(live,anchor,7+delay/1000,delay)-2)<1e-8);
 assert.equal(vocalPosition({...live,epoch:3},anchor,7,delay),null);
 assert.equal(vocalPosition({...live,playing:false},anchor,7,delay),null);
});
