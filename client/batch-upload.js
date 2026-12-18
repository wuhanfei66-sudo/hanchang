import {readLyricFile} from '../shared/lrc.mjs';

const audioExtensions = new Set('mp3 flac wav wave m4a m4b aac alac ogg oga opus aif aiff ape wma wv tta ac3 eac3 amr caf mp4 mka webm ncm qmc qmc0 qmc3 qmcflac qmcogg mflac mflac0 mgg mgg1 kgg kgma kgm vpr kwm tm0 tm2 tm3'.split(' '));
const lyricsExtensions = ['lrc', 'alrc', 'irc', 'txt'];
const normalized = text => text.normalize('NFC').toLowerCase();

export const uploadModeOptions = '<option value="backing" selected>直接播放歌曲或伴奏</option><option value="original">从原唱分离伴奏（需另配分离服务）</option>';

// The server chooses its processing path from the uploaded file field.
// Require an explicit choice before queuing a separation job.
export function setUploadSource(data, mode, file) {
  const source = mode === 'original' ? 'original' : 'backing';
  const reference = source === 'backing' ? data.get('reference') : null;
  if (!file?.size) throw new Error(source === 'backing' ? '请选择非空的歌曲或伴奏文件' : '请选择非空的原唱文件');
  if (file.size > 300 * 1024 * 1024 || reference?.size > 300 * 1024 * 1024) throw new Error('单文件不能超过300MB');
  if (!reference?.size) data.delete('reference');
  data.delete(source === 'backing' ? 'original' : 'backing');
  data.set('source_mode', source);
  data.set(source, file);
}

export function batchTracks(files) {
  const entries = [...files].map(file => {
    const path = file.webkitRelativePath || file.name;
    const dot = file.name.lastIndexOf('.');
    const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
    return {file, path, stem, name: normalized(stem), folder: normalized(path.slice(0, path.lastIndexOf('/') + 1)),
      extension: dot > 0 ? file.name.slice(dot + 1).toLowerCase() : ''};
  });
  const lyricsByName = new Map(), audioByName = new Map();
  for (const entry of entries) {
    const index = lyricsExtensions.includes(entry.extension) ? lyricsByName : audioExtensions.has(entry.extension) ? audioByName : null;
    if (!index) continue;
    if (!index.has(entry.name)) index.set(entry.name, []);
    index.get(entry.name).push(entry);
  }
  return [...audioByName.values()].flatMap(tracks => tracks.map(track => {
    const candidates = lyricsByName.get(track.name) || [];
    const local = candidates.filter(lyric => lyric.folder === track.folder);
    local.sort((a, b) => lyricsExtensions.indexOf(a.extension) - lyricsExtensions.indexOf(b.extension));
    const lyric = local[0] || (tracks.length === 1 && candidates.length === 1 ? candidates[0] : null);
    return {...track, lyric: lyric?.file};
  })).sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', {numeric:true}));
}

export function attachBatchUpload(body, send) {
  const picker = body.querySelector('[data-batch-folder]'), mode = body.querySelector('[data-batch-mode]');
  const stop = body.querySelector('[data-batch-stop]'), list = body.querySelector('[data-batch-list]');
  const summary = body.querySelector('[data-batch-summary]'), completed = new Set();
  const lookup = body.querySelector('[name="autoLyrics"]');
  let stopped = false;
  stop.addEventListener('click', () => {
    stopped = true;
    stop.disabled = true;
  });
  const active = () => body.isConnected && !stopped;

  picker.addEventListener('change', async () => {
    if (!picker.files.length) return;
    const tracks = batchTracks(picker.files);
    picker.value = '';
    list.replaceChildren();
    if (!tracks.length) { summary.textContent = '文件夹中没有找到支持的音频'; return; }
    const rows = tracks.map(track => {
      const row = document.createElement('li');
      const title = document.createElement('strong'), status = document.createElement('small');
      title.textContent = track.stem;
      title.title = track.path;
      status.textContent = track.lyric ? '待上传 · ' + track.lyric.name : '待上传 · 无匹配歌词';
      row.append(title,status);
      return {row,title,status};
    });
    list.append(...rows.map(item => item.row));
    picker.disabled = mode.disabled = true;
    if (lookup) lookup.disabled = true;
    stop.hidden = false;
    stop.disabled = false;
    stopped = false;
    let success = 0, failed = 0, skipped = 0;
    const remaining = () => tracks.length-success-failed-skipped;
    const update = () => { summary.textContent = `已提交 ${success} 首，失败 ${failed} 首，跳过 ${skipped} 首，待上传 ${remaining()} 首`; };
    update();
    try {
      for (const [index, track] of tracks.entries()) {
        if (!active()) break;
        const {title,status} = rows[index], unique = JSON.stringify([mode.value,track.path,track.file.size,track.file.lastModified]);
        if (completed.has(unique)) {
          status.textContent = '本次已上传';
          skipped++;
          update();
          continue;
        }
        try {
          const data = new FormData();
          setUploadSource(data, mode.value, track.file);
          let lyrics = '', lyricError = '';
          if (track.lyric) {
            try { lyrics = (await readLyricFile(track.lyric)).text; }
            catch (error) { lyricError = error.message; }
          }
          if (!active()) break;
          const taggedTitle = /^\[ti\s*:\s*([^\]\r\n]+)\]/im.exec(lyrics)?.[1].trim();
          title.textContent = taggedTitle || track.stem;
          data.set('title', title.textContent.slice(0,80));
          data.set('lyrics', lyrics);
          data.set('autoLyrics', lookup?.checked && !lyrics ? '1' : '0');
          status.textContent = '上传中';
          try { await send(data); }
          catch (error) {
            if (error.status !== 429) throw error;
            for (let seconds=61;seconds>0&&active();seconds--) {
              status.textContent = `已达上传频率上限，${seconds} 秒后继续`;
              await new Promise(resolve=>setTimeout(resolve,1000));
            }
            if (!active()) break;
            status.textContent = '上传中';
            await send(data);
          }
          completed.add(unique);
          status.textContent = lyricError ? '音频已提交 · 歌词未导入：'+lyricError : '已提交后台处理';
          success++;
        } catch (error) {
          status.textContent = '上传失败 · '+error.message;
          failed++;
          if (error instanceof TypeError || [401,403,429].includes(error.status) || error.message.includes('剩余空间')) break;
        }
        update();
      }
    } finally {
      for (const {status} of rows) if (/^待上传|^已达上传频率/.test(status.textContent)) status.textContent = '未上传';
      update();
      picker.disabled = mode.disabled = false;
      if (lookup) lookup.disabled = false;
      stop.hidden = true;
    }
  });
}
