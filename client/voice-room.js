// The voice strip lives outside the stage and the message list. Speaking
// updates must not redraw the lyrics, replace a focused input or scroll chat.
import {chatControl, refreshLevels} from './room-levels.js';
const route = 'me/mic-clips';
const mb = 1024 * 1024;
const clock = seconds => {
  const n = Math.max(0, Math.floor(seconds || 0));
  return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0');
};
const set = (element, text) => {
  if (element && element.textContent !== text) element.textContent = text;
};

export function createVoiceUI({context, api, apiBase, layer, esc, icon, notify}) {
  let page, interval, audition;
  const bar = () => `<div id="voice-strip" class="voice-strip">
    <button type="button" data-action="voice" class="voice-summary" aria-label="查看语音聊天">
      <span class="voice-dot"></span><span data-speaker>语音</span><span data-population></span>
    </button>
    <button type="button" class="voice-entry" data-action="voice-join">打开麦克风</button>
    <button type="button" data-action="mic-clips" aria-label="我的录音">${icon('folder')}录音</button>
  </div>`;

  function stopPreview() {
    if (!audition) return;
    audition.pause();
    URL.revokeObjectURL(audition.src);
    audition.removeAttribute('src');
    audition.remove();
    audition = null;
  }

  function detach() {
    stopPreview();
    page?.abort.abort();
    page = null;
    clearInterval(interval);
    interval = null;
  }

  function updateProgress() {
    const clip = context().engine?.voiceState?.().clip;
    const label = document.getElementById('voice-progress');
    if (!label) return;
    label.hidden = !clip;
    if (clip) set(label, clip.name + ' · ' + clock(clip.position) + (clip.duration ? ' / ' + clock(clip.duration) : ''));
  }

  function update() {
    const {state, engine, member, connected, singer, identity} = context();
    const voice = engine?.voiceState?.() || {};
    const strip = document.getElementById('voice-strip');
    if (!state || !strip) return voice;
    const seats = connected ? state.voice?.seats || [] : [];
    const limit = state.voice?.unlimited ? null : state.voice?.limit;
    const speaking = seats.filter(s => s.speaking && !s.muted && !s.clip);
    const count = speaking.length + ' 人正在说话';
    const active = voice.pending || voice.seated || !!voice.clip;
    const name = seat => state.members.find(user => user.id === seat.user)?.name || '房间成员';
    const speaker = seats.find(s => s.clip) || speaking[0];
    const blocked = !connected ? '正在连接' : state.party.status !== 'active' ? '本场已结束' :
      member?.muted ? '已禁言' : singer ? '演唱中' : !active && limit && seats.length >= limit ? '暂时无法开麦' : '';
    if (audition && (active || singer || engine?.wantTalk || engine?.talking)) stopPreview();
    strip.hidden = state.party.status !== 'active';
    strip.classList.toggle('has-speaker', !!speaker);
    const summary = speaker ? name(speaker) + (speaker.clip ? ' · 录音' : '') : '语音';
    set(strip.querySelector('[data-speaker]'), summary);
    set(strip.querySelector('[data-population]'), count);
    const label = summary + '，' + count + '，查看语音聊天';
    const summaryButton = strip.querySelector('.voice-summary');
    summaryButton.title = label;
    summaryButton.setAttribute('aria-label', label);
    const entries = [strip.querySelector('.voice-entry'), page?.el.querySelector('.voice-entry')];
    for (const entry of entries) {
      if (!entry) continue;
      set(entry, active ? (voice.pending ? '取消连接' : voice.clip ? '停止播放' : '关闭麦克风') : blocked || '打开麦克风');
      entry.disabled = !active && !!blocked;
      entry.dataset.action = active ? 'voice-leave' : 'voice-join';
      entry.title = active ? entry.textContent : blocked || '打开麦克风后全房可听';
    }
    if (!page) return voice;
    const el = page.el;
    const toggle = el.querySelector('[data-action="voice-toggle"]');
    toggle.hidden = !active || voice.pending || (page.name === 'voice' && !!voice.clip);
    set(toggle, voice.clip ? '停止播放' : voice.muted ? '取消静音' : '静音');
    if (page.name === 'voice') {
      set(el.querySelector('[data-seat-count]'), count);
      const list = el.querySelector('.voice-seats');
      // Keep the range node stable as talk indicators update mid-drag.
      const stale = new Map(Array.from(list.children, row => [row.dataset.user, row]));
      for (const seat of seats) {
        const status = seat.clip ? '正在放录音' : seat.muted ? '已静音' :
          seat.speaking ? '正在说话' : seat.continuous ? '麦克风已开' : '按住说话';
        let row = stale.get(seat.user);
        stale.delete(seat.user);
        const admin=member?.role==='admin';
        const key=JSON.stringify([admin,name(seat),seat.clip,seat.muted]);
        if(!row){
          row=document.createElement('li');
          row.dataset.user=seat.user;
          list.append(row);
        }
        row.classList.toggle('is-speaking',!!(seat.speaking||seat.clip));
        if(row.dataset.key!==key){
          row.dataset.key=key;
          const me=identity.id===seat.user;
          row.innerHTML=icon(seat.clip?'play':seat.muted?'mute':'mic')+
            '<strong>'+esc(name(seat))+(me?'（我）':'')+'</strong><small></small>'+
            (admin?chatControl(seat.user,esc(name(seat)),state,me):'');
          if(seat.clip)row.querySelector('.room-level')?.remove();
        }
        set(row.querySelector('small'),status);
      }
      for(const row of stale.values())row.remove();
      if(!seats.length)list.innerHTML='<li class="muted">还没有人打开麦克风</li>';
      refreshLevels(el,state);
    } else {
      for (const button of el.querySelectorAll('[data-clip]')) {
        const playing = button.dataset.clip === voice.clip?.id;
        const play = button.dataset.action === 'voice-play';
        if (play) set(button, playing ? '停止播放' : '放进麦里');
        button.disabled = play && playing ? false : page.busy ||
          (play ? !!blocked || voice.pending : playing || (button.dataset.action === 'voice-preview' && (active || singer)));
      }
      el.querySelector('input').disabled = page.busy;
    }
    updateProgress();
    if (voice.clip && !interval) interval = setInterval(updateProgress, 500);
    if (!voice.clip && interval) { clearInterval(interval); interval = null; }
    return voice;
  }

  function renderClips(current) {
    const list = current.el.querySelector('.clip-list');
    list.innerHTML = current.items.map(item => {
      const id = esc(item.id);
      return `<li>
        <div class="clip-title"><strong>${esc(item.name)}</strong><small>${(item.size / mb).toFixed(2)} MB</small></div>
        <div class="voice-actions">
          <button type="button" class="secondary" data-action="voice-play" data-clip="${id}">放进麦里</button>
          <button type="button" class="quiet" data-action="voice-preview" data-clip="${id}">试听</button>
          <button type="button" class="quiet danger" data-action="voice-delete" data-clip="${id}">删除</button>
        </div>
      </li>`;
    }).join('') || '<li class="muted">还没有录音，上传后可以先试听。</li>';
  }

  async function task(current, label, fn) {
    if (!current || current.busy || page !== current) return;
    current.busy = true;
    const status = current.el.querySelector('[role="status"]');
    set(status, label);
    update();
    try {
      await fn(current.abort.signal);
      if (page === current) set(status, '');
    } catch (error) {
      if (page === current) set(status, error.message || '操作失败，请重试');
    } finally {
      current.busy = false;
      if (page === current) update();
    }
  }

  function open(name) {
    const clips = name === 'mic-clips';
    const controls = `<div class="voice-actions">
      ${clips ? '' : '<button type="button" class="primary voice-entry" data-action="voice-join">打开麦克风</button>'}
      <button type="button" data-action="voice-toggle" class="secondary" hidden>静音</button>
      ${clips ? '' : '<button type="button" class="quiet" data-action="mic-clips">我的录音</button>'}
    </div><p id="voice-progress" hidden></p>`;
    layer(clips ? '我的录音' : '语音聊天', clips ? `<div class="stack voice-panel">
      <p class="muted">录音仅自己可见。放进麦里后全房可听，播放时关闭真人麦，结束后不会自动开麦。</p>
      <label>上传录音<input type="file" accept="audio/*,.mp3,.m4a,.aac,.wav,.ogg,.opus,.flac,.webm"></label>
      <small class="muted">单段最多 20 MB，最多 20 段，共 100 MB。请先关闭麦克风再试听。</small>
      ${controls}
      <div id="voice-preview"></div>
      <p role="status"></p>
      <ul class="clip-list"></ul>
    </div>` : `<div class="stack voice-panel">
      <p class="muted">打开麦克风后可以直接说话，全房可听。语音不混入演唱录音。建议戴耳机，减少回声。</p>
      ${controls}
      ${context().member?.role==='admin'?'<small class="muted">语音音量对全房生效，松开滑块保存。强制闭麦后对方仍可重新开麦或按住说话。</small>':''}
      <section><h3 data-seat-count></h3><ul class="voice-seats"></ul></section>
      <p class="muted">关闭麦克风后仍可以按住说话。轮到你唱歌时，会自动切换到演唱模式。</p>
    </div>`, name);
    const current = page = {name, items:[], el:document.getElementById('panel-body'), abort:new AbortController()};
    update();
    if (!clips) return;
    const input = current.el.querySelector('input');
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      input.value = '';
      task(current, '正在上传，请保持此窗口打开…', async signal => {
        if (!file.size || file.size > 20 * mb) throw new Error('请选择不超过 20 MB 的非空录音');
        const {item} = await api(route + '?name=' + encodeURIComponent(file.name), {method:'POST', raw:true, body:file, signal});
        if (page !== current) return;
        current.items.unshift(item);
        renderClips(current);
      });
    });
    return task(current, '正在读取录音…', async signal => {
      const {items} = await api(route, {signal});
      if (page !== current) return;
      current.items = items;
      renderClips(current);
    });
  }

  async function toggle() {
    const {engine} = context();
    const voice = engine.voiceState?.() || {};
    if (voice.pending) return engine.leaveVoice();
    if (voice.clip) return engine.stopClip();
    if (voice.seated) return engine.setVoiceMuted(!voice.muted);
    return engine.toggleMic();
  }

  async function act(action, button) {
    const {engine, state, socket, identity} = context();
    if (!state || !engine) return;
    if (action === 'voice-join') { stopPreview(); return engine.joinVoice(); }
    if (action === 'voice-leave') return engine.leaveVoice();
    if (action === 'voice-toggle') return toggle();
    const current = page;
    const item = current?.items.find(entry => entry.id === button.dataset.clip);
    if (!item) return;
    const path = route + '/' + encodeURIComponent(item.id);
    if (action === 'voice-delete') {
      if (!window.confirm('删除录音「' + item.name + '」？')) return;
      return task(current, '正在删除…', async signal => {
        stopPreview();
        await api(path, {method:'DELETE', signal});
        if (page !== current) return;
        current.items = current.items.filter(entry => entry !== item);
        renderClips(current);
      });
    }
    if (!['voice-preview','voice-play'].includes(action)) return;
    if (action === 'voice-play' && engine.voiceState().clip?.id === item.id) return engine.stopClip();
    // Changing seats or muting while a private download is in flight cancels its broadcast.
    const lease = engine.voice?.serial;
    if (action === 'voice-play') engine.ctx?.resume().catch(() => {});
    return task(current, '正在载入录音…', async signal => {
      stopPreview();
      const response = await fetch(new URL(path, apiBase), {
        headers:{Authorization:'Bearer ' + identity.token}, signal, cache:'no-store'
      });
      if (!response.ok) throw new Error('读取失败，请重新打开录音列表');
      const blob = await response.blob();
      const next = context();
      if (page !== current || signal.aborted || next.engine !== engine || next.socket !== socket ||
          next.state?.party.id !== state.party.id || engine.voice?.serial !== lease || document.hidden) return;
      if (action === 'voice-play') {
        if (!next.connected || next.singer || next.member?.muted) throw new Error('请在房间内结束演唱后再播放');
        return engine.playClip(blob, {id:item.id, name:item.name});
      }
      const voice = engine.voiceState();
      if (next.singer || voice.seated || voice.pending || voice.clip || engine.wantTalk) throw new Error('请先关闭麦克风再试听');
      audition = new Audio(URL.createObjectURL(blob));
      audition.controls = true;
      current.el.querySelector('#voice-preview').append(audition);
      try { await audition.play(); }
      catch (error) {
        if (audition && error.name !== 'AbortError') throw new Error('请点击播放器试听，或更换浏览器支持的音频格式');
      }
    });
  }

  return {bar, open, update, toggle, act, detach};
}
