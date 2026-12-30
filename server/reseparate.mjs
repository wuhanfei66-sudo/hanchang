// Restarting separation for songs that are not separated yet.
// Only derived audio is removed; the uploaded original, keys, lyrics and
// their timing data always survive so nothing needs to be uploaded again.
import fs from 'node:fs';
import path from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Original-mode songs in these states have not finished separation yet.
export const UNSEPARATED_STATUSES = new Set(['queued', 'processing', 'separating', 'failed', 'needs_key']);

export function needsSeparation(song) {
  if (!song || song.deleted_at || song.filename === 'desktop-audio') return false;
  if (song.source_mode === 'original') {
    return UNSEPARATED_STATUSES.has(song.status) || (song.status === 'ready' && !song.guide_ready);
  }
  // Existing-accompaniment uploads have no vocal stem. Administrators or members
  // can re-separate them: the uploaded audio becomes the original mix source.
  return song.source_mode === 'backing' && song.status === 'ready' && !song.guide_ready;
}

const DERIVED_FILES = [
  'separation-source.wav', 'separation-source.flac', 'decoded.audio',
  'backing.flac', 'backing.m4a', 'backing.s16',
  'guide.flac', 'guide.m4a', 'guide.s16',
  'reference-alignment.json',
  'backing-envelope.pcm', 'reference-envelope.pcm', 'lyric-activity.json',
];
const DERIVED_DIRS = ['separated', 'pitch-v1'];

// Invalidate the current attempt and return the song to the queue. Synchronous
// on purpose: no async gap may let the scheduler observe a half-reset song.
// Backup-only uploads switch to original mode so the standard pipeline treats
// their uploaded audio as the mix to separate into backing + guide.
export function resetSongSeparation({store, dataDir, helpers, song}) {
  if (!UUID.test(song.id)) throw new Error('歌曲编号无效');
  const root = path.resolve(dataDir);
  const folder = path.join(root, 'songs', song.id);
  // Drop helper leases/handoffs and the job file first. The server UVR worker
  // checks its lease (and the job identity) while running, so the old attempt
  // stops itself instead of publishing stale stems.
  helpers?.cancelSong(song.id);
  fs.rmSync(path.join(root, 'uvr-jobs', song.id + '.json'), {force:true});
  for (const name of DERIVED_FILES) fs.rmSync(path.join(folder, name), {force:true});
  for (const name of DERIVED_DIRS) fs.rmSync(path.join(folder, name), {recursive:true, force:true});
  store.run("UPDATE songs SET source_mode='original',status='queued',detail='已重新加入分离队列',retry_at=0,processing_retries=0,alignment_retries=0,guide_ready=0,reference=NULL WHERE id=? AND deleted_at IS NULL", song.id);
}
