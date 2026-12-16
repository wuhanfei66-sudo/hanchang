// The assignment uses the indices of the frozen lyric sheet. A client never
// supplies start or end positions for either singer's monitoring track.
export function performer(live,user){
 return !!user && !!live && (live.user===user || live.duet?.partner===user);
}
export function sheet(song){
 if(!song?.guide_ready||song.filename==='desktop-audio')return null;
 try{
  const rows=typeof song.timed==='string'?JSON.parse(song.timed):song.timed;
  if(!Array.isArray(rows)||!rows.length||rows.length>1000||!rows.every((r,i)=>
    typeof r.text==='string'&&r.text.trim()&&Number.isFinite(r.time)&&r.time>=0&&r.time<song.duration&&(!i||r.time>=rows[i-1].time)))return null;
  return rows;
 }catch{return null;}
}
export function validParts(parts,count){
 return Array.isArray(parts)&&parts.length===count&&parts.every(p=>[1,2,3].includes(p))
   &&parts.some(p=>p&1)&&parts.some(p=>p&2);
}
export function guideSpans(duet,leader){
 const spans=[];
 if(!duet?.parts)return spans;
 const other=leader?2:1;
 for(let i=0;i<duet.parts.length;){
  const start=duet.times[i];
  let mask=0;
  do{mask|=duet.parts[i++];}while(i<duet.parts.length&&duet.times[i]===start);
  const end=duet.times[i];
  if(mask!==other||end<=start)continue;
  if(spans.at(-1)?.end===start)spans.at(-1).end=end;
  else spans.push({start,end});
 }
 return spans;
}
