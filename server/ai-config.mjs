import fs from 'node:fs';
import path from 'node:path';
export function aiSettings(store,party){
 let global={};try{global=JSON.parse(fs.readFileSync(path.join(store.dir,'lyrics-ai.json'),'utf8'));const files=Array.isArray(global.keyFiles)?global.keyFiles:[global.keyFile];global.keys=files.filter(name=>typeof name==='string'&&path.basename(name)===name).flatMap(name=>{try{return [fs.readFileSync(path.join(store.dir,name),'utf8').trim()];}catch{return [];}}).filter(Boolean);global.key=global.keys[0]||global.key;}catch{}
 const local=store.setting('ai:'+party,{});
 if(global.provider&&!local.provider)return {...global,maxCalls:local.maxCalls||30,referenceOffset:local.referenceOffset||0,disabled:local.disabled||false};
 if(local.provider&&local.provider!==global.provider)return local;
 return {...global,...local,key:local.key||global.key,keys:local.key?[local.key]:global.keys};
}
