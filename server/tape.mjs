import fs from 'node:fs';import path from 'node:path';import {check} from './store.mjs';import {packetFormat,decodeInput} from './pcm.mjs';
export class Tape{
 constructor(dir,performance,partner=false){
  check(/^[a-f0-9-]{36}$/i.test(performance),'演唱编号无效');this.dir=path.join(dir,'recordings',performance,partner?'partner':'');fs.mkdirSync(this.dir,{recursive:true,mode:0o700});this.seen=new Set();this.backingSeen=new Set();this.max=-1;this.announced=0;this.finalExpected=null;this.backingExpected=0;this.formats={};this.fds={};
  try{this.formats=JSON.parse(fs.readFileSync(path.join(this.dir,'capture-format.json'),'utf8'));}catch{}
  for(const kind of ['vocal','backing'])if(!this.formats[kind]&&fs.existsSync(path.join(this.dir,kind==='vocal'?'vocal-original.pcm':'backing-original.pcm')))this.formats[kind]={format:'s16le',channels:1};
  const journal=path.join(this.dir,'timing.jsonl');if(fs.existsSync(journal))for(const line of fs.readFileSync(journal,'utf8').split('\n')){try{const m=JSON.parse(line);if(m.kind==='vocal'){this.seen.add(m.seq);this.max=Math.max(this.max,m.seq);}if(m.kind==='backing'){this.backingSeen.add(m.seq);this.backingExpected=Math.max(this.backingExpected,m.seq+1);}if(m.kind==='event'&&m.action==='captured'&&Number.isInteger(m.expected)){this.announced=Math.max(this.announced,m.expected);if(m.final)this.finalExpected=Math.max(this.finalExpected??0,m.expected);}if(m.kind==='event'&&m.action==='backing-captured'){this.backingExpected=Math.max(this.backingExpected,m.expected);if(m.final)this.backingFinal=m.expected;}}catch{}}
  this.log=fs.openSync(journal,'a');this.lastSync=Date.now();this.durable={vocal:0,backing:0};
 }
 writePacket(kind,m,data){
  check(Number.isInteger(m.seq)&&m.seq>=0&&m.seq<90000,'录音序号超出范围');decodeInput(m,data);const seen=kind==='vocal'?this.seen:this.backingSeen;if(seen.has(m.seq))return false;
  const {format,channels,bytes}=packetFormat(m),prior=this.formats[kind];check(!prior||prior.format===format&&prior.channels===channels,'本次演唱的采集格式发生变化，请结束后重新上麦');
  if(!prior){this.formats[kind]={format,channels};const temp=path.join(this.dir,'capture-format.json.next');fs.writeFileSync(temp,JSON.stringify(this.formats),{mode:0o600});fs.renameSync(temp,path.join(this.dir,'capture-format.json'));}
  if(this.fds[kind]===undefined){const file=path.join(this.dir,(kind==='vocal'?'vocal-original':'backing-original')+(format==='f32le'?'.f32':'.pcm'));if(!fs.existsSync(file))fs.writeFileSync(file,'',{mode:0o600});this.fds[kind]=fs.openSync(file,'r+');}
  fs.writeSync(this.fds[kind],data,0,data.length,m.seq*960*channels*bytes);fs.writeSync(this.log,JSON.stringify(m)+'\n');seen.add(m.seq);if(kind==='vocal')this.max=Math.max(this.max,m.seq);else this.backingExpected=Math.max(this.backingExpected,m.seq+1);
  if(Date.now()-this.lastSync>1000){this.flush();this.lastSync=Date.now();}return true;
 }
 write(m,data){return this.writePacket('vocal',m,data);}
 writeBacking(m,data){return this.writePacket('backing',m,data);}
 event(m){fs.writeSync(this.log,JSON.stringify({kind:'event',...m})+'\n');fs.fsyncSync(this.log);}
 markExpected(expected,final=false){check(Number.isInteger(expected)&&expected>=0&&expected<=90000,'录音总段数无效');const changed=expected>this.announced||final&&expected>(this.finalExpected??-1);this.announced=Math.max(this.announced,expected);if(final)this.finalExpected=Math.max(this.finalExpected??0,expected);if(changed)this.event({action:'captured',at:Date.now(),expected,final});}
 markBackingExpected(expected,final=false){check(Number.isInteger(expected)&&expected>=0&&expected<=90000,'伴奏总段数无效');this.backingExpected=Math.max(this.backingExpected,expected);if(final)this.backingFinal=expected;this.event({action:'backing-captured',expected,final,at:Date.now()});}
 summary(){const expected=Math.max(this.max+1,this.announced);return {backing:{packets:this.backingSeen.size,expected:this.backingExpected,missing:this.backingExpected-this.backingSeen.size,captureComplete:this.backingFinal===this.backingExpected&&this.backingSeen.size===this.backingExpected,format:this.formats.backing?.format||'s16le',channels:this.formats.backing?.channels||1},packets:this.seen.size,expected,missing:expected-this.seen.size,captureComplete:this.finalExpected!==null&&this.finalExpected===expected&&expected===this.seen.size,finalExpected:this.finalExpected,sampleRate:48000,channels:1,format:this.formats.vocal?.format||'s16le',packetSamples:960};}
 flush(){
  for(const fd of Object.values(this.fds))fs.fsyncSync(fd);
  fs.fsyncSync(this.log);
  // Only acknowledge an unbroken prefix after both audio and journal reached disk.
  let {vocal,backing}=this.durable;
  while(this.seen.has(vocal))vocal++;
  while(this.backingSeen.has(backing))backing++;
  if(vocal!==this.durable.vocal||backing!==this.durable.backing){
   this.durable={vocal,backing};
   this.onDurable?.(this.durable);
  }
  return this.summary();
 }
 close(){this.flush();for(const fd of Object.values(this.fds))fs.closeSync(fd);fs.closeSync(this.log);}
}
