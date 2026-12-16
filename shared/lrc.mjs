const timestamp = '(\\d{1,4}):([0-5]?\\d)(?:[.:](\\d{1,3}))?';
const lineStamp = new RegExp('^\\[' + timestamp + '\\]');
const wordStamp = new RegExp('<' + timestamp + '>', 'g');
const metadata = /^\[[a-z#][\w-]*\s*:.*\]$/i;
export const creditLine=text=>/^\s*(?:作词|作曲|编曲|词曲|词|曲|制作人|制作|混音室?|母带(?:工作室)?|录音室?|和声编写|古筝|琵琶|小提琴|笛子|二胡|唢呐|人声编辑|和声|吉他|贝斯|鼓|监制|发行|出品|演唱|原唱|翻唱|词作者|曲作者|vocal(?:s)?|调校|封面|绘画|美术|策划|编写|混音师|音频编辑|制作统筹|企划|文案|作詞|編曲|编舞|演奏|作画|和音)\s*[:：/／]/iu.test(text);

function milliseconds(match) {
  return Number(match[1]) * 60000 + Number(match[2]) * 1000 + Number((match[3] || '').padEnd(3, '0'));
}

// The leading square-bracket tags name the instances of this line.
// Angle-bracket tags name the starts of the text that immediately follows.
function wordParts(body, lineStart) {
  let start = lineStart, index = 0;
  const words = [];
  for (const mark of body.matchAll(wordStamp)) {
    const end = milliseconds(mark);
    words.push({text: body.slice(index, mark.index), start, end});
    start = end;
    index = mark.index + mark[0].length;
  }
  const tagged = index > 0 && lineStart !== null;
  words.push({text: body.slice(index), start, end: null});
  const first = words.find(word => word.text.trim());
  const last = words.findLast(word => word.text.trim());
  if (!first) return {text: ''};
  first.text = first.text.trimStart();
  last.text = last.text.trimEnd();
  const kept = words.slice(words.indexOf(first), words.indexOf(last) + 1).filter(word => word.text);
  const text = kept.map(word => word.text).join('');
  return tagged && kept.every(word => word.start >= lineStart && (word.end === null || word.end >= word.start))
    ? {text, words: kept}
    : {text};
}

export function parseLrc(source, maxLines = 1000) {
  const rows = [], boundaries = new Set();
  let offset = 0, timed = false;
  for (const raw of source.replace(/^\uFEFF/, '').split(/\r\n?|\n/)) {
    let body = raw.trim();
    if (!body) continue;
    // CloudMusic embeds credit cards (including links) beside the timed
    // lyrics. Consume only the data fields, never markup, URIs or commands.
    if (body.startsWith('{')) {
      try {
        const card=JSON.parse(body);
        if(Number.isFinite(card.t)&&card.t>=0&&Array.isArray(card.c)){
          const value=card.c.map(c=>typeof c?.tx==='string'?c.tx:'').join('').trim();
          if(!value||creditLine(value))continue;
          const ms=Math.round(card.t);
          body='['+Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')+'.'+String(ms%1000).padStart(3,'0')+']'+value;
        }
      }catch{}
    }
    if (metadata.test(body)) {
      const match = /^\[offset\s*:\s*([+-]?\d{1,8})\s*\]$/i.exec(body);
      if (match) offset = Number(match[1]);
      continue;
    }
    const starts = [];
    let tag;
    while ((tag = lineStamp.exec(body))) {
      const time = milliseconds(tag);
      starts.push(time);
      boundaries.add(time);
      body = body.slice(tag[0].length).trimStart();
    }
    const start = starts[0] ?? null;
    const {text, words} = wordParts(body, start);
    if (!text || creditLine(text) || !/[\p{L}\p{N}]/u.test(text)) continue;
    if (starts.length) timed = true;
    for (const time of starts.length ? starts : [null]) {
      if (rows.length >= maxLines) throw new Error('歌词最多1000行');
      rows.push({text, time, words, shift: time === null ? 0 : time - start});
    }
  }
  if (!timed) return null;

  // Let an untimed line keep its position relative to the next timestamp.
  let next = Infinity;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].time !== null) next = rows[i].time;
    rows[i].order = next;
  }
  rows.sort((a, b) => a.order - b.order);
  const orderedTimes = [...boundaries].sort((a, b) => a - b);
  const nextTimes = new Map(orderedTimes.map((time, index) => [time, orderedTimes[index + 1]]));
  const seconds = ms => Math.max(0, ms - offset) / 1000;
  return rows.map(row => {
    const {time, text, words, shift} = row;
    if (time === null) return {text, time: null, lineOnly: true};
    const boundary = nextTimes.get(time) ?? Infinity;
    const segments = words?.map(word => {
      const start = word.start + shift;
      const end = word.end === null ? Math.max(start, Math.min(start + 600, boundary)) : word.end + shift;
      return {text: word.text, start: seconds(start), end: seconds(end), timingSource: 'lrc'};
    });
    const end = segments?.at(-1).end ?? (Number.isFinite(boundary) ? seconds(boundary) : null);
    return {text, time: seconds(time), end, manual: true, timingSource: 'lrc', ...(segments ? {segments} : {lineOnly: true})};
  });
}

export function decodeLyricText(buffer) {
  const bytes = new Uint8Array(buffer);
  const utf16le = bytes[0] === 0xff && bytes[1] === 0xfe;
  const utf16be = bytes[0] === 0xfe && bytes[1] === 0xff;
  const encodings = utf16le ? ['utf-16le'] : utf16be ? ['utf-16be'] : ['utf-8', 'gb18030'];
  for (const label of encodings) {
    try {
      const text = new TextDecoder(label, {fatal: true}).decode(bytes);
      if (!/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(text)) return text;
    } catch {}
  }
  throw new Error('无法读取歌词文件，请用 UTF-8 格式保存后重试');
}

export async function readLyricFile(file) {
  if (file.size > 128 * 1024) throw new Error('歌词文件不能超过 128 KB');
  const text = decodeLyricText(await file.arrayBuffer());
  if (new TextEncoder().encode(text).length >= 128 * 1024) throw new Error('歌词内容不能超过 128 KB');
  const timed = parseLrc(text);
  if (!text.trim() || !timed && /\.(?:lrc|alrc|irc)$/i.test(file.name)) {
    throw new Error('没有找到有效的 LRC 歌词时间戳');
  }
  return {text,timed};
}
