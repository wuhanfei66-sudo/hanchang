import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {decodeLyricText, parseLrc} from '../shared/lrc.mjs';
import {finishImportedLyrics} from '../server/lyric-timing.mjs';
import {currentLyricIndex, retimeLine} from '../client/lyrics.js';
import {createServer} from '../server/index.mjs';
import {alignWithRecovery} from '../server/lyric-alignment.mjs';
import {batchTracks} from '../client/batch-upload.js';

const lrc = `[ti:歌曲]
[ar:演唱者]
[00:12.340][00:18.2]副歌
[00:01.000]<00:01.125>这<00:01.50>一句<00:02.00>
[00:01.000]Translation
[00:10]
[offset:+100]`;

test('LRC 读取行、增强格式和偏移，按顺序保留副歌位置和译文', () => {
  const rows = parseLrc(lrc);
  assert.deepEqual(rows.map(row => [row.text, row.time]), [
    ['这一句', .9], ['Translation', .9], ['副歌', 12.24], ['副歌', 18.1],
  ]);
  assert.deepEqual(rows[0].segments.map(({text, start, end}) => [text, start, end]), [
    ['这', 1.025, 1.4], ['一句', 1.4, 1.9],
  ]);
  assert.equal(rows[1].end, 9.9);
  assert.equal(currentLyricIndex(rows, 1.7), 0);
  assert.equal(parseLrc('普通歌词\n下一句'), null);
});

test('导入支持中文编码，按音频长度补齐缺句，保留已有行和词的时间', () => {
  assert.equal(decodeLyricText(Buffer.from('fffe5b00300030003a00300031005d00604f7d59', 'hex')), '[00:01]你好');
  assert.equal(decodeLyricText(Buffer.from('5b30303a30315dc4e3bac3', 'hex')), '[00:01]你好');
  assert.throws(() => decodeLyricText(Buffer.from([0, 1, 2])), /无法读取/);
  const imported = parseLrc(lrc + '\n缺一句\n[00:59.00]超出音频长度');
  const rows = finishImportedLyrics(imported, 30);
  assert(rows.every(row => Number.isFinite(row.time) && row.end <= 30));
  assert.equal(rows[0].time, .9);
  assert.deepEqual(rows[0].segments, imported[0].segments);
  assert.equal(rows[2].segments.length, 0);
  assert.equal(rows[4].estimated, true);
  assert.equal(rows[5].estimated, true);
  assert.equal(retimeLine(rows[0], rows[0].text, .901, 30).time, .901);
});

test('LRC 补识别保留导入时间和逐词歌词，明确标记缺字估算', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(),'han-lrc-recovery-'));
  try {
    const reference = path.join(folder,'reference.wav');
    fs.writeFileSync(reference,'test');
    const manualRows = finishImportedLyrics(parseLrc('[00:01]你好\n[00:05]世界\n[00:09]<00:09>原词<00:10>'),12);
    let calls = 0;
    const result = await alignWithRecovery({
      folder, lyrics:'你好\n世界\n原词', duration:12, sources:[{name:'reference',file:reference}],manualRows,
      prepare:async()=>{},
      transcribe:async({lyrics})=>{
        calls++;
        if(lyrics==='世界')throw Error('没有识别到这句');
        return {words:[{word:'你好',start:1.1,end:2.2}]};
      },
      match:async({lyrics})=>lyrics.split('\n').map(text=>text==='你好'?{text,time:1.1,end:2.2,segments:[{text,start:1.1,end:2.2}]}:{text,time:null,segments:[]}),
    });
    assert(calls>=2);
    assert.deepEqual(result.rows.map(row=>row.time),[1,5,9]);
    assert.equal(result.rows[0].lrcWordAugmented,true);
    assert.equal(result.rows[0].segments[0].start,1.1);
    assert.equal(result.rows[1].segments.length,2);
    assert(result.rows[1].segments.every(s=>s.timingSource==='estimate'&&s.estimated&&s.start>=5&&s.end<=9&&s.end>s.start));
    assert.deepEqual(result.rows[2].segments.map(s=>s.start),[9,9.5]);
    assert.equal(result.rows[2].lrcWordAugmented,undefined);
  } finally {
    fs.rmSync(folder,{recursive:true,force:true});
  }
});

test('批量导入扫描子目录、匹配同名歌词，并避免误配不同目录的重名歌曲',()=>{
  const files = ['歌单/甲/歌曲.MP3','歌单/甲/歌曲.txt','歌单/甲/歌曲.LRC','歌单/乙/歌曲.flac','歌单/独奏.wav','歌单/歌词/独奏.lrc','歌单/封面.jpg']
    .map(name=>({name:name.split('/').at(-1),webkitRelativePath:name}));
  assert.deepEqual(batchTracks(files).map(({stem,lyric,extension})=>[stem,extension,lyric?.name]).sort(),[
    ['歌曲','flac',undefined],['歌曲','mp3','歌曲.LRC'],['独奏','wav','独奏.lrc'],
  ]);
});

test('有原唱参考和识别服务时 LRC 排入补词，无参考沿用行时间，普通歌词仍排入对齐', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'han-lrc-import-'));
  const app = createServer({dataDir: dir, audio: false});
  clearInterval(app.jobs.timer);
  const {store} = app;
  try {
    const admin = store.identity('管理员'), listener = store.identity('观众');
    const party = store.createParty(admin.id, 'LRC 测试');
    store.join(party.code, listener.id);
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}/api/parties/${party.id}/`;
    const send = (route, user, body) => fetch(base + route, {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + user.token, ...(body instanceof FormData ? {} : {'Content-Type': 'application/json'})},
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
    const song = id => store.get('SELECT * FROM songs WHERE id=?', id);
    // Exercise the job through real FFmpeg when requested by the server smoke check.
    if (process.env.HAN_LRC_TEST_TRANSCODE !== '1') app.jobs.convert = async () => ({duration: 30, sha256: 'fixture'});
    const sampleRate = 8000, frames = sampleRate * 2;
    const wave = Buffer.alloc(44 + frames * 2);
    wave.write('RIFF', 0);
    wave.writeUInt32LE(wave.length - 8, 4);
    wave.write('WAVEfmt ', 8);
    wave.writeUInt32LE(16, 16);
    wave.writeUInt16LE(1, 20);
    wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(sampleRate, 24);
    wave.writeUInt32LE(sampleRate * 2, 28);
    wave.writeUInt16LE(2, 32);
    wave.writeUInt16LE(16, 34);
    wave.write('data', 36);
    wave.writeUInt32LE(frames * 2, 40);
    for (let i = 0; i < frames; i++) wave.writeInt16LE(Math.round(3000 * Math.sin(2 * Math.PI * 440 * i / sampleRate)), 44 + 2 * i);
    async function upload(lyrics, reference=false) {
      const data = new FormData();
      data.set('backing', new Blob([wave], {type:'audio/wav'}), '练习伴奏.wav');
      data.set('lyrics', lyrics);
      if(reference)data.set('reference',new Blob([wave],{type:'audio/wav'}),'原唱.wav');
      const response = await send('upload', listener, data);
      assert.equal(response.status, 200);
      return response.json();
    }

    const result = await upload('[00:00.125]第一行\n[00:00.600]第二行');
    assert.equal(result.imported, true);
    await app.jobs.processSong(song(result.id));
    const loaded = song(result.id);
    assert.equal(loaded.status, 'ready');
    assert.deepEqual(JSON.parse(loaded.timed).map(row => row.time), [.125, .6]);

    const payload = {action: 'edit-song', song: result.id, title: '伴奏', artist: '', tags: '', language: 'auto',
      lyrics: '[00:00.230]第一行\n[00:00.600]第二行'};
    assert.equal((await send('action', listener, payload)).status, 403);
    const edited = await send('action', admin, payload);
    assert.equal(edited.status, 200);
    assert.equal((await edited.json()).result.imported, true);
    assert.equal(song(result.id).status, 'ready');
    assert.equal(JSON.parse(song(result.id).timed)[0].time, .23);

    const plain = await upload('第一行\n第二行');
    assert.equal(plain.imported, false);
    await app.jobs.processSong(song(plain.id));
    assert.equal(song(plain.id).status, 'aligning');

    store.set('ai:'+party.id,{key:'test-only-key',provider:'qwen-filetrans'});
    const withReference = await upload('[00:00.125]第一行\n[00:00.600]第二行',true);
    await app.jobs.processSong(song(withReference.id));
    assert.equal(song(withReference.id).status,'aligning');
    assert.deepEqual(JSON.parse(song(withReference.id).timed).map(row=>row.time),[.125,.6]);
  } finally {
    await app.close();
    fs.rmSync(dir, {recursive:true, force:true});
  }
});
