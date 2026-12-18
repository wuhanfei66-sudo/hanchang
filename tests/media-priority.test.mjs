import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {MAIN_PRIORITY_FILE, needsMainMediaPriority, syncMainMediaPriority} from '../server/media-priority.mjs';

function setup(t, rows = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'han-media-priority-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const store = {
    all(sql) {
      assert.match(sql, /FROM songs WHERE deleted_at IS NULL AND status IN \('aligning','separating'\)/);
      return rows;
    },
  };
  return {dir, store};
}

function queueJob(dir, song, state) {
  fs.mkdirSync(path.join(dir, 'uvr-jobs'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'uvr-jobs', song + '.json'), JSON.stringify({version: 1, song, state}));
}

test('已分离完成且等待转码时，主服务取得优先级', t => {
  const {dir, store} = setup(t, [{id: 'song-a', status: 'separating'}]);
  queueJob(dir, 'song-a', 'ready');
  assert.equal(needsMainMediaPriority(store, dir), true);
  assert.equal(syncMainMediaPriority(store, dir), true);
  assert.equal(fs.existsSync(path.join(dir, MAIN_PRIORITY_FILE)), true);
});

test('歌词对齐等待中，主服务也优先于新 CPU 分离', t => {
  const {dir, store} = setup(t, [{id: 'song-b', status: 'aligning'}]);
  assert.equal(syncMainMediaPriority(store, dir), true);
  assert.equal(fs.existsSync(path.join(dir, MAIN_PRIORITY_FILE)), true);
});

test('没有待转码和歌词任务时清除优先级，避免 CPU 永久等待', t => {
  const {dir, store} = setup(t, [{id: 'song-c', status: 'separating'}]);
  queueJob(dir, 'song-c', 'queued');
  assert.equal(needsMainMediaPriority(store, dir), false);
  fs.writeFileSync(path.join(dir, MAIN_PRIORITY_FILE), 'stale');
  assert.equal(syncMainMediaPriority(store, dir), false);
  assert.equal(fs.existsSync(path.join(dir, MAIN_PRIORITY_FILE)), false);
});
