import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store, id} from '../server/store.mjs';
import {Jobs} from '../server/jobs.mjs';
import {lowDiskError, StorageGuard, MIN_FREE, LOW_WATERMARK, RESUME_WATERMARK} from '../server/storage-guard.mjs';
import {TrackCache, flacInfo} from '../server/track-cache.mjs';
import {cleanupIntermediates, referencePath, wavHeader} from '../server/media-files.mjs';
import {cachedMaster, RECORD_ALGORITHM} from '../server/record-cache.mjs';
import {createServer} from '../server/index.mjs';

const GIB = 1024 ** 3;
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return dir;
}
function rm(dir) { try { fs.rmSync(dir, {recursive:true, force:true}); } catch {} }

function flacBytes(frames, rate = 48000, channels = 2, bits = 16) {
  const head = Buffer.alloc(42);
  head.write('fLaC', 0, 'ascii');
  head[4] = 0x00;
  head.writeUIntBE(34, 5, 3);
  const raw = (BigInt(rate) << 44n) | (BigInt(channels - 1) << 41n) | (BigInt(bits - 1) << 36n) | BigInt(frames);
  head.writeBigUInt64BE(raw, 18);
  return Buffer.concat([head, Buffer.alloc(64)]);
}
function m4aBytes() {
  const b = Buffer.alloc(5000);
  b.write('ftyp', 4, 'ascii');
  b.write('moov', 100, 'ascii');
  return b;
}
function wavBytes(frames, rate = 44100) {
  const b = Buffer.alloc(44 + frames * 4);
  b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVE', 8, 'ascii');
  b.write('fmt ', 12, 'ascii'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii'); b.writeUInt32LE(frames * 4, 40);
  return b;
}

test('StorageGuard hysteresis and shared reservations avoid overcommitting disk', () => {
  const root = tempDir('han-guard-');
  const guard = new StorageGuard(root);
  try {
    let free = 4.0 * GIB;
    guard.stat = () => ({total:40 * GIB, free, used:40 * GIB - free, percent:80});
    let state = guard.state();
    assert.equal(state.mode, 'normal');
    free = 3.4 * GIB;
    state = guard.state();
    assert.equal(state.mode, 'low');
    const lowSince = state.lowSince;
    assert(lowSince > 0);
    free = 4.2 * GIB;
    state = guard.state();
    assert.equal(state.mode, 'low', 'hysteresis keeps low mode below resume watermark');
    assert.equal(state.lowSince, lowSince);
    free = 4.6 * GIB;
    assert.equal(guard.state().mode, 'normal');
    free = 4.0 * GIB;
    const first = guard.reserve('test', 0.4 * GIB, {ttl:60000});
    assert(first);
    assert.equal(guard.reserve('test', 0.2 * GIB, {ttl:60000}), null, 'second reservation would cross low watermark');
    guard.release(first.id);
    const second = guard.reserve('test', 0.2 * GIB, {ttl:60000});
    assert(second);
    guard.release(second.id);
    free = 3.2 * GIB;
    assert.equal(guard.reserve('test', 0.1 * GIB, {ttl:60000}), null);
    assert(guard.reserve('playback', 0.1 * GIB, {ttl:60000, emergency:true}), 'emergency playback still keeps 3 GiB hard reserve');
    free = 2.9 * GIB;
    assert.equal(guard.reserve('playback', 0.1 * GIB, {ttl:60000, emergency:true}), null);
    assert(MIN_FREE < LOW_WATERMARK && LOW_WATERMARK < RESUME_WATERMARK);
  } finally { guard.close(); rm(root); }
});

test('TrackCache decodes once, repairs corruption, pins playback, evicts LRU and recovers failures', async () => {
  const root = tempDir('han-cache-');
  const store = new Store(root);
  const guard = new StorageGuard(root);
  const frames = 4800;
  const songId = randomUUID();
  const song = {id:songId, duration:frames / 48000, guide_ready:1, filename:'song.mp3', status:'ready'};
  const folder = path.join(root, 'songs', songId);
  fs.mkdirSync(folder, {recursive:true});
  store.run("INSERT INTO songs(id,party,owner,title,status,original,filename,duration,created,source_mode,guide_ready) VALUES(?,?,?,?,?,?,?,?,?,?,1)",
    songId, null, null, '测试', 'ready', path.join(folder, 'original.mp3'), 'song.mp3', song.duration, Date.now(), 'original');
  for (const track of ['backing', 'guide']) {
    fs.writeFileSync(path.join(folder, track + '.flac'), flacBytes(frames));
    fs.writeFileSync(path.join(folder, track + '.m4a'), m4aBytes());
  }
  const cache = new TrackCache({dataDir:root, store, guard, capBytes:frames * 4 * 2});
  let decodes = 0;
  cache.runDecode = async (flac, temp, expected) => {
    decodes++;
    await new Promise(resolve => setTimeout(resolve, 20));
    fs.writeFileSync(temp, Buffer.alloc(expected, flac.includes('backing') ? 7 : 9));
  };
  try {
    const inspect = cache.inspect(song, 'backing');
    assert.equal(inspect.cacheable, true);
    assert.equal(inspect.healthy, false);
    assert.equal(cache.ready(song), false);
    const results = await Promise.all([
      cache.ensureTrack(song, 'backing'),
      cache.ensureTrack(song, 'backing'),
      cache.ensureTrack(song, 'backing', {priority:'playback'}),
    ]);
    assert.equal(decodes, 1, 'concurrent requests for one track share one decode');
    assert.equal(new Set(results).size, 1);
    assert.equal(fs.statSync(results[0]).size, frames * 4);
    assert.equal(fs.readFileSync(results[0])[10], 7);
    await cache.ensure(song, 0);
    assert.equal(decodes, 2);
    assert.equal(cache.ready(song), true);
    // Corrupt cache auto-recovers, temp file is renamed atomically.
    fs.writeFileSync(results[0], Buffer.from('broken'));
    await cache.ensureTrack(song, 'backing');
    assert.equal(decodes, 3);
    assert.equal(fs.statSync(results[0]).size, frames * 4);
    // Failed decode leaves neither target nor temp file; a later retry succeeds.
    fs.unlinkSync(path.join(folder, 'guide.s16'));
    cache.runDecode = async () => { throw new Error('synthetic decode failure'); };
    await assert.rejects(cache.ensureTrack(song, 'guide'));
    assert.equal(fs.existsSync(path.join(folder, 'guide.s16')), false);
    assert.equal(fs.readdirSync(folder).some(n => n.endsWith('.tmp')), false);
    cache.runDecode = async (flac, temp, expected) => { decodes++; fs.writeFileSync(temp, Buffer.alloc(expected, 9)); };
    await cache.ensureTrack(song, 'guide');
    // Pinning protects the playing song; unpinned cold entries are evicted.
    const token = cache.pin(songId);
    const evictedWhilePinned = await cache.evict({targetBytes:0, force:true});
    assert.equal(evictedWhilePinned.freed, 0);
    assert.equal(cache.ready(song), true);
    cache.unpin(token);
    const evicted = await cache.evict({targetBytes:0, force:true});
    assert.equal(evicted.evicted.length, 2);
    assert.equal(cache.ready(song), false);
    await cache.ensure(song, 0, null, {priority:'background'});
    assert.equal(cache.ready(song), true);
    assert.equal(flacInfo(path.join(folder, 'backing.flac')).frames, frames);
  } finally { cache.close(); guard.close(); store.close(); rm(root); }
});

test('reference resolution prefers lossless FLAC and intermediate cleanup is integrity guarded', () => {
  const root = tempDir('han-media-');
  const songId = randomUUID();
  const folder = path.join(root, 'songs', songId);
  fs.mkdirSync(path.join(folder, 'separated'), {recursive:true});
  fs.mkdirSync(path.join(folder, 'lyric-v2', 'pauses-0-round-1-vocal-0-1-0'), {recursive:true});
  const frames = 48000;
  const song = {id:songId, duration:1, guide_ready:1, source_mode:'original', reference:path.join(folder, 'separation-source.wav')};
  for (const track of ['backing', 'guide']) {
    fs.writeFileSync(path.join(folder, track + '.flac'), flacBytes(frames));
    fs.writeFileSync(path.join(folder, track + '.m4a'), m4aBytes());
    fs.writeFileSync(path.join(folder, track + '.s16'), Buffer.alloc(frames * 4));
    fs.writeFileSync(path.join(folder, 'separated', track + '.wav'), wavBytes(44100));
  }
  fs.writeFileSync(path.join(folder, 'separated', 'worker-cache.json'), '{}');
  fs.writeFileSync(path.join(folder, 'decoded.audio'), 'decoded');
  const slice = path.join(folder, 'lyric-v2', 'pauses-0-round-1-vocal-0-1-0', 'reference.wav');
  fs.writeFileSync(slice, 'temp');
  const flacRef = path.join(folder, 'separation-source.flac');
  fs.writeFileSync(flacRef, flacBytes(44100, 44100));
  fs.writeFileSync(path.join(folder, 'separation-source.wav'), wavBytes(44100));
  assert.equal(referencePath(song, folder), flacRef);
  assert.equal(wavHeader(path.join(folder, 'separation-source.wav')).frames, 44100);
  const cleaned = cleanupIntermediates(folder, song, {reference:flacRef});
  assert.equal(cleaned.removed.converted_wav, 2);
  assert.equal(cleaned.removed.obsolete_marker, 1);
  assert.equal(cleaned.removed.decoder_temp, 1);
  assert.equal(cleaned.removed.alignment_temp, 1);
  assert.equal(cleaned.removed.prepared_wav, 1);
  assert(fs.existsSync(flacRef));
  assert(fs.existsSync(path.join(folder, 'backing.flac')));
  assert.equal(fs.existsSync(path.join(folder, 'separation-source.wav')), false);
  // If final tracks fail integrity checks nothing is removed.
  fs.writeFileSync(path.join(folder, 'backing.flac'), Buffer.from('not-a-flac'));
  fs.writeFileSync(path.join(folder, 'separated', 'backing.wav'), wavBytes(44100));
  const blocked = cleanupIntermediates(folder, song, {reference:flacRef});
  assert.equal(blocked.skipped, 'track-check');
  assert(fs.existsSync(path.join(folder, 'separated', 'backing.wav')));
  const userRef = path.join(folder, 'reference.mp3');
  fs.writeFileSync(userRef, 'mp3');
  assert.equal(referencePath({id:songId, reference:userRef}, folder), userRef);
  rm(root);
});

test('low disk pauses a queued conversion without spending its retry budget', async () => {
  const root = tempDir('han-lowdisk-');
  const store = new Store(root);
  const jobs = new Jobs(store, root, () => {}, null, () => false);
  clearInterval(jobs.timer);
  try {
    const user = store.identity('测试'), party = store.createParty(user.id, '测试');
    const songId = id();
    const folder = path.join(root, 'songs', songId);
    fs.mkdirSync(folder, {recursive:true});
    fs.writeFileSync(path.join(folder, 'original.mp3'), 'source');
    store.run("INSERT INTO songs(id,party,owner,title,status,original,filename,created,source_mode) VALUES(?,?,?,?,'queued',?,?,?,'original')",
      songId, party.id, user.id, '测试', path.join(folder, 'original.mp3'), 'source.mp3', Date.now());
    jobs.convert = async () => { throw lowDiskError(); };
    const song = store.get('SELECT * FROM songs WHERE id=?', songId);
    await jobs.processSong(song);
    const row = store.get('SELECT * FROM songs WHERE id=?', songId);
    assert.equal(row.status, 'queued');
    assert.equal(row.detail, '等待服务器释放空间');
    assert(row.retry_at > Date.now());
    assert.equal(row.processing_retries, 0);
  } finally { jobs.close(); store.close(); rm(root); }
});

test('finishSeparation commits FLAC reference then removes superseded intermediates and reports waiting states', async () => {
  const root = tempDir('han-finish-');
  const store = new Store(root);
  const jobs = new Jobs(store, root, () => {}, null, () => false);
  clearInterval(jobs.timer);
  try {
    const user = store.identity('测试'), party = store.createParty(user.id, '测试');
    const songId = id(), folder = path.join(root, 'songs', songId);
    fs.mkdirSync(path.join(folder, 'separated'), {recursive:true});
    fs.mkdirSync(path.join(folder, 'lyric-v2', 'pauses-0-round-1-vocal-0-1-0'), {recursive:true});
    fs.writeFileSync(path.join(folder, 'original.mp3'), 'source');
    const frames = 48000;
    for (const track of ['backing', 'guide']) {
      fs.writeFileSync(path.join(folder, track + '.flac'), flacBytes(frames));
      fs.writeFileSync(path.join(folder, track + '.m4a'), m4aBytes());
      fs.writeFileSync(path.join(folder, 'separated', track + '.wav'), wavBytes(44100));
    }
    fs.writeFileSync(path.join(folder, 'separated', 'worker-cache.json'), '{}');
    fs.writeFileSync(path.join(folder, 'decoded.audio'), 'temp');
    fs.writeFileSync(path.join(folder, 'lyric-v2', 'pauses-0-round-1-vocal-0-1-0', 'reference.wav'), 'temp');
    fs.writeFileSync(path.join(folder, 'separation-source.flac'), flacBytes(44100, 44100));
    fs.writeFileSync(path.join(folder, 'separation-source.wav'), wavBytes(44100));
    store.run("INSERT INTO songs(id,party,owner,title,status,original,filename,duration,created,source_mode,guide_ready) VALUES(?,?,?,?,?,?,?,?,?,?,0)",
      songId, party.id, user.id, '测试', 'separating', path.join(folder, 'original.mp3'), 'original.mp3', 1, Date.now(), 'original');
    jobs.convert = async () => ({duration:1, sha256:'x'});
    const song = store.get('SELECT * FROM songs WHERE id=?', songId);
    const job = {version:1, song:songId, state:'ready', created:1, sourceSha256:'x', inputSha256:'y'};
    fs.mkdirSync(path.join(root, 'uvr-jobs'), {recursive:true});
    fs.writeFileSync(path.join(root, 'uvr-jobs', songId + '.json'), JSON.stringify(job));
    const meta = await jobs.finishSeparation(song, folder, job);
    assert.equal(meta.sha256, 'x');
    const row = store.get('SELECT * FROM songs WHERE id=?', songId);
    assert.equal(row.guide_ready, 1);
    assert.equal(row.reference, path.join(folder, 'separation-source.flac'));
    assert.equal(fs.existsSync(path.join(folder, 'separation-source.flac')), true);
    assert.equal(fs.existsSync(path.join(folder, 'separation-source.wav')), false);
    assert.equal(fs.existsSync(path.join(folder, 'separated', 'backing.wav')), false);
    assert.equal(fs.existsSync(path.join(folder, 'separated', 'worker-cache.json')), false);
    assert.equal(fs.existsSync(path.join(folder, 'decoded.audio')), false);
    assert.equal(fs.existsSync(path.join(folder, 'lyric-v2', 'pauses-0-round-1-vocal-0-1-0', 'reference.wav')), false);
    assert.equal(fs.existsSync(path.join(folder, 'backing.flac')), true);
    const base = {song:songId, id:songId, state:'waiting_space'};
    assert.equal(jobs.separationState(song, {...base, spaceStage:'waiting'}), '等待服务器释放空间');
    assert.equal(jobs.separationState(song, {...base, spaceStage:'cleaning'}), '正在整理可回收缓存');
    assert.equal(jobs.separationState(song, {...base, spaceStage:'resuming'}), '空间已恢复，等待继续处理');
    assert.equal(jobs.separationState(song, {...base, spaceStage:'admin'}), '空间持续不足，需要管理员处理');
  } finally { jobs.close(); store.close(); rm(root); }
});

test('frozen recording export stays valid after its song stems are permanently deleted', () => {
  const root = tempDir('han-frozen-');
  try {
    const perf = randomUUID(), songId = randomUUID();
    const folder = path.join(root, 'recordings', perf), song = path.join(root, 'songs', songId);
    fs.mkdirSync(folder, {recursive:true}); fs.mkdirSync(song, {recursive:true});
    const stamp = file => { const s = fs.statSync(file, {bigint:true}); return s.size + '@' + s.mtimeNs; };
    const local = [path.join(folder, 'vocal-original.f32'), path.join(folder, 'timing.jsonl'), path.join(folder, 'capture-format.json')];
    fs.writeFileSync(local[0], 'voice'); fs.writeFileSync(local[1], ''); fs.writeFileSync(local[2], '{"vocal":{"format":"f32le","channels":1}}');
    const backing = path.join(song, 'backing.flac'), guide = path.join(song, 'guide.flac');
    fs.writeFileSync(backing, flacBytes(4800)); fs.writeFileSync(guide, flacBytes(4800));
    const mix = path.join(folder, 'download-v2', 'mix.mp3');
    fs.mkdirSync(path.dirname(mix), {recursive:true}); fs.writeFileSync(mix, 'master');
    const input = {id:perf, song:songId, duration:0.1, semitones:0, ended:1000, desktop:false};
    const stamps = Object.fromEntries([...local, backing, guide].map(f => [String(f), stamp(f)]));
    const ready = {version:3, algorithm:RECORD_ALGORITHM, input, stamps, outputs:{'mix.mp3':stamp(mix)}, files:{'mix.mp3':'mix.mp3'}};
    fs.writeFileSync(path.join(folder, 'download-v2', 'ready.json'), JSON.stringify(ready));
    const p = {id:perf, song:songId, duration:0.1, semitones:0, ended:1000, filename:'song.mp3'};
    assert.equal(cachedMaster(root, p)?.version, 3);
    fs.rmSync(song, {recursive:true});
    assert.equal(cachedMaster(root, p)?.version, 3, 'missing song stems are frozen after permanent song deletion');
    fs.appendFileSync(local[1], '{}\n');
    assert.equal(cachedMaster(root, p), undefined, 'recording-local changes still invalidate the cache');
  } finally { rm(root); }
});

test('admin storage API is restricted to site admin and returns cached stats', async t => {
  const root = tempDir('han-storage-api-');
  const previousPython = process.env.PYTHON;
  process.env.PYTHON = process.env.PYTHON || 'python';
  const app = createServer({dataDir:root, audio:false});
  t.after(async () => {
    await app.close();
    if (previousPython === undefined) delete process.env.PYTHON; else process.env.PYTHON = previousPython;
    rm(root);
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port + '/api/';
  const admin = app.store.identity('管理员');
  app.store.set('admin-user:' + admin.id, true);
  const user = app.store.identity('普通用户');
  const call = (route, token) => fetch(base + route, {headers:{Authorization:'Bearer ' + token}});
  assert.equal((await call('admin/storage', user.token)).status, 403);
  const response = await call('admin/storage', admin.token);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert(data.disk && Number.isFinite(data.disk.free));
  assert(data.library && Number.isFinite(data.library.bytes));
  assert(data.cache && Number.isFinite(data.cache.bytes));
  assert(data.nextCleanup && data.nextCleanup.recording && data.nextCleanup.storage);
  assert(data.lastCleanup === null || Number.isFinite(data.lastCleanup.at));
});
