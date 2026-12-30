import fs from 'node:fs';
import path from 'node:path';

export const validSemitones = value => Number.isInteger(value) && value >= -6 && value <= 6;

export function songAudioDir(dataDir, songId, semitones = 0) {
  const base = path.join(dataDir, 'songs', songId);
  return semitones ? path.join(base, 'pitch-v1', String(semitones)) : base;
}

function complete(directory,song) {
  try {
    const samples = Math.round(song.duration * 48000);
    if (samples <= 0 || fs.readFileSync(path.join(directory,'ready'), 'utf8') !== String(samples)) return false;
    const size = name => {
      const entry = fs.statSync(path.join(directory, name));
      return entry.isFile() ? entry.size : 0;
    };
    for (const t of song.guide_ready ? ['backing','guide'] : ['backing']) {
      if (size(t+'.s16') !== samples * 4 || size(t+'.m4a') === 0) return false;
    }
    return size('backing.flac') > 0;
  } catch { return false; }
}

export class PitchTracks {
  constructor(dataDir, command, {trackCache=null, guard=null}={}) {
    this.dataDir = dataDir;
    this.command = command;
    this.trackCache = trackCache;
    this.guard = guard;
    this.pending = null;
  }

  async prepare(song, semitones) {
    if (!semitones) return;
    const directory = songAudioDir(this.dataDir, song.id, semitones);
    if (complete(directory,song)) return;
    if (this.pending) {
      if (this.pending.directory === directory) return this.pending.job;
      throw Object.assign(new Error('另一首歌正在准备升降调，请稍候'), {status: 409});
    }
    const job = this.render(song, semitones, directory);
    this.pending = {directory, job};
    try {
      await job;
    } finally {
      this.pending = null;
    }
  }

  async render(song, semitones, directory) {
    const source = songAudioDir(this.dataDir, song.id);
    const tracks = song.guide_ready ? ['backing', 'guide'] : ['backing'];
    const samples = Math.round(song.duration * 48000);
    const reserveBytes = tracks.length * samples * 13;
    const capacity = fs.statfsSync(this.dataDir);
    if (capacity.bavail * capacity.bsize < 1024 ** 3 + reserveBytes ||
        (this.guard && !this.guard.canReserve(reserveBytes))) {
      throw Object.assign(new Error('服务器正在整理空间，变调伴奏将在空间恢复后自动继续'), {status: 507, code:'LOW_DISK'});
    }
    if (this.trackCache) await this.trackCache.ensure(song, 0, tracks, {priority:'background'});
    const pin = this.trackCache?.pin(song.id, 0) || null;
    fs.mkdirSync(path.dirname(directory), {recursive: true});
    const temporary = fs.mkdtempSync(path.join(path.dirname(directory), '.render-'));
    const pitch = 2 ** (semitones / 12);
    const run = args => this.command(process.platform === 'win32' ? 'ffmpeg' : 'nice', [
      ...(process.platform === 'win32' ? [] : ['-n', '10', 'ffmpeg']),
      '-nostdin', '-v', 'error', '-threads', '1', '-filter_threads', '1', ...args,
    ], 180000);
    try {
      for (const track of tracks) {
        const pcm = path.join(temporary, track + '.s16');
        await run(['-f', 's16le', '-ar', '48000', '-ac', '2', '-i', path.join(source, track + '.s16'),
          '-af', `rubberband=tempo=1:pitch=${pitch}:channels=together:formant=preserved,apad,atrim=end_sample=${samples}`,
          '-c:a', 'pcm_s16le', '-f', 's16le', pcm]);
        if (fs.statSync(pcm).size !== samples * 4) throw new Error('变调后的音轨长度不一致');
        await run(['-f', 's16le', '-ar', '48000', '-ac', '2', '-i', pcm,
          '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path.join(temporary, track + '.m4a')]);
        if (track === 'backing') {
          await run(['-f', 's16le', '-ar', '48000', '-ac', '2', '-i', pcm,
            '-c:a', 'flac', path.join(temporary, 'backing.flac')]);
        }
      }
      fs.writeFileSync(path.join(temporary, 'ready'), String(samples));
      if (!complete(temporary,song)) throw new Error('转调文件不完整');
      if (fs.existsSync(directory)) {
        // Change derived tracks only. If interrupted, the missing marker
        // ensures a future request will try again.
        fs.rmSync(path.join(directory,'ready'), {force:true});
        for (const file of fs.readdirSync(temporary).filter(f=>f!=='ready').concat('ready')) {
          fs.renameSync(path.join(temporary,file),path.join(directory,file));
        }
      } else fs.renameSync(temporary, directory);
    } catch (error) {
      if (complete(directory,song)) return;
      console.warn('转调失败', song.id, error.message);
      throw Object.assign(new Error(error.code === 'LOW_DISK' ? error.message : '变调音轨暂未准备好，可重试或选择原调'), {status: 503, code:error.code});
    } finally {
      if (pin) this.trackCache?.unpin(pin);
      fs.rmSync(temporary, {recursive: true, force: true});
    }
  }
}
