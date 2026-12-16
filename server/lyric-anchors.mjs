// Match only inside the supplied line boundaries. Repeated verses must
// never borrow evidence from one another, even across recognition passes.
const sung=c=>/[\p{L}\p{N}]/u.test(c);
const fold=c=>c.normalize('NFKC').toLowerCase();
const units=text=>[...text].filter(sung);
const finite=Number.isFinite;

function tokens(words,offset){
 const results=[];
 for(const word of words){
  if(typeof word.word!=='string'||!finite(word.start)||!finite(word.end))continue;
  const chars=units(word.word),step=(word.end-word.start)/chars.length;
  if(!chars.length||step<.024||step>4)continue;
  chars.forEach((c,i)=>results.push({
   pass:word.pass||0,key:fold(c),start:word.start+i*step+offset,end:word.start+(i+1)*step+offset,
   timingSource:chars.length===1?'asr':'word'
  }));
 }
 return results.sort((a,b)=>a.start-b.start);
}

function align(text,candidates,start,end){
 // Weighted increasing subsequence over candidate time and character index.
 // Keep a small frontier per character, not an N x M array for the whole song.
 const letters=units(text),n=letters.length,states=Array(n).fill(null);
 const index=new Map();
 const room=Math.min(.035,(end-start)/Math.max(1,n)*.35);
 letters.forEach((c,i)=>{const k=fold(c);if(!index.has(k))index.set(k,[]);index.get(k).push(i);});
 let best=null;
 for(const t of candidates){
  const list=index.get(t.key);if(!list)continue;
  const a=Math.max(start,t.start),b=Math.min(end,t.end);
  if(b-a<.016)continue;
  for(let k=list.length-1;k>=0;k--){
   const i=list[k];
   if(a<start+i*room-.11||b>end-(n-i-1)*room+.11)continue;
   const location=Math.abs((a-start)/(end-start)-i/n);
   const score=(t.timingSource==='asr'?1:.945)-.35*location;
   let prev=null;
   for(let j=i-1;j>=0;j--){
    const s=states[j];
    if(s&&s.b<=a+.012&&(!prev||s.score>prev.score))prev=s;
   }
   const next={score:score+(prev?.score||0),i,a,b,prev,source:t.timingSource};
   if(!states[i]||states[i].score<next.score)states[i]=next;
   if(!best||best.score<next.score)best=next;
  }
 }
 const hits=[];
 for(let hit=best;hit;hit=hit.prev)hits[hit.i]=hit;
 return hits;
}

// Use the vocal intervals inside the gap. Never distribute an outro across
// the last few letters, or claim interpolated boundaries as ASR timestamps.
function interpolate(segments,from,to,lo,hi,activity,offset){
 if(to<=from)return;
 let spans=[];
 if(activity?.source==='separated-vocal'&&activity.confidence>=.35){
  spans=(activity.intervals||[]).map(([a,b])=>[Math.max(lo,a+offset),Math.min(hi,b+offset)]).filter(([a,b])=>b-a>.015);
 }
 if(!spans.length)spans=[[lo,hi]];
 const total=spans.reduce((n,[a,b])=>n+b-a,0);
 function position(part,ending){
  let remain=part*total;
  for(const [a,b] of spans){
   if(remain<b-a||ending&&remain<=b-a+1e-9)return Math.min(b,a+remain);
   remain-=b-a;
  }
  return spans.at(-1)[1];
 }
 for(let i=from;i<to;i++){
  const start=position((i-from)/(to-from),false),end=position((i+1-from)/(to-from),true);
  segments[i]={start,end,timingSource:'estimate',estimated:true};
 }
}

export function anchorLyrics(rows,words,{duration,activity,offset=0,final=true}={}){
 const all=tokens(words,offset);
 let begin=0;
 return rows.map((r,i)=>{
  if(r.timingSource!=='lrc'||!finite(r.time)||(!r.lineOnly&&!r.lrcWordAugmented))return r;
  const n=units(r.text).length;
  if(!n)return r;
  const start=r.time;
  const next=rows.slice(i+1).find(x=>finite(x.time)&&x.time>start)?.time;
  const bound=Math.min(duration,next??duration,finite(r.end)&&r.end>start?r.end:duration);
  if(!(bound>start))return r;
  const end=Math.min(bound,start+Math.max(5,n*.78+1.5));
  while(begin<all.length&&all[begin].end<=start)begin++;
  const candidates=[];
  for(let j=begin;j<all.length&&all[j].start<end;j++){
   const t=all[j],centre=(t.start+t.end)/2;
   if(centre>=start&&centre<end)candidates.push(t);
  }
  // A retry should retain earlier partial successes.
  if(r.lrcWordAugmented)for(const s of r.segments||[]){
   if(['asr','word'].includes(s.timingSource)&&sung(s.text))candidates.push({...s,key:fold(s.text)});
  }
  candidates.sort((a,b)=>a.start-b.start);
  // Compare the merged path with every independent pass. Extra candidates
  // must not displace a better chain in a repeat or a rapid phrase.
  const score=hits=>hits.reduce((v,h)=>v+10000+(h.source==='asr'?1:0),0);
  let hits=align(r.text,candidates,start,end);
  const passes=new Set(candidates.map(c=>c.pass??0));
  if(passes.size>1)for(const pass of passes){
   const single=align(r.text,candidates.filter(c=>(c.pass??0)===pass),start,end);
   if(score(single)>score(hits))hits=single;
  }
  const found=hits.filter(Boolean).length;
  if(!final&&found<n)return r;
  const slots=[];
  let cursor=start,last=0;
  const min=Math.min(.022,(end-start)/n/2);
  for(let j=0;j<n;j++){
   const h=hits[j];if(!h)continue;
   const a=Math.max(cursor+(j-last)*min,h.a);
   const b=Math.min(end-(n-j-1)*min,h.b);
   if(b-a<min)continue;
   interpolate(slots,last,j,cursor,a,activity,offset);
   slots[j]={start:a,end:b,timingSource:h.source};
   cursor=b;last=j+1;
  }
  interpolate(slots,last,n,cursor,end,activity,offset);
  let k=0;
  const segments=[...r.text].map(text=>{
   if(sung(text))return {text,...slots[k++]};
   const at=slots[k-1]?.end??start;return {text,start:at,end:at,timingSource:'punctuation'};
  });
  const missing=slots.filter(s=>s.estimated).length;
  if(missing&&!final)return r;
  return {...r,lineOnly:false,lrcWordAugmented:true,segments,estimatedCharacters:missing,
   review:missing>0,coverage:1-missing/n};
 });
}
export function lyricEvidence(rows){
 const stats={lines:rows.length,timed:0,characters:0,asr:0,word:0,estimate:0,manual:0,missing:0,fullLines:0};
 for(const r of rows){
  if(finite(r.time))stats.timed++;
  const count=units(r.text).length;stats.characters+=count;
  let measured=0,direct=0;
  for(const s of r.segments||[]){
   const n=units(s.text).length;
   if(!n||!finite(s.start)||!finite(s.end)||s.end<=s.start)continue;
   const key=['asr','word','estimate'].includes(s.timingSource)?s.timingSource:'manual';
   stats[key]+=n;measured+=n;if(key!=='estimate')direct+=n;
  }
  stats.missing+=count-measured;
  if(direct===count)stats.fullLines++;
 }
 return stats;
}
