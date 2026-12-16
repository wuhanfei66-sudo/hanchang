const meaningful = text => [...String(text).normalize('NFKC')].filter(char => /[\p{L}\p{N}]/u.test(char));
const pauseSeconds = .22;

export function vocalIntervals(activity, duration) {
 if (activity?.source !== 'separated-vocal' || activity.confidence < .35) return [];
 return (activity.intervals || []).filter(interval => Array.isArray(interval) &&
  Number.isFinite(interval[0]) && Number.isFinite(interval[1]) && interval[1] > interval[0])
  .map(([start, end]) => [Math.max(0, start), Math.min(duration, end)])
  .filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0]);
}

export function recognitionClips(start, end, duration, activity, round) {
 const zones = vocalIntervals(activity, duration), pauses = [];
 let previousEnd = 0;
 for (const [begin, finish] of zones) {
  if (begin - previousEnd >= pauseSeconds) pauses.push((begin + previousEnd) / 2);
  previousEnd = Math.max(previousEnd, finish);
 }
 const target = round === 3 ? 24 : 30;
 const maximum = round === 3 ? 32 : 38;
 const padding = round === 3 ? 2.8 : 1.8;
 const clips = [];
 let from = start;
 while (end - from > maximum) {
  const desired = from + target, minimum = from + 16, limit = Math.min(from + maximum, end - 10);
  const split = pauses.filter(pause => pause >= minimum && pause <= limit)
   .sort((a, b) => Math.abs(a - desired) - Math.abs(b - desired))[0] ?? Math.min(desired, limit);
  clips.push({ownStart:from, ownEnd:split});
  from = split;
 }
 if (end > from) clips.push({ownStart:from, ownEnd:end});
 return clips.map((clip, index) => ({
  ...clip,
  start:index ? Math.max(start, clip.ownStart - padding) : start,
  end:index < clips.length - 1 ? Math.min(end, clip.ownEnd + padding) : end,
  clip:index, last:index === clips.length - 1
 }));
}

export function saneWordTimes(words) {
 const result = [];
 let cluster = [], units = 0;
 const flush = () => {
  // Keep isolated short labels, even in rapid lyrics. A cluster spanning many
  // letters in a fraction of a second cannot locate a sung phrase reliably.
  if (cluster.length < 4 || units < 5) result.push(...cluster);
  cluster = [];
  units = 0;
 };
 for (const word of words) {
  const size = meaningful(word.word).length;
  const span = word.end - word.start;
  if (size >= 5 && span < .08) { flush(); continue; }
  if (!size || span / size >= .024) {
   flush();
   result.push(word);
   continue;
  }
  const last = cluster.at(-1);
  if (last && word.start - last.end > .075) flush();
  cluster.push(word);
  units += size;
 }
 flush();
 return result;
}

export function compressedLine(row) {
 if (row.manual || !Number.isFinite(row.time) || !Number.isFinite(row.end)) return false;
 const count = meaningful(row.text).length;
 return count >= 5 && row.end - row.time < Math.min(.75, count * .036);
}

export function placeClipWords(words, clip) {
 return words.map(word => ({...word, start:word.start + clip.start, end:word.end + clip.start}))
  .filter(word => {
   const centre = (word.start + word.end) / 2;
   return centre >= clip.ownStart && (centre < clip.ownEnd || clip.last && centre === clip.ownEnd);
  });
}
