import {Capacitor,registerPlugin} from '@capacitor/core';

const native = Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('MicInput') ? registerPlugin('MicInput') : null;
const preference = 'han.microphone-input';
const androidInput = Capacitor.getPlatform()==='android' && !!native;
export const mobileAudio = Capacitor.getPlatform()==='android' || /Android/i.test(globalThis.navigator?.userAgent||'');

export function microphoneConstraints(choice,voice=false){
 return {audio:{channelCount:1,sampleRate:48000,echoCancellation:voice,noiseSuppression:voice,autoGainControl:false,
  ...(choice?.startsWith('web:')?{deviceId:{exact:choice.slice(4)}}:{})},video:false};
}

export function browserInputs(devices){
 return devices.filter(device=>device.kind==='audioinput'&&device.deviceId&&device.deviceId!=='default'&&device.deviceId!=='communications')
  .map((device,index)=>({id:'web:'+device.deviceId,label:device.label||'麦克风 '+(index+1)}));
}

export class Microphone {
 constructor(engine){
  this.engine=engine;
  // Legacy empty values meant automatic. Remember an explicit choice of system input separately.
  const saved=localStorage.getItem(preference);
  this.phoneDefault=androidInput;
  this.checkDefault=androidInput&&!saved;
  // Android device IDs are session-local. Do not silently bind an old ID
  // to a different USB microphone after a reboot.
  this.selected=saved?.startsWith('native:external-')?'native:builtin':saved==='system'?'':saved||(androidInput?'native:builtin':'');
  if(this.selected.startsWith('native:')&&!native)this.selected='';
  this.enabled=false;
  this.tasks=Promise.resolve();
  this.routeChanged=()=>this.refreshRoute().catch(()=>{});
  navigator.mediaDevices?.addEventListener('devicechange',this.routeChanged);
  if(native)this.listeners=Promise.all([
   native.addListener('inputFrame',frame=>this.nativeFrame(frame)),
   native.addListener('inputEnded',({session})=>{if(this.session===session){this.session=null;this.nativeReady=false;this.engine.inputLost('麦克风路由已断开，请重新选择输入设备');}}),
   native.addListener('routeChanged',this.routeChanged),
  ]);
 }

 operation(task){const next=this.tasks.then(task);this.tasks=next.catch(()=>{});return next;}
 async devices(){
  const web=await navigator.mediaDevices?.enumerateDevices?.().catch(()=>[])||[];
  const os=await native?.listInputs().catch(()=>null);
  return {web,os};
 }
 async options(){
  const {web,os}=await this.devices();
  this.communication=!!os?.communication;
  const inputs=(os?.inputs||[]).map(item=>({id:'native:'+item.id,label:item.label+(androidInput&&item.id==='builtin'?'（推荐）':'')}));
  return [{id:'',label:androidInput?'系统默认（可能切到蓝牙通话）':'系统默认'},...inputs,...browserInputs(web)];
 }
 async refreshRoute(){
  const {web,os}=await this.devices();
  if(this.closed)return;
  this.communication=!!os?.communication;
  this.outputKey=(os?.outputs||web.filter(device=>device.kind==='audiooutput').map(device=>[device.deviceId,device.groupId,device.label].join(':'))).sort().join(',');
  this.engine.refreshDeviceDelay(true);
 }

 // An idle permission/device probe must never leave a live recording track.
 ensure(hold=false,voice=false){
  const owner=voice?this.engine.voice.current:null;
  return this.operation(async()=>{
   try{await this.open(this.selected,owner);}
   finally{if(!this.enabled&&(!hold||this.closed||this.engine.backgrounded))await this.releaseIdle();}
  });
 }
 async releaseIdle(){
  if(mobileAudio||this.closed)await this.disconnect();
  else await this.stopNative();
 }
 releaseVoice(){
  // Queue behind any outstanding permission prompt so a late grant cannot
  // leave input open or carry speech processing into a singing session.
  this.operation(()=>this.disconnect()).catch(()=>this.engine.notify('麦克风释放失败，请重新进入房间'));
 }
 select(choice){
  if(this.engine.voice?.isMic())this.engine.leaveVoice();
  return this.operation(async()=>{
  const engine=this.engine;
  if(engine.calibrating||engine.testingMic||engine.singer()&&engine.state.live?.playing)throw new Error('请先暂停伴奏或结束试麦，再切换麦克风');
  const previous=this.selected;
  if(choice!==previous&&!(await this.options()).some(device=>device.id===choice))throw new Error('所选麦克风已断开');
  try{
   // Give the OS a chance to release any communication route from the old stream.
   if(choice.startsWith('native:')||previous.startsWith('native:'))await this.disconnect();
   await this.open(choice);
   this.selected=choice;
   this.checkDefault=false;
   localStorage.setItem(preference,choice.startsWith('native:external-')?'native:builtin':choice||(androidInput?'system':''));
  }catch(error){if(!this.stream&&!this.session&&this.enabled&&!engine.backgrounded)await this.open(previous).catch(()=>engine.inputLost('切换失败，请重新开启麦克风'));throw error;}
  finally{if(!this.enabled)await this.releaseIdle();}
 });}

 async open(choice,owner=null){
  if(this.closed)throw new Error('已离开房间');
  const engine=this.engine;
  const voice=!!owner;
  const cancelled=()=>voice&&engine.voice.current!==owner;
  if(cancelled())return;
  if(engine.backgrounded)throw new Error('请回到前台再开启麦克风');
  await engine.init();
  if(cancelled())return;
  if(this.closed||engine.backgrounded)throw new Error('麦克风已停止');
  // Android 6 exposes the plugin, but cannot verify a built-in device.
  if(this.checkDefault&&choice==='native:builtin'){
   const devices=await native.listInputs();
   if(cancelled())return;
   this.checkDefault=false;
   if(!devices.inputs.some(input=>input.id==='builtin')){
    this.phoneDefault=false;
    this.selected=choice='';
   }
  }
  if(choice.startsWith('native:')){
   if(this.session)return;
   if(!native)throw new Error('当前版本不支持指定手机自带麦克风');
   await this.listeners;
   let best=Infinity;
   for(let i=0;i<3;i++){
    const start=performance.now(),{milliseconds}=await native.clock(),end=performance.now();
    if(end-start<best){best=end-start;this.nativeOffset=(start+end)/2-milliseconds;}
   }
   if(cancelled())return;
   if(this.closed||engine.backgrounded)throw new Error('麦克风已停止');
   const session=crypto.randomUUID();
   this.nativeReady=false;
   this.session=session;
   try{await native.startInput({device:choice.slice(7),session});}
   catch(error){this.session=null;throw error;}
   if(this.closed||engine.backgrounded||cancelled()){await this.stopNative();return;}
   if(this.session!==session)throw new Error('手机麦克风已断开');
   this.id=choice;this.hardware=false;this.nativeReady=true;
  }else{
   if(this.stream?.getAudioTracks().some(track=>track.readyState==='live')&&this.opened===choice&&this.voiceMode===voice)return;
   if(!navigator.mediaDevices?.getUserMedia)throw new Error('当前页面无法访问麦克风');
   const stream=await navigator.mediaDevices.getUserMedia(microphoneConstraints(choice,voice));
   const track=stream.getAudioTracks()[0];
   if(!track||this.closed||engine.backgrounded||cancelled()){stream.getTracks().forEach(t=>t.stop());throw new Error('未取得麦克风输入');}
   const {ctx}=engine;
   let input,capture,zero;
   try{
    input=ctx.createMediaStreamSource(stream);
    capture=new AudioWorkletNode(ctx,'han-capture',{numberOfOutputs:1,outputChannelCount:[1],processorOptions:{channels:1}});
    zero=ctx.createGain();zero.gain.value=0;
    input.connect(capture);capture.connect(zero);zero.connect(ctx.destination);
    if(!voice)input.connect(engine.earGain);
   }catch(error){input?.disconnect();capture?.disconnect();zero?.disconnect();stream.getTracks().forEach(t=>t.stop());throw error;}
   await this.disconnect();
   this.stream=stream;this.input=input;this.capture=capture;this.zero=zero;
   this.voiceMode=voice;this.opened=choice;this.hardware=false;this.id='web:'+(track.getSettings().deviceId||choice.slice(4)||'default');
   track.enabled=this.enabled;
   capture.port.onmessage=event=>{if(this.capture===capture&&this.enabled)engine.captureBlock(event.data);};
   track.onended=()=>{if(this.stream===stream&&this.enabled)engine.inputLost('麦克风已断开，请重新选择输入设备');};
  }
  await this.refreshRoute();
 }

 setEnabled(enabled){
  const changed=this.enabled!==enabled;
  this.enabled=enabled;
  for(const track of this.stream?.getAudioTracks()||[])track.enabled=enabled;
  if(!enabled){
   // Muting a WebRTC track alone keeps the Bluetooth SCO route on some phones.
   if(mobileAudio||this.session)this.operation(async()=>{
    if(!this.enabled)await this.releaseIdle();
   }).catch(()=>this.engine.notify('麦克风释放失败，请重新进入房间'));
   return;
  }
  if(changed&&!this.session&&!this.stream)this.operation(async()=>{
   if(this.enabled&&!this.closed&&!this.engine.backgrounded)await this.open(this.selected,this.engine.talking?this.engine.voice.current:null);
  }).catch(error=>{if(this.enabled&&!this.closed)this.engine.inputLost(error.message);});
 }
 async stopNative(){
  if(!this.session)return;
  const session=this.session;
  this.session=null;this.nativeReady=false;this.earNext=0;
  await native.stopInput({session});
 }
 async disconnect(){
  for(const track of this.stream?.getTracks()||[]){track.onended=null;track.stop();}
  this.stream=null;
  if(this.capture){
   this.capture.port.onmessage=null;
   this.capture.port.postMessage('stop');
  }
  this.capture?.disconnect();this.input?.disconnect();this.zero?.disconnect();
  this.capture=this.input=this.zero=null;
  await this.stopNative();
 }
 nativeFrame({session,frame,milliseconds,hardware,format,pcm}){
  if(this.closed||this.engine.backgrounded||!this.enabled||!this.nativeReady||this.session!==session)return;
  const engine=this.engine,{ctx}=engine,age=performance.now()-milliseconds-this.nativeOffset;
  if(ctx.state!=='running'||!Number.isFinite(age)||age>1500||age< -30)return;
  const bytes=Uint8Array.from(atob(pcm),value=>value.charCodeAt(0));
  if(bytes.length!==(format==='f32le'?3840:1920))return;
  const samples=format==='f32le'?new Float32Array(bytes.buffer):Float32Array.from(new Int16Array(bytes.buffer),value=>value/32768);
  const audioTime=ctx.currentTime-Math.max(0,age)/1000;
  this.hardware=hardware;
  engine.captureBlock({pcm:samples.buffer,audioTime,frame,rate:48000,hardware});
  if(engine.monitor.ear&&!engine.testingMic&&!engine.calibrating&&!engine.talking){
   const source=ctx.createBufferSource();
   source.buffer=ctx.createBuffer(1,960,48000);source.buffer.copyToChannel(samples,0);
   source.connect(engine.earGain);
   const start=this.earNext>=ctx.currentTime&&this.earNext-ctx.currentTime<.12?this.earNext:ctx.currentTime+.025;
   source.start(start);this.earNext=start+.02;
  }
 }
 close(){
  this.closed=true;this.enabled=false;
  navigator.mediaDevices?.removeEventListener('devicechange',this.routeChanged);
  this.operation(()=>this.disconnect()).catch(()=>{});
  this.listeners?.then(listeners=>Promise.all(listeners.map(listener=>listener.remove()))).catch(()=>{});
 }
}
