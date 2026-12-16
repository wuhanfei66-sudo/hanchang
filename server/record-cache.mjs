import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {captureInfo} from './pcm.mjs';
import {songAudioDir} from './pitch.mjs';

const hash=createHash('sha256');
for(const file of ['record_master.py','record_alignment.py','record_timeline.py'])
 hash.update(fs.readFileSync(new URL(file,import.meta.url)));
const algorithm=hash.digest('hex');
export function masterInput(p){
 return {id:p.id,song:p.song,duration:p.duration,semitones:p.semitones??0,ended:p.ended,desktop:p.filename==='desktop-audio'};
}
function stamp(file){
 const s=fs.statSync(file,{bigint:true,throwIfNoEntry:false});
 return s ? s.size+'@'+s.mtimeNs : null;
}
// Read the same source set as record_master. A newly appeared guide, partner,
// manual setting or late packet must invalidate even an in-memory hit.
function sources(base,p){
  const input=masterInput(p),dir=path.join(base,'recordings',p.id);
  const song=songAudioDir(base,p.song,p.semitones);
  const files=[captureInfo(dir).file,path.join(dir,'timing.jsonl'),
   input.desktop?captureInfo(dir,'backing').file:path.join(song,'backing.s16'),
   path.join(dir,'capture-format.json'),path.join(dir,'alignment-settings.json')];
  const duet=path.join(dir,'partner'),spec=path.join(duet,'capture-format.json');
  if(fs.existsSync(spec))files.push(spec,captureInfo(duet).file,path.join(duet,'timing.jsonl'));
  if(!input.desktop)files.push(path.join(song,'guide.s16'));
  return files.map(stamp);
}
export function masterRevision(base,p){
 return createHash('sha256').update(JSON.stringify([algorithm,masterInput(p),sources(base,p)])).digest('hex');
}
export function cachedMaster(base,p){
 try{
  const input=masterInput(p),cache=path.join(base,'recordings',p.id,'download-v2');
  const ready=JSON.parse(fs.readFileSync(path.join(cache,'ready.json'),'utf8'));
  if(ready.algorithm!==algorithm||Object.keys(input).some(k=>input[k]!==ready.input[k]))return;
  const actual=sources(base,p).filter(Boolean);
  if(JSON.stringify(actual)!==JSON.stringify(ready.stamps))return;
  for(const [key,name] of Object.entries(ready.files)){
   if(key!==name||path.basename(name)!==name||!ready.outputs[name]||stamp(path.join(cache,name))!==ready.outputs[name])return;
  }
  return ready;
 }catch{return;}
}
