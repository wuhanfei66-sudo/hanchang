import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createServer} from '../server/index.mjs';
import {Jobs} from '../server/jobs.mjs';
import {id} from '../server/store.mjs';

test('跨聚会用同一首歌，管理员可补歌词并自动对齐，外部身份仍无权取音轨', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'han-library-'));
  const app = createServer({dataDir: directory, audio: false});
  const store = app.store;
  app.jobs.close();
  const jobs = new Jobs(store, directory, () => {});
  clearInterval(jobs.timer);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${app.server.address().port}/api/`;
  async function request(user, route, body) {
    return fetch(address + route, {
      method: body ? 'POST' : 'GET',
      headers: {Authorization: 'Bearer ' + user.token, 'Content-Type': 'application/json'},
      body: body && JSON.stringify(body),
    });
  }
  try {
    const uploader = store.identity('上传者'), admin = store.identity('管理员');
    const audience = store.identity('观众'), outside = store.identity('房外');
    const earlier = store.createParty(uploader.id, '旧歌会'), latest = store.createParty(admin.id, '新歌会');
    store.run("UPDATE parties SET status='ended' WHERE id=?", earlier.id);
    const song = id(), desktop = id(), folder = path.join(directory, 'songs', song);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'backing.m4a'), 'test backing');
    for (const [key, title, filename] of [[song, '共享歌曲', 'track.mp3'], [desktop, '本机伴奏', 'desktop-audio']]) {
      store.run("INSERT INTO songs(id,party,owner,title,status,filename,duration,created) VALUES(?,?,?,?,'ready',?,30,?)",
        key, earlier.id, uploader.id, title, filename, Date.now());
    }
    const join = await (await request(audience, 'join', {code: latest.code})).json();
    assert.equal(join.firstUse, true);
    assert.deepEqual(join.songs.map(song => song.title), ['共享歌曲']);
    await request(audience, 'onboarding', {result: 'completed'});
    assert.equal((await (await request(audience, 'join', {code: latest.code})).json()).firstUse, false);
    const route = 'parties/' + latest.id;
    assert.equal((await request(outside, route + '/songs/' + song + '/audio')).status, 403);
    assert.equal(await (await request(audience, route + '/songs/' + song + '/audio')).text(), 'test backing');
    const edit = {action:'edit-song', song, title:'改名后的曲目', artist:'作者', tags:'流行', lyrics:'第一句\n第二句', language:'auto'};
    assert.equal((await request(audience, route + '/action', edit)).status, 403);
    const editResponse = await request(admin, route + '/action', edit);
    assert.equal(editResponse.status, 200);
    assert.equal((await editResponse.json()).result.queued, true);
    await jobs.pump();
    const changed = store.get('SELECT * FROM songs WHERE id=?', song);
    assert.equal(changed.status, 'ready');
    assert.equal(changed.artist, '作者');
    assert.equal(changed.tags, '流行');
    assert(JSON.parse(changed.timed).every(row => Number.isFinite(row.time)));
    assert.equal(store.get('SELECT COUNT(*) n FROM songs').n, 2);
  } finally {
    jobs.close();
    await app.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
