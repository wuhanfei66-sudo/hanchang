import fs from 'node:fs';
import {open, unlink, statfs} from 'node:fs/promises';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {check, id} from './store.mjs';

const MiB = 1024 * 1024;
const MAX_CLIP = 20 * MiB, MAX_BYTES = 100 * MiB, MAX_ITEMS = 20;
const CONCURRENT = 3, RESERVE = 512 * MiB;
const route = '/api/me/mic-clips';
const fields = 'id,name,size,created,type';
const validId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

// An MP4 brand alone doesn't imply an audio track. Seek past media payloads
// to inspect the track headers even when moov is stored at the end of a file.
async function mp4Audio(file,size) {
  const header = Buffer.alloc(16);
  let offset = 0;
  for (let n=0; n<32 && offset+16<=size; n++) {
    await file.read(header,0,16,offset);
    const length = header.readUInt32BE();
    const bytes = length===1 ? Number(header.readBigUInt64BE(8)) : length;
    if (bytes<8 || offset+bytes>size) return;
    if (header.toString('latin1',4,8)==='moov') {
      const tracks = Buffer.alloc(Math.min(bytes,16384));
      await file.read(tracks,0,tracks.length,offset);
      if (tracks.includes('soun')) return 'audio/mp4';
      return;
    }
    offset += bytes;
  }
}

// Only sniff a bounded prefix. Decoding and playout happen in the sender's
// browser; a file submission never spawns a transcoder or enters the song list.
async function audioType(file, size) {
  const data = Buffer.alloc(Math.min(size, 16384));
  await file.read(data, 0, data.length, 0);
  const has = (s, at=0) => data.toString('latin1', at, at+s.length) === s;
  if (size < 12) return;
  if (has('RIFF') && has('WAVE',8) && size >= 44 && data.includes('fmt ')) return 'audio/wav';
  if (has('fLaC') && size>42 && (data[4]&127)===0 && data.readUIntBE(5,3)===34) return 'audio/flac';
  if (has('OggS') && (data.includes('OpusHead') || data.includes('vorbis') || data.includes('FLAC'))) return 'audio/ogg';
  if (data.readUInt32BE() === 0x1a45dfa3 && data.includes('webm') &&
      (data.includes('A_OPUS') || data.includes('A_VORBIS'))) return 'audio/webm';
  if (has('ftyp',4) && data.readUInt32BE() >= 16 && data.readUInt32BE() <= size &&
      /^(?:M4A |M4B |isom|iso[2-9]|mp4[12]|dash|qt  )$/.test(data.toString('latin1',8,12))) return mp4Audio(file,size);
  let frame = data;
  if (has('ID3')) {
    // An ID3 tag may contain a large picture. Skip it without buffering it.
    if (data.subarray(6,10).some(n=>n>127)) return;
    const tag = data.subarray(6,10).reduce((n,b)=>n*128+b,0);
    const offset = tag + 10 + (data[3]===4 && (data[5]&16) ? 10 : 0);
    if (offset+4 > size) return;
    frame = Buffer.alloc(4);
    await file.read(frame,0,4,offset);
  }
  if (frame[0] !== 255) return;
  if ((frame[1]&0xf6)===0xf0 && (frame[2]&0x3c)<0x34) return 'audio/aac';
  if ((frame[1]&0xe6)===0xe2 && (frame[1]&0x18)!==8 && (frame[2]&12)!==12 &&
      (frame[2]>>4)>0 && (frame[2]>>4)<15) return 'audio/mpeg';
}

async function writeClip(req, filename, budget, length) {
  const handle = await open(filename,'wx+',0o600);
  try {
    let size = 0;
    // Destroying an IncomingMessage also resets the HTTP socket. Leave the
    // stream open for our 413 response when a chunked body exceeds the limit.
    for await (const chunk of req.iterator({destroyOnReturn:false})) {
      size += chunk.length;
      check(size<=budget,'录音过大或存储配额不足',413);
      await handle.writeFile(chunk);
    }
    check(size>0 && (length===null || size===length),'录音上传不完整');
    const type = await audioType(handle,size);
    check(type,'无法识别录音格式，请使用 MP3、M4A、AAC、WAV、OGG、FLAC 或 WebM 音频',415);
    return {size,type};
  } finally {
    await handle.close();
  }
}

// Accept the single byte ranges issued by audio players, including suffixes.
function byteRange(header, size) {
  if (!header) return {start:0,end:size-1};
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0,size-Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size-1,Number(match[2])) : size-1;
  return start<=end ? {start,end} : null;
}

export function installMicClips(app, {store,dataDir,limit}) {
  const dir = path.resolve(dataDir,'mic-clips');
  const configured = Number(process.env.HAN_CLIP_POOL_MIB || 2048);
  const pool = (Number.isSafeInteger(configured) && configured>0 ? configured : 2048)*MiB;
  const busy = new Set();
  const filename = key => path.join(dir,key);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  store.db.exec(`CREATE TABLE IF NOT EXISTS mic_clips(
    id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, type TEXT);
    CREATE INDEX IF NOT EXISTS mic_clips_owner ON mic_clips(owner,created);`);
  // The main server has exclusive ownership of this data directory. A zero
  // size reserves an ID before writing, and is never served or listed.
  for (const row of store.all('SELECT id FROM mic_clips WHERE size=0')) {
    try { if (validId.test(row.id)) fs.rmSync(filename(row.id),{force:true}); }
    catch { continue; } // Keep the marker for the next restart.
    store.run('DELETE FROM mic_clips WHERE id=? AND size=0',row.id);
  }
  function owner(req,res) {
    res.set('Cache-Control','private, no-store');
    check(req.user?.id,'请先登录',401);
    return req.user.id;
  }
  function owned(req,res) {
    const uid = owner(req,res);
    const row = validId.test(req.params.id) &&
      store.get('SELECT '+fields+' FROM mic_clips WHERE id=? AND owner=? AND size>0',req.params.id,uid);
    check(row,'录音不存在',404);
    return row;
  }
  app.get(route,(req,res)=>{
    const uid = owner(req,res);
    const items = store.all('SELECT '+fields+' FROM mic_clips WHERE owner=? AND size>0 ORDER BY created DESC,id',uid);
    res.json({items});
  });
  app.post(route,async(req,res)=>{
    const uid = owner(req,res);
    limit('mic-clips:'+uid,30);
    const name = req.query.name;
    check(typeof name==='string' && name.trim().length>0 && name.length<=180 &&
      !/[\x00-\x1f\x7f/\\]/.test(name),'录音名称无效，请使用不含路径的文件名');
    check(/^application\/octet-stream(?:;|$)/i.test(req.get('Content-Type')||''),'请上传录音文件',415);
    const length = req.get('Content-Length')===undefined ? null : Number(req.get('Content-Length'));
    check(length===null || (Number.isSafeInteger(length) && length>0),'录音长度无效');
    check(length===null || length<=MAX_CLIP,'每段录音最大为 20 MiB',413);
    check(!busy.has(uid) && busy.size<CONCURRENT,'录音上传繁忙，请稍后重试',429);
    busy.add(uid);
    const item = {id:id(),name:name.trim(),created:Date.now()};
    const file = filename(item.id);
    let reserved = false;
    try {
      const space = await statfs(dir);
      const available = space.bavail*space.bsize - RESERVE - (busy.size-1)*MAX_CLIP;
      const used = store.get('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes FROM mic_clips WHERE owner=? AND size>0',uid);
      check(used.n<MAX_ITEMS,'最多保留 20 段录音，请先删除旧录音',409);
      const personal = MAX_BYTES-used.bytes;
      check(personal>0 && (length===null || length<=personal),'个人录音容量上限为 100 MiB，请先删除旧录音',413);
      const total = store.get('SELECT COALESCE(SUM(size),0) AS bytes FROM mic_clips').bytes;
      const budget = Math.min(MAX_CLIP,personal,available,pool-total);
      check(budget>0 && (length===null || length<=budget),'服务器录音空间不足，请先清理录音',507);
      store.run('INSERT INTO mic_clips(id,owner,name,created) VALUES(?,?,?,?)',item.id,uid,item.name,item.created);
      reserved = true;
      Object.assign(item,await writeClip(req,file,budget,length));
      // Another account could have finished uploading during the stream.
      check(store.get('SELECT COALESCE(SUM(size),0) AS bytes FROM mic_clips').bytes+item.size<=pool,
        '服务器录音空间不足，请先清理录音',507);
      store.run('UPDATE mic_clips SET size=?,type=? WHERE id=?',item.size,item.type,item.id);
      reserved = false;
      res.json({item});
    } catch (err) {
      if (!req.destroyed && !req.readableEnded) req.resume();
      if (reserved) {
        // Keep the zero-sized marker for startup cleanup if unlink fails.
        try {
          if (err.code!=='EEXIST') await fs.promises.rm(file,{force:true});
          store.run('DELETE FROM mic_clips WHERE id=? AND size=0',item.id);
        } catch { /* May be shutting down. */ }
      }
      if (err.status) throw err;
      check(false,'录音未能保存，请稍后重试',err.code==='ENOSPC'?507:500);
    } finally {
      busy.delete(uid);
    }
  });
  app.get(route+'/:id',async(req,res)=>{
    const row = owned(req,res), range = req.get('Range');
    const part = byteRange(range,row.size);
    res.set('Accept-Ranges','bytes');
    if (!part) return res.status(416).set('Content-Range','bytes */'+row.size).end();
    const file = await open(filename(row.id),'r').catch(()=>null);
    check(file,'录音不存在',404);
    try {
      const {start,end} = part;
      if (range) res.status(206).set('Content-Range',`bytes ${start}-${end}/${row.size}`);
      res.set('Content-Type',row.type).set('Content-Length',String(end-start+1));
      if (req.method==='HEAD') return res.end();
      await pipeline(file.createReadStream({...part,autoClose:false}),res);
    } catch (err) {
      // Audio players routinely cancel an in-flight range when seeking.
      if (err.code!=='ERR_STREAM_PREMATURE_CLOSE' && err.code!=='ECONNRESET') throw err;
    } finally {
      await file.close();
    }
  });
  app.delete(route+'/:id',async(req,res)=>{
    const row = owned(req,res);
    try { await unlink(filename(row.id)); }
    catch (err) { check(err.code==='ENOENT','录音正在使用，请稍后删除',409); }
    store.run('DELETE FROM mic_clips WHERE id=? AND owner=?',row.id,req.user.id);
    res.json({ok:true});
  });
}
