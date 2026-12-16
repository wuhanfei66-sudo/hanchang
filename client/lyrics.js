let cachedSong,cachedText,cachedLines=[];
export function lyricLines(song){if(cachedSong!==song?.id||cachedText!==song?.timed){cachedSong=song?.id;cachedText=song?.timed;try{cachedLines=JSON.parse(cachedText||'[]');}catch{cachedLines=[];}}return cachedLines;}
export function syllableProgress(segment,position){if(!Number.isFinite(segment.start)||!Number.isFinite(segment.end))return 0;if(position<=segment.start)return 0;if(position>=segment.end)return 1;return (position-segment.start)/Math.max(.001,segment.end-segment.start);}
export function currentLyricIndex(rows,position){
 let index=rows.findLastIndex(row=>Number.isFinite(row.time)&&row.time<=position);
 // Translations in an LRC often share the original line's timestamp.
 while(index>0&&rows[index-1].time===rows[index].time&&rows[index-1].timingSource==='lrc')index--;
 return index;
}
export function hasUntimedLyrics(rows){return rows.some(r=>!Number.isFinite(r.time)&&!/^\s*(?:作词|作曲|编曲|词曲|词|曲|制作人|制作|混音|母带|录音|和声|吉他|贝斯|鼓|监制|发行|出品|演唱|原唱|翻唱|词作者|曲作者)\s*[:：/／]/u.test(r.text));}
export function paintScrollableLyrics(container,rows,position,{key,ratio=0,scrollAt=0,local=false}={}){
 const partial=rows.some(r=>Number.isFinite(r.time));
 function scroll(top){container._autoScrollUntil=performance.now()+180;container.scrollTop=top;}
 if(container.dataset.key!==key||container._timed!==rows){container.dataset.key=key;container._timed=rows;container._current=-2;container.replaceChildren(...rows.map((row,i)=>{const line=document.createElement('div');line.className='manual-line'+(!Number.isFinite(row.time)?' untimed':'');line.textContent=row.text;line.dataset.lyricIndex=i;return line;}));scroll(ratio*Math.max(0,container.scrollHeight-container.clientHeight));}
 let current=currentLyricIndex(rows,position);
 if(current>=0&&Number.isFinite(rows[current].end)&&position>rows[current].end+1)current=-1;
 const hold=Date.now()<Math.max(container._holdUntil||0,scrollAt+6000);
 if(container._current!==current){
  const previous=container.children[container._current];if(previous){previous.textContent=rows[container._current].text;previous.classList.remove('lyric-main','lyric-karaoke','long-line');previous._segments=null;}
  container._current=current;const line=container.children[current];if(line){line.classList.add('lyric-main');if(partial&&!hold)scroll(line.offsetTop-container.offsetTop-(container.clientHeight-line.offsetHeight)/2);}
 }
 if(!local&&(!partial||hold))scroll(ratio*Math.max(0,container.scrollHeight-container.clientHeight));
 if(current>=0)paintKaraoke(container.children[current],rows[current],position);
}
export function paintKaraoke(main,line,position){
 const segments=Array.isArray(line?.segments)?line.segments:[];if(!segments.length){main.classList.remove('lyric-karaoke');return;}
 main.classList.add('lyric-karaoke');if(main._segments!==segments){main.replaceChildren();const track=document.createElement('span');track.className='lyric-track';for(const segment of segments){const span=document.createElement('span');span.className='lyric-char';span.textContent=segment.text;span.dataset.text=segment.text;if(segment.start===null&&/[\p{L}\p{N}]/u.test(segment.text))span.classList.add('unmatched');track.append(span);}main.append(track);main._segments=segments;}
 let active=-1;const track=main.firstElementChild;for(let i=0;i<segments.length;i++){let fill=syllableProgress(segments[i],position);if(segments[i].start===null&&!/[\p{L}\p{N}]/u.test(segments[i].text)){const prior=segments.slice(0,i).findLast(s=>Number.isFinite(s.end));fill=prior&&position>=prior.end?1:0;}track.children[i].style.setProperty('--sung',`${(fill*100).toFixed(2)}%`);if(fill>0)active=i;}
 const width=main.clientWidth-24,full=track.scrollWidth;let shift=0;if(full>width){const target=track.children[Math.max(0,active)],focus=target.offsetLeft+target.offsetWidth;shift=Math.max(0,Math.min(full-width,focus-width*.6));}track.style.transform=`translateX(${-shift}px)`;main.classList.toggle('long-line',full>width);
}
export function retimeLine(line,text,time,duration=Infinity){
 if(text===line.text&&Number.isFinite(time)&&Number.isFinite(line.time)&&Math.abs(time-line.time)<.000501)return {...line};
 if(text!==line.text||time===null||!Number.isFinite(line.time))return {text,time,review:true,...(line.lineOnly?{lineOnly:true}:{})};const delta=time-line.time;
 return {...line,text,time,...(Number.isFinite(line.end)?{end:Math.min(duration,Math.max(0,line.end+delta))}:{}),segments:line.segments?.map(s=>s.start===null?{...s}:{...s,start:Math.min(duration,Math.max(0,s.start+delta)),end:Math.min(duration,Math.max(0,s.end+delta))})};
}
