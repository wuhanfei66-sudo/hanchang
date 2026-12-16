import fs from 'node:fs';import path from 'node:path';import {check} from './store.mjs';
export function packetFormat(meta){const format=meta.format||'s16le',channels=meta.kind==='backing'?meta.channels||1:1;check(['s16le','f32le'].includes(format)&&[1,2].includes(channels),'音频格式无效');return {format,channels,bytes:format==='f32le'?4:2};}
export function decodeInput(meta,data){const f=packetFormat(meta);check(meta.rate===48000&&data.length===960*f.channels*f.bytes,'音频需为48kHz、20ms');const values=new Float32Array(960*f.channels);for(let i=0;i<values.length;i++){const x=f.format==='f32le'?data.readFloatLE(i*4):data.readInt16LE(i*2)/32768;check(Number.isFinite(x)&&Math.abs(x)<=16,'音频包含无效样本');values[i]=x;}return {values,...f};}
export function captureInfo(folder,kind='vocal'){
 let all={};try{all=JSON.parse(fs.readFileSync(path.join(folder,'capture-format.json'),'utf8'));}catch{}
 const format=all[kind]?.format||'s16le',channels=all[kind]?.channels||1;
 return {format,channels,bytes:format==='f32le'?4:2,file:path.join(folder,(kind==='backing'?'backing-original':'vocal-original')+(format==='f32le'?'.f32':'.pcm'))};
}
