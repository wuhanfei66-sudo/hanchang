import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ensureLyricTiming} from './lyric-timing.mjs';
import {vocalIntervals} from './lyric-windows.mjs';

const endpoint = 'https://api.deepseek.com/v1/tools/asr';
const letters = text => [...String(text).normalize('NFKC').toLowerCase()].filter(char => /[\p{L}\p{N}]/u.test(char));

export function deepseekReviewKey(dataDir) {
 try { return fs.readFileSync(path.join(dataDir, 'deepseek-lyric.key'), 'utf8').trim(); }
 catch (error) { if (error.code !== 'ENOENT') throw error; return ''; }
}

function coverage(expected, heard) {
 let previous = new Uint16Array(heard.length + 1);
 for (const letter of expected) {
  const next = new Uint16Array(heard.length + 1);
  for (let i = 0; i < heard.length; i++) {
   next[i+1] = letter === heard[i] ? previous[i]+1 : Math.max(previous[i+1], next[i]);
  }
  previous = next;
 }
 return previous[heard.length] / Math.max(expected.length, heard.length, 1);
}

export async function transcribeDeepSeek({file, key, signal, fetcher=fetch}) {
 const bytes = await fs.promises.readFile(file);
 const sha = createHash('sha256').update(bytes).digest('hex');
 const cache = path.join(path.dirname(file), 'deepseek-result.json');
 try {
  const existing = JSON.parse(await fs.promises.readFile(cache, 'utf8'));
  if (existing.sha === sha && typeof existing.text === 'string') return existing.text;
 } catch {}
 const form = new FormData();
 form.set('file', new Blob([bytes], {type:'audio/wav'}), 'phrase.wav');
 const timeout = AbortSignal.timeout(45000);
 const response = await fetcher(endpoint, {
  method:'POST', redirect:'error', signal:signal ? AbortSignal.any([signal, timeout]) : timeout,
  headers:{Authorization:'Bearer ' + key}, body:form
 });
 if (!response.ok) throw Object.assign(Error('DeepSeek 语音复核请求失败'), {status:response.status});
 const result = await response.json();
 if (typeof result.text !== 'string') throw Error('DeepSeek 未返回语音转写');
 const text = result.text.slice(0, 4096);
 const temporary = cache + '.next';
 await fs.promises.writeFile(temporary, JSON.stringify({sha, text}), {mode:0o600});
 await fs.promises.rename(temporary, cache);
 return text;
}

function reviewWindow(guess, limits, zones, offset) {
 const start = Math.max(limits.start, guess.time - offset - .8);
 const end = Math.min(limits.end, guess.end - offset + .8);
 if (end - start < .6) return null;
 const near = zones.filter(([a,b]) => a < end && b > start);
 const first = near[0]?.[0], last = near.at(-1)?.[1];
 // A clipped continuous vocal region can confirm words, but it does not
 // provide a reliable phrase onset or ending.
 const hasEdges = Number.isFinite(first) && first >= start - .65 && last <= end + .65 &&
  first >= limits.start && last <= limits.end && last - first >= .45 && last - first <= 26;
 if (hasEdges) {
  return {start:Math.max(limits.start,first-.2), end:Math.min(limits.end,last+.2), first, last};
 }
 return {start, end:Math.min(end,start+28)};
}

export async function reviewLyricsWithDeepSeek({rows, targets, activity, offset, duration, referenceDuration,
 sources, signal, onProgress, key, folder, prepare, transcribe=transcribeDeepSeek}) {
 const proposal = ensureLyricTiming(rows, duration, {activity, offset});
 const source = sources[0].file, zones = vocalIntervals(activity, referenceDuration);
 const work = [];
 for (const i of targets) {
  const row = rows[i], guess = proposal[i];
  if (!row || row.manual || letters(row.text).length < 4 || !(guess.end>guess.time)) continue;
  const before = rows.slice(0,i).findLast(item => Number.isFinite(item.time) && !item.estimated);
  const after = rows.slice(i+1).find(item => Number.isFinite(item.time) && !item.estimated);
  const window = reviewWindow(guess, {
   start:Math.max(0, (before?.end ?? before?.time ?? offset) - offset),
   end:Math.min(referenceDuration, (after?.time ?? referenceDuration + offset) - offset)
  }, zones, offset);
  if (window) work.push({i, ...window});
 }
 const reviewed = rows.map(row => ({...row}));
 const summary = {attempts:0, confirmed:0, localized:0, failures:0};
 for (const task of work) {
  if (signal?.aborted) throw Object.assign(Error('歌词任务已停止'), {code:'LYRIC_STOPPED'});
  const {i,start,end,first,last} = task;
  const row = reviewed[i];
  const clip = path.join(folder, 'row-' + (i+1));
  const file = path.join(clip, 'reference.wav');
  await fs.promises.mkdir(clip, {mode:0o700, recursive:true});
  onProgress('DeepSeek 句级复核 · ' + (summary.attempts+1) + '/' + work.length + '段');
  summary.attempts++;
  try {
   await prepare({source,file,start,end});
   const text = await transcribe({file,key,signal});
   const expected = letters(row.text), heard = letters(text);
   if (heard.length > expected.length * 1.4 || coverage(expected, heard) < .76) continue;
   summary.confirmed++;
   row.sentenceReview='deepseek';
   if (!Number.isFinite(row.time) && Number.isFinite(first)) {
    const time=Math.max(0,first+offset), until=Math.min(duration,last+offset);
    const previous=reviewed.slice(0,i).findLast(item=>Number.isFinite(item.time));
    const next=reviewed.slice(i+1).find(item=>Number.isFinite(item.time));
    if (until>time && time>=(previous?.end??previous?.time??0) && until<=(next?.time??duration)) {
     Object.assign(row,{time,end:until,review:true,estimated:true,timingSource:'estimate',estimateMethod:'deepseek-vocal-segment'});
     summary.localized++;
    }
   }
  } catch(error) {
   if (signal?.aborted) throw Object.assign(Error('歌词任务已停止'), {code:'LYRIC_STOPPED'});
   summary.failures++;
   if ([401,402,403].includes(error.status)) break;
  }
 }
 return {rows:reviewed,summary,warning:summary.failures&&!summary.confirmed?'DeepSeek 句级复核暂不可用':''};
}
