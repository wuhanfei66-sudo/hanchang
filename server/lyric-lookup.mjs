import {setTimeout as delay} from 'node:timers/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {parseLrc,creditLine} from '../shared/lrc.mjs';
import {VERSION} from '../shared/version.mjs';
import {ensureLyricTiming,finishImportedLyrics,importedLyricDetail} from './lyric-timing.mjs';

const USER_AGENT='HanChang v'+VERSION+' (https://github.com/wuhanfei66-sudo/hanchang)';
const MAX_RESPONSE_BYTES=2*1024*1024;
const normalize=value=>typeof value==='string'?value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu,''):'';

// The upload form can default the title to the filename stem, e.g. “歌手 - 曲名 (伴奏)”.
// Embedded labels only resolve the order of words already in the upload title.
// Never transmit tag values, paths or comments as additional search terms.
export function titleBeforeArtist(title,artist,tags={}){
 if(typeof title!=='string'||(artist||'').trim())return false;
 const pair=title.normalize('NFKC').trim().split(/\s+[-–—]\s+/u);
 if(pair.length<2)return false;
 const first=normalize(pair.slice(0,-1).join(' - ')),last=normalize(pair.at(-1));
 if(!first||!last||first===last)return false;
 const t=normalize(tags.title),a=normalize(tags.artist);
 return (t===first||a===last)&&t!==last&&a!==first;
}

export function searchTerms({title,artist='',titleFirst=false}){
 if(typeof title!=='string'||typeof artist!=='string')return null;
 let track=title.trim().normalize('NFKC');
 artist=artist.trim();
 track=track.replace(/(?:[(【\[]\s*(?:纯?伴奏(?:版)?|instrumental|karaoke|off vocal)\s*[)】\]]|[\s_-]+(?:纯?伴奏(?:版)?|instrumental|karaoke|off vocal))$/i,'').trim();
 const pair=track.split(/\s+[-–—]\s+|(?<=\p{Script=Han})[-–—](?=\p{L})|(?<=\p{L})[-–—](?=\p{Script=Han})/u);
 if(titleFirst&&!artist&&/\s+[-–—]\s+/u.test(track)){
  const parts=track.split(/\s+[-–—]\s+/u);
  artist=parts.pop().trim();
  track=parts.join(' - ').trim();
 }else if(pair.length===2&&(!artist||normalize(pair[0])===normalize(artist))){
  artist=artist||pair[0].trim();track=pair[1];
 }else if(pair.length===2&&artist&&normalize(pair[1])===normalize(artist)){
  track=pair[0];
 }
 track=track.replace(/^《(.+)》$/,'$1').trim();
 if(!normalize(track)||[track,artist].some(value=>value.length>80||/[\x00-\x1f\\]|:\/\/|^[A-Za-z]:|^\//.test(value)))return null;
 return {track,artist};
}

function timedLyrics(raw,duration,source='LRCLIB'){
 if(typeof raw!=='string'||raw.length>128*1024||raw.split(/[\r\n]/).some(line=>line.length>4096))return null;
 let rows;
 try{rows=parseLrc(raw);}catch{return null;}
 if(!rows||rows.some(row=>row.time>duration+2)||!rows.some(row=>row.time!==null&&row.time<duration))return null;
 const lyrics=rows.map(row=>row.text).join('\n');
 if(lyrics.length>16384||rows.some(row=>row.text.length>300))return null;
 const timed=finishImportedLyrics(rows,duration);
 return {lyrics,timed,detail:source+' · '+importedLyricDetail(timed)};
}

function plainLyrics(raw,duration,source='LRCLIB'){
 if(typeof raw!=='string'||raw.length>16384||/^\s*\[\d{1,4}:\d{1,2}/m.test(raw))return null;
 const lines=raw.split(/\r\n?|\n/).map(line=>line.trim()).filter(line=>line&&!creditLine(line));
 if(!lines.length||lines.length>1000||lines.some(line=>line.length>300))return null;
 const timed=ensureLyricTiming(lines.map(text=>({text,time:null,lineOnly:true})),duration);
 return {lyrics:lines.join('\n'),timed,detail:source+' · 纯文本歌词，时间为估算'};
}

const probe=promisify(execFile);
// Read only local tags. An absent ffprobe executable or unreadable tags must not block playback.
export async function readEmbeddedTags(file,signal,labels={}){
 if(!file)return [];
 try{
  const {stdout}=await probe('ffprobe',[
   '-v','error','-protocol_whitelist','file','-format_whitelist','mp3,flac,ogg,mov,matroska,webm,wav,aac,aiff,ape,asf,wv',
   '-threads','1','-probesize','262144','-analyzeduration','100000','-select_streams','a:0',
   '-show_entries','format_tags:stream_tags','-of','json',file
  ],{signal,timeout:2500,maxBuffer:256*1024,windowsHide:true});
  const data=JSON.parse(stdout);
  const tags={...data.format?.tags,...data.streams?.[0]?.tags};
  for(const [name,value] of Object.entries(tags)){
   if(/^(artist|title)$/i.test(name)&&typeof value==='string')labels[name.toLowerCase()]=value;
  }
  return Object.entries(tags).filter(([name])=>/^(?:(?:un)?synced)?lyrics(?:-[a-z]{3})?$/i.test(name)).map(([,raw])=>raw);
 }catch{return [];}
}

export function embeddedLyrics(values,duration){
 for(const parse of [timedLyrics,plainLyrics]){
  for(const raw of values){
   const found=parse(raw,duration,'文件内嵌');
   if(found)return found;
  }
 }
 return null;
}

function match(records,{track,artist},duration){
 const titleKey=normalize(track),artistKey=normalize(artist);
 const candidates=records.filter(row=>row&&!row.instrumental&&normalize(row.trackName)===titleKey&&
  (!artistKey||normalize(row.artistName)===artistKey)&&
  Number.isFinite(row.duration)&&Math.abs(row.duration-duration)<=2);
 if(!artistKey&&new Set(candidates.map(row=>normalize(row.artistName))).size>1)return null;
 candidates.sort((a,b)=>Math.abs(a.duration-duration)-Math.abs(b.duration-duration));
 for(const row of candidates){
  const result=timedLyrics(row.syncedLyrics,duration);
  if(result)return result;
 }
 for(const row of candidates){
  const result=plainLyrics(row.plainLyrics,duration);
  if(result)return result;
 }
 return null;
}

async function readRecords(response){
 if(Number(response.headers.get('content-length'))>MAX_RESPONSE_BYTES){
  await response.body?.cancel();
  return [];
 }
 let bytes=0;
 const chunks=[];
 for await(const chunk of response.body){
  bytes+=chunk.byteLength;
  if(bytes>MAX_RESPONSE_BYTES)return [];
  chunks.push(chunk);
 }
 const records=JSON.parse(Buffer.concat(chunks).toString('utf8'));
 if(!Array.isArray(records))throw new Error('歌词服务响应无效');
 return records.slice(0,20);
}

// Jobs processes one song at a time. Keep throttling across songs, including 429 cooldowns.
export function createLyricLookup({request=fetch,timeoutMs=2500}={}){
 let nextRequest=0,cooldown=0;
 return async function lookup({title,artist,duration,titleFirst=false},signal){
  if(process.env.HAN_LYRICS_LOOKUP==='0'||!Number.isFinite(duration)||duration<=0)return null;
  const terms=searchTerms({title,artist,titleFirst});
  if(!terms)return null;
  const url=new URL('https://lrclib.net/api/search');
  url.searchParams.set('track_name',terms.track);
  if(terms.artist)url.searchParams.set('artist_name',terms.artist);
  if(cooldown>Date.now())throw new Error('歌词服务限流');
  for(let attempt=0;attempt<2;attempt++){
   signal?.throwIfAborted();
   if(nextRequest>Date.now())await delay(nextRequest-Date.now(),undefined,{signal});
   const timeout=AbortSignal.timeout(timeoutMs);
   const combined=signal?AbortSignal.any([signal,timeout]):timeout;
   try{
    const response=await request(url,{headers:{'User-Agent':USER_AGENT,Accept:'application/json'},redirect:'error',signal:combined});
    if(response.ok)return match(await readRecords(response),terms,duration);
    if(response.status===429||response.status===503&&response.headers.has('retry-after')){
     const seconds=Number(response.headers.get('retry-after'));
     cooldown=Date.now()+(seconds>0?seconds:60)*(1000+Math.random()*300);
    }
    await response.body?.cancel();
    if(response.status===404)return null;
    throw Object.assign(new Error('歌词服务响应异常'),{permanent:response.status<500});
   }catch(error){
    if(attempt||signal?.aborted||error.permanent||cooldown>Date.now())throw error;
   }finally{
    nextRequest=Date.now()+350;
   }
  }
 };
}
