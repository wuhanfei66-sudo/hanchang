import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {songAudioDir} from './pitch.mjs';
import {lowDiskError, LOW_WATERMARK, RESUME_WATERMARK} from './storage-guard.mjs';

const MAX_FRAMES = 48000 * 1800;

export function flacInfo(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(42);
      const n = fs.readSync(fd, head, 0, 42, 0);
      if (n < 42 || head.toString('ascii', 0, 4) !== 'fLaC' || (head[4] & 0x7f) !== 0) return null;
      const raw = head.readBigUInt64BE(18);
      const info = {
        rate: Number((raw >> 44n) & 0xFFFFFn),
        channels: Number((raw >> 41n) & 7n) + 1,
        bits: Number((raw >> 36n) & 31n) + 1,
        frames: Number(raw & ((1n << 36n) - 1n)),
      };
      info.size = fs.statSync(file).size;
      if (info.rate !== 48000 || info.channels !== 2 || info.bits !== 16 || !(info.frames > 0) || info.frames > MAX_FRAMES) return null;
      return info;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function m4aHealthy(file) {
  try {
    const st = fs.statSync(file);
    if (st.size <= 4096) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(4096);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      return n >= 8 && head.toString('ascii', 4, 8) === 'ftyp' && head.subarray(8, n).includes(Buffer.from('moov'));
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

function regularFile(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return st;
  } catch { return null; }
}

function digestFile(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      hash.update(buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

export class TrackCache {
  constructor({dataDir, store, guard, capBytes = Number(process.env.HAN_TRACK_CACHE_MIB || 2048) * 1024 ** 2, ffmpeg = 'ffmpeg', now = () => Date.now()}) {
    this.dataDir = path.resolve(dataDir);
    this.store = store;
    this.guard = guard;
    this.capBytes = capBytes;
    this.ffmpeg = ffmpeg;
    this.now = now;
    this.storageDir = path.join(this.dataDir, 'storage');
    this.stateFile = path.join(this.storageDir, 'track-cache.json');
    fs.mkdirSync(this.storageDir, {recursive:true, mode:0o700});
    this.state = this.loadState();
    this.inflight = new Map();
    this.queue = Promise.resolve();
    this.pins = new Map();
    this.cleaning = false;
    this.timer = setInterval(() => { this.maintenance().catch(error => console.warn('播放缓存整理:', error.code || error.message)); }, 60000);
    this.timer.unref();
  }

  loadState() {
    try {
      const value = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (value && typeof value === 'object' && value.entries && typeof value.entries === 'object') return value;
    } catch {}
    return {version:1, entries:{}};
  }

  saveState() {
    const temp = this.stateFile + '.next-' + process.pid;
    try {
      fs.writeFileSync(temp, JSON.stringify(this.state), {mode:0o600});
      fs.renameSync(temp, this.stateFile);
    } catch {}
  }

  close() {
    clearInterval(this.timer);
    this.saveState();
  }

  key(songId, track) { return songId + ':' + track; }

  dir(song, semitones = 0) { return songAudioDir(this.dataDir, song.id, semitones); }

  pathFor(song, track, semitones = 0) {
    return path.join(this.dir(song, semitones), track + '.s16');
  }

  flacFor(song, track) {
    return path.join(this.dir(song, 0), track + '.flac');
  }

  // A track is cacheable only when its lossless FLAC is complete and its M4A
  // streaming copy exists. The decoded PCM size must exactly match FLAC frames.
  inspect(song, track) {
    const result = {songId:song.id, track, path:this.pathFor(song, track), flac:this.flacFor(song, track), cacheable:false, exists:false, healthy:false, frames:0, bytes:0};
    const info = flacInfo(result.flac);
    const stat = regularFile(result.path);
    result.exists = !!stat;
    if (stat) result.bytes = stat.size;
    if (!info) return result;
    if (song.duration > 0 && Math.abs(info.frames / 48000 - song.duration) > 0.05) return result;
    if (!m4aHealthy(path.join(this.dir(song, 0), track + '.m4a'))) return result;
    result.cacheable = true;
    result.frames = info.frames;
    result.expected = info.frames * 4;
    result.healthy = !!stat && stat.size === result.expected;
    return result;
  }

  touch(songId, track, bytes) {
    const key = this.key(songId, track);
    const prior = this.state.entries[key] || {};
    this.state.entries[key] = {songId, track, bytes, uses:(prior.uses || 0) + 1, lastUsed:this.now()};
    this.touchDirty = true;
    if (!this.saveTimer) {
      this.saveTimer = setTimeout(() => { this.saveTimer = null; if (this.touchDirty) { this.touchDirty = false; this.saveState(); } }, 5000);
      this.saveTimer.unref();
    }
  }

  pinnedSongs() {
    const set = new Set();
    for (const pin of this.pins.values()) set.add(pin.songId);
    return set;
  }

  // True when every required S16 file is present and valid, either as a
  // rebuildable cache track or as a legacy-only track without FLAC.
  ready(song) {
    if (!song || song.filename === 'desktop-audio') return true;
    const tracks = song.guide_ready ? ['backing', 'guide'] : ['backing'];
    const legacy = Math.round(song.duration * 48000) * 4;
    return tracks.every(track => {
      const spec = this.inspect(song, track);
      if (spec.cacheable) return spec.healthy;
      // Legacy songs without FLAC keep their S16 as the only playable track.
      return spec.exists;
    });
  }

  pin(songId, semitones = 0) {
    const token = randomUUID();
    this.pins.set(token, {songId, semitones, at:this.now()});
    this.touch(songId, 'pin', 0);
    return token;
  }

  unpin(token) {
    return this.pins.delete(token);
  }

  // Decodes are serialized outside the audio thread and deduplicated by key.
  async ensureTrack(song, track, {priority = 'background'} = {}) {
    const spec = this.inspect(song, track);
    if (spec.healthy) { this.touch(song.id, track, spec.bytes); return spec.path; }
    if (!spec.cacheable) {
      if (spec.exists && spec.bytes === Math.round(song.duration * 48000) * 4) return spec.path;
      const error = new Error('这首歌的无损音轨暂不可用，请稍后重试');
      error.code = 'TRACK_UNAVAILABLE'; error.status = 503;
      throw error;
    }
    const key = this.key(song.id, track);
    if (this.inflight.has(key)) return this.inflight.get(key);
    const job = this.queue.then(() => this.decode(song, track, spec, priority));
    this.queue = job.catch(() => {});
    this.inflight.set(key, job);
    try { return await job; } finally { this.inflight.delete(key); }
  }

  async ensure(song, semitones = 0, tracks = null, options = {}) {
    if (!song || song.filename === 'desktop-audio') return [];
    if (semitones) {
      // Upright/down-pitched tracks are generated as a complete variant by
      // PitchTracks; they keep their own S16 and are validated before playback.
      const needed = tracks || (song.guide_ready ? ['backing', 'guide'] : ['backing']);
      const dir = this.dir(song, semitones);
      return needed.map(track => {
        const file = path.join(dir, track + '.s16');
        const stat = regularFile(file);
        if (!stat || stat.size !== Math.round(song.duration * 48000) * 4) throw Object.assign(new Error('变调音轨正在准备，请稍候'), {status:409, deferred:true});
        this.touch(song.id, track, stat.size);
        return file;
      });
    }
    const needed = tracks || (song.guide_ready ? ['backing', 'guide'] : ['backing']);
    const result = [];
    for (const track of needed) result.push(await this.ensureTrack(song, track, options));
    return result;
  }

  decode(song, track, spec, priority) {
    // Re-check after waiting in the decode queue: another request may have won.
    const again = this.inspect(song, track);
    if (again.healthy) { this.touch(song.id, track, again.bytes); return Promise.resolve(again.path); }
    if (!again.cacheable) return Promise.reject(Object.assign(new Error('无损音轨源缺失，无法恢复缓存'), {status:503}));
    if (again.exists) {
      // Corrupt / truncated cache files are safe to rebuild; pinned files are not touched.
      if (this.pinnedSongs().has(song.id)) return Promise.reject(Object.assign(new Error('正在使用的音轨缓存校验失败'), {status:503}));
      try { fs.unlinkSync(again.path); } catch {}
    }
    const lease = this.guard.reserve('track-decode:' + song.id + ':' + track, again.expected + 4 * 1024 ** 2, {ttl:120000, emergency:priority === 'playback', note:'decode s16 cache'});
    if (!lease) {
      this.guard.setCleaning();
      return Promise.reject(lowDiskError('播放缓存空间不足，等待服务器整理空间'));
    }
    const temp = path.join(this.dir(song, 0), '.' + track + '.s16.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp');
    return this.runDecode(again.flac, temp, again.expected).then(() => {
      const stat = regularFile(temp);
      if (!stat || stat.size !== again.expected) throw new Error('decoded size mismatch');
      fs.renameSync(temp, again.path);
      this.touch(song.id, track, stat.size);
      return again.path;
    }).catch(error => {
      try { fs.rmSync(temp, {force:true}); } catch {}
      if (error && error.status) throw error;
      throw Object.assign(new Error('播放音轨缓存生成失败，将自动重试'), {status:503, cause:error});
    }).finally(() => { this.guard.release(lease.id); });
  }

  runDecode(flac, temp, expected) {
    const args = ['-nostdin', '-v', 'error', '-threads', '1', '-i', flac, '-map', '0:a:0', '-f', 's16le', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-y', temp];
    const exe = process.platform === 'win32' ? this.ffmpeg : 'nice';
    const fullArgs = process.platform === 'win32' ? args : ['-n', '10', this.ffmpeg, ...args];
    return new Promise((resolve, reject) => {
      let stderr = '';
      const child = spawn(exe, fullArgs, {stdio:['ignore', 'ignore', 'pipe']});
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 120000);
      child.stderr.on('data', block => { if (stderr.length < 4000) stderr += block; });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error((stderr || 'ffmpeg failed').slice(0, 200)));
      });
    });
  }

  listCache() {
    const result = [];
    if (!this.store) return result;
    let rows = [];
    try { rows = this.store.all("SELECT id,duration,guide_ready,status FROM songs WHERE deleted_at IS NULL AND status IN ('ready','aligning') AND COALESCE(filename,'')<>'desktop-audio'"); } catch { return result; }
    for (const song of rows) {
      const tracks = song.guide_ready ? ['backing', 'guide'] : ['backing'];
      for (const track of tracks) {
        const spec = this.inspect(song, track);
        if (!spec.exists) continue;
        const entry = this.state.entries[this.key(song.id, track)];
        let mtime = this.now();
        try { mtime = fs.statSync(spec.path).mtimeMs; } catch {}
        result.push({...spec, lastUsed:entry?.lastUsed || mtime, pinned:this.pinnedSongs().has(song.id), active:this.inflight.has(this.key(song.id, track))});
      }
    }
    return result;
  }

  cacheBytes() {
    return this.listCache().reduce((sum, item) => sum + (item.exists ? item.bytes : 0), 0);
  }

  activeSongs() {
    const active = new Set(this.pinnedSongs());
    try {
      for (const row of this.store.all("SELECT DISTINCT song FROM performances WHERE status IN ('singing','preparing','paused')")) active.add(row.song);
    } catch {}
    return active;
  }

  async evict({targetBytes = null, targetFree = null, dryRun = false, force = false, protect = new Set()} = {}) {
    const entries = this.listCache().filter(item => item.cacheable && item.exists);
    const active = this.activeSongs();
    for (const songId of protect) active.add(songId);
    const grace = force ? 0 : 10 * 60 * 1000;
    const now = this.now();
    entries.sort((a, b) => a.lastUsed - b.lastUsed);
    let total = entries.reduce((sum, item) => sum + item.bytes, 0);
    let freed = 0;
    const evicted = [];
    let skippedPinned = 0;
    const limitBytes = targetBytes ?? null;
    for (const item of entries) {
      const freeShort = targetFree != null && this.guard.stat().free + freed < targetFree;
      const capOver = limitBytes != null && total > limitBytes;
      if (!freeShort && !capOver) break;
      if (item.pinned || item.active || active.has(item.songId) || this.inflight.has(this.key(item.songId, item.track))) { skippedPinned++; continue; }
      if (!force && now - item.lastUsed < grace) { skippedPinned++; continue; }
      if (!dryRun) {
        try {
          const full = path.resolve(item.path);
          const base = path.resolve(this.dataDir, 'songs') + path.sep;
          if (!full.startsWith(base) || !regularFile(full)) continue;
          fs.unlinkSync(full);
        } catch { continue; }
        delete this.state.entries[this.key(item.songId, item.track)];
      }
      total -= item.bytes;
      freed += item.bytes;
      evicted.push({song:item.songId, track:item.track, bytes:item.bytes});
    }
    if (!dryRun) this.saveState();
    return {freed, evicted, remaining:total, skippedPinned, dryRun};
  }

  async cleanForSpace() {
    const state = this.guard.state();
    this.guard.setCleaning(this.now() + 120000);
    const result = await this.evict({targetFree:RESUME_WATERMARK, force:true});
    this.logEvent({action:'evict-track-cache', freed:result.freed, files:result.evicted.length, reason:'low-space', mode:state.mode});
    return result;
  }

  logEvent(event) {
    try {
      fs.mkdirSync(this.storageDir, {recursive:true, mode:0o700});
      fs.appendFileSync(path.join(this.storageDir, 'events.jsonl'), JSON.stringify({at:this.now(), ...event}) + '\n', {mode:0o600});
    } catch {}
  }

  async maintenance() {
    if (this.cleaning) return;
    this.cleaning = true;
    try {
      const state = this.guard.state();
      if (state.mode === 'low' || state.disk.free < LOW_WATERMARK) {
        await this.cleanForSpace();
      } else {
        const result = await this.evict({targetBytes:this.capBytes});
        if (result.freed) this.logEvent({action:'evict-track-cache', freed:result.freed, files:result.evicted.length, reason:'capacity'});
      }
    } finally { this.cleaning = false; }
  }

  // Used by migration verification before deleting a legacy S16 file.
  verifyExact(song, track) {
    const spec = this.inspect(song, track);
    if (!spec.cacheable || !spec.exists) return {ok:false, reason:'not-cacheable'};
    const raw = fs.readFileSync(spec.path);
    if (raw.length !== spec.expected) return {ok:false, reason:'size'};
    return {ok:true, sha256:createHash('sha256').update(raw).digest('hex'), frames:spec.frames, bytes:spec.bytes};
  }
}
