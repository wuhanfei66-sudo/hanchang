const finite=Number.isFinite,clamp=(n,a,b)=>Math.max(a,Math.min(b,n));
const meaningful=c=>/[\p{L}\p{N}]/u.test(c);
export function lyricWeights(text){
 const chars=[...text],weights=chars.map(c=>meaningful(c)?1:0);
 // Spelling length is a poor proxy for singing duration: use vowel groups
 // for Latin words, distributed over the original characters.
 for(let i=0;i<chars.length;i++){
  if(!/[A-Za-zÀ-ž]/u.test(chars[i]))continue;const start=i;while(i+1<chars.length&&/[A-Za-zÀ-ž'’]/u.test(chars[i+1]))i++;
  const word=chars.slice(start,i+1).join('').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase(),count=Math.max(1,(word.match(/[aeiouy]+/g)||[]).length),letters=chars.slice(start,i+1).filter(meaningful).length;
  for(let j=start;j<=i;j++)weights[j]=meaningful(chars[j])?count/Math.max(1,letters):0;
 }
 return weights;
}
const units=text=>Math.max(.5,lyricWeights(text).reduce((a,b)=>a+b,0));
const median=values=>{const sorted=values.filter(finite).sort((a,b)=>a-b);return sorted.length?sorted[Math.floor(sorted.length/2)]:null;};
const norm=text=>String(text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
function segmentsFor(row){
 if(row.lineOnly)return [];
 const old=Array.isArray(row.segments)?row.segments:[];
 if(old.map(s=>s.text).join('')!==row.text)return [...row.text].map(text=>({text,start:null,end:null}));
 return old.flatMap(s=>{const chars=[...s.text];return chars.map((text,i)=>({...s,text,start:finite(s.start)&&finite(s.end)?s.start+(s.end-s.start)*i/chars.length:null,end:finite(s.start)&&finite(s.end)?s.start+(s.end-s.start)*(i+1)/chars.length:null}));});
}
function intervalsWithin(activity,offset,lo,hi){
 if(activity?.source!=='separated-vocal'||activity.confidence<.35)return [];
 const input=(activity.intervals||[]).filter(a=>Array.isArray(a)&&finite(a[0])&&finite(a[1])&&a[1]>a[0]).map(([a,b])=>[Math.max(lo,a+offset),Math.min(hi,b+offset)]).filter(([a,b])=>b-a>.015).sort((a,b)=>a[0]-b[0]);
 const out=[];for(const pair of input){const last=out.at(-1);if(last&&pair[0]<=last[1])last[1]=Math.max(last[1],pair[1]);else out.push(pair);}return out;
}
function includeAnchors(active,segments,lo,hi){
 if(!active.length)return active;const spans=[...active,...segments.filter(s=>finite(s.start)&&finite(s.end)&&s.timingSource!=='estimate'&&s.start>=lo&&s.end<=hi&&s.end>s.start).map(s=>[s.start,s.end])].sort((a,b)=>a[0]-b[0]),out=[];
 for(const span of spans){const last=out.at(-1);if(last&&span[0]<=last[1])last[1]=Math.max(last[1],span[1]);else out.push([...span]);}return out;
}
function clock(intervals,lo,hi){
 const spans=intervals.length?intervals:[[lo,hi]],length=spans.reduce((n,[a,b])=>n+b-a,0);
 return {length,to(t){let m=0;for(const [a,b]of spans){if(t<=a)break;m+=Math.max(0,Math.min(t,b)-a);if(t<=b)break;}return clamp(m,0,length);},from(m,right=true){m=clamp(m,0,length);for(let i=0;i<spans.length;i++){const [a,b]=spans[i],width=b-a;if(m<width-1e-8||i===spans.length-1||!right&&m<=width+1e-8)return clamp(a+m,a,b);m-=width;}return hi;},edges:spans.slice(0,-1).map((_,i)=>spans.slice(0,i+1).reduce((n,[a,b])=>n+b-a,0))};
}
function mapper(anchors){
 const sorted=anchors.filter(a=>finite(a.x)&&finite(a.y)).sort((a,b)=>a.x-b.x||b.real-a.real),kept=[];
 for(const a of sorted){const last=kept.at(-1);if(last&&Math.abs(last.x-a.x)<1e-8)continue;if(last&&a.y<last.y-1e-8)continue;kept.push(a);}
 return x=>{let j=kept.findIndex(a=>a.x>=x);if(j===0)return kept[0].y;if(j<0)return kept.at(-1)?.y??0;const a=kept[j-1],b=kept[j];return a.y+(b.y-a.y)*clamp((x-a.x)/Math.max(1e-9,b.x-a.x),0,1);};
}
function positions(weights){const pos=[0];for(const w of weights)pos.push(pos.at(-1)+w);return pos;}
export function completeLyricTiming(input,duration,{activity=null,offset=0}={}){
 if(!finite(duration)||duration<=0)throw Error('请等待音频处理完成后生成歌词');
 const rows=input.map(r=>({...r,text:String(r.text),segments:segmentsFor(r)}));if(!rows.length)return rows;
 const rates=[];for(const r of rows){const s=r.segments.filter(s=>meaningful(s.text)&&finite(s.start)&&finite(s.end)&&s.end>s.start&&s.timingSource!=='estimate');if(s.length)rates.push(s.reduce((n,s)=>n+s.end-s.start,0)/Math.max(.5,units(s.map(s=>s.text).join(''))));else if(finite(r.time)&&finite(r.end)&&r.end>r.time&&!r.estimated)rates.push((r.end-r.time)/units(r.text));}
 const pace=clamp(median(rates)??.32,.08,1.2),templates=new Map();
 for(const r of rows)if(!r.estimated&&finite(r.time)&&finite(r.end)&&r.end>r.time)templates.set(norm(r.text),r.end-r.time);
 let last=0;for(const r of rows){if(!finite(r.time)||r.time<last||r.time<0||r.time>duration){r.time=null;r.end=null;r.estimated=true;r.review=true;}else last=r.time;}
 const endOf=r=>{const known=r.segments.filter(s=>finite(s.end)&&s.end>=r.time&&s.timingSource!=='estimate');return finite(r.end)&&r.end>=r.time?Math.min(r.end,duration):known.length?Math.min(duration,Math.max(...known.map(s=>s.end))):Math.min(duration,r.time+pace*units(r.text));};
 for(let i=0;i<rows.length;i++){
  if(finite(rows[i].time))continue;const first=i;while(i+1<rows.length&&!finite(rows[i+1].time))i++;const stop=i+1,prev=rows[first-1],next=rows[stop];
  let lo=prev?endOf(prev):0,hi=next?next.time:duration;lo=clamp(lo,prev?.time??0,hi);
  const group=rows.slice(first,stop),weights=group.map(r=>templates.get(norm(r.text))??units(r.text)*pace),total=weights.reduce((a,b)=>a+b,0),prefix=positions(weights);
  let active=intervalsWithin(activity,offset,lo,hi),method=active.length?'vocal-activity':group.some(r=>templates.has(norm(r.text)))?'repeated-phrase':'context-pace';
  // One neighbour plus observed singing pace avoids stretching over an intro
  // or outro when no trustworthy vocal track is available.
  if(!active.length&&prev&&!next)hi=Math.min(hi,lo+total);else if(!active.length&&!prev&&next)lo=Math.max(lo,hi-total);
  for(const r of group){const p=positions(lyricWeights(r.text));for(let k=0;k<r.segments.length;k++){const s=r.segments[k];if(!finite(s.start)||!finite(s.end)||s.timingSource==='estimate')continue;lo=Math.min(lo,Math.max(prev?.time??0,s.start-p[k]*pace));hi=Math.max(hi,Math.min(next?.time??duration,s.end+(p.at(-1)-p[k+1])*pace));}}
  active=includeAnchors(active,group.flatMap(r=>r.segments),lo,hi);
  const c=clock(active,lo,hi),anchors=[{x:0,y:0,real:0},{x:total,y:c.length,real:0}];
  for(let j=0;j<group.length;j++){const row=group[j],p=positions(lyricWeights(row.text)),den=p.at(-1)||1;for(let k=0;k<row.segments.length;k++){const s=row.segments[k];if(!meaningful(s.text)||!finite(s.start)||!finite(s.end)||s.start<lo||s.end>hi||s.timingSource==='estimate')continue;anchors.push({x:prefix[j]+weights[j]*p[k]/den,y:c.to(s.start),real:1},{x:prefix[j]+weights[j]*p[k+1]/den,y:c.to(s.end),real:1});}}
  const at=mapper(anchors),bounds=prefix.map(at);
  for(let j=1;j<bounds.length-1;j++){
   if(anchors.some(a=>a.real&&Math.abs(a.x-prefix[j])<1e-8))continue;
   const edge=c.edges.reduce((best,n)=>Math.abs(n-bounds[j])<Math.abs(best-bounds[j])?n:best,Infinity),tolerance=Math.min(.55,(bounds[j+1]-bounds[j-1])*.12);
   if(Math.abs(edge-bounds[j])<=tolerance&&edge>bounds[j-1]+.03&&edge<bounds[j+1]-.03)bounds[j]=edge;
  }
  for(let j=0;j<group.length;j++){const r=group[j];r.time=c.from(bounds[j]);r.end=c.from(bounds[j+1],false);r.estimated=true;r.review=true;r.timingSource='estimate';r.estimateMethod=method;r.estimateConfidence=active.length?.65:method==='repeated-phrase'?.4:.2;}
 }
 for(let i=0;i<rows.length;i++){
  const r=rows[i],s=r.segments,weights=lyricWeights(r.text),p=positions(weights),total=p.at(-1)||1,next=rows[i+1]?.time??duration;
  r.end=finite(r.end)&&r.end>=r.time?clamp(r.end,r.time,duration):clamp(endOf(r),r.time,duration);
  let prior=r.time;for(const seg of s){if(!finite(seg.start)||!finite(seg.end)||seg.start<r.time-.001||seg.start<prior-.001||seg.end<seg.start||seg.end>duration+.001){seg.start=null;seg.end=null;}else prior=seg.start;}
  const known=s.map((a,j)=>({a,j})).filter(({a})=>meaningful(a.text)&&finite(a.start)&&a.timingSource!=='estimate'),first=known[0],lastKnown=known.at(-1);
  if(!r.manual&&first&&weights.slice(0,first.j).some(w=>w>0)){
   const floor=i?Math.min(r.time,endOf(rows[i-1])):0,guess=Math.max(floor,first.a.start-p[first.j]*pace),active=intervalsWithin(activity,offset,guess,first.a.start);
   r.time=Math.min(r.time,active.length?active[0][0]:guess);r.estimated=true;r.timingSource='estimate';r.estimateMethod='partial-vocal';r.review=true;
  }
  if(!r.manual&&lastKnown&&weights.slice(lastKnown.j+1).some(w=>w>0))r.end=Math.max(r.end,Math.min(next,lastKnown.a.end+(total-p[lastKnown.j+1])*pace));
  r.end=Math.min(duration,Math.max(r.time,r.end));
  const active=includeAnchors(intervalsWithin(activity,offset,r.time,r.end),s,r.time,r.end),c=clock(active,r.time,r.end),anchors=[{x:0,y:0,real:0},{x:total,y:c.length,real:0}];
  for(let j=0;j<s.length;j++)if(meaningful(s[j].text)&&finite(s[j].start)&&finite(s[j].end))anchors.push({x:p[j],y:c.to(s[j].start),real:1},{x:p[j+1],y:c.to(s[j].end),real:1});
  const at=mapper(anchors);
  for(let j=0;j<s.length;j++)if(!finite(s[j].start)){
   let start=c.from(at(p[j])),end=c.from(at(p[j+1]),false);
   if(!meaningful(s[j].text)){const before=s.slice(0,j).findLast(a=>finite(a.end)),after=s.slice(j+1).find(a=>finite(a.start));start=clamp(before?.end??r.time,r.time,after?.start??r.end);end=start;}
   s[j]={...s[j],start,end:Math.max(start,end),estimated:true,timingSource:'estimate'};
  }
  r.estimatedCharacters=s.filter(a=>a.timingSource==='estimate'&&meaningful(a.text)).length;if(r.estimatedCharacters)r.review=true;
  r.end=Math.min(duration,Math.max(r.end,...s.map(a=>a.end)));
 }
 return rows;
}
