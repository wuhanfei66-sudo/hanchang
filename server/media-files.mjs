import fs from 'node:fs';
import path from 'node:path';

export function flacHeader(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size < 42) return null;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(42);
      if (fs.readSync(fd, head, 0, 42, 0) < 42) return null;
      if (head.toString('ascii', 0, 4) !== 'fLaC' || (head[4] & 0x7f) !== 0) return null;
      const raw = head.readBigUInt64BE(18);
      const info = {
        rate: Number((raw >> 44n) & 0xFFFFFn),
        channels: Number((raw >> 41n) & 7n) + 1,
        bits: Number((raw >> 36n) & 31n) + 1,
        frames: Number(raw & ((1n << 36n) - 1n)),
        size: st.size,
      };
      if (!(info.frames > 0) || info.frames > 48000 * 1800) return null;
      return info;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

export function healthyFlac(file, {rate = null, channels = null, bits = 16} = {}) {
  const info = flacHeader(file);
  if (!info) return null;
  if (rate != null && info.rate !== rate) return null;
  if (channels != null && info.channels !== channels) return null;
  if (bits != null && info.bits !== bits) return null;
  return info;
}

export function wavHeader(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size < 44) return null;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(Math.min(65536, st.size));
      fs.readSync(fd, head, 0, head.length, 0);
      if (head.toString('ascii', 0, 4) !== 'RIFF' || head.readUInt32LE(4) !== st.size - 8 || head.toString('ascii', 8, 12) !== 'WAVE') return null;
      let pcm = false, format = null;
      for (let at = 12; at + 8 <= head.length;) {
        const type = head.toString('ascii', at, at + 4), length = head.readUInt32LE(at + 4);
        at += 8;
        if (type === 'fmt ' && length >= 16 && at + 16 <= head.length) {
          format = {tag:head.readUInt16LE(at), channels:head.readUInt16LE(at + 2), rate:head.readUInt32LE(at + 4), byteRate:head.readUInt32LE(at + 8), blockAlign:head.readUInt16LE(at + 12), bits:head.readUInt16LE(at + 14)};
          pcm = format.tag === 1 && format.channels === 2 && format.rate === 44100 && format.blockAlign === 4 && format.bits === 16;
        }
        if (type === 'data') {
          if (!pcm || !length || length % 4 || at + length !== st.size) return null;
          return {...format, frames:length / 4, dataOffset:at, dataSize:length, size:st.size};
        }
        at += length + (length % 2);
      }
      return null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

// Resolve the long-term reference file for a song. New lossless FLAC references
// win over their legacy WAV twin; user-uploaded reference files are untouched.
export function referencePath(song, folder = null) {
  if (!song) return null;
  const base = folder || (song.id && song.folder) || null;
  const candidates = [];
  if (song.reference) {
    const ref = song.reference;
    if (base && path.basename(ref) === 'separation-source.wav') candidates.push(path.join(base, 'separation-source.flac'));
    candidates.push(ref);
    if (base && path.resolve(path.dirname(ref)) === path.resolve(base)) candidates.push(path.join(base, 'separation-source.flac'));
  }
  if (base) {
    candidates.push(path.join(base, 'separation-source.flac'), path.join(base, 'separation-source.wav'));
  }
  for (const candidate of candidates) {
    try { if (candidate && fs.statSync(candidate).isFile()) return candidate; } catch {}
  }
  // Preserve the legacy contract for callers that manage the reference
  // themselves (tests and deferred uploads); existence is checked by consumers.
  return song.reference || null;
}

function m4aOk(file) {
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

export function healthyFinalTrack(folder, song, track) {
  const flac = healthyFlac(path.join(folder, track + '.flac'), {rate:48000, channels:2, bits:16});
  if (!flac) return false;
  if (song.duration > 0 && Math.abs(flac.frames / 48000 - song.duration) > 0.05) return false;
  if (!m4aOk(path.join(folder, track + '.m4a'))) return false;
  try {
    const s16 = fs.lstatSync(path.join(folder, track + '.s16'));
    if (!s16.isFile() || s16.isSymbolicLink() || s16.size !== flac.frames * 4) return false;
  } catch { /* S16 is an optional playback cache after migration. */ }
  return true;
}

function safeRegular(full, root) {
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const resolved = path.resolve(full), base = path.resolve(root) + path.sep;
    return resolved.startsWith(base) && path.dirname(path.resolve(full)).startsWith(base.slice(0, -1));
  } catch { return false; }
}

// Post-separation cleanup, called only after conversion integrity checks and
// database commit. Mirrors the verified maintenance cleanup rules.
export function cleanupIntermediates(folder, song, {reference = null, now = Date.now(), minAgeMs = 0} = {}) {
  const root = path.resolve(folder);
  const stats = {};
  let bytes = 0;
  const remove = (full, category) => {
    try {
      const st = fs.statSync(full);
      if (now - st.mtimeMs < minAgeMs) return;
      if (!safeRegular(full, root)) return;
      fs.unlinkSync(full);
      stats[category] = (stats[category] || 0) + 1;
      bytes += st.size;
    } catch {}
  };
  const backingOk = healthyFinalTrack(root, song, 'backing');
  const guideOk = !song.guide_ready || healthyFinalTrack(root, song, 'guide');
  if (!backingOk || !guideOk) return {removed:stats, bytes, skipped:'track-check'};
  const ref = reference || referencePath(song, root);
  const flacRef = healthyFlac(path.join(root, 'separation-source.flac'), {rate:44100, channels:2, bits:16});
  const stems = path.join(root, 'separated');
  try {
    const st = fs.lstatSync(stems);
    if (st.isDirectory() && !st.isSymbolicLink() && path.resolve(stems) === stems) {
      const pair = [path.join(stems, 'backing.wav'), path.join(stems, 'guide.wav')];
      const healthyPair = pair.every(t => { const w = wavHeader(t); return w && Math.abs(w.frames / 44100 - song.duration) <= 0.025; });
      if (healthyPair) {
        for (const t of pair) remove(t, 'converted_wav');
        remove(path.join(stems, 'worker-cache.json'), 'obsolete_marker');
      } else if (!pair.some(t => fs.existsSync(t))) {
        remove(path.join(stems, 'worker-cache.json'), 'obsolete_marker');
      }
      for (const name of fs.readdirSync(stems)) {
        if (!/^\.uvr-[a-zA-Z0-9_-]+$/.test(name)) continue;
        const dir = path.join(stems, name);
        try {
          const st2 = fs.lstatSync(dir);
          if (!st2.isDirectory() || st2.isSymbolicLink()) continue;
          const wavs = ['guide-unreduced.wav', 'guide-reduced.wav'].map(n => path.join(dir, n));
          if (wavs.some(t => fs.existsSync(t))) for (const t of wavs) remove(t, 'abandoned_wav');
          if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
        } catch {}
      }
    }
  } catch {}
  if (ref && fs.existsSync(ref)) {
    remove(path.join(root, 'decoded.audio'), 'decoder_temp');
    const lyrics = path.join(root, 'lyric-v2');
    try {
      const st = fs.lstatSync(lyrics);
      if (st.isDirectory() && !st.isSymbolicLink() && path.resolve(lyrics) === lyrics) {
        const pattern = /^(?:(?:pauses|single)-\d+-round-\d+-(?:vocal|original|reference)-\d+-\d+(?:-\d+)?|(?:vocal|original|reference)-[\d.]+-[\d.]+|deepseek-review\/row-\d+)\/reference\.wav$/;
        const walk = dir => {
          for (const name of fs.readdirSync(dir, {withFileTypes:true})) {
            const full = path.join(dir, name.name);
            if (name.isSymbolicLink()) continue;
            if (name.isDirectory()) walk(full);
            else if (name.name === 'reference.wav') {
              const rel = path.relative(lyrics, full).split(path.sep).join('/');
              if (pattern.test(rel)) remove(full, 'alignment_temp');
            }
          }
        };
        walk(lyrics);
      }
    } catch {}
  }
  if (flacRef && ref && path.resolve(ref) === path.resolve(root, 'separation-source.flac')) {
    const wav = path.join(root, 'separation-source.wav');
    if (fs.existsSync(wav)) {
      const info = wavHeader(wav);
      if (info && Math.abs(info.frames / 44100 - flacRef.frames / 44100) <= 0.001) remove(wav, 'prepared_wav');
    }
  }
  return {removed:stats, bytes};
}
