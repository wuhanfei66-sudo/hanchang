import test from 'node:test';
import assert from 'node:assert/strict';
import {ComputeSharing, pickComputeTask} from '../client/compute-share.js';

test('持续共享跳过已有电脑接领的任务，优先空闲任务', () => {
 const songs=[
  {id:'a',title:'甲',assigned:'device'},
  {id:'b',title:'乙',assigned:'server'},
  {id:'c',title:'丙',assigned:null},
 ];
 assert.equal(pickComputeTask(songs)?.id,'c');
 assert.equal(pickComputeTask(songs.filter(song=>song.id!=='c'))?.id,'b');
 assert.equal(pickComputeTask([{id:'d',assigned:'device'}]),null);
 assert.equal(pickComputeTask(null),null);
});

test('自动接取多首，完成后继续等待；手动停止会结束循环', async () => {
 const songs=[
  {id:'a',title:'甲',assigned:null},
  {id:'b',title:'乙',assigned:'server'},
 ];
 const claimed=[],runs=[];
 let controller;
 const tasks=async()=>songs.filter(song=>!runs.includes(song.title));
 controller=new ComputeSharing({
  tasks,
  claim:async song=>{claimed.push(song.title);return {token:'t-'+song.id};},
  run:async (token,song)=>{
   runs.push(song.title);
   if(runs.length===2)controller.stop();
  },
  stop:()=>{},
  idleMs:1,
  retryMs:1,
 });
 controller.start();
 await controller.done;
 assert.deepEqual(claimed,['甲','乙']);
 assert.deepEqual(runs,['甲','乙']);
 assert.equal(controller.running,false);
});

test('任务出错后会继续重试，而不是自行退出', async () => {
 let attempts=0,controller;
 const states=[];
 controller=new ComputeSharing({
  tasks:async()=>[{id:'a',title:'甲',assigned:null}],
  claim:async()=>{attempts++;throw Error('网络暂时不可用');},
  run:async()=>{},
  stop:()=>{},
  idleMs:1,
  retryMs:1,
  onState:state=>{
   states.push(state.phase);
   if(attempts>=2)controller.stop();
  },
 });
 controller.start();
 await controller.done;
 assert.equal(attempts,2);
 assert.ok(states.includes('retrying'));
 assert.equal(controller.running,false);
});

test('手动停止会中断正在运行的任务，且不会继续接取下一首', async () => {
 let controller,rejectRun,runStarted;
 const claimed=[];
 const started=new Promise(resolve=>{runStarted=resolve;});
 controller=new ComputeSharing({
  tasks:async()=>[
   {id:'a',title:'甲',assigned:null},
   {id:'b',title:'乙',assigned:null},
  ],
  claim:async song=>{claimed.push(song.title);return {token:'t-'+song.id};},
  run:()=>new Promise((resolve,reject)=>{
   rejectRun=reject;
   runStarted();
  }),
  stop:()=>rejectRun?.(new Error('已停止本机分离')),
  idleMs:1,
  retryMs:1,
 });
 controller.start();
 await started;
 controller.stop();
 await controller.done;
 assert.deepEqual(claimed,['甲']);
 assert.equal(controller.running,false);
});

test('没有任务时等待，手动停止后不再继续轮询', async () => {
 let controller,calls=0,stopped=false;
 controller=new ComputeSharing({
  tasks:async()=>{calls++;if(calls===2&&!stopped){stopped=true;queueMicrotask(()=>controller.stop());}return [];},
  claim:async()=>{throw Error('不应接取任务');},
  run:async()=>{},
  stop:()=>{},
  idleMs:5,
  retryMs:5,
 });
 controller.start();
 await controller.done;
 assert.equal(stopped,true);
 assert.equal(controller.running,false);
});
