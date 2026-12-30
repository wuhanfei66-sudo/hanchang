import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {createServer} from '../server/index.mjs';
import {id} from '../server/store.mjs';
import {needsSeparation} from '../server/reseparate.mjs';

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'han-reseparate-'));
  const app = createServer({dataDir: dir, audio: false});
  const s = app.store;
  app.jobs.close();
  const admin = s.identity('管理员'), owner = s.identity('上传者'), viewer = s.identity('普通成员'), host = s.identity('主持人'), outside = s.identity('另一房间用户');
  const party = s.createParty(admin.id, '重新分离测试');
  for (const u of [owner, viewer, host]) s.join(party.code, u.id);
  s.run("UPDATE members SET role='host' WHERE party=? AND user=?", party.id, host.id);
  let seq = 0;
  function song(overrides = {}) {
    const sid = id(), folder = path.join(dir, 'songs', sid);
    fs.mkdirSync(path.join(folder, 'separated'), {recursive: true});
    fs.mkdirSync(path.join(folder, 'pitch-v1', '2'), {recursive: true});
    const fields = {
      status: 'failed', source_mode: 'original', guide_ready: 0,
      lyrics: '第一句\n第二句', timed: JSON.stringify([{text: '第一句', time: 1.5, manual: true}]),
      detail: '处理失败', retry_at: 0, processing_retries: 2, alignment_retries: 1,
      reference: path.join(folder, 'separation-source.flac'),
      ...overrides,
    };
    for (const name of ['original.mp3', 'key.kgg', 'separation-source.wav', 'separation-source.flac', 'backing.flac', 'backing.m4a', 'backing.s16', 'guide.flac', 'guide.m4a', 'guide.s16', 'reference.mp3', 'decoded.audio', 'lyric-activity.json']) {
      fs.writeFileSync(path.join(folder, name), name);
    }
    for (const name of ['backing.wav', 'guide.wav', 'worker-cache.json', 'separation.json']) fs.writeFileSync(path.join(folder, 'separated', name), name);
    fs.writeFileSync(path.join(folder, 'pitch-v1', '2', 'backing.s16'), 'pitch');
    if (fields.status === 'separating' || fields.status === 'queued') fs.writeFileSync(path.join(dir, 'uvr-jobs', sid + '.json'), JSON.stringify({version: 1, song: sid, state: 'queued', created: Date.now() + (++seq)}));
    s.run("INSERT INTO songs(id,party,owner,title,status,detail,original,filename,reference,lyrics,timed,source_mode,guide_ready,created,retry_at,processing_retries,alignment_retries) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      sid, party.id, owner.id, '测试歌曲' + sid.slice(0, 4), fields.status, fields.detail, path.join(folder, 'original.mp3'), 'original.mp3', fields.reference, fields.lyrics, fields.timed, fields.source_mode, fields.guide_ready, Date.now(), fields.retry_at, fields.processing_retries, fields.alignment_retries);
    return {id: sid, folder};
  }
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port + '/api/';
  const act = async (user, action, extra = {}) => {
    const response = await fetch(base + 'parties/' + party.id + '/action', {
      method: 'POST', headers: {Authorization: 'Bearer ' + user.token, 'Content-Type': 'application/json'},
      body: JSON.stringify({action, ...extra}),
    });
    return {status: response.status, data: await response.json()};
  };
  return {dir, app, s, admin, owner, viewer, host, outside, party, song, act, async close() { await app.close(); fs.rmSync(dir, {recursive: true, force: true}); }};
}

const exists = file => fs.existsSync(file);

test('重新分离会清除派生文件与任务，保留原唱、密钥、歌词和手动时间', async () => {
  const f = await fixture();
  try {
    const target = f.song();
    assert.equal(needsSeparation(f.s.get('SELECT * FROM songs WHERE id=?', target.id)), true);
    const result = await f.act(f.viewer, 'reseparate', {song: target.id});
    assert.equal(result.status, 200);
    const song = f.s.get('SELECT * FROM songs WHERE id=?', target.id);
    assert.equal(song.status, 'queued');
    assert.equal(song.detail, '已重新加入分离队列');
    assert.equal(song.reference, null);
    assert.equal(song.guide_ready, 0);
    assert.equal(song.retry_at, 0);
    assert.equal(song.processing_retries, 0);
    assert.equal(song.alignment_retries, 0);
    assert.equal(song.lyrics, '第一句\n第二句');
    assert.match(song.timed, /第一句/);
    for (const kept of ['original.mp3', 'key.kgg']) assert(exists(path.join(target.folder, kept)), kept + ' 应保留');
    for (const removed of ['separation-source.wav', 'separation-source.flac', 'backing.flac', 'backing.m4a', 'backing.s16', 'guide.flac', 'guide.m4a', 'guide.s16', 'decoded.audio', 'lyric-activity.json']) {
      assert(!exists(path.join(target.folder, removed)), removed + ' 应清除');
    }
    for (const removed of ['separated', 'pitch-v1']) assert(!exists(path.join(target.folder, removed)), removed + ' 应清除');
    assert(!exists(path.join(f.dir, 'uvr-jobs', target.id + '.json')));
    assert(!exists(path.join(target.folder, '.deleted')));
  } finally { await f.close(); }
});

test('仅有伴奏的歌曲重新分离时转为原唱模式并保留上传音频；已分离和桌面上麦不受影响', async () => {
  const f = await fixture();
  try {
    const ready = f.song({status: 'ready', guide_ready: 1});
    assert.equal(needsSeparation(f.s.get('SELECT * FROM songs WHERE id=?', ready.id)), false);
    assert.equal((await f.act(f.viewer, 'reseparate', {song: ready.id})).status, 409);
    const desktop = f.song({status: 'ready', guide_ready: 0});
    f.s.run("UPDATE songs SET filename='desktop-audio' WHERE id=?", desktop.id);
    assert.equal(needsSeparation(f.s.get('SELECT * FROM songs WHERE id=?', desktop.id)), false);
    const backing = f.song({status: 'ready', guide_ready: 0, source_mode: 'backing'});
    assert.equal(needsSeparation(f.s.get('SELECT * FROM songs WHERE id=?', backing.id)), true);
    assert.equal((await f.act(f.viewer, 'reseparate', {song: backing.id})).status, 200);
    const row = f.s.get('SELECT * FROM songs WHERE id=?', backing.id);
    assert.equal(row.source_mode, 'original');
    assert.equal(row.status, 'queued');
    assert.equal(row.guide_ready, 0);
    assert.equal(row.reference, null);
    assert.equal(row.detail, '已重新加入分离队列');
    assert.match(row.timed, /第一句/);
    assert(exists(path.join(backing.folder, 'original.mp3')));
    for (const removed of ['backing.flac', 'backing.m4a', 'backing.s16', 'separated', 'pitch-v1']) assert(!exists(path.join(backing.folder, removed)), removed + ' 应清除');
    const needsKey = f.song({status: 'needs_key'});
    assert.equal((await f.act(f.viewer, 'reseparate', {song: needsKey.id})).status, 200);
    assert.equal(f.s.get('SELECT status FROM songs WHERE id=?', needsKey.id).status, 'queued');
    assert(exists(path.join(needsKey.folder, 'key.kgg')));
    assert.equal((await f.act(f.outside, 'reseparate', {song: needsKey.id})).status, 403);
    assert.equal((await f.act(f.viewer, 'reseparate', {song: id()})).status, 404);
  } finally { await f.close(); }
});

test('重新分离保留上传的原唱参考文件，不删除用户素材', async () => {
  const f = await fixture();
  try {
    const target = f.song({status: 'failed', reference: null});
    const uploaded = path.join(target.folder, 'reference.mp3');
    fs.writeFileSync(uploaded, 'uploaded-reference');
    f.s.run('UPDATE songs SET reference=? WHERE id=?', uploaded, target.id);
    assert.equal((await f.act(f.viewer, 'reseparate', {song: target.id})).status, 200);
    assert(exists(uploaded));
    assert.equal(f.s.get('SELECT reference FROM songs WHERE id=?', target.id).reference, null);
  } finally { await f.close(); }
});

test('正在演唱的歌曲不能重新分离；结束的聚会只允许管理员重新分离', async () => {
  const f = await fixture();
  try {
    const live = f.song({status: 'separating'});
    const room = {live: {id: id(), party: f.party.id, song: live.id, user: f.owner.id}, encoder: {ready: true}, current() { return room.live; }, close() {}};
    f.app.rooms.set(f.party.id, room);
    assert.equal((await f.act(f.admin, 'reseparate', {song: live.id})).status, 409);
    assert.equal(f.s.get('SELECT status FROM songs WHERE id=?', live.id).status, 'separating');
    f.app.rooms.clear();
    f.s.run("UPDATE parties SET status='ended' WHERE id=?", f.party.id);
    const ended = f.song({status: 'failed'});
    assert.equal((await f.act(f.viewer, 'reseparate', {song: ended.id})).status, 409);
    assert.equal((await f.act(f.host, 'reseparate', {song: ended.id})).status, 409);
    assert.equal((await f.act(f.admin, 'reseparate', {song: ended.id})).status, 200);
    assert.equal(f.s.get('SELECT status FROM songs WHERE id=?', ended.id).status, 'queued');
  } finally { await f.close(); }
});

test('重新分离会收回分离助手的租约、交接和共享预留', async () => {
  const f = await fixture();
  try {
    const target = f.song({status: 'separating'});
    const run = randomUUID();
    f.app.helpers.run("INSERT INTO separation_leases(song,worker,run,expires,deadline) VALUES(?,?,?,?,?)", target.id, randomUUID(), run, Date.now() + 60000, 0);
    f.app.helpers.run("INSERT INTO separation_handoffs(song,target,expires) VALUES(?,?,?)", target.id, randomUUID(), Date.now() + 60000);
    f.app.helpers.run("INSERT INTO disk_reservations(id,owner,ref,bytes,created,expires,note) VALUES(?,?,?,?,?,?,?)", id(), 'helper', run, 1024, Date.now(), Date.now() + 60000, 'test');
    assert.equal((await f.act(f.owner, 'reseparate', {song: target.id})).status, 200);
    assert.equal(f.app.helpers.all('SELECT 1 FROM separation_leases WHERE song=?', target.id).length, 0);
    assert.equal(f.app.helpers.all('SELECT 1 FROM separation_handoffs WHERE song=?', target.id).length, 0);
    assert.equal(f.app.helpers.all('SELECT 1 FROM disk_reservations WHERE ref=?', run).length, 0);
  } finally { await f.close(); }
});

test('重新分离后旧的分离收尾不会把新任务覆盖成就绪', async () => {
  const f = await fixture();
  try {
    const target = f.song({status: 'separating'});
    const jobFile = path.join(f.dir, 'uvr-jobs', target.id + '.json');
    const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
    const stale = f.s.get('SELECT * FROM songs WHERE id=?', target.id);
    assert.equal((await f.act(f.admin, 'reseparate', {song: target.id})).status, 200);
    f.s.run("UPDATE songs SET status='separating',detail='正在等待分离' WHERE id=?", target.id);
    const finished = await f.app.jobs.finishSeparation(stale, target.folder, job);
    assert.equal(finished, null);
    const row = f.s.get('SELECT * FROM songs WHERE id=?', target.id);
    assert.equal(row.guide_ready, 0);
    assert.equal(row.status, 'separating');
  } finally { await f.close(); }
});

test('管理员可批量开始分离未分离歌曲，普通成员、主持人和房间外用户不行', async () => {
  const f = await fixture();
  try {
    const failed = f.song({status: 'failed'});
    const separating = f.song({status: 'separating'});
    const queued = f.song({status: 'queued', retry_at: Date.now() + 60000});
    const needsKey = f.song({status: 'needs_key'});
    const ready = f.song({status: 'ready', guide_ready: 1});
    const backing = f.song({status: 'ready', guide_ready: 0, source_mode: 'backing'});
    const onStage = f.song({status: 'failed'});
    const room = {live: {id: id(), party: f.party.id, song: onStage.id, user: f.owner.id}, encoder: {ready: true}, current() { return room.live; }, close() {}};
    f.app.rooms.set(f.party.id, room);
    const ids = [failed.id, separating.id, queued.id, needsKey.id, ready.id, backing.id, onStage.id, failed.id, id()];
    for (const user of [f.owner, f.viewer, f.host]) {
      assert.equal((await f.act(user, 'reseparate-batch', {songs: ids})).status, 403);
    }
    assert.equal((await f.act(f.admin, 'reseparate-batch', {songs: 'x'})).status, 400);
    assert.equal((await f.act(f.admin, 'reseparate-batch', {songs: []})).status, 400);
    assert.equal((await f.act(f.admin, 'reseparate-batch', {songs: Array.from({length: 101}, () => id())})).status, 400);
    const result = await f.act(f.admin, 'reseparate-batch', {songs: ids});
    assert.equal(result.status, 200);
    assert.deepEqual(new Set(result.data.result.started), new Set([failed.id, separating.id, queued.id, needsKey.id, backing.id]));
    const reasons = Object.fromEntries(result.data.result.skipped.map(item => [item.song, item.reason]));
    assert.equal(reasons[ready.id], 'not_unseparated');
    assert.equal(reasons[onStage.id], 'on_stage');
    for (const target of [failed, separating, queued, needsKey, backing]) {
      const song = f.s.get('SELECT * FROM songs WHERE id=?', target.id);
      assert.equal(song.status, 'queued');
      assert.equal(song.detail, '已重新加入分离队列');
      assert.equal(song.retry_at, 0);
      assert(!exists(path.join(f.dir, 'uvr-jobs', target.id + '.json')));
    }
    assert.equal(f.s.get('SELECT status FROM songs WHERE id=?', onStage.id).status, 'failed');
    assert.equal(f.s.get('SELECT status FROM songs WHERE id=?', ready.id).status, 'ready');
    assert.equal(f.s.get('SELECT source_mode FROM songs WHERE id=?', backing.id).source_mode, 'original');
  } finally { await f.close(); }
});
