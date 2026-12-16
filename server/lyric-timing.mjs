import {completeLyricTiming} from './lyric-estimate.mjs';
export function recognitionRows(rows){return rows.map(row=>({...row,...(row.estimated&&!row.manual?{time:null,end:null}:{}),segments:row.segments?.map(s=>s.timingSource==='estimate'?{text:s.text,start:null,end:null}:{...s})}));}
export function timingSummary(rows){return {estimatedLines:rows.filter(r=>r.estimated).length,estimatedCharacters:rows.reduce((n,r)=>n+(r.segments||[]).filter(s=>s.timingSource==='estimate'&&/[\p{L}\p{N}]/u.test(s.text)).length,0)};}
export const ensureLyricTiming=completeLyricTiming;
export const needsLrcWords=row=>row?.timingSource==='lrc'&&row.lineOnly;

export function finishImportedLyrics(rows,duration){
 const bounded=rows.map((row,index)=>{
  if(row.time===null||row.time>=duration)return {text:row.text,time:null,lineOnly:!row.segments?.length};
  if(!row.segments)return row.end===null&&index===rows.length-1?{...row,end:duration}:row;
  const segments=row.segments.map(segment=>({...segment,start:Math.min(duration,segment.start),end:Math.min(duration,segment.end)}));
  return {...row,segments,review:row.segments.some(segment=>segment.start>=duration)};
 });
 return completeLyricTiming(bounded,duration).map((row,index)=>{
  const segments=bounded[index].segments;
  return segments?.length?{...row,segments}:row;
 });
}

export function importedLyricDetail(rows){
 const {estimatedLines,estimatedCharacters}=timingSummary(rows);
 if(estimatedLines)return `已导入 LRC，${estimatedLines}句时间为估算`;
 if(estimatedCharacters||rows.some(row=>row.review))return '已导入 LRC，部分时间可试听微调';
 const refined=rows.some(row=>row.lrcWordAugmented);
 if(refined&&rows.some(needsLrcWords))return '部分歌词已逐字对齐，其余按 LRC 滚动';
 if(refined)return 'LRC 歌词已逐字对齐';
 return rows.some(row=>row.segments?.length)?'已导入逐词歌词':'已导入逐行歌词';
}
