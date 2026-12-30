import {performer} from '../shared/duet.mjs';
import {duetBar,duetRole,duetTurn,showSheet} from './duet.js';
import './interface-layout.css';
import './stage.css';
import './room-controls.css';
import './studio.css';
import './mv-studio.css';
import './atmosphere.css';
import './voice-room.css';
import {VERSION} from '../shared/version.mjs';
import {FirstUseGuide} from './first-use.js';
import {practiceMarkup, attachPractice} from './mic-practice.js';
import {updateBridge, newerVersion} from './software-update.js';
import {movieType, renderLocalMovie} from './local-movie.js';
import {mountMovieStudio,movieStudioMarkup} from './mv-studio.js';
import {GIFTS} from '../shared/gifts.mjs';
import {AtmosphereEffects} from './atmosphere.js';
import {LYRIC_LANGUAGES} from '../shared/lyric-languages.mjs';
import {readLyricFile} from '../shared/lrc.mjs';
import {bindLevels, chatControl, refreshLevels, showStageLevels} from './room-levels.js';
import {createVoiceUI} from './voice-room.js';
import {ComputeSharing} from './compute-share.js';
import {attachBatchUpload, setUploadSource, uploadModeOptions} from './batch-upload.js';
import {canDeleteSong, canEditSong} from '../shared/permissions.mjs';
import {lyricLines, paintKaraoke, paintScrollableLyrics, hasUntimedLyrics, retimeLine, currentLyricIndex} from './lyrics.js';
import {Capacitor, registerPlugin} from '@capacitor/core';
import {AudioEngine} from './audio.js';
import {RecordingBackups} from './recording-backup.js';
import {mobileAudio} from './microphone.js';
import {stageArt} from './stage-art.js';
import {bindNavigation, rememberControl, focusControl} from './navigation.js';

const RoomFiles = registerPlugin('RoomAudio');
const root = document.getElementById('app');
const navigation = bindNavigation(root);
const installed = !!window.hanDesktop || Capacitor.isNativePlatform();
const desktopCapable = !Capacitor.isNativePlatform()
  && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  && !(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  && !!navigator.mediaDevices?.getDisplayMedia;
const folderUploadAvailable = !Capacitor.isNativePlatform() && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  && !(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1) && 'webkitdirectory' in document.createElement('input');

let confirmSelection = null, managedSong = null;
let pendingStartupUpdate;
let songSort = localStorage.getItem('han.song-sort') || 'new', songSearch = '', practiceCleanup;
let lyricCount = [1, 3, 5, 7].includes(Number(localStorage.getItem('han.lyric-count')))
  ? Number(localStorage.getItem('han.lyric-count')) : 5;

const savedTheme = localStorage.getItem('han.theme') || '';
if (savedTheme === 'dark' || savedTheme === 'light') {
  document.documentElement.dataset.theme = savedTheme;
}

const native = location.protocol === 'file:' || (location.hostname === 'localhost' && location.port === '') || location.protocol === 'capacitor:';
const appServer = location.protocol === 'file:' ? 'https://47.100.163.186/sing/' : 'https://hansing.cloud/sing/';
const base = new URL(native ? appServer : './', location.href);
const apiBase = new URL('api/', base);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const languageSelect = (value = 'auto') => `<label>歌词语言<select name="language">${LYRIC_LANGUAGES.map(([code, name]) => `<option value="${code}" ${code === value ? 'selected' : ''}>${name}</option>`).join('')}</select></label>`;

const paths = {
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  ticket: 'M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4ZM15 5v2m0 4v2m0 4v2',
  smile: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM8 9v1m8-1v1m-8 4q4 5 8 0',
  device: 'M2 4h20v13H2zM7 21h10m-5 0v-4M6 10v1m4-4v7m4-5v3m4-2v1',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2',
  exit: 'M10 4H4v16h6M9 12h12m-5-5 5 5-5 5',
  settings: 'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zM10 3h4l.6 2.5 2 .9 2.3-1.1 2.8 2.8-1.1 2.3.9 2 .5.1v3.5l-2.5.6-.9 2 1.1 2.3-2.8 2.8-2.3-1.1-2 .9-.6 2.5h-4l-.6-2.5-2-.9-2.3 1.1-2.8-2.8 1.1-2.3-.9-2L1 14v-4l2.5-.6.9-2-1.1-2.3 2.8-2.8 2.3 1.1 2-.9z',
  letter: 'M3 5h18v14H3zM3 5l9 8 9-8M8 14l-5 5M16 14l5 5',
  tuft: 'M7 21c-6-8 1-8-1-15 5 1 3 6 5 8-1-7 6-8 6-12 5 7-1 11 0 14 3-2 5-1 5-1-2 8-6 8-10 6',
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8',
  mute: 'M3 3l18 18M9 9v3a3 3 0 0 0 5 2M15 9V6a3 3 0 0 0-5-2M5 10v2a7 7 0 0 0 12 5M19 10v2M12 19v3M8 22h8',
  gift: 'M3 8h18v4H3zM5 12v9h14v-9M12 8v13M12 8H8a3 3 0 1 1 3-3l1 3ZM12 8h4a3 3 0 1 0-3-3l-1 3Z',
  chat: 'M21 11a9 9 0 0 1-9 9H4l-3 3 2-8a9 9 0 1 1 18-4Z',
  back: 'm15 5-7 7 7 7',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  headphones: 'M3 14v-2a9 9 0 0 1 18 0v2M3 13h4v8H3zM17 13h4v8h-4z',
  tune: 'M4 5h16M4 12h16M4 19h16M8 2v6M16 9v6M10 16v6',
  queue: 'M3 6h13M3 12h10M3 18h8M17 13v8M17 13l5-1v7M17 21c-4 1-4-3 0-3M22 19c-4 1-4-3 0-3',
  chevron: 'm9 5 7 7-7 7',
  plus: 'M12 5v14M5 12h14',
  play: 'm8 4 12 8-12 8Z',
  pause: 'M8 5v14M16 5v14',
  stop: 'M6 6h12v12H6z',
  upload: 'M12 16V3M7 8l5-5 5 5M4 16v5h16v-5',
  download: 'M12 3v13M7 11l5 5 5-5M4 17v4h16v-4',
  users: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM2 21v-3a7 7 0 0 1 14 0v3M17 3a4 4 0 0 1 0 8M19 15a6 6 0 0 1 3 6',
  invite: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM2 21v-3a7 7 0 0 1 14 0v3M19 8v6M16 11h6',
  rank: 'M8 21h8M12 17v4M7 3h10v7a5 5 0 0 1-10 0V3ZM7 5H3v3a4 4 0 0 0 4 4M17 5h4v3a4 4 0 0 1-4 4',
  folder: 'M3 6h7l2 3h9v12H3V6Z',
  flower: 'M12 9c-7-10-11 0-4 3-7 7 3 11 5 4 7 7 11-3 4-5 7-7-3-11-5-2ZM12 16v7',
  star: 'm12 2 3 7 7 1-5 5 1 7-6-4-6 4 1-7-5-5 7-1 3-7Z',
  cup: 'M4 5h13v9a6 6 0 0 1-12 0V5ZM17 7h3a3 3 0 0 1 0 6h-3M3 22h16',
  crown: 'm3 6 5 6 4-9 4 9 5-6-2 14H5L3 6Z',
  sparkles: 'm12 3 2 6 6 2-6 2-2 6-2-6-6-2 6-2 2-6ZM21 16v6M18 19h6',
  check: 'm5 12 4 4L20 5',
  copy: 'M8 8h13v13H8zM16 8V3H3v13h5',
  up: 'm6 14 6-6 6 6',
  down: 'm6 10 6 6 6-6',
  refresh: 'M20 6v5h-5M4 18v-5h5M20 11a8 8 0 0 0-14-5M4 13a8 8 0 0 0 14 5',
  sun: 'M12 4V2M12 22v-2M4.93 4.93 3.51 3.51M20.49 20.49l-1.42-1.42M2 12h2M20 12h2M4.93 19.07l-1.42 1.42M20.49 3.51l-1.42 1.42M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z',
  moon: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z',
  music: 'M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
};
const icon = name => name === 'more'
  ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.9" fill="currentColor" stroke="none"/></svg>'
  : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name] || paths.star}"/></svg>`;

const avatar = (name, cls = '', photo = '') => `<span class="avatar ${cls}">${/^[a-f0-9-]{36}-[a-f0-9]{20}\.png$/.test(photo)
  ? `<img src="${esc(new URL('avatars/' + photo, apiBase).href)}" alt="">`
  : esc([...String(name || '♪')][0])}</span>`;
const money = GIFTS.map(g => g.cost), giftNames = GIFTS.map(g => g.name), giftIcons = GIFTS.map(g => g.icon);

let identity,backups;
function syncBackups(){
  if(!identity?.id||!identity.token){backups?.stop();backups=null;return;}
  if(backups?.user.id===identity.id&&backups.token===identity.token)return;
  backups?.stop();
  backups=new RecordingBackups({base,user:identity,token:identity.token,notify,onChange:paintBackupStatus});
}
function backupNotice(){
 return '<div class="notice" role="status" id="backup-status" hidden><span></span> <button class="quiet" data-action="retry-backups">重试补传</button></div>';
}
function paintBackupStatus(info=backups?.status()){
  const box=document.getElementById('backup-status');
  if(!box||!info)return;
  const {pending,blocked,unprotected,unavailable}=info;
  box.hidden=!(pending||blocked||unavailable||unprotected);
  box.querySelector('span').textContent=[
    pending?'本机还有 '+pending+' 批录音待同步，返回首页也会继续。':'',
    blocked?blocked+' 批未能补传，可能已过期。请先不要卸载或清理数据。':'',
    unprotected||unavailable?'本机备份不可用或空间不足，请保持在线。':''
  ].filter(Boolean).join(' ');
  box.querySelector('button').hidden=!blocked;
}
try { identity = JSON.parse(localStorage.getItem('han.identity') || 'null'); } catch {}
let state = null, engine = null, ws = null, panel = null, connected = false, pttArmed = true, draft = '', pendingGift = null, toastTimer, reconnectTimer, clockTimer;
let parties = [], draftTuning = null;
const query = new URLSearchParams(location.search);

const tutorial = new FirstUseGuide({
  closePanel,
  saveResult: result => api('onboarding', {method: 'POST', body: {result}}).catch(error => notify(error.message)),
});

function notify(message, {local = false} = {}) {
  const el = document.getElementById('toast');
  clearTimeout(toastTimer);
  el.textContent = message;
  el.toggleAttribute('data-panel-local', local);
  el.hidden = false;
  toastTimer = setTimeout(() => el.hidden = true, 4000);
}

async function api(route, {method = 'GET', body, raw = false, lease, signal} = {}) {
  const headers = {};
  if (identity?.token) headers.Authorization = 'Bearer ' + identity.token;
  if (body && !raw) headers['Content-Type'] = 'application/json';
  if (lease) headers['X-Compute-Lease'] = lease;
  if (raw && (lease || body instanceof Blob)) headers['Content-Type'] = 'application/octet-stream';
  const response = await fetch(new URL(route, apiBase), {method, headers, signal, body: body ? (raw ? body : JSON.stringify(body)) : undefined});
  let data;
  try { data = await response.json(); } catch { throw new Error('服务器响应异常'); }
  if (!response.ok) throw Object.assign(new Error(data.error || '操作失败'), {status:response.status});
  return data;
}

// Keep the songs and their server digest together. A concurrent socket update
// may replace state while a request using the previous catalogue is in flight.
function currentCatalog() {
  if (Array.isArray(state?.songs) && /^[a-f0-9]{64}$/.test(state.catalogKey)) {
    return {key:state.catalogKey, songs:state.songs};
  }
}

function restoreCatalog(update, previous) {
  if (update.reuseSongs) {
    if (!previous?.songs || (update.catalogKey && update.catalogKey !== previous.key)) return false;
    update.songs = previous.songs;
    update.catalogKey = previous.key;
    delete update.reuseSongs;
  }
  return Array.isArray(update.songs);
}

async function act(action, data = {}) {
  const party = state.party.id, viewer = identity.id;
  if(['queue','play','duet-join'].includes(action)){
    const calibration=await engine.prepareSinger();
    if(party!==state?.party?.id||viewer!==identity?.id)throw new Error('当前房间已更换');
    data={...data,calibration};
  }
  // A later socket state can arrive while an earlier HTTP response is in transit.
  const current = snapshot => party === state?.party.id && viewer === identity?.id && !(state.now > snapshot?.now);
  const delta = action === 'chat' || action === 'sticker';
  const known = delta ? undefined : currentCatalog();
  const response = await api(`parties/${party}/action`, {method: 'POST', body: {action, ...data, ...(delta ? {delta:true} : {knownCatalog:known?.key})}});
  if (current(response.state)) {
    if (response.state) {
      if (restoreCatalog(response.state, known)) applyState(response.state);
      else {
        const complete = await api('parties/' + party);
        if (current(complete)) applyState(complete);
      }
    } else if (delta) receiveMessage(response.result);
  }
  return response.result;
}

const member = () => state?.members.find(m => m.id === identity?.id);
const isAdmin = () => member()?.role === 'admin';
const manages = () => ['admin', 'host'].includes(member()?.role);
const isSinger = () => performer(state?.live, identity?.id);
bindLevels(root,act,notify,()=>state);
const voiceUI = createVoiceUI({
  api, apiBase, esc, icon, layer, notify,
  context: () => ({engine, state, connected, identity, socket:ws, member:member(), singer:isSinger()})
});
const duetName = id => byId(id)?.name || '搭档';
const byId = id => state?.members.find(m => m.id === id);
const fmt = n => `${Math.floor(Math.max(0, n || 0) / 60).toString().padStart(2, '0')}:${Math.floor(Math.max(0, n || 0) % 60).toString().padStart(2, '0')}`;

function isDarkTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit) return explicit === 'dark';
  return !window.matchMedia('(prefers-color-scheme: light)').matches;
}

function syncTheme() {
  const dark = isDarkTheme();
  for (const toggle of root.querySelectorAll('[data-action="toggle-theme"]')) toggle.setAttribute('aria-checked', String(dark));
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  for (const meta of document.querySelectorAll('meta[name=theme-color]')) meta.content = bg;
}
window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', syncTheme);
syncTheme();

const onlineLabel = () => connected ? state.members.filter(m => m.online).length + ' 人' : '连接中';

// The room's top bar. The home page has no bar of its own.
function header(title) {
  return `<header class="topbar">
    <div class="brand">
      <img src="./icon-192.png?v=20261216" alt="" width="30" height="30">
      <span class="brand-name">${esc(title)}</span>
      <button type="button" class="online-pill" data-action="people" title="查看在场成员"><span class="connection-dot ${connected ? '' : 'offline'}" aria-label="${connected ? '已连接' : '正在重连'}"></span><span id="online-count">${onlineLabel()}</span><small id="network-rtt" title="网络往返延迟">${networkLabel()}</small></button>
    </div>
    <div class="top-actions">
      <button type="button" class="invite-pill" data-action="invite" title="复制邀请链接" aria-label="复制邀请链接，邀请码 ${esc(state.party.code)}">${icon('invite')}邀请</button>
      <button type="button" class="icon-button" data-action="monitor" aria-label="声音与试麦">${icon('headphones')}<span>声音</span></button>
      <button type="button" class="icon-button" data-action="menu" aria-label="更多">${icon('more')}<span>更多</span></button>
    </div>
  </header>`;
}

async function ensureIdentity(form) {
  const admin = form?.elements.namedItem('admin')?.checked || false;
  const key = form?.elements.namedItem('adminKey')?.value;
  if (identity?.token) {
    if (admin && !identity.admin) {
      await api('admin-login', {method: 'POST', body: {key}});
      identity.admin = true;
      localStorage.setItem('han.identity', JSON.stringify(identity));
    }
    return;
  }
  const name = (form?.elements.namedItem('nickname')?.value || document.getElementById('nickname')?.value || '').trim();
  identity = await api('identity', {method: 'POST', body: {name, admin, adminKey: key}});
  localStorage.setItem('han.identity', JSON.stringify(identity));
}

let profileRevision = 0;
function paintProfileName() {
  const name = root.querySelector('.me-name strong');
  if (name && identity) name.textContent = identity.name;
  const button = root.querySelector('.profile-avatar');
  if (button && identity) button.innerHTML = profilePicture();
}

function profilePicture() {
  return `${avatar(identity.name, '', identity.avatar)}<span class="avatar-edit" aria-hidden="true">${icon('plus')}</span>`;
}

let expiryTimer, roundTrip, roundTripAt=0;
function networkLabel(){
 return !connected?'重连中':Date.now()-roundTripAt<12000 ? roundTrip+' ms':'—';
}
function updateLatency(){
 const text=networkLabel(), bar=document.getElementById('network-rtt'), sheet=document.getElementById('sound-rtt');
 if(sheet)sheet.textContent=text;
 if(!bar)return;
 bar.textContent=text;
 // Shown in the top bar only when the delay is long enough to be heard.
 bar.parentElement?.classList.toggle('slow',connected&&Date.now()-roundTripAt<12000&&roundTrip>=200);
}
// One row style for every room the home page lists.
const roomRow = (attributes, title, detail = '', status = '') => `<button type="button" class="room-row" ${attributes}>
  <span class="room-row-main"><strong>${esc(title)}</strong>${detail ? `<small>${esc(detail)}</small>` : ''}</span>
  ${status ? `<span class="room-row-status">${esc(status)}</span>` : ''}${icon('chevron')}
</button>`;

async function showDirectory(manual = false) {
  const box = document.getElementById('open-rooms');
  if (!box) return;
  try {
    const {rooms} = await api('rooms');
    if (!box.isConnected) return;
    box.hidden = !rooms.length;
    box.innerHTML = `<div class="home-section-title"><span>开放的歌房</span><button type="button" class="icon-button" data-action="refresh-rooms" aria-label="刷新开放的歌房" title="刷新">${icon('refresh')}</button></div>` +
      rooms.map(r => roomRow(`data-action="enter-room" data-id="${esc(r.id)}"`, r.name,
        r.names?.length ? r.names.slice(0, 3).join('、') + (r.count > 3 ? ' 等 ' + r.count + ' 人' : '') : r.count ? r.count + ' 人在线' : '',
        r.locked ? '需密码' : r.playing ? '演唱中' : '')).join('');
  } catch (e) {
    if (manual) notify(e.message);
  }
}
let uploadDraft = null;

async function drawHome() {
  uploadDraft = null;
  clearTimeout(expiryTimer);
  syncBackups();
  previewResize.disconnect();
  state = null;
  tutorial.dismiss();
  atmosphere.clear();
  root.classList.remove('room-idle');
  root.innerHTML = `<main class="home">
    <div class="home-card">
      <h1 class="home-brand"><img src="./icon-192.png?v=20261216" alt="憨唱" width="96" height="96"></h1>
      <form id="join-party" class="join-form" data-form="join">
        ${identity
          ? `<div class="me">
            <button type="button" class="profile-avatar" data-action="avatar" aria-label="设置头像" title="设置头像">${profilePicture()}</button>
            <div class="me-name"><strong>${esc(identity.name)}</strong>${identity.admin ? '<small>管理员</small>' : ''}</div>
            <button type="button" class="quiet change-name" data-action="rename" aria-label="修改昵称">改昵称</button>
          </div>`
          : '<input id="nickname" name="nickname" autocomplete="nickname" maxlength="20" aria-label="昵称" placeholder="你的昵称" required>'}
        <input name="code" aria-label="邀请码" placeholder="邀请码或邀请链接" value="${esc(query.get('room') || '')}" autocapitalize="off" autocomplete="off" spellcheck="false" required>
        <button class="primary" type="submit">进入歌房</button>
      </form>
      <div class="home-section" id="open-rooms" hidden></div>
      <div class="home-section" id="party-list" hidden></div>
      <button type="button" class="secondary" data-action="create-room">${icon('plus')}创建歌房</button>
      <nav class="home-links" aria-label="其他">
        <button type="button" class="quiet" data-action="downloads">${installed ? '我的录音' : identity ? '录音与下载' : '下载 App'}</button>
        <button type="button" class="quiet" data-action="restore">恢复身份</button>
        ${identity?.admin ? '' : '<button type="button" class="quiet" data-action="admin-login">管理员登录</button>'}
        ${installed && identity ? '<button type="button" class="quiet" data-action="compute">算力共享</button>' : ''}
        <button type="button" class="quiet" data-action="toggle-theme" role="switch" aria-checked="${isDarkTheme()}">深色<i class="switch" aria-hidden="true"></i></button>
      </nav>
    </div>
  </main>${location.hostname === 'hansing.cloud' && !installed ? `<footer class="site-filing"><a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">浙ICP备2026105688号-1</a></footer>` : ''}`;

  navigation.home();
  // With a keyboard at hand, start in the first field that still needs typing.
  if (matchMedia('(pointer: fine)').matches) {
    const fields = [root.querySelector('#nickname'), root.querySelector('#join-party [name=code]')];
    (fields.find(field => field && !field.value) || root.querySelector('#join-party .primary')).focus({preventScroll: true});
  }
  showDirectory();
  if (identity) {
    try {
      const revision = profileRevision;
      const info = await api('me');
      if (info.user?.id === identity?.id) {
        if (revision === profileRevision && info.user.name) identity.name = info.user.name;
        identity.avatar = info.user.avatar;
        localStorage.setItem('han.identity', JSON.stringify(identity));
        paintProfileName();
      }
      parties = info.parties;
      const listEl = document.getElementById('party-list');
      const delta=(info.now||Date.now())-Date.now();
      function recent(){
        if(!listEl?.isConnected)return;
        const now=Date.now()+delta;
        parties=parties.filter(p=>p.status==='active'||p.ended+86400000>now);
        const wait=Math.min(...parties.filter(p=>p.status!=='active').map(p=>p.ended+86400000-now));
        if(Number.isFinite(wait))expiryTimer=setTimeout(recent,Math.min(wait+5,86400001));
        listEl.hidden=!parties.length;
        if(!parties.length){listEl.replaceChildren();return;}
        listEl.innerHTML = '<div class="home-section-title"><span>最近去过</span></div>' + parties.filter((p,i) => i<5 || p.status==='active').map(p =>
          roomRow(`data-action="joincode" data-code="${esc(p.code)}"`, p.name, '',
            p.status === 'ended' ? '已结束' : p.sleeping ? '唤醒歌房' : p.owner === identity.id ? '我的歌房' : '')).join('');
      }
      recent();
    } catch {}
  }
}

async function enter(code, form, password) {
  await ensureIdentity(form);
  let s;
  try{s=await api('join',{method:'POST',body:{...(typeof code==='object'?code:{code}),password}});}
  catch(e){
    if(e.status!==428||password!==undefined)throw e;
    panel={name:'room-password',code};
    layer('这个歌房需要密码','<form class="stack" data-form="room-password"><label>歌房密码<input type="password" name="password" autocomplete="off" maxlength="64" required></label><button class="primary">进入歌房</button></form>','room-password');
    return;
  }
  if(panel?.name==='room-password')closePanel();
  clearTimeout(toastTimer);
  document.getElementById('toast').hidden=true;
  clearTimeout(expiryTimer);roundTripAt=0;
  engine?.close();
  syncBackups();
  engine = new AudioEngine({base, backups, token: identity.token, user: identity, notify, onChange: () => updateMic()});
  engine.onMobilePause = () => {
    // A hidden practice screen must not auto-play its last sample on return.
    if (practiceCleanup) closePanel();
    atmosphere.stopSound();
    for (const player of root.querySelectorAll('#layer audio, #layer video')) player.pause();
  };
  await engine.init();
  try { await navigator.wakeLock?.request('screen'); } catch {}
  applyState(s);
  connect();
  atmosphere.warm();
  if (s.firstUse) await showPanel('guide-offer');
  else if (query.get('tool')==='batch'&&folderUploadAvailable) await showPanel('batch-upload');
}

// A WebSocket can remain OPEN while a mobile network has disappeared.
let lastSocketData = 0, dialTimer;
function recoverLink(){
  if (!state || !engine || document.hidden || navigator.onLine===false) return;
  if (!ws) { connect();return; }
  if (ws.readyState === WebSocket.CONNECTING) return;
  if (performance.now()-lastSocketData < 8000) return;
  const old=ws;
  old.onclose=null;
  old.close();
  ws=null;
  connected=false;
  engine.leaveVoice?.();
  engine.stopTalk();
  engine.resetListening();
  connect();
}
window.addEventListener('online',recoverLink);
window.addEventListener('pageshow',recoverLink);
document.addEventListener('visibilitychange',recoverLink);
function connect(failures = 0) {
  clearTimeout(dialTimer);
  clearTimeout(reconnectTimer);
  clearTimeout(clockTimer);
  if (!state) return;
  const url = new URL('ws', base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('party', state.party.id);
  let deviceSession = sessionStorage.getItem('han.connection-session');
  if (!deviceSession) {
    deviceSession = crypto.randomUUID();
    sessionStorage.setItem('han.connection-session', deviceSession);
  }
  url.searchParams.set('session', deviceSession);
  url.searchParams.set('updates', 'messages-v1');
  url.searchParams.set('catalog','1');
  url.searchParams.set('voice','1');
  let connectionCatalog = currentCatalog();
  if (connectionCatalog) url.searchParams.set('knownCatalog', connectionCatalog.key);
  const socket = new WebSocket(url, ['han-sing', identity.token]);
  ws = socket;
  engine.attach(socket);
  dialTimer=setTimeout(()=>{
    if(ws===socket&&socket.readyState===WebSocket.CONNECTING)socket.close();
  },10000);
  const probes = new Map(), samples = [];
  let openedAt = null, sent = 0;
  function ping() {
    if (ws !== socket || socket.readyState !== 1) return;
    if(!document.hidden && performance.now()-lastSocketData>8000 && navigator.onLine!==false){
      recoverLink();return;
    }
    const id = crypto.randomUUID(), at = Date.now();
    probes.set(id, {at, tick: performance.now()});
    if (probes.size > 3) probes.delete(probes.keys().next().value);
    updateLatency();
    socket.send(JSON.stringify({type: 'ping', at, id}));
    clockTimer = setTimeout(ping, ++sent < 3 ? 160 : 5000);
  }
  socket.onopen = () => {
    if (ws !== socket) return;
    clearTimeout(dialTimer);
    lastSocketData=openedAt=performance.now();
    connected = true;
    ping();
    drawRoom();
  };
  socket.onmessage = event => {
    if (ws !== socket) return;
    lastSocketData=performance.now();
    if (typeof event.data !== 'string') {
      engine.receive(event.data).catch(() => {});
      return;
    }
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'recording-ack') backups?.acknowledge(message.performance,message.durable);
    if (message.type === 'state') {
      const update=message.state;
      if (!restoreCatalog(update, connectionCatalog)) { socket.close(); return; }
      connectionCatalog = {songs:update.songs, key:update.catalogKey};
      if (!(state?.now > update.now)) applyState(update, true);
    }
    if (message.type === 'message') receiveMessage(message.message);
    if (message.type === 'pong') {
      const probe = probes.get(message.id);
      if (!probe || probe.at !== message.clientAt || !Number.isFinite(message.now)) return;
      probes.delete(message.id);
      const now = Date.now(), tick = performance.now(), elapsed = now - probe.at;
      if (elapsed < 0 || elapsed >= 2000 || Math.abs(tick - probe.tick - elapsed) > 50) return;
      // Prefer the least queued round trip. Invalidate the window on a wall clock jump.
      const origin = now - tick;
      if (samples.length && Math.abs(origin - samples[0].origin) > 50) samples.length = 0;
      samples.unshift({origin, elapsed, offset: message.now - (probe.at + elapsed / 2)});
      if (samples.length > 5) samples.pop();
      engine.offset = samples.reduce((a, b) => a.elapsed <= b.elapsed ? a : b).offset;
      engine.clockSynced = true;
      roundTrip=Math.round(tick-probe.tick);roundTripAt=now;updateLatency();
    }
    if (message.type === 'talk') engine.talkAck(message.enabled, message);
    if (message.type === 'stage-level' && state?.live?.id === message.performance && state?.live) {
      state.live.levels = message.levels;
      if(panel?.name==='stage-levels')refreshLevels(root,state);
    }
    if (message.type === 'voice' && state && message.voice) {
      state.voice = message.voice;
      engine.syncVoiceSeats?.(message.voice);
      if(panel?.name==='person')refreshLevels(root,state);
      voiceUI.update();
    }
    if (message.type === 'error') { engine.talkAck(false); notify(message.message); }
    if (message.type === 'lyric-scroll' && state?.live?.id === message.performance) {
      state.live.lyricScroll = message.ratio;
      state.live.lyricScrollAt = message.at || Date.now();
      updateTime();
    }
    if (message.type === 'notice') notify(message.message);
  };
  socket.onerror = () => {};
  socket.onclose = event => {
    if (ws !== socket) return;
    ws = null;
    clearTimeout(dialTimer);
    clearTimeout(clockTimer);
    connected = false;roundTripAt=0;updateLatency();
    if (event.code === 4001) {
      engine.close();
      state = null;
      closePanel();
      drawHome();
      notify('此身份已在其他设备打开，当前连接已退出');
      return;
    }
    if (!state) return;
    engine.resetListening();
    engine.leaveVoice?.();
    engine.stopTalk();
    drawRoom();
    const retries = openedAt !== null && performance.now() - openedAt >= 5000 ? 0 : failures;
    const delay = Math.min(4000, Math.round((250 + Math.random() * 100) * 2 ** retries));
    reconnectTimer = setTimeout(() => connect(Math.min(5, retries + 1)), delay);
  };
}

const atmosphere = new AtmosphereEffects({engine: () => engine, base});

function applyState(s, fromSocket = false) {
  const prior = state;
  // HTTP snapshots may predate an incremental seat update on this socket.
  if (!fromSocket && connected && prior?.party.id === s.party.id && prior.voice && s.party.status === 'active') s.voice = prior.voice;
  if (fromSocket && s.voice) engine?.syncVoiceSeats?.(s.voice);
  if (prior?.party.id === s.party.id && s.now) {
    const recent = prior.messages.filter(m => m.created >= s.now && !s.messages.some(other => other.id === m.id));
    if (recent.length) s.messages = [...s.messages,...recent].slice(-100);
  }
  state = s;
  atmosphere.sync(s.atmosphere);
  if (!prior || prior.party.id !== s.party.id) {
    root.innerHTML = header(s.party.name) + '<main class="room" id="room"></main>';
  } else {
    const name = root.querySelector('.brand-name');
    if (name) name.textContent = s.party.name;
  }
  drawRoom();
  engine?.sync(s).catch(e => notify(e.message));
  refreshPanel();
  tutorial.locate();
}

let stickerCatalog = [];
function stickerMarkup(text) {
  try {
    const value = JSON.parse(text);
    if (/^[a-f0-9]{20}$/.test(value.id)) {
      return '<img class="chat-sticker" loading="lazy" decoding="async" width="132" height="132" src="' + new URL('stickers/' + value.id + '.gif', apiBase) + '" alt="' + esc(value.name) + '">';
    }
  } catch {}
  return '';
}

async function openStickers(inline) {
  const picker = panel = {name: 'stickers', inline};
  layer('表情包', `<div class="stack sticker-picker">
    <div class="emoji-toolbar">${['😊', '🎵', '👏', '🌸', '🎤', '✨'].map(emoji => `<button type="button" class="quiet" data-action="emoji" data-emoji="${emoji}">${emoji}</button>`).join('')}</div>
    <input id="sticker-search" aria-label="查找表情" placeholder="搜索表情包名称">
    <div class="sticker-grid" id="sticker-grid" aria-live="polite"><span class="muted">正在读取表情包…</span></div>
    <div id="sticker-preview"></div>
    <button class="primary" id="send-sticker" data-action="send-sticker" disabled>发送表情包</button>
  </div>`, 'stickers');
  if (!stickerCatalog.length) stickerCatalog = (await api('stickers')).items;
  if (panel === picker) renderStickers();
}

function renderStickers() {
  const grid = document.getElementById('sticker-grid');
  if (!grid) return;
  const q = document.getElementById('sticker-search').value.trim();
  grid.innerHTML = stickerCatalog.filter(s => s.name.includes(q)).map(s =>
    `<button type="button" class="sticker-choice" data-action="pick-sticker" data-sticker="${s.id}" aria-pressed="${s.id === panel.selectedSticker}">
      <img width="64" height="64" loading="lazy" src="${new URL('stickers/' + s.id + '.webp', apiBase)}" alt="">
      <span>${esc(s.name)}</span>
    </button>`
  ).join('') || '<span class="muted">没有找到这个表情</span>';
}

function backFromStickers() {
  if (panel?.inline) {
    closePanel();
    root.querySelector('.inline-chat-form input')?.focus();
    return;
  }
  return showPanel('chat');
}

function messageMarkup(message) {
  if (message.type === 'gift') {
    return `<div class="message system">${icon('gift')}<span>${esc(message.text)}</span></div>`;
  }
  return `<div class="message ${message.user === identity.id ? 'own' : ''}">
    <span>${avatar(message.name, '', byId(message.user)?.avatar)}</span>
    <div class="message-content">
      <div class="message-name">${esc(message.name)}</div>
      <div class="message-bubble">${message.type === 'sticker' ? stickerMarkup(message.text) : esc(message.text)}</div>
    </div>
  </div>`;
}

function guideControls(personalOnly = false) {
  const live = state?.live, song = state?.songs.find(s => s.id === live?.song);
  if (!live || live.duet || live.desktop || !song?.guide_ready) return '';
  const personal = isSinger() ? `<label class="guide-volume"><span>自己听原唱 <output data-guide-personal-output>${Math.round((engine?.monitor.guide || 0) * 100)}%</output></span><input type="range" min="0" max="1.5" step=".01" value="${engine?.monitor.guide || 0}" data-guide-personal aria-label="自己听原唱音量"></label>` : '';
  const audience = !personalOnly && (isSinger() || manages()) ? `<label class="guide-volume"><span>观众听原唱 <output data-guide-public-output>${Math.round(state.tuning.guide * 100)}%</output></span><input type="range" min="0" max="1.5" step=".01" value="${state.tuning.guide}" data-guide-public aria-label="观众听原唱音量"></label>` : '';
  return personal || audience ? `<div class="guide-controls" data-performance="${live.id}">${personal}${audience}</div>` : '';
}

function chatForm(inline = false) {
  return `<form class="chat-form${inline ? ' inline-chat-form' : ''}" data-form="chat">
    <button type="button" class="icon-button chat-stickers" data-action="stickers" aria-label="表情包" title="表情包">${icon('smile')}</button>
    <input name="message" aria-label="${inline ? '聊天输入框' : '消息'}" placeholder="说点什么…" maxlength="300" autocomplete="off" value="${esc(draft)}">
    <button class="${inline ? 'secondary' : 'primary'}" type="submit">发送</button>
  </form>`;
}

const micLabel = '<span>按住说话</span>';

function drawRoom() {
  const room = document.getElementById('room');
  if (!room) return;
  const savedLyrics = document.getElementById('lyrics');
  const savedRatio = savedLyrics?.classList.contains('manual') ? savedLyrics.scrollTop / Math.max(1, savedLyrics.scrollHeight - savedLyrics.clientHeight) : null;
  const live = state.live, singer = byId(live?.user);
  const song = state.songs.find(s => s.id === live?.song), mine = isSinger(), queue = state.queue;
  const canPick = !mine && state.party.status === 'active' && !queue.some(q => q.user === identity.id);
  const queuedAt = queue.findIndex(q => q.user === identity.id);
  const ended = state.party.status === 'ended';
  const idleTitle = ended ? '本场已结束' : queuedAt >= 0 ? '你排在第 ' + (queuedAt + 1) + ' 位'
    : queue.length ? '下一位：' + queue[0].name : '';
  const focus = rememberControl(room.querySelector('.room-side'));

  root.classList.toggle('room-idle', !live);
  room.classList.toggle('performing', !!live);
  room.classList.toggle('am-singing', mine);
  room.dataset.lines = lyricCount;
  const partner = byId(live?.duet?.partner);
  const singers = (singer?.name || '演唱者') + (partner ? ' & ' + partner.name : '');
  const ready = !live?.duet || (live.duet.leadReady && live.duet.partnerReady);
  const pickButton = canPick ? `<button type="button" class="primary" data-action="pick-songs">${icon('music')}点歌</button>` : '';
  const rendered = document.createElement('template');
  rendered.innerHTML = `<div class="room-side">
    <section class="stage ${live ? '' : 'idle'}" aria-label="舞台">
      ${live ? `<div class="stage-head">
        <div class="now-playing ${live.playing ? 'active' : ''}">
          <div class="performers">${avatar(singer?.name || '♪', '', singer?.avatar)}${partner ? avatar(partner.name, '', partner.avatar) : ''}</div>
          <div class="track-info">
            <div class="track-title">
              <strong class="song-title" title="${esc(song?.title || '本机音频')}">${esc(song?.title || '本机音频')}</strong>
              ${live.semitones ? `<span class="key-badge">${pitchLabel(live.semitones)}</span>` : ''}
            </div>
            <div class="track-detail">
              <span class="singer-name" title="${esc(singers)}">${esc(singers)}</span>
              <span class="live-status" ${live.duet ? 'id="duet-turn"' : ''}>${live.duet ? esc(duetTurn(live, identity.id, duetName, -1)) : live.playing ? '演唱中' : live.positionNow > 0 ? '已暂停' : '准备中'}</span>
            </div>
          </div>
          ${isAdmin() ? '<button type="button" class="secondary stage-level-open" data-action="stage-levels" title="调节本首人声和伴奏">本首音量</button>' : ''}
        </div>
      </div>
      <div class="lyrics" id="lyrics"><div class="lyric-main">♪</div></div>
      <div class="stage-timeline">
        <span id="position">${fmt(live.positionNow)}</span>
        ${mine && live.user === identity.id && !live.desktop
          ? `<input class="seek" id="seek" type="range" min="0" max="${live.duration}" value="${live.positionNow}" step=".1" aria-label="伴奏进度">`
          : '<div class="progress-track"><span id="progress"></span></div>'}
        <span>${live.desktop ? '本机音频' : fmt(live.duration)}</span>
      </div>
      <div class="stage-actions">
        ${live.duet ? `<div class="duet-bar">
          ${duetBar(live, identity.id, engine?.duetMode)}
        </div>` : ''}
        ${guideControls() ? '<button type="button" class="secondary" data-action="guide-levels">原唱音量</button>' : ''}
        ${mine ? `
          ${live.user !== identity.id || !ready ? '' : live.desktop
            ? `<button type="button" class="secondary" data-action="desktop-source" ${engine?.desktopStream ? 'hidden' : ''}>重新连接系统音频</button>`
            : `<button type="button" class="primary" data-action="${live.playing ? 'pause' : 'play'}" ${engine?.preparing ? 'disabled' : ''}>${icon(live.playing ? 'pause' : 'play')}${engine?.preparing ? '准备中' : live.playing ? '暂停' : '播放'}</button>`}
          <button type="button" class="secondary stop" data-action="finish" aria-label="结束演唱">${icon('stop')}结束<span>演唱</span></button>
        ` : `
          ${queue.length ? `<button type="button" class="secondary" data-action="queue" data-room-queue>${icon('queue')}排麦 ${queue.length} 人</button>` : ''}
          ${pickButton}`}
      </div>` : `<div class="stage-idle">
        ${stageArt}
        ${idleTitle ? `<p class="stage-prompt">${esc(idleTitle)}</p>` : ''}
        ${pickButton}
        ${queue.length ? `<button type="button" class="queue-summary" data-action="queue" data-room-queue>${icon('queue')}排麦 ${queue.length} 人<small>${esc(queue.slice(0, 3).map(q => q.name).join('、'))}</small>${icon('chevron')}</button>` : ''}
        ${state.performances.some(p => p.user === identity.id) ? `<button type="button" class="quiet" data-action="downloads">${icon('download')}我的录音</button>` : ''}
      </div>`}
    </section>
  </div>`;

  const nextSide = rendered.content.firstElementChild;
  const previousSide = room.querySelector('.room-side');
  if (previousSide) {
    const sideTop = previousSide.scrollTop;
    previousSide.replaceWith(nextSide);
    nextSide.scrollTop = sideTop;
    focusControl(nextSide, focus);
  } else {
    room.innerHTML = `<section class="chat-preview" aria-label="聊天">
      ${voiceUI.bar()}
      <div class="messages" id="preview-messages"></div>
      ${chatForm(true)}
    </section>
    <nav class="dock" aria-label="房间互动">
      <button type="button" id="mic-button" aria-label="按住说话" title="按住说话（电脑可按空格键）">${icon('mute')}${micLabel}</button>
      <button type="button" class="gift-dock" data-action="gift">${icon('gift')}<span>送礼</span></button>
      <button type="button" class="chat-dock" data-action="chat">${icon('chat')}<span>聊天</span></button>
      <button type="button" class="queue-dock" data-action="queue" ${mine ? '' : 'hidden'}>${icon('queue')}<span>排麦</span></button>
    </nav>`;
    room.prepend(nextSide);
    const preview = room.querySelector('#preview-messages');
    preview.addEventListener('scroll', () => {
      // A resize may clamp scrollTop before the ResizeObserver callback.
      if (preview.clientHeight === preview.lastHeight && preview.clientWidth === preview.lastWidth) {
        preview.followLatest = nearBottom(preview);
      }
    });
    previewResize.disconnect();
    previewResize.observe(preview);
  }

  const queueDock = room.querySelector('.queue-dock');
  if (queueDock) queueDock.hidden = !mine;

  paintMessages(room.querySelector('#preview-messages'));
  const onlineCount = document.getElementById('online-count');
  if (onlineCount) onlineCount.textContent = onlineLabel();
  const dot = root.querySelector('.connection-dot');
  dot?.classList.toggle('offline', !connected);
  dot?.setAttribute('aria-label', connected ? '已连接' : '正在重连');
  updateMic();
  updateTime();

  if (savedRatio !== null && mine) {
    const lyrics = document.getElementById('lyrics');
    if (lyrics?.classList.contains('manual')) lyrics.scrollTop = savedRatio * (lyrics.scrollHeight - lyrics.clientHeight);
  }
}

const nearBottom = list => list.scrollHeight - list.scrollTop - list.clientHeight < 4;
// Resizing the stage must not hide the latest message or move a reader through history.
const previewResize = new ResizeObserver(entries => {
  for (const {target} of entries) {
    target.lastHeight = target.clientHeight;
    target.lastWidth = target.clientWidth;
    if (target.followLatest !== false || target.scrollHeight <= target.clientHeight) {
      target.followLatest = true;
      target.scrollTop = target.scrollHeight;
    }
  }
});

function receiveMessage(message) {
  if (!message?.id || message.party !== state?.party.id || state.messages.some(m => m.id === message.id)) return;
  state.messages = [...state.messages, message].sort((a,b) => a.created - b.created).slice(-100);
  paintMessages(document.getElementById('preview-messages'));
  paintMessages(document.getElementById('chat-messages'));
}

function paintMessages(list) {
  if (!list) return;
  const top = list.scrollTop, atBottom = list.followLatest ?? nearBottom(list);
  list.innerHTML = state.messages.length
    ? state.messages.map(messageMarkup).join('')
    : '<p class="empty-chat">还没有消息，打个招呼吧</p>';
  list.scrollTop = atBottom ? list.scrollHeight : top;
}

function updateMic() {
  const button = document.getElementById('mic-button');
  // Leaving clears the room state before the engine reports its last change.
  if (!button || !engine || !state) return;
  const voice = voiceUI.update();
  const recording = isSinger() && !!state.live.playing;
  const on = !engine.backgrounded && (engine.micOn || engine.talking || (voice.clip && !voice.pending));
  const holding = engine.talking && engine.wantTalk;
  const toggle = recording || voice.pending || voice.seated || !!voice.clip;
  const muted = member()?.muted || state.party.status!=='active';
  const text = state.party.status!=='active' ? '本场已结束' : muted ? '已禁言' :
    voice.pending ? '连接中' : voice.clip ? '放录音中' : voice.seated ? (voice.muted ? '已静音' : '麦克风已开') :
    holding ? '发言中' : recording ? (on?'录音中':'已静音') : isSinger() ? '已静音' : '按住说话';
  const action = muted ? '' : voice.pending ? '取消' : voice.clip ? '点按停止' :
    holding ? '松开结束' : toggle ? (on?'点按静音':'点按开麦') : isSinger()?'按住说话':'';
  button.innerHTML = icon(voice.clip ? 'stop' : on ? 'mic' : 'mute') + '<span>'+text+(action?'<small>'+action+'</small>':'')+'</span>';
  button.classList.toggle('active', on);
  button.classList.toggle('holding', holding);
  button.dataset.mode = toggle?'toggle':'hold';
  button.disabled=!!muted;
  button.title = [text,action].filter(Boolean).join('，');
  button.setAttribute('aria-label',button.title);
  root.querySelectorAll('[data-guide-personal]').forEach(el => {
    if (document.activeElement !== el) el.value = engine.monitor.guide || 0;
  });
  root.querySelectorAll('[data-guide-personal-output]').forEach(el => {
    el.textContent = Math.round((engine.monitor.guide || 0) * 100) + '%';
  });
  const desktopSource = root.querySelector('[data-action="desktop-source"]');
  if (desktopSource) desktopSource.hidden = !!engine.desktopStream;
  const play = root.querySelector('[data-action="play"]');
  if (play) {
    play.disabled = !!engine.preparing;
    play.innerHTML = icon('play') + (engine.preparing ? '准备中' : '播放');
  }
}

function pitchLabel(value) {
  return value > 0 ? '升 ' + value + ' 半音' : value < 0 ? '降 ' + Math.abs(value) + ' 半音' : '原调';
}

function lyricWindow(rows, index, center, performance) {
  const radius = (lyricCount - 1) / 2;
  return Array.from({length: lyricCount}, (_, slot) => {
    const row = index + slot - radius, current = slot === radius;
    const role = rows[row] && performance?.duet.parts ? duetRole(performance, identity.id, duetName, performance.duet.parts[row]) : null;
    const text = current ? center : `<div class="lyric-side">${esc(rows[row]?.text || '')}</div>`;
    const badge = role ? `<span class="part-label" title="${esc(role.label)}">${esc(role.label)}</span>` : '';
    return `<div class="lyric-line${current ? ' is-current' : ''}"${role ? ` data-voice="${role.voice}"` : ''}>${badge}${text}</div>`;
  }).join('');
}

function updateTime() {
  if (!state) return;
  const heard = engine?.heardPosition(), live = state.live;
  const performance = state.performances.find(p => p.id === heard?.performance);
  const song = state.songs.find(s => s.id === (isSinger() ? live?.song : performance?.song || live?.song));
  const pos = heard?.position ?? (live?.position || 0);
  const position = document.getElementById('position');
  if (position) position.textContent = fmt(pos);
  const progress = document.getElementById('progress');
  if (progress) progress.style.width = (Math.min(1, pos / (song?.duration || live?.duration || 1)) * 100) + '%';
  const seek = document.getElementById('seek');
  if (seek && document.activeElement !== seek) seek.value = pos;

  const timed = lyricLines(song), valid = timed.filter(l => Number.isFinite(l.time)), lyrics = document.getElementById('lyrics');
  if (!lyrics) return;
  const plain = (song?.lyrics || '').split(/\r?\n/).filter(x => x.trim());
  const manual = plain.length && (!valid.length || hasUntimedLyrics(timed));
  lyrics.classList.toggle('manual', !!manual);
  if (manual) {
    if (!timed.length && lyrics._plainSource !== song.lyrics) {
      lyrics._plainSource = song.lyrics;
      lyrics._plainRows = plain.map(text => ({text, time: null}));
    }
    paintScrollableLyrics(lyrics, timed.length ? timed : lyrics._plainRows, pos, {
      key: song.id + ':scroll',
      ratio: live?.lyricScroll || 0,
      scrollAt: live?.lyricScrollAt || 0,
      local: isSinger(),
    });
    return;
  }
  if (!valid.length) {
    lyrics.innerHTML = '<div class="lyric-main">' + (live ? '♪' : '') + '</div>';
    return;
  }
  // A listener can still be hearing the tail of the previous performance.
  const duet = live?.duet && song.id === live.song && (!heard || heard.performance === live.id) ? live : null;
  const turn = document.getElementById('duet-turn');
  if (turn && duet) {
    const text = duetTurn(duet, identity.id, duetName, currentLyricIndex(valid, pos));
    if (turn.textContent !== text) turn.textContent = text;
  }
  const roleKey = duet ? ':' + duet.id + ':' + duet.duet.revision : '';
  if (pos < valid[0].time) {
    const remaining = Math.ceil(valid[0].time - pos), key = song.id + ':intro:' + remaining + ':' + lyricCount + roleKey;
    if (lyrics.dataset.key !== key) {
      lyrics.dataset.key = key;
      lyrics.innerHTML = lyricWindow(valid, -1, `<div class="lyric-main">前奏 ${fmt(remaining)}</div>`, duet);
    }
    return;
  }
  const index = Math.max(0, currentLyricIndex(valid, pos));
  const row = timed.indexOf(valid[index]), key = song.id + ':' + index + ':' + lyricCount + roleKey;
  if (lyrics.dataset.key !== key || lyrics._timed !== timed) {
    lyrics.dataset.key = key;
    lyrics._timed = timed;
    lyrics.innerHTML = lyricWindow(timed, row, `<div class="lyric-main">${esc(valid[index]?.text || '')}</div>`, duet);
  }
  paintKaraoke(lyrics.querySelector('.lyric-main'), valid[index], pos);
}

let lyricFrameAt = 0;
function lyricFrame(now) {
  if (!document.hidden && now - lyricFrameAt >= 30) {
    lyricFrameAt = now;
    updateTime();
  }
  requestAnimationFrame(lyricFrame);
}
requestAnimationFrame(lyricFrame);

// A sheet opened from another sheet goes back to it. Clicking outside closes them all.
const panelParents = {mictest: 'monitor', 'confirm-song': 'songs', upload: 'songs', 'batch-upload': 'songs', 'edit-song': 'songs', lyrics: 'songs', key: 'songs', person: 'people'};
let panelOrigin = null;

function layer(title, body, name) {
  navigation.beforeOpen();
  closePanel(false);
  const backdrop = document.createElement('div');
  backdrop.className = 'layer-backdrop';
  backdrop.dataset.action = 'dismiss';
  root.append(backdrop);
  const el = document.createElement('section');
  el.className = 'layer ' + name + '-layer';
  el.id = 'layer';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-labelledby', 'panel-title');
  el.innerHTML = `<header class="layer-head">
    <div class="layer-title">
      <button type="button" class="icon-button" data-action="close" aria-label="返回">${icon('back')}</button>
      <span id="panel-title">${esc(title)}</span>
    </div>
  </header>
  <div class="layer-body" id="panel-body">${body}</div>`;
  root.append(el);
  navigation.open(el);
}

function closePanel(reset = true) {
  voiceUI.detach();
  const upload = root.querySelector('form[data-form="upload"]');
  if (upload && !upload.dataset.sent && state) {
    const values = Object.fromEntries(['title','artist','lyrics','language','source_mode'].map(k => [k,upload.elements.namedItem(k).value]));
    values.autoLyrics = upload.elements.namedItem('autoLyrics').checked;
    uploadDraft = values.title || values.artist || values.lyrics || !values.autoLyrics ? {party:state.party.id, formId:upload.dataset.formId, values} : null;
  }
  const localToast = document.querySelector('#toast[data-panel-local]');
  if (localToast) localToast.hidden = true;
  practiceCleanup?.();
  practiceCleanup = null;
  for (const audio of root.querySelectorAll('#layer audio')) {
    if (audio.src?.startsWith('blob:')) URL.revokeObjectURL(audio.src);
  }
  engine?.stopMicTest();
  root.querySelector('.layer')?.remove();
  root.querySelector('.layer-backdrop')?.remove();
  const inlineInput = root.querySelector('.inline-chat-form input');
  if (inlineInput && inlineInput.value !== draft) inlineInput.value = draft;
  if (reset) {
    panel = null;
    panelOrigin = null;
    navigation.close();
    queueMicrotask(offerStartupUpdate);
  }
}

const mixSliders = [
  ['vocal', '人声', 0, 2, .01, '%'],
  ['backing', '伴奏', 0, 1.5, .01, '%'],
  ['reverb', '混响', 0, .6, .01, '%'],
  ['noise', '降噪', 0, 1, .01, '%'],
];
const advancedMixSliders = [
  ['threshold', '压缩阈值', -36, 0, 1, ' dBFS'],
  ['ratio', '压缩比例', 1, 8, .5, ':1'],
  ['highpass', '高通', 0, 250, 5, ' Hz'],
  ['offset', '人声提前', -1000, 1000, 5, ' ms'],
  ['low', '低频', -12, 12, .5, ' dB'],
  ['high', '高频', -12, 12, .5, ' dB'],
  ['attack', '起音', 1, 100, 1, ' ms'],
  ['release', '释放', 30, 1000, 10, ' ms'],
  ['mid', '中频', -12, 12, .5, ' dB'],
];
const mixDefaults = {vocal: 1, backing: .65, reverb: .15, noise: 0, threshold: -18, ratio: 2, attack: 20, release: 120, highpass: 80, low: 0, mid: 0, high: 0, offset: 0};

function formatMixValue(value, unit) {
  return (unit === '%' ? Math.round(value * 100) : value) + unit;
}

function mixerSlider([key, label, min, max, step, unit], values) {
  const value = values[key] ?? mixDefaults[key];
  return `<label class="slider mix-${key}">
    <span>${label}<output>${formatMixValue(value, unit)}</output></span>
    <input name="${key}" type="range" min="${min}" max="${max}" step="${step}" value="${value}" data-mix-unit="${unit}" data-tune>
  </label>`;
}

function tuningForm() {
  const values = {...state.tuning, ...draftTuning};
  const sliders = fields => fields.map(field => mixerSlider(field, values)).join('');
  return `<form class="settings tuning-form" data-form="tune">
    <div class="group">
      <p class="muted">这里调的是全房听到的声音。</p>
      <div class="presets" role="group" aria-label="快速预设">
        <button class="secondary" type="button" data-action="preset" data-preset="natural">自然</button>
        <button class="secondary" type="button" data-action="preset" data-preset="pop">流行</button>
        <button class="secondary" type="button" data-action="preset" data-preset="ballad">抒情</button>
      </div>
      <div class="sliders basic-mix">${sliders(mixSliders)}</div>
    </div>
    <details class="group">
      <summary>高级调音</summary>
      <div class="sliders advanced-mix">${sliders(advancedMixSliders)}</div>
    </details>
    <div class="tune-actions">
      <button class="quiet" type="button" data-action="takeover">接管调音</button>
      <button class="primary" type="submit">应用</button>
    </div>
  </form>`;
}

async function populateMicrophones() {
  const select = document.getElementById('mic-input-device'), mic = engine?.microphone();
  if (!select || !mic) return;
  const options = await mic.options();
  if (!select.isConnected) return;
  select.replaceChildren(...options.map(item => new Option(item.label, item.id)));
  if (mic.selected && !options.some(item => item.id === mic.selected)) {
    const unavailable = new Option('上次选择的麦克风已不可用', mic.selected);
    unavailable.disabled = true;
    select.append(unavailable);
  }
  select.value = mic.selected;
  const status = document.getElementById('mic-input-status');
  if (mic.communication) {
    status.textContent = '系统正使用通话音频。结束通话后请刷新设备，蓝牙听歌建议选手机自带麦克风。';
  } else if (mic.selected.startsWith('native:external-')) {
    status.textContent = '正在选择有线或 USB 输入。重开应用后会默认使用手机麦克风，请先试麦确认。';
  } else if (mic.phoneDefault && options.some(item => item.id === 'native:builtin')) {
    status.textContent = mic.selected === 'native:builtin'
      ? '用手机麦克风收音，耳机负责播放。唱歌时请把手机靠近嘴边。'
      : '使用耳机麦克风可能会切到蓝牙通话通道。伴奏变轻时，切回「手机自带麦克风」。';
  } else {
    status.textContent = options.length > 1
      ? '耳机播放由系统控制，选择输入后可试麦确认。'
      : '当前客户端只提供系统默认输入。授权并刷新后仍只有一项时，录音设备由系统决定。';
  }
}

function autoLyricsField() {
  return `<div class="lyric-lookup">
    <label class="check"><input type="checkbox" name="autoLyrics" value="1" checked>缺少歌词时联网查找</label>
    <p class="muted">优先使用手动歌词和音频内嵌歌词。联网只向 LRCLIB 发送歌名和歌手，未填歌名时会参考文件名。</p>
  </div>`;
}

function syncUploadMode(form) {
  const backing = form.elements.namedItem('source_mode').value === 'backing';
  form.querySelector('#upload-source-file').name = backing ? 'backing' : 'original';
  form.querySelector('#upload-source-label').textContent = backing ? '歌曲或伴奏文件' : '原唱文件';
  form.querySelector('#upload-reference-label').hidden = !backing;
  form.elements.namedItem('reference').disabled = !backing;
}

function lyricFileField() {
  return '<label>导入歌词文件<input type="file" data-lyric-file accept=".lrc,.alrc,.irc,.txt,text/plain"></label>';
}

async function showPanel(name, params = {}) {
  panel = {name, ...params};
  if (name === 'voice' || name === 'mic-clips') return voiceUI.open(name);
  if (name === 'rename' && identity && !state) {
    layer('修改昵称', `<form class="stack" data-form="rename">
      <label>新昵称<input name="nickname" autocomplete="nickname" maxlength="20" required value="${esc(identity.name)}" aria-describedby="name-hint"></label>
      <small id="name-hint" class="muted">1～20 个字。更改后，歌房里的朋友也能看到新昵称。</small>
      <button type="submit" class="primary">保存昵称</button>
    </form>`, name);
    const field = root.querySelector('[data-form="rename"] input');
    field?.focus(); field?.select();
    return;
  }
  if (name === 'avatar') {
    layer('头像', `<form class="stack" data-form="avatar">
      <div class="avatar-preview">${avatar(identity?.name, '', identity?.avatar)}</div>
      ${identity ? '' : `<label>昵称<input name="nickname" maxlength="20" required value="${esc(document.getElementById('nickname')?.value || '')}"></label>`}
      <label>选一张图片<input type="file" name="photo" accept="image/*" required></label>
      <button class="primary" type="submit">保存头像</button>
    </form>`, name);
    return;
  }

  if (name === 'create-room') {
    layer('创建歌房', `<form class="stack" id="create-party" data-form="create">
      ${identity ? '' : `<label>昵称<input name="nickname" maxlength="20" autocomplete="nickname" required value="${esc(document.getElementById('nickname')?.value || '')}"></label>`}
      <label>歌房名称<input name="name" maxlength="30" value="今晚一起唱" placeholder="给歌房起个名字"></label>
      <label>谁能看到<select name="visibility">
        <option value="full">公开，显示人数和昵称</option>
        <option value="count">公开，只显示人数</option>
        <option value="basic">公开，只显示房名</option>
        <option value="private">不公开，只能凭邀请进入</option>
      </select></label>
      <label>密码（可选）<input name="password" type="password" maxlength="64" autocomplete="new-password" placeholder="留空就不需要密码"></label>
      <button class="primary" type="submit">创建并进入</button>
    </form>`, name);
    return;
  }

  if (name === 'admin-login') {
    layer('管理员登录', `<form class="stack" data-form="admin-login">
      <input type="checkbox" name="admin" checked hidden>
      ${identity ? '' : `<label>昵称<input name="nickname" maxlength="20" autocomplete="nickname" required value="${esc(document.getElementById('nickname')?.value || '')}"></label>`}
      <label>管理员 Key<input name="adminKey" type="password" autocomplete="off" required></label>
      <button class="primary" type="submit">登录</button>
    </form>`, name);
    return;
  }

  if (name === 'chat') {
    layer('聊天', `<div class="messages" id="chat-messages"></div>${chatForm()}`, name);
    paintMessages(document.getElementById('chat-messages'));
    const input = root.querySelector('.chat-layer .chat-form input');
    setTimeout(() => input.isConnected && input.focus(), 30);
    return;
  }

  if (name === 'guide-offer') {
    layer('欢迎，' + identity.name, `<div class="stack guide-welcome">
      <p>开唱后，房间里的朋友都能听到你，歌声会自动录下来。</p>
      <button class="primary" data-action="guide-familiar">进入歌房</button>
      <button class="quiet" data-action="guide-start">先看看怎么用</button>
    </div>`, name);
    return;
  }

  if (name === 'mictest') {
    layer('试麦', practiceMarkup(), name);
    practiceCleanup = attachPractice(root.querySelector('.mic-practice'), engine);
    return;
  }

  if (name === 'queue') { layer('排麦', queueMarkup(), name); return; }

  if (name === 'songs') {
    panel.songRevision = songListRevision();
    layer('点歌', songsMarkup(), name);
    return;
  }

  if (name === 'edit-song') {
    const song = state.songs.find(item => item.id === params.song);
    if (!song || !isAdmin()) return;
    const full = await api(`parties/${state.party.id}/songs/${song.id}/lyrics`);
    if (panel?.name !== name || panel?.song !== song.id) return;
    layer('编辑歌曲', `<form class="stack" data-form="edit-song">
      <div class="song-meta-fields">
        <label>歌名<input name="title" maxlength="80" value="${esc(song.title)}" required></label>
        <label>歌手<input name="artist" maxlength="80" value="${esc(song.artist)}"></label>
      </div>
      <label>标签<input name="tags" maxlength="120" value="${esc(song.tags)}" placeholder="例如 粤语、合唱"></label>
      ${languageSelect(song.lyric_language)}
      <label>歌词<textarea name="lyrics" rows="7" maxlength="131072" placeholder="每行一句">${esc(full.lyrics)}</textarea></label>
      ${lyricFileField()}
      ${full.lyrics ? `<button class="secondary" type="button" data-action="lyrics" data-song="${song.id}">试听并逐句校正</button>` : ''}
      <button class="primary" type="submit">保存</button>
    </form>`, name);
    return;
  }

  if (name === 'upload') {
    layer('上传歌曲', `<form class="stack" data-form="upload">
      <p class="muted">上传后所有歌房都能点，请不要上传私人录音。</p>
      <div class="notice" data-restored hidden>已恢复这次进房填过的内容，请重新选音频。<button class="quiet" type="button" data-action="discard-upload">清空</button></div>
      <div class="upload-sources">
        <label class="upload-source">处理方式<select name="source_mode" id="upload-source-mode">${uploadModeOptions}</select></label>
        <label><span id="upload-source-label">原唱文件</span><input type="file" id="upload-source-file" name="original" required></label>
      </div>
      <div class="song-meta-fields">
        <label class="upload-title">歌名<input name="title" maxlength="80" placeholder="默认用文件名"></label>
        <label>歌手<input name="artist" maxlength="80" placeholder="选填"></label>
      </div>
      <div class="upload-lyrics">
        <div class="lyric-import-fields">
          ${lyricFileField()}
          ${languageSelect()}
        </div>
        <label>歌词（选填）<textarea name="lyrics" rows="3" maxlength="131072" placeholder="可直接粘贴歌词，每行一句，支持 LRC"></textarea></label>
        <label id="upload-reference-label" hidden>原唱参考（可选，用来对齐歌词）<input type="file" name="reference" disabled></label>
        ${autoLyricsField()}
      </div>
      <button class="primary">上传</button>
      <div id="upload-progress" role="status" hidden>正在上传，请不要关闭页面…<progress></progress></div>
      ${folderUploadAvailable ? '<button class="quiet" type="button" data-action="batch-upload">一次上传整个文件夹</button>' : ''}
    </form>`, name);
    const form = root.querySelector('form[data-form="upload"]');
    form.dataset.formId = crypto.randomUUID();
    if (uploadDraft?.party === state.party.id) {
      for (const [key,value] of Object.entries(uploadDraft.values)) {
        const field = form.elements.namedItem(key);
        if (key === 'autoLyrics') field.checked = value;
        else field.value = value;
      }
      form.querySelector('[data-restored]').hidden = false;
    }
    syncUploadMode(form);
    return;
  }

  if (name === 'batch-upload') {
    if (!folderUploadAvailable || state.party.status !== 'active') return;
    const route = `parties/${state.party.id}/upload`;
    layer('上传文件夹', `<div class="stack">
      <p class="muted">上传后所有歌房都能点。同名的歌词文件会自动配上，子文件夹也算。</p>
      <label>处理方式<select data-batch-mode>${uploadModeOptions}</select></label>
      <small class="muted">直接播放会保留文件中的人声。</small>
      ${autoLyricsField()}
      <label>选一个文件夹，选好就开始<input type="file" data-batch-folder webkitdirectory multiple></label>
      <p class="muted">上传时请不要关闭这一页。</p>
      <button class="secondary" data-batch-stop type="button" hidden>停止后面的上传</button>
      <p data-batch-summary role="status"></p>
      <ol class="batch-upload-list" data-batch-list></ol>
    </div>`, name);
    attachBatchUpload(document.getElementById('panel-body'), data=>api(route,{method:'POST',body:data,raw:true}));
    return;
  }

  if (name === 'stage-levels' && isAdmin() && state.live) {
    panel.performance=state.live.id;
    return showStageLevels(state,esc,layer);
  }
  if (name === 'people') { layer('在线成员', peopleMarkup(), name); return; }

  if (name === 'person') {
    const person = byId(params.user);
    if(!person?.online)return showPanel('people');
    const host = person.role === 'host';
    const assignable = isAdmin() && person.id !== state.party.owner && person.role !== 'admin';
    layer(person.name, `<div class="stack person-actions">
      ${isAdmin()?chatControl(person.id,esc(person.name),state,person.id===identity.id)+'<small class="muted">仅调节此人的聊天音量，全房生效。强制闭麦后仍可主动开麦。</small>':''}
      ${assignable ? `<form class="stack" data-form="role"><input type="hidden" name="user" value="${person.id}"><input type="hidden" name="role" value="${host ? 'audience' : 'host'}"><button class="secondary" type="submit">${host ? '取消主持人' : '设为主持人'}</button></form>` : ''}
      ${manages() && person.id !== identity.id ? `<button class="secondary" data-action="muteperson" data-user="${person.id}" data-muted="${person.muted ? 0 : 1}">${person.muted ? '解除禁言' : '禁言'}</button>` : ''}
      ${!(assignable || (manages() && person.id !== identity.id)) ? `<p class="muted">身份：${host ? '主持人' : person.role === 'admin' ? '管理员' : '房间成员'}</p>` : ''}
    </div>`, name);
    refreshLevels(root,state);
    return;
  }

  if (name === 'atmosphere-test') {
    if (member()?.role !== 'admin') return;
    layer('气氛特效测试', `<div class="stack">
      <p class="muted">全房间预览特效，不扣憨币，也不计入收礼。演唱中会持续到下麦；空麦时可以手动停止。</p>
      ${[1, 2, 3, 4].map(n => `<button class="secondary" data-action="preview-atmosphere" data-level="${n}">预览第 ${n} 档特效</button>`).join('')}
      <button class="quiet" data-action="preview-atmosphere" data-level="0">恢复实际气氛</button>
    </div>`, name);
    return;
  }

  if (name === 'gift') {
    const performances = state.performances;
    if (!performances.length) { notify('还没有人唱过，等有人开唱再送'); return; }
    const heard = engine?.heardPosition()?.performance;
    panel.target = params.target || performances.find(p => p.id === heard)?.id || performances[0].id;
    panel.kind = params.kind ?? 2;
    layer('送礼', giftMarkup(), name);
    return;
  }

  if (name === 'stats') {
    if (!isAdmin() || state.party.status !== 'ended') return;
    const result = await api('parties/' + state.party.id + '/results');
    layer('歌会统计', `<div class="stack">
      <button class="secondary" data-action="export-stats">${icon('download')}导出统计 JSON</button>
      <p class="muted">本场已结束，统计只有管理员能看到。</p>
      <div class="people">${result.people.map((p, i) => `<div class="person"><span class="person-name">${i + 1}. ${esc(p.name)}，${p.songs} 首</span><strong>${p.score}</strong></div>`).join('')}</div>
    </div>`, name);
    return;
  }

  if (name === 'tune') { layer('公共调音', tuningForm(), name); return; }

  if (name === 'guide-levels') { layer('原唱音量', guideControls(), name); return; }

  if (name === 'monitor') {
    const troubleshooting = root.querySelector('.monitor-layer .troubleshoot')?.open;
    layer('声音', `<div class="settings">
      <section class="group">
        <h3>我听到的音量</h3>
        ${mobileAudio ? '<p class="muted">退到后台或锁屏时会暂停收音和播放，回来后自动跟上。</p>' : ''}
        ${[['programme', '总音量'], ['backing', '伴奏'], ['talk', '讲话']].map(([key, label]) =>
          `<label class="slider"><span>${label}<output>${Math.round((engine.monitor[key] || 0) * 100)}%</output></span><input type="range" min="0" max="1" step=".01" value="${engine.monitor[key]}" data-monitor="${key}"></label>`
        ).join('')}
        ${guideControls(true)}
        ${isSinger() ? `<label class="check"><input type="checkbox" data-ear ${engine.monitor.ear ? 'checked' : ''}>耳返（实时听到自己的声音）</label>` : ''}
      </section>
      <section class="group">
        <h3>麦克风</h3>
        <select id="mic-input-device" aria-label="麦克风输入设备"><option value="">系统默认</option></select>
        <p class="muted" id="mic-input-status" aria-live="polite">耳机播放由系统控制。先在系统里选好耳机，再在这里选麦克风。</p>
        <div class="button-row monitor-mic-actions">
          <button class="secondary" data-action="mictest">${icon('mic')}试麦</button>
          <button class="secondary" data-action="mic-input-refresh">刷新设备</button>
          ${!isSinger() ? `<button class="secondary" data-action="voice">${icon('mic')}语音聊天</button>` :
            engine.canToggle() ? `<button class="secondary" data-action="togglemic">${icon(engine.micOn ? 'mute' : 'mic')}${engine.micOn ? '关闭麦克风' : '开启麦克风'}</button>` : ''}
        </div>
        ${!engine.canToggle() && isSinger() ? '<p class="muted">准备和暂停时已静音，按住下方的话筒可以临时说话。</p>' : ''}
      </section>
      <section class="group">
        <label class="field-row">歌词显示行数<select id="lyric-count">${[1, 3, 5, 7].map(n => `<option value="${n}" ${n === lyricCount ? 'selected' : ''}>${n} 行</option>`).join('')}</select></label>
      </section>
      <details class="group troubleshoot" ${troubleshooting ? 'open' : ''}>
        <summary>遇到问题</summary>
        <div class="stack device-sync">
          <button class="secondary" data-action="resumesound">${icon('headphones')}听不到声音？点这里恢复</button>
          <p class="muted">首次演唱需校准一次。摘下耳机靠近麦克风，安静等待三声测试音。换设备后请重新校准。</p>
          <span>${engine.measurement ? '设备补偿 '+engine.measurement.milliseconds+' 毫秒' : '尚未校准'}</span>
          <button class="secondary" data-action="calibrate">播放测试音并自动校准</button>
          <p class="muted">网络往返延迟：<span id="sound-rtt">${networkLabel()}</span></p>
        </div>
      </details>
    </div>`, name);
    await populateMicrophones();
    return;
  }

  if (name === 'menu') {
    const row = (action, glyph, label, cls = '') => `<button type="button" class="menu-row ${cls}" data-action="${action}">${icon(glyph)}<span>${label}</span>${cls ? '' : icon('chevron')}</button>`;
    layer('更多', `<div class="menu">
      ${manages() ? `<div class="menu-group">${row('tune', 'tune', '公共调音')}</div>` : ''}
      <div class="menu-group">
        ${row('downloads', 'download', installed ? '我的录音' : '录音与下载')}
        <button type="button" class="menu-row" data-action="avatar">${avatar(identity?.name, '', identity?.avatar)}<span>头像</span>${icon('chevron')}</button>
        <button type="button" class="menu-row" data-action="toggle-theme" role="switch" aria-checked="${isDarkTheme()}">${icon('moon')}<span>深色模式</span><i class="switch" aria-hidden="true"></i></button>
        ${row('identity', 'copy', '保存身份码')}
        ${row('guide-start', 'sparkles', '新手引导')}
        ${installed ? row('compute', 'device', '算力共享') : ''}
      </div>
      ${isAdmin() ? `<div class="menu-group">
        <div class="menu-title">管理</div>
        ${row('atmosphere-test', 'sparkles', '气氛特效测试')}
        ${identity?.admin ? row('storage', 'device', '存储管理') : ''}
        ${state.localOwner ? '' : row('separation-helpers', 'tune', '分离协作电脑') + row('ai', 'sparkles', '歌词 AI 设置')}
        ${state.party.status === 'ended' ? row('stats', 'rank', '歌会统计') : ''}
      </div>` : identity?.admin ? `<div class="menu-group">
        <div class="menu-title">管理</div>
        ${row('storage', 'device', '存储管理')}
      </div>` : ''}
      <div class="menu-group">
        ${manages() && state.live && !isSinger() ? row('finish', 'stop', '结束当前演唱', 'danger') : ''}
        ${row('leave', 'exit', state.queue.some(q=>q.user===identity.id)?'离开并取消排麦':isAdmin()&&state.party.status==='active'?'暂时离开，保留歌房':'离开歌房', 'leave')}
        ${isAdmin() && state.party.status !== 'ended' ? row('endparty', 'stop', '结束本场聚会', 'danger') : ''}
      </div>
    </div>`, name);
    return;
  }

  if (name === 'ai') {
    const config = state.aiSettings || {};
    layer('歌词 AI 设置', `<form class="stack" data-form="ai">
      <p class="muted">原唱人声会发送到音频转录服务，用来自动生成逐字变色的歌词。</p>
      <label>服务提供商<select name="provider"><option value="qwen-filetrans" ${config.provider === 'qwen-filetrans' ? 'selected' : ''}>阿里云 Qwen 字级转写</option><option value="openai" ${config.provider !== 'qwen-filetrans' ? 'selected' : ''}>其他音频转录服务</option></select></label>
      <label>音频转录接口<input name="endpoint" type="url" value="${esc(config.endpoint || 'https://api.openai.com/v1/audio/transcriptions')}" required></label>
      <label>模型<input name="model" value="${esc(config.model || 'whisper-1')}" ${config.provider === 'qwen-filetrans' ? 'readonly' : ''} required></label>
      <label>API Key<input name="key" type="password" autocomplete="new-password" placeholder="${state.aiConfigured ? '已配置，留空保留' : '在此输入 Key'}"></label>
      <div class="notice" data-qwen-policy ${config.provider === 'qwen-filetrans' ? '' : 'hidden'}>先用千问 Audio 3.1 识别，缺字时由千问 3 和原曲复核。保留导入的句子时间，估算字会单独标记。</div>
      <label data-call-limit ${config.provider === 'qwen-filetrans' ? 'hidden' : ''}>本场调用上限<input name="maxCalls" type="number" min="1" max="100" value="${config.maxCalls || 30}"></label>
      <label>自动对齐后的额外偏移（秒）<input name="referenceOffset" type="number" step=".1" min="-60" max="60" value="${config.referenceOffset || 0}"></label>
      <button class="primary">保存</button>
    </form>`, name);
    return;
  }

  if (name === 'lyrics') {
    const s = state.songs.find(s => s.id === params.song);
    const full = await api(`parties/${state.party.id}/songs/${s.id}/lyrics`);
    let lines = [];
    try { lines = JSON.parse(full.timed); } catch {}
    if (!lines.length) lines = (full.lyrics || '').split(/\r?\n/).filter(Boolean).map(text => ({text, time: null}));
    if (!lines.length) {
      layer('校正歌词', `<div class="stack"><p>这首歌还没有歌词。</p>${isAdmin() ? `<button class="primary" data-action="edit-song" data-song="${s.id}">添加歌词</button>` : ''}</div>`, name);
      return;
    }
    panel.lines = lines;
    const missing = lines.filter(l => !Number.isFinite(l.time)).length;
    const estimated = lines.filter(l => l.estimated).length;
    const estimatedChars = lines.some(l => l.estimatedCharacters > 0);
    const response = await fetch(new URL(`parties/${state.party.id}/songs/${s.id}/audio`, apiBase), {headers: {Authorization: 'Bearer ' + identity.token}});
    panel.audioUrl = URL.createObjectURL(await response.blob());
    layer('校正歌词', `<form class="stack" data-form="lyrics">
      ${missing || estimated || estimatedChars ? `<div class="notice lyric-quality" role="status">${missing ? `${missing}句正在补齐` : estimated ? `${estimated}句时间为估算，可试听调整。` : '部分字时间为估算，可试听调整。'}</div>` : ''}
      ${languageSelect(s.lyric_language || 'auto')}
      <audio id="lyric-audio" class="inline-audio" controls src="${panel.audioUrl}"></audio>
      <div class="button-row">
        <button type="button" class="secondary" data-action="shiftlyrics" data-delta="-.2">整体提前 0.2 秒</button>
        <button type="button" class="secondary" data-action="shiftlyrics" data-delta=".2">整体延后 0.2 秒</button>
      </div>
      <div class="lyric-editor">${lines.map((l, i) =>
        `<div class="lyric-edit-line ${!Number.isFinite(l.time) ? 'missing' : l.estimated ? 'estimated' : ''}">
          <input placeholder="未对齐" type="number" step="any" min="0" max="${s.duration}" value="${Number.isFinite(l.time) ? l.time.toFixed(3) : ''}" aria-label="第${i + 1}句时间" data-lyric-time="${i}">
          <input value="${esc(l.text)}" aria-label="第${i + 1}句歌词" data-lyric-text="${i}">
          <button type="button" class="icon-button" data-action="marklyric" data-index="${i}" aria-label="标记当前播放时间" title="标记当前播放时间">${icon('check')}</button>
        </div>`
      ).join('')}</div>
      <button class="primary">保存歌词</button>
      <button type="button" class="secondary" data-action="align" data-song="${s.id}">重新 AI 识别</button>
    </form>`, name);
    return;
  }

  if (name === 'separation-helpers') {
    if (!isAdmin()) return;
    layer('分离协作电脑', '<div id="separation-helper-content" class="stack" aria-live="polite">正在查看协作电脑…</div>', name);
    await drawSeparationHelpers();
    return;
  }

  if (name === 'storage') {
    if (!identity?.admin) return;
    layer('存储管理', '<div id="storage-content" class="stack" aria-live="polite">正在读取服务器存储…</div>', name);
    await drawStorage();
    return;
  }

  if (name === 'recordings') { await showPanel('downloads'); return; }
  if (name === 'downloads') {
    panel.tab = installed || identity?.token ? 'recordings' : 'software';
    downloadFilters = {q: '', singer: '', page: 1};
    await drawDownloads();
    return;
  }

  if (name === 'restore') {
    layer('恢复身份', `<form class="stack" data-form="restore"><label>身份码<input name="token" autocomplete="off" required type="password" placeholder="粘贴身份码"></label><button class="primary">恢复</button></form>`, name);
    return;
  }

  if (name === 'identity') {
    layer('保存身份码', `<div class="stack"><p class="muted">换设备时用它找回昵称、憨币和权限。拿到身份码的人能用你的身份，请自己保管。</p><button class="primary" data-action="copyidentity">${icon('copy')}复制我的身份码</button></div>`, name);
    return;
  }

  if (name === 'finish' || name === 'endparty') {
    layer(name === 'finish' ? '结束演唱' : '结束聚会', `<div class="stack confirm-decision">
      <p>${name === 'finish' ? '结束并保存这次演唱的录音？' : '结束本场聚会？演唱记录会保存，并结算排名。'}</p>
      <button class="primary ${name === 'endparty' ? 'danger' : ''}" data-action="${name === 'finish' ? 'confirmfinish' : 'confirmend'}">确认结束</button>
    </div>`, name);
  }
}

function queueMarkup() {
  const queued = state.queue.some(q => q.user === identity.id);
  const entries = state.queue.map((q, i) => `<div class="queue-item ${q.user === identity.id ? 'mine' : ''}">
    <div class="row queue-item-head">
      ${avatar(q.name, '', byId(q.user)?.avatar)}
      <div class="lineitem-main">
        <strong>${i + 1}. ${esc(q.name)}${q.user === identity.id ? '（我）' : ''}</strong>
        <small>${esc(q.title)}${q.duet?' · 合唱':''}${q.semitones ? ' · ' + pitchLabel(q.semitones) : ''}</small>
      </div>
      ${i === 0 && (q.user === identity.id || manages()) && !state.live ? '<button class="primary" data-action="start">上麦</button>' : ''}
    </div>
    ${manages() ? `<div class="queue-item-actions">
      <button class="secondary" data-action="movequeue" data-id="${q.id}" data-direction="-1" ${i === 0 ? 'disabled' : ''}>上移</button>
      <button class="secondary" data-action="movequeue" data-id="${q.id}" data-direction="1" ${i === state.queue.length-1 ? 'disabled' : ''}>下移</button>
      <button class="quiet" data-action="skip" data-id="${q.id}">移出</button>
      ${isAdmin() && !state.localOwner ? `<button class="quiet danger" data-action="delete-song" data-song="${q.song}">删除歌曲</button>` : ''}
    </div>` : ''}
  </div>`).join('');

  return `<div class="stack queue-items ${entries ? '' : 'queue-empty'}">
    ${state.storageNotice ? `<div class="notice" role="status">${esc(state.storageNotice)}</div>` : ''}
    ${entries || '<p class="empty-state">还没有人排麦</p>'}
    <div class="song-center-actions">
      ${queued ? '<button class="secondary" data-action="unqueue">取消我的排麦</button>'
        : isSinger() ? '<span class="muted">你正在唱歌</span>'
        : state.party.status === 'active' ? '<button class="primary" data-action="pick-songs">点歌</button>' : ''}
    </div>
  </div>`;
}

const songCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', {numeric: true, sensitivity: 'base'});
const songStatus = {queued: '等待处理', processing: '正在处理', separating: '正在分离伴奏', aligning: '正在对齐歌词', needs_key: '需要歌曲密钥', failed: '处理失败'};
// Songs that still need (or failed) UVR separation. Existing-backing uploads
// without a vocal stem can also be re-separated from their uploaded audio.
const backingOnlySong = song => song.source_mode === 'backing' && song.status === 'ready' && !song.guide_ready;
const unseparatedSong = song => song.filename !== 'desktop-audio' &&
  (backingOnlySong(song) || (song.source_mode === 'original' &&
    (['queued', 'processing', 'separating', 'failed', 'needs_key'].includes(song.status) || (song.status === 'ready' && !song.guide_ready))));
let separateBatch = null;
const separateBatchActive = () => !!separateBatch && separateBatch.party === state.party.id;

// One list for picking and for managing. A ready song is one tap away from the microphone.
function songRows() {
  const pieces = songSearch.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  const songs = state.songs.filter(song => song.filename !== 'desktop-audio' && pieces.every(piece =>
    [song.title, song.artist, song.tags].some(value => String(value || '').toLocaleLowerCase().includes(piece))));
  songs.sort((a, b) => songSort === 'az' ? songCollator.compare(a.title, b.title) || b.created - a.created
    : songSort === 'old' ? a.created - b.created : b.created - a.created);
  const active = state.party.status === 'active';
  const canPick = active && !isSinger() && !state.queue.some(q => q.user === identity.id);
  const note = canPick || !active ? '' : `<p class="muted song-note">${isSinger() ? '你正在唱歌，唱完再点下一首。' : '你已经在排麦了，取消后可以重新点歌。'}</p>`;
  const rows = songs.map(song => {
    const editable = canEditSong(state.localOwner?'audience':member()?.role, identity.id, song, state.party.id);
    const recoverable = song.status === 'failed' || (song.status === 'queued' && song.retry_at > Date.now());
    const splitting = unseparatedSong(song);
    const batch = isAdmin() && separateBatchActive();
    const ready = song.status === 'ready';
    const detail = [song.artist, song.tags, song.detail || (ready ? '' : songStatus[song.status] || song.status)].filter(Boolean).join(' · ');
    const main = `<span class="song-name">${esc(song.title)}</span>${detail ? `<small>${esc(detail)}</small>` : ''}`;
    const manage = editable && (ready || canDeleteSong(member()?.role));
    const open = manage && managedSong === song.id;
    return `<div class="song-item" data-song-row="${song.id}" data-status="${esc(song.status)}">
      ${batch && splitting ? `<label class="batch-check"><input type="checkbox" data-batch-song="${song.id}" ${separateBatch.selected.has(song.id) ? 'checked' : ''} aria-label="选择《${esc(song.title)}》"></label>` : ''}
      ${ready && canPick
        ? `<button type="button" class="song-main" data-action="enqueue" data-song="${song.id}">${main}</button>`
        : `<div class="song-main">${main}</div>`}
      ${ready ? `<span class="song-time">${fmt(song.duration)}</span>` : ''}
      ${song.status === 'needs_key' && editable ? `<button type="button" class="secondary" data-action="key" data-song="${song.id}">补密钥</button>` : ''}
      ${recoverable ? `<button type="button" class="secondary" data-action="retry" data-song="${song.id}">${song.retry_at > Date.now() ? '立即重试' : '恢复处理'}</button>` : ''}
      ${splitting && !batch ? `<button type="button" class="secondary" data-action="reseparate" data-song="${song.id}">重新分离</button>` : ''}
      ${manage ? `<button type="button" class="icon-button song-more" data-action="song-options" data-song="${song.id}" aria-expanded="${open}" aria-label="管理《${esc(song.title)}》" title="管理">${icon('more')}</button>` : ''}
      ${open ? `<div class="song-manage">
        ${ready && isAdmin() ? `<button type="button" class="quiet" data-action="edit-song" data-song="${song.id}">编辑</button>` : ''}
        ${ready ? `<button type="button" class="quiet" data-action="lyrics" data-song="${song.id}">歌词</button>` : ''}
        ${ready && song.guide_ready ? `<button type="button" class="quiet" data-action="align" data-song="${song.id}">AI 对齐</button>` : ''}
        ${canDeleteSong(member()?.role) ? `<button type="button" class="quiet danger" data-action="delete-song" data-song="${song.id}" aria-label="删除歌曲《${esc(song.title)}》">删除</button>` : ''}
      </div>` : ''}
    </div>`;
  }).join('');
  const own = desktopCapable && canPick ? `<div class="song-item own-audio"><button type="button" class="song-main" data-action="enqueue-desktop">
    <span class="song-name">用电脑正在播放的声音当伴奏</span></button></div>` : '';
  return note + (rows || `<p class="empty-state">${pieces.length ? '没有找到这首歌' : '曲库里还没有歌，先上传一首吧'}</p>`) + own;
}

function songsMarkup() {
  const unseparatedCount = state.songs.filter(song => unseparatedSong(song)).length;
  const batch = isAdmin() && separateBatchActive();
  const batchIds = batch ? state.songs.filter(song => unseparatedSong(song)).map(song => song.id) : [];
  const selectedCount = batch ? batchIds.filter(id => separateBatch.selected.has(id)).length : 0;
  const allSelected = batchIds.length > 0 && selectedCount === batchIds.length;
  return `<div class="song-picker">
    <div class="song-toolbar">
      <input id="song-search" type="search" aria-label="搜索曲库" placeholder="搜索歌名或歌手" maxlength="80" autocomplete="off" value="${esc(songSearch)}">
      <select id="song-sort" aria-label="排序">${[['new', '最新'], ['old', '最早'], ['az', '按歌名']].map(([key, label]) =>
        `<option value="${key}" ${key === songSort ? 'selected' : ''}>${label}</option>`).join('')}</select>
      ${state.party.status === 'active' ? `<button type="button" class="secondary" data-action="upload">${icon('upload')}上传</button>` : ''}
      ${isAdmin() && unseparatedCount > 0 && !batch ? `<button type="button" class="secondary" data-action="batch-separate">批量分离（${unseparatedCount}）</button>` : ''}
    </div>
    ${batch ? `<div class="song-batch-bar">
      <span>未分离 ${unseparatedCount} 首 · 已选 ${selectedCount} 首</span>
      <button type="button" class="quiet" data-action="batch-select-all">${allSelected ? '取消全选' : '全选'}</button>
      <button type="button" class="secondary" data-action="batch-run" ${selectedCount ? '' : 'disabled'}>开始重新分离</button>
      <button type="button" class="quiet" data-action="batch-exit">退出批量</button>
    </div>` : ''}
    <div class="song-list" id="song-list">${songRows()}</div>
  </div>`;
}

function peopleMarkup() {
  const order = m => m.role === 'host' ? 0 : m.id === state.live?.user ? 1 : m.role === 'admin' ? 2 : 3;
  const people = state.members.filter(m => m.online).sort((a, b) => order(a) - order(b));
  return `<div class="people">${people.map(m =>
    `<button type="button" class="person" data-action="person" data-user="${m.id}">
      ${avatar(m.name, '', m.avatar)}
      <span class="person-name">${esc(m.name)}${m.id === identity.id ? '（我）' : ''}</span>
      <span class="person-role">${m.muted ? '已禁言' : m.role === 'host' ? '主持人' : m.id === state.live?.user ? '演唱中' : m.role === 'admin' ? '管理员' : ''}</span>
    </button>`
  ).join('')}</div>`;
}

function giftMarkup() {
  return `<form class="stack" data-form="gift">
    <label>送给<select name="target" id="gift-target">${state.performances.map((p, index) =>
      `<option value="${p.id}" ${p.id === panel.target ? 'selected' : ''}>${esc(p.name)} · ${esc(p.title)}｜第${state.performances.length - index}首 · ${p.id === state.live?.id ? '正在唱' : new Date(p.started).toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit', second: '2-digit'})}</option>`
    ).join('')}</select></label>
    <div class="gift-grid">${giftNames.map((name, i) =>
      `<button type="button" class="gift-choice ${panel.kind === i ? 'active' : ''}" data-action="choosegift" data-kind="${i}">
        ${icon(giftIcons[i])}<span>${name}</span><span class="muted">${money[i]} 币</span>
      </button>`
    ).join('')}</div>
    <div class="gift-balance"><span>我的憨币</span><strong class="money" id="gift-balance">${state.balance}</strong></div>
    <div class="gift-submit stack">
      <button class="primary" ${state.party.status === 'ended' ? 'disabled' : ''}>送出（<span id="gift-total">${money[panel.kind]}</span> 憨币）</button>
    </div>
  </form>`;
}

// Presence, balance and tuning updates do not change the song rows. Keep
// input focus and expanded controls intact on a large, unchanged catalogue.
function songListRevision() {
  if (!state.catalogKey) return null;
  return [state.catalogKey, state.party.status, member()?.role, state.localOwner,
    isSinger(), state.queue.some(q => q.user === identity.id),
    separateBatch ? 'batch:' + separateBatch.party + ':' + [...separateBatch.selected].sort().join(',') : 'batch:-'].join(':');
}

function refreshPanel() {
  if (!panel) return;
  const body = document.getElementById('panel-body');
  if (!body) return;
  const focus = rememberControl(body);
  if (panel.name === 'chat') paintMessages(document.getElementById('chat-messages'));
  if (panel.name === 'guide-levels') {
    const guide = body.querySelector('.guide-controls');
    if (!guide || guide.dataset.performance !== state.live?.id || !guideControls()) return closePanel();
    const range = guide.querySelector('[data-guide-public]');
    if (range && !guideSaving && !guideWrite && document.activeElement !== range) {
      range.value = state.tuning.guide;
      guide.querySelector('[data-guide-public-output]').textContent = Math.round(state.tuning.guide * 100) + '%';
    }
  }
  if (panel.name === 'queue') body.innerHTML = queueMarkup();
  if (panel.name === 'songs') {
    const revision = songListRevision();
    if (revision && revision === panel.songRevision) return;
    panel.songRevision = revision;
    paintSongs();
  }
  if (panel.name === 'people') body.innerHTML = peopleMarkup();
  if (panel.name === 'person' && !byId(panel.user)?.online) return closePanel();
  if (panel.name === 'stage-levels' && (panel.performance!==state.live?.id||!isAdmin())) return closePanel();
  if (panel.name === 'person'||panel.name === 'stage-levels')refreshLevels(body,state);
  if (panel.name === 'gift') {
    const balance = document.getElementById('gift-balance');
    if (balance) balance.textContent = state.balance;
  }
  focusControl(body, focus);
}

function paintSongs() {
  const list = document.getElementById('song-list');
  if (!list) return;
  const top = list.scrollTop;
  list.innerHTML = songRows();
  list.scrollTop = top;
}

async function copy(text, message = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
    notify(message);
  } catch {
    const el = document.createElement('textarea');
    el.value = text;
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.append(el);
    el.select();
    document.execCommand('copy');
    el.remove();
    notify(message);
  }
}

async function download(route, filename) {
  if (route.startsWith('recordings/') && window.hanDesktop?.downloadRecording) {
    await window.hanDesktop.downloadRecording({url: new URL(route, apiBase).href, token: identity.token, filename});
    return;
  }
  if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android' && route.startsWith('recordings/')) {
    try {
      await RoomFiles.saveRecording({url: new URL(route, apiBase).href, token: identity.token, filename});
    } catch (e) {
      throw new Error(e.code === 'UNIMPLEMENTED' ? '当前安装包不支持保存此文件。请保留应用，在浏览器恢复身份后下载。' : e.message || '保存失败');
    }
    return;
  }
  const response = await fetch(new URL(route, apiBase), {headers: identity ? {Authorization: 'Bearer ' + identity.token} : {}});
  if (!response.ok) {
    let info;
    try { info = await response.json(); } catch {}
    throw new Error(info?.error || '文件暂不可下载');
  }
  const blob = await response.blob();
  if (window.hanDesktop?.saveFile) {
    if (blob.size > 280 * 1024 * 1024) throw new Error('此无损文件较大，请更新至0.1.8电脑客户端保存');
    await window.hanDesktop.saveFile(filename, await blob.arrayBuffer());
    return;
  }
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

root.addEventListener('submit', event => {
  const form = event.target;
  if (!form.dataset.form) return;
  event.preventDefault();
  const button = event.submitter || form.querySelector('button[type=submit],button:not([type])');
  if (button?.disabled) return;
  if (button) button.disabled = true;
  handleForm(form,button).catch(e => notify(e.message)).finally(() => { if (button?.isConnected) button.disabled = false; });
});

async function handleForm(form,submitter) {
  const data = new FormData(form), type = form.dataset.form;
  if (type === 'rename') {
    if (state) throw new Error('请回到首页修改昵称');
    const name = String(data.get('nickname') || '').trim();
    if (!name) throw new Error('昵称不能为空');
    const result = await api('me/name', {method:'POST', body:{name}});
    if (result.id !== identity?.id) return;
    profileRevision++;
    identity.name = result.name;
    localStorage.setItem('han.identity', JSON.stringify(identity));
    if (member()) member().name = result.name;
    if (form.isConnected) closePanel();
    if (state) drawRoom();
    else paintProfileName();
    notify('昵称已更新');
    return;
  }
  if (type === 'avatar') {
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    try {
      const png = await avatarPng(data.get('photo'));
      await ensureIdentity(form);
      const response = await fetch(new URL('me/avatar', apiBase), {
        method:'POST', headers:{Authorization:'Bearer '+identity.token,'Content-Type':'image/png'}, body:png,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '头像上传失败');
      identity.avatar = result.avatar;
      localStorage.setItem('han.identity', JSON.stringify(identity));
      if (state) {
        const own = member();
        if (own) own.avatar = identity.avatar;
        drawRoom();
        await showPanel('menu');
      } else {
        const roomCode = root.querySelector('[data-form=join] [name=code]')?.value;
        closePanel();
        await drawHome();
        if (roomCode) root.querySelector('[data-form=join] [name=code]').value = roomCode;
      }
      notify('头像已保存');
    } finally { if (submit.isConnected) submit.disabled = false; }
    return;
  }
  if (type === 'record-mv') {
    const current=panel;
    const configuration=current.readConfiguration();
    if(!current.avatar&&!window.confirm('当前未上传头像，是否继续生成？'))return;
    configuration.avatarConfirmed=!current.avatar;
    if (submitter?.value==='local') {
      const layout=await startLocalMovie(current.performance,'wide',configuration);
      if(panel===current)await generateRecordingMV(layout);
    } else {
      const task=await api('recordings/'+current.performance+'/mv/wide',{method:'POST',body:configuration});
      if(panel===current)await generateRecordingMV(task.layout,task);
    }
    return;
  }
  if (type === 'record-sync') {
    await api(`recordings/${panel.performance}/alignment`, {method: 'POST', body: {mode: data.get('mode'), offsetMs: Number(data.get('offsetMs')), ...(data.has('partnerOffsetMs') ? {partnerOffsetMs: Number(data.get('partnerOffsetMs'))} : {})}});
    notify('同步设置已保存，正在生成试听');
    await showRecordSync(panel.performance);
    return;
  }
  if (type === 'record-filters') {
    downloadFilters = {q: String(data.get('q') || '').trim(), singer: String(data.get('singer') || ''), page: 1};
    await loadRecordings();
    return;
  }
  if(type==='room-password'){await enter(panel.code,form,data.get('password'));return;}
  if (type === 'create') {
    await ensureIdentity(form);
    const p = await api('parties', {method: 'POST', body: {name: data.get('name'),visibility:data.get('visibility'),password:data.get('password')}});
    closePanel();
    await enter(p.code);
    return;
  }
  if (type === 'admin-login') {
    await ensureIdentity(form);
    closePanel();
    await drawHome();
    notify('已登录为管理员');
    return;
  }
  if (type === 'join') {
    await enter(String(data.get('code')).trim().replace(/^.*[?&]room=/, '').split('&')[0], form);
    return;
  }
  if (type === 'chat') {
    const message = String(data.get('message')), text = message.trim();
    if (!text) return;
    await act('chat', {text});
    if (draft === message) draft = '';
    root.querySelectorAll('.chat-form input').forEach(input => { if (input.value === message) input.value = draft; });
    const input = form.querySelector('input');
    if (input.isConnected) input.focus();
    return;
  }
  if (type === 'upload') {
    data.set('autoLyrics', form.elements.namedItem('autoLyrics').checked ? '1' : '0');
    setUploadSource(data, data.get('source_mode'), form.querySelector('#upload-source-file').files[0]);
    const progress = document.getElementById('upload-progress');
    progress.hidden = false;
    let result;
    try {
      result = await api(`parties/${state.party.id}/upload`, {method: 'POST', body: data, raw: true});
    } finally {
      progress.hidden = true;
    }
    form.dataset.sent = 'true';
    if (form.isConnected || uploadDraft?.formId === form.dataset.formId) uploadDraft = null;
    if (!form.isConnected) return;
    notify(result.imported ? 'LRC 已导入，正在处理音频' : '已上传，后台处理中');
    await showPanel('songs');
    return;
  }
  if (type === 'gift') {
    panel.target = data.get('target');
    pendingGift ??= {id: crypto.randomUUID(), kind: panel.kind, performance: panel.target};
    if (pendingGift.kind !== panel.kind || pendingGift.performance !== panel.target) {
      pendingGift = {id: crypto.randomUUID(), kind: panel.kind, performance: panel.target};
    }
    await act('gift', pendingGift);
    pendingGift = null;
    notify('礼物已送出');
    return;
  }
  if (type === 'tune') {
    const values = {};
    for (const [k, v] of data) values[k] = Number(v);
    await act('tune', {values, takeover: !!form.dataset.takeover});
    form.dataset.takeover = '';
    draftTuning = null;
    notify('公共调音已应用');
    return;
  }
  if (type === 'role') {
    await act('role', {user: data.get('user'), role: data.get('role')});
    await showPanel('people');
    return;
  }
  if (type === 'ai') {
    await api(`parties/${state.party.id}/ai`, {method: 'POST', body: Object.fromEntries(data)});
    form.querySelector('[name=key]').value = '';
    notify('AI 配置已保存');
    return;
  }
  if (type === 'edit-song') {
    const song = panel.song;
    const result = await act('edit-song', {song, ...Object.fromEntries(data)});
    notify(result.imported ? (result.queued ? '已保存 LRC，正在补逐字时间' : '已保存 LRC 歌词') : result.queued ? '已保存，自动对齐歌词中' : '歌曲已更新');
    await showPanel('songs');
    return;
  }
  if (type === 'lyrics') {
    const lines = panel.lines.map((l, i) => retimeLine(
      l,
      form.querySelector(`[data-lyric-text="${i}"]`).value,
      form.querySelector(`[data-lyric-time="${i}"]`).value === '' ? null : Number(form.querySelector(`[data-lyric-time="${i}"]`).value),
      state.songs.find(s => s.id === panel.song)?.duration
    ));
    const song = panel.song, language = String(data.get('language') || 'auto');
    await act('lyrics', {song, lines, language});
    await showPanel('lyrics', {song});
    notify('歌词已保存');
    return;
  }
  if (type === 'restore') {
    const prior = identity;
    identity = {token: String(data.get('token')).trim()};
    try {
      const info = await api('me');
      identity = {...info.user, token: identity.token};
      localStorage.setItem('han.identity', JSON.stringify(identity));
      closePanel();
      await drawHome();
    } catch (e) {
      identity = prior;
      throw e;
    }
    return;
  }
  if (type === 'key') {
    await api(`parties/${state.party.id}/songs/${panel.song}/key`, {method: 'POST', body: data, raw: true});
    await showPanel('songs');
  }
}

root.addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled) return;
  doAction(button.dataset.action, button).catch(e => notify(e.message));
});

const PRESETS = {
  natural: {vocal: 1, backing: .65, reverb: .12, noise: 0, threshold: -18, ratio: 2},
  pop: {vocal: 1.1, backing: .65, reverb: .22, noise: .08, threshold: -18, ratio: 2.5},
  ballad: {vocal: 1.1, backing: .6, reverb: .32, noise: .03, threshold: -20, ratio: 2},
};

async function doAction(action, button) {
  if(action==='stage-levels' && state?.live && isAdmin())return showPanel(action);
  if(action==='stage-reset'){
    const performance=panel?.performance;
    if(!performance||state.live?.id!==performance)return closePanel();
    for(const channel of ['lead','backing',...(state.live.duet?.partner?['partner']:[])])
      await act('stage-level',{performance,channel,level:100});
    return;
  }
  if(action==='close-chat-mic'){
    await act('close-chat-mic',{user:button.dataset.user});
    notify('聊天麦克风已关闭，对方可重新开麦');
    return;
  }
  if (action === 'voice' || action === 'mic-clips') return showPanel(action);
  if (action.startsWith('voice-')) return voiceUI.act(action, button);
  if(action==='retry-backups'){await backups?.retry();return;}
  if (action === 'toggle-theme') {
    const next = isDarkTheme() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('han.theme', next);
    syncTheme();
    return;
  }
  if(action==='refresh-rooms'){await showDirectory(true);return;}
  if (action === 'enter-room' || action === 'joincode') {
    const nickname = document.getElementById('nickname');
    if (nickname && !nickname.reportValidity()) return;
    await enter(action === 'enter-room' ? {roomId:button.dataset.id} : button.dataset.code);
    return;
  }
  if (action === 'pick-songs') { managedSong = null; await showPanel('songs'); return; }
  if (action === 'song-options') {
    managedSong = managedSong === button.dataset.song ? null : button.dataset.song;
    paintSongs();
    document.querySelector(`#song-list [data-action="song-options"][data-song="${CSS.escape(button.dataset.song)}"]`)?.focus();
    return;
  }
  if (action === 'guide-start') { await tutorial.start(); return; }
  if (action === 'guide-familiar') {
    await api('onboarding', {method: 'POST', body: {result: 'familiar'}});
    closePanel();
    return;
  }
  if (action === 'install-update') {
    if (isSinger()) throw new Error('请先结束演唱，再安装更新');
    const current=panel;
    await backups?.ready;
    if (panel!==current || isSinger()) return;
    const info=backups?.status();
    if (info?.pending) throw new Error('录音尚未同步完成，请保持联网，在下载中心确认后再更新');
    if ((info?.blocked || info?.unavailable) && !button.dataset.reviewed) {
      button.dataset.reviewed = 'true';
      button.textContent = '已确认备份，继续更新';
      notify('仍有录音无法确认。请先检查并保存重要作品。请勿卸载应用。');
      return;
    }
    delete button.dataset.reviewed;
    const installer = panel?.installer;
    if (!installer) return;
    button.disabled = true;
    button.textContent = '正在下载并校验…';
    try {
      const result = await installer.install();
      if (result.current) notify('已经是最新版本');
      else if (result.launched) notify('请在系统安装窗口继续');
    } finally {
      button.disabled = false;
      button.textContent = '下载并安装更新';
    }
    return;
  }
  if (action === 'edit-song') { await showPanel(action, {song: button.dataset.song}); return; }
  if (['chat', 'songs', 'upload', 'batch-upload', 'queue', 'people', 'menu', 'monitor', 'guide-levels', 'avatar', 'rename', 'tune', 'gift', 'ai', 'recordings', 'downloads', 'restore', 'identity', 'finish', 'endparty', 'mictest', 'atmosphere-test', 'separation-helpers', 'storage', 'create-room', 'admin-login'].includes(action)) {
    const fromMenu = !!button?.closest('.menu-layer');
    await showPanel(action);
    if (fromMenu && panel?.name === action) panelOrigin = 'menu';
    return;
  }
  if (action === 'storage-check') {
    button.disabled = true;
    try {
      const data = await api('admin/storage/check', {method: 'POST'});
      if (panel?.name === 'storage') { await drawStorage(); notify('存储检查已更新'); }
    } finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'storage-preview') {
    const result = document.getElementById('storage-result');
    button.disabled = true;
    if (result) result.textContent = '正在预览可清理文件…';
    try {
      const data = await api('admin/storage/preview', {method: 'POST'});
      if (result) result.innerHTML = `<div class="record-card"><strong>预览结果</strong><small class="muted">可回收已删除歌曲：${data.preview?.recycle?.deleted || 0} 首 · ${storageBytes(data.preview?.recycle?.bytes || 0)}</small><small class="muted">可清理临时文件：${data.preview?.intermediates?.checked || 0} 首歌曲中的中间文件</small><small class="muted">可回收播放缓存：${storageBytes(data.cache?.freed || 0)}（${(data.cache?.evicted || []).length} 个文件）</small></div>`;
    } catch (error) { if (result) result.textContent = error.message; } finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'storage-clean') {
    if (!window.confirm('确认清理当前未被使用的安全缓存和已到期的临时文件？正在播放、合唱、录音和 MV 使用的文件会被自动跳过。')) return;
    const result = document.getElementById('storage-result');
    button.disabled = true;
    if (result) result.textContent = '正在清理安全缓存…';
    try {
      const data = await api('admin/storage/clean', {method: 'POST'});
      if (panel?.name === 'storage') await drawStorage();
      const target = document.getElementById('storage-result');
      if (target) target.innerHTML = `<div class="record-card"><strong>清理完成</strong><small class="muted">释放播放缓存 ${storageBytes(data.freedCache || 0)} · 回收已删除歌曲 ${data.janitor?.recycle?.deleted || 0} 首 · 临时文件 ${Object.values(data.janitor?.intermediates?.files || {}).reduce((a, b) => a + b, 0)} 个</small></div>`;
      notify('安全缓存已清理');
    } catch (error) { if (result) result.textContent = error.message; } finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'helper-refresh') { await drawSeparationHelpers(); return; }
  if (action === 'helper-create-code') {
    const current = panel;
    button.disabled = true;
    try {
      const global = !!document.getElementById('helper-site-wide')?.checked;
      const result = await api(helperRoute() + '/pair-code', {method: 'POST', body: {global}});
      if (panel === current) { current.pairCode = result; current.siteWide = global; await drawSeparationHelpers(); }
    } finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'helper-copy-code') {
    if (panel?.pairCode?.expires > Date.now()) await copy(panel.pairCode.code);
    else { notify('配对码已过期，请重新生成'); await drawSeparationHelpers(); }
    return;
  }
  if (action === 'helper-transfer') {
    const worker = button.closest('.helper-job').querySelector('select').value;
    button.disabled = true;
    try {
      await api(helperRoute() + '/transfer', {method: 'POST', body: {song: button.dataset.song, worker}});
      notify('已安排转交，分离助手将从头处理');
      await drawSeparationHelpers();
    } finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'helper-revoke') {
    if (!window.confirm('取消这台电脑的协作资格？正在处理的歌曲会重新派发。')) return;
    await api(helperRoute() + '/' + button.dataset.helper, {method: 'DELETE'});
    await drawSeparationHelpers();
    return;
  }
  if (action === 'dismiss') {
    if (panel?.audioUrl) URL.revokeObjectURL(panel.audioUrl);
    closePanel();
    return;
  }
  if (action === 'close') {
    if (['record-preview','record-mv','record-sync'].includes(panel?.name)) {
      panel={name:'downloads',tab:'recordings'};
      await drawDownloads();
      return;
    }
    if (panel?.name === 'stickers') { await backFromStickers(); return; }
    if (panel?.name === 'delete-song') { await showPanel(panel.previous); return; }
    if (panel?.audioUrl) URL.revokeObjectURL(panel.audioUrl);
    const parent = state && (panelParents[panel?.name] || (panel?.name !== panelOrigin && panelOrigin));
    if (parent) { await showPanel(parent); return; }
    closePanel();
    return;
  }
  if (action === 'joincode') { await enter(button.dataset.code); return; }
  if (action === 'togglemic') { await engine.toggleMic(); await showPanel('monitor'); return; }
  if (action === 'unqueue') { await act('unqueue'); engine.stopDesktop(); closePanel(); notify('已取消排麦'); return; }
  if(action==='duet-sheet'){
    showSheet({live:state.live,me:identity.id,rows:lyricLines(state.songs.find(s=>s.id===state.live?.song)),esc,name:duetName,layer,act,engine,closePanel,notify});
    return;
  }
  if(action==='duet-mode'){
    const mode=engine.duetMode==='live'?'guide':'live';
    await engine.setDuetMode(mode);
    drawRoom();
    notify(engine.duetMode==='live'?'只在你这里听到搭档实唱，网络可能有延迟':'搭档独唱时听原唱，合唱句只听伴奏');
    return;
  }
  if (action === 'enqueue' || action === 'enqueue-desktop') {
    if (state.queue.some(q => q.user === identity.id)) throw new Error('你已排麦，请先取消原来的排麦');
    if (isSinger()) throw new Error('你已在麦上');
    const desktop = action === 'enqueue-desktop';
    const song = desktop ? null : state.songs.find(s => s.id === button.dataset.song && s.status === 'ready');
    if (!desktop && !song) throw new Error('这首歌现在不能点，请换一首');
    confirmSelection = {song: song?.id, desktop, title: song?.title};
    const direct = !state.live && !state.queue.length;
    panel = {name: 'confirm-song'};
    layer(direct ? '上麦' : '排麦', `<div class="song-confirmation">
      ${desktop
        ? `<label>歌曲名称<input id="desktop-title" maxlength="80" placeholder="这首歌叫什么" required></label>
          <p class="muted">上麦后马上开始录音，全房都能听到。请先关掉其他应用的提示音。</p>`
        : `<p class="confirm-song-title">${esc(song.title)}</p>
          <label>演唱方式<select id="song-mode"><option value="solo">独唱</option><option value="duet" ${song.guide_ready ? '' : 'disabled'}>双人合唱（上麦后分句）</option></select></label>
          <label>升降调<select id="song-pitch">${Array.from({length: 13}, (_, i) => i - 6).map(value => `<option value="${value}" ${value === 0 ? 'selected' : ''}>${pitchLabel(value)}</option>`).join('')}</select></label>
          <p class="muted">开始播放后自动开麦并录音，全房都能听到。</p>`}
      <div class="confirm-actions">
        <button type="button" class="secondary" data-action="close">换一首</button>
        <button type="button" class="primary" data-action="confirm-enqueue">${direct ? '上麦' : '排麦'}</button>
      </div>
    </div>`, 'confirm-song');
    return;
  }
  if (action === 'confirm-enqueue') {
    const chosen = confirmSelection;
    if (!chosen || button.dataset.busy) return;
    if (chosen.desktop) {
      const field = document.getElementById('desktop-title');
      chosen.title = field.value.trim();
      if (!chosen.title) { field.value = ''; field.reportValidity(); return; }
    }
    const label = button.textContent;
    button.dataset.busy = '1';
    button.disabled = true;
    try {
      if (chosen.desktop) {
        await engine.prepareSinger();
        if (!desktopCapable) throw new Error('本机伴奏仅支持电脑端');
        await engine.prepareDesktop();
      }
      const song = chosen.desktop ? (await act('desktop-song', {title: chosen.title})).id : chosen.song;
      const semitones = chosen.desktop ? 0 : Number(document.getElementById('song-pitch')?.value || 0);
      if (semitones) button.textContent = '准备变调伴奏…';
      const result = await act('queue', {song, semitones,duet:document.getElementById('song-mode')?.value==='duet'});
      closePanel();
      notify(result?.mode === 'live' ? '已上麦' : '已加入排麦');
      confirmSelection = null;
    } catch (e) {
      if (chosen.desktop) engine.stopDesktop();
      throw e;
    } finally {
      button.disabled = false;
      button.textContent = label;
      delete button.dataset.busy;
    }
    return;
  }
  if (action === 'start') { await engine.ensureMic(); await act('start'); closePanel(); return; }
  if (action === 'desktop-source') { await engine.prepareDesktop(); drawRoom(); return; }
  if (action === 'play') { await act('play',{performance:state.live?.id}); return; }
  if (action === 'pause' || action === 'confirmfinish') {
    if (button.disabled) return;
    button.disabled=true;
    const source=engine, id=state.live?.id;
    // Silence at the gesture, before the network can confirm. The live-state
    // transition owns the one final batch, including any pending last frame.
    if (isSinger()) source.silencedPerformance=id;
    try {
      await act(action==='pause'?'pause':'finish',{performance:id});
      if(action==='confirmfinish')closePanel();
    } finally {
      if(source.silencedPerformance===id)source.silencedPerformance=null;
      if(button.isConnected)button.disabled=false;
    }
    return;
  }
  if (action === 'confirmend') { await act('end'); closePanel(); notify('本场已结束，统计已保存到后台'); return; }
  if (action === 'person') { await showPanel('person', {user: button.dataset.user}); return; }
  if (action === 'muteperson') { await act('mute', {user: button.dataset.user, muted: button.dataset.muted === '1'}); await showPanel('people'); return; }
  if (action === 'skip') { await act('skip', {id: button.dataset.id}); return; }
  if (action === 'movequeue') {
    const ids = state.queue.map(q => q.id), index = ids.indexOf(button.dataset.id), next = index + Number(button.dataset.direction);
    if (next < 0 || next >= ids.length) return;
    [ids[index], ids[next]] = [ids[next], ids[index]];
    await act('reorder', {ids});
    return;
  }
  if (action === 'choosegift') {
    panel.kind = Number(button.dataset.kind);
    root.querySelectorAll('.gift-choice').forEach(b => b.classList.toggle('active', b === button));
    document.getElementById('gift-total').textContent = money[panel.kind];
    return;
  }
  if (action === 'invite') { await copy(new URL('?room=' + state.party.code, base).href, '邀请链接已复制，发给朋友就能进来'); return; }
  if (action === 'copyidentity') { await copy(identity.token); return; }
  if (action === 'calibrate') {
    button.disabled = true;
    button.textContent = '测量中…';
    try {
      const result = await engine.calibrate();
      await showPanel('monitor');
      notify('已补偿 ' + result.milliseconds + ' 毫秒');
    } finally {
      if (button.isConnected) { button.disabled = false; button.textContent = '播放测试音并自动校准'; }
    }
    return;
  }
  if (action === 'mic-input-refresh') {
    button.disabled = true;
    try {
      await engine.microphone().select(engine.microphone().selected);
      await showPanel('monitor');
    } finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'resumesound') { await engine.ctx.resume(); notify('声音已恢复'); return; }
  if (action === 'preset') {
    const p = PRESETS[button.dataset.preset], form = button.closest('form');
    for (const [k, v] of Object.entries(p)) {
      const input = form.querySelector(`[name="${k}"]`);
      if (input) { input.value = v; input.dispatchEvent(new Event('input', {bubbles: true})); }
    }
    return;
  }
  if (action === 'takeover') { const form = button.closest('form'); form.dataset.takeover = '1'; notify('下次应用时接管调音'); return; }
  if (action === 'lyrics') { await showPanel('lyrics', {song: button.dataset.song}); return; }
  if (action === 'align') { await act('align', {song: button.dataset.song}); if (panel?.name === 'lyrics') closePanel(); notify('已开始自动对齐和缺漏检查'); return; }
  if (action === 'retry') {
    button.disabled = true;
    try { await act('retry', {song: button.dataset.song}); notify('已加入恢复队列，无需重新上传'); }
    finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'reseparate') {
    const song = state.songs.find(s => s.id === button.dataset.song);
    if (song && backingOnlySong(song) &&
      !window.confirm(`《${song.title}》目前只有伴奏，没有原唱人声。重新分离会把上传的音频当作原唱重新分轨，期间暂时不能点唱，完成后恢复。继续吗？`)) return;
    if (song && !backingOnlySong(song) && ['queued', 'processing', 'separating'].includes(song.status) &&
      !window.confirm(`《${song.title}》正在等待或正在分离，重新分离会放弃当前进度并从头开始。继续吗？`)) return;
    button.disabled = true;
    try { await act('reseparate', {song: button.dataset.song}); notify(backingOnlySong(song) ? '已按原唱重新加入分离队列' : '已重新加入分离队列'); }
    finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'batch-separate') {
    if (!isAdmin()) return;
    separateBatch = {party: state.party.id, selected: new Set()};
    paintSongs();
    return;
  }
  if (action === 'batch-exit') { separateBatch = null; paintSongs(); return; }
  if (action === 'batch-select-all') {
    if (!separateBatch || !separateBatchActive()) return;
    const ids = state.songs.filter(song => unseparatedSong(song)).map(song => song.id);
    const all = ids.length > 0 && ids.every(id => separateBatch.selected.has(id));
    separateBatch.selected = new Set(all ? [] : ids);
    paintSongs();
    return;
  }
  if (action === 'batch-run') {
    if (!isAdmin() || !separateBatch || !separateBatchActive()) return;
    const songs = [...separateBatch.selected];
    if (!songs.length) return;
    if (!window.confirm(`确认对选中的 ${songs.length} 首未分离歌曲重新开始分离？已有分离进度会被放弃；仅有伴奏的歌曲会按原唱重新分轨，期间暂时不能点唱，完成后恢复。歌词和其他歌曲不受影响。`)) return;
    button.disabled = true;
    try {
      const result = await act('reseparate-batch', {songs});
      const started = result?.started?.length || 0, skipped = result?.skipped?.length || 0;
      notify(skipped ? `已重新加入分离队列 ${started} 首，跳过 ${skipped} 首` : `已重新加入分离队列 ${started} 首`);
      separateBatch = null;
      paintSongs();
    } finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'delete-song') {
    const song = state.songs.find(s => s.id === button.dataset.song);
    if (!song) return;
    panel = {name: 'delete-song', song: song.id, previous: panel?.name === 'queue' ? 'queue' : 'songs'};
    layer('删除歌曲', `<div class="stack confirm-decision"><p>删除共享曲库的《${esc(song.title)}》和对应待唱项？历史录音会保留。</p><button class="primary danger" data-action="confirm-delete-song" data-song="${song.id}">确认删除</button></div>`, 'delete-song');
    return;
  }
  if (action === 'confirm-delete-song') {
    const previous = panel.previous;
    button.disabled = true;
    try {
      await act('delete-song', {song: button.dataset.song});
      await showPanel(previous);
      notify('歌曲已移除，历史录音保留');
    } finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'key') {
    panel = {name: 'key', song: button.dataset.song};
    layer('补充歌曲密钥', `<form class="stack" data-form="key"><label>对应歌曲密钥或密钥库<input type="file" name="key" accept=".key,.txt,.db" required></label><button class="primary">保存密钥</button></form>`, 'key');
    return;
  }
  if (action === 'marklyric') {
    const input = root.querySelector(`[data-lyric-time="${button.dataset.index}"]`);
    input.value = document.getElementById('lyric-audio').currentTime.toFixed(3);
    return;
  }
  if (action === 'shiftlyrics') {
    root.querySelectorAll('[data-lyric-time]').forEach(input => {
      if (input.value !== '') input.value = Math.min(Number(input.max), Math.max(0, Number(input.value) + Number(button.dataset.delta))).toFixed(3);
    });
    return;
  }
  if (action === 'record-sync') { await showRecordSync(button.dataset.performance); return; }
  if (action === 'discard-upload') {
    uploadDraft = null;
    button.form.reset();
    syncUploadMode(button.form);
    button.form.querySelector('[data-restored]').hidden = true;
    return;
  }
  if (action === 'record-preview') { await showRecordingPreview(button.dataset.performance,button.dataset.mixed==='true'); return; }
  if (action === 'preview-track') { await playRecordingPreview(button.dataset.track); return; }
  if (action === 'record-mv') { showRecordingMV(button.dataset); return; }
  if (action === 'record-mv-existing') { await generateRecordingMV(button.dataset.layout); return; }
  if (action === 'compute') { await showCompute(); return; }
  if (action === 'compute-share-start') { startComputeShare(); return; }
  if (action === 'compute-share-stop') { stopComputeShare(); return; }
  if (action === 'compute-movie') {
    await startLocalMovie(button.dataset.performance,button.dataset.layout);
    if(panel?.name==='compute')await showCompute();
    return;
  }
  if (action === 'compute-separate') {
    await startLocalSeparation(button.dataset.song,button.dataset.server==='1');
    if(panel?.name==='compute')await showCompute();
    return;
  }
  if (action === 'compute-stop') {
    if (computeShareState.running) { stopComputeShare(); return; }
    if (localWork?.kind==='separation') await window.hanDesktop.stopSeparation();
    else localWork?.abort?.abort(new Error('已取消本机助力'));
    return;
  }
  if (action === 'save-record-mv') {
    button.disabled=true;
    try { await download(button.dataset.route,button.dataset.filename); }
    finally { if(button.isConnected)button.disabled=false; }
    return;
  }
  if (action === 'recordfile') {
    const text = button.textContent;
    button.disabled = true;
    button.textContent = '准备中…';
    try { await download(`recordings/${button.dataset.performance}/${button.dataset.file}`, button.dataset.filename); }
    finally { if (button.isConnected) { button.disabled = false; button.textContent = text; } }
    return;
  }
  if (action === 'downloadtab') { panel.tab = button.dataset.tab; await drawDownloads(); return; }
  if (action === 'record-page') { downloadFilters.page = Number(button.dataset.page); await loadRecordings(); return; }
  if (action === 'record-reset') { downloadFilters = {q: '', singer: '', page: 1}; await drawDownloads(); return; }
  if (action === 'record-refresh') { await loadRecordings(); return; }
  if (action === 'stats') { await showPanel('stats'); return; }
  if (action === 'export-stats') { await download('parties/' + state.party.id + '/results', '歌会统计.json'); return; }
  if (action === 'stickers') { await openStickers(!!button.closest('.inline-chat-form')); return; }
  if (action === 'preview-atmosphere') { await act('atmosphere-test', {performance: state.live?.id, level: Number(button.dataset.level)}); closePanel(); return; }
  if (action === 'emoji') { draft = (draft + button.dataset.emoji).slice(0, 300); await backFromStickers(); return; }
  if (action === 'pick-sticker') {
    const sticker = stickerCatalog.find(s => s.id === button.dataset.sticker);
    if (!sticker) return;
    panel.selectedSticker = sticker.id;
    root.querySelectorAll('.sticker-choice').forEach(choice => choice.setAttribute('aria-pressed', String(choice === button)));
    document.getElementById('sticker-preview').innerHTML = `<img width="64" height="64" src="${new URL('stickers/' + sticker.id + '.gif', apiBase)}" alt=""><span>${esc(sticker.name)}</span>`;
    document.getElementById('send-sticker').disabled = false;
    return;
  }
  if (action === 'send-sticker') {
    const picker = panel;
    if (!picker?.selectedSticker) return;
    button.disabled = true;
    try {
      await act('sticker', {sticker: picker.selectedSticker});
      if (panel === picker) await backFromStickers();
    } finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === 'downloadfile') { await download('downloads/' + button.dataset.file, button.dataset.file); return; }
  if (action === 'leave') {
    if(state?.queue.some(q=>q.user===identity.id)){
      button.disabled=true;
      try{await act('unqueue');}
      finally{button.disabled=false;}
    }
    closePanel();
    clearTimeout(reconnectTimer);
    clearTimeout(clockTimer);
    const socket = ws;
    ws = null;
    state = null;
    if (socket) { socket.onclose = null; socket.close(); }
    engine?.close();
    engine = null;
    draft = '';
    await drawHome();
  }
}

async function avatarPng(file) {
  if (!file?.size || file.size > 12*1024*1024) throw new Error('请选择 12 MB 以内的图片');
  const url = URL.createObjectURL(file), photo = new Image();
  try {
    photo.src = url;
    await photo.decode().catch(() => { throw new Error('这张图片无法读取，请换用 JPEG、PNG 或 WebP'); });
    const side = Math.min(photo.naturalWidth, photo.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    canvas.getContext('2d').drawImage(photo,(photo.naturalWidth-side)/2,(photo.naturalHeight-side)/2,side,side,0,0,256,256);
    const blob = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
    if (!blob) throw new Error('头像处理失败');
    return blob;
  } finally { URL.revokeObjectURL(url); }
}

let guideWrite = null, guideSaving = false, guideTimer;
function scheduleGuideVolume(value, immediate = false) {
  guideWrite = {performance: state.live?.id, volume: value};
  clearTimeout(guideTimer);
  if (immediate) void flushGuideVolume();
  else guideTimer = setTimeout(flushGuideVolume, 100);
}
async function flushGuideVolume() {
  if (guideSaving || !guideWrite) return;
  guideSaving = true;
  try {
    while (guideWrite) {
      const next = guideWrite;
      guideWrite = null;
      if (next.performance === state?.live?.id) await act('guide', next);
    }
  } catch (e) {
    notify(e.message);
  } finally {
    guideSaving = false;
  }
}

root.addEventListener('input', event => {
  const el = event.target;
  if (el.dataset.guidePersonal !== undefined) {
    root.querySelectorAll('[data-guide-personal-output]').forEach(o => o.textContent = Math.round(Number(el.value) * 100) + '%');
    engine.setMonitor('guide', Number(el.value)).catch(e => notify(e.message));
    return;
  }
  if (el.dataset.guidePublic !== undefined) {
    root.querySelectorAll('[data-guide-public-output]').forEach(o => o.textContent = Math.round(Number(el.value) * 100) + '%');
    scheduleGuideVolume(Number(el.value));
    return;
  }
  if (['offsetMs','partnerOffsetMs'].includes(el.name) && el.form?.dataset.form === 'record-sync') el.form.querySelector('[name=mode]').value = 'manual';
  if (el.id === 'song-search') { songSearch = el.value; paintSongs(); return; }
  if (el.id === 'sticker-search') { renderStickers(); return; }
  if (el.hasAttribute('data-tune')) {
    const value = Number(el.value);
    draftTuning = {...draftTuning, [el.name]: value};
    el.closest('label').querySelector('output').textContent = formatMixValue(value, el.dataset.mixUnit);
  }
  if (el.dataset.monitor) {
    const val = Number(el.value);
    engine.setMonitor(el.dataset.monitor, val);
    const out = el.closest('label')?.querySelector('output');
    if (out) out.textContent = Math.round(val * 100) + '%';
  }
  if (el.closest('.chat-form')) draft = el.value;
});

async function loadLyricsFile(control) {
  const file = control.files[0], form = control.form;
  if (!file) return;
  const submit = form.querySelector('button.primary');
  submit.disabled = true;
  try {
    const {text,timed} = await readLyricFile(file);
    if (!control.isConnected || control.files[0] !== file) return;
    form.elements.namedItem('lyrics').value = text;
    notify(timed ? '已读取 LRC 时间戳，提交后生效' : '已读取歌词文本，提交后生效', {local:true});
  } catch (error) {
    if (control.isConnected && control.files[0] === file) {
      control.value = '';
      notify(error.message);
    }
  } finally {
    if (control.files[0] === file || !control.files.length) submit.disabled = false;
  }
}

root.addEventListener('change', event => {
  const control = event.target;
  if (control.hasAttribute('data-batch-song')) {
    if (separateBatch && separateBatchActive()) {
      if (control.checked) separateBatch.selected.add(control.dataset.batchSong);
      else separateBatch.selected.delete(control.dataset.batchSong);
      paintSongs();
      document.querySelector(`#song-list [data-batch-song="${CSS.escape(control.dataset.batchSong)}"]`)?.focus();
    }
    return;
  }
  if (control.hasAttribute('data-lyric-file')) {
    void loadLyricsFile(control);
    return;
  }
  if (control.id === 'mic-input-device') {
    const roomAudio = engine, choice = control.value;
    control.disabled = true;
    roomAudio.microphone().select(choice).then(() => {
      if (control.isConnected && engine === roomAudio) return showPanel('monitor');
    }).catch(error => {
      if (control.isConnected) { control.value = roomAudio.microphone().selected; notify(error.message); }
    }).finally(() => { if (control.isConnected) control.disabled = false; });
    return;
  }
  if (control.id === 'song-sort') {
    songSort = control.value;
    localStorage.setItem('han.song-sort', songSort);
    paintSongs();
    return;
  }
  if (control.id === 'lyric-count') {
    lyricCount = Number(control.value);
    localStorage.setItem('han.lyric-count', String(lyricCount));
    document.getElementById('room').dataset.lines = lyricCount;
    updateTime();
    return;
  }
  if (control.id === 'record-singer') { control.form.requestSubmit(); return; }
  if (control.name === 'provider') {
    const qwen = control.value === 'qwen-filetrans', f = control.form;
    f.querySelector('[name=endpoint]').value = qwen ? 'https://dashscope.aliyuncs.com/api/v1' : 'https://api.openai.com/v1/audio/transcriptions';
    f.querySelector('[name=model]').value = qwen ? 'qwen-audio-3.1-asr-flash-filetrans' : 'whisper-1';
    f.querySelector('[data-qwen-policy]').hidden = !qwen;
    f.querySelector('[name=model]').readOnly = qwen;
    f.querySelector('[data-call-limit]').hidden = qwen;
    return;
  }
  if (control.id === 'upload-source-mode') {
    syncUploadMode(control.form);
    return;
  }
  if (control.dataset.guidePersonal !== undefined) { engine.setMonitor('guide', Number(control.value)).catch(e => notify(e.message)); return; }
  if (control.dataset.guidePublic !== undefined) { scheduleGuideVolume(Number(control.value), true); return; }
  if (control.id === 'seek') act('seek', {position: Number(control.value)}).catch(e => notify(e.message));
  if (control.dataset.ear !== undefined) engine.setMonitor('ear', control.checked ? 0.5 : 0);
  if (control.id === 'gift-target') panel.target = control.value;
});

let downloadFilters = {q: '', singer: '', page: 1}, recordRequest = 0, modernRecordingFormats = true;
const helperRoute = () => 'parties/' + state.party.id + '/separation-helpers';
let storageTimer = null;
const storageBytes = n => {
  const value = Number(n) || 0;
  if (value >= 1024 ** 3) return (value / 1024 ** 3).toFixed(2) + ' GB';
  if (value >= 1024 ** 2) return (value / 1024 ** 2).toFixed(1) + ' MB';
  return (value / 1024).toFixed(0) + ' KB';
};
const storageTime = value => value ? new Date(value).toLocaleString('zh-CN', {hour12:false}) : '暂无';

async function drawStorage() {
  const current = panel, content = document.getElementById('storage-content');
  if (!current || current.name !== 'storage' || !content) return;
  clearTimeout(storageTimer);
  try {
    const data = await api('admin/storage');
    if (panel !== current || !content.isConnected) return;
    const disk = data.disk || {}, library = data.library || {}, breakdown = library.breakdown || {};
    const recordings = data.recordings || {}, cache = data.cache || {}, temp = data.temp || {};
    const deleted = data.deletedPending || {}, reclaimable = data.reclaimable || {}, last = data.lastCleanup, next = data.nextCleanup || {};
    const percent = Number(disk.percent || 0);
    const warning = data.guard?.mode === 'low'
      ? '<div class="notice">磁盘可用空间偏低，系统已暂停重型后台任务并开始整理可回收缓存。恢复后会自动继续。</div>'
      : percent >= 90 ? '<div class="notice">磁盘使用率已达 ' + percent + '%，请尽快清理缓存或已删除歌曲。</div>' : '';
    content.innerHTML = `${warning}
      <div class="record-card"><strong>磁盘</strong>
        <small class="muted">总容量 ${storageBytes(disk.total)} · 已用 ${storageBytes(disk.used)} (${percent}%) · 可用 ${storageBytes(disk.free)}</small>
        <div style="height:8px;border-radius:4px;background:rgba(128,128,128,.25);overflow:hidden;margin-top:8px"><i style="display:block;height:100%;width:${Math.min(100, percent)}%;background:${percent >= 90 ? '#d9534f' : '#4f8cff'}"></i></div>
      </div>
      <div class="record-card"><strong>空间分布</strong>
        <small class="muted">曲库占用：${storageBytes(library.bytes)}（${library.songs || 0} 首）</small>
        <small class="muted">用户录音占用：${storageBytes(recordings.bytes)}（${recordings.folders || 0} 个）</small>
        <small class="muted">播放缓存占用：${storageBytes(cache.bytes)} / 上限 ${storageBytes(cache.capBytes)}（${cache.entries || 0} 首）</small>
        <small class="muted">临时文件占用：${storageBytes(temp.bytes)}（${temp.files || 0} 个）</small>
        <small class="muted">已删除歌曲待回收：${storageBytes(deleted.bytes)}（${deleted.songs || 0} 首）</small>
        <small class="muted">当前可安全释放：${storageBytes(reclaimable.total)}（缓存 ${storageBytes(reclaimable.cache)} + 临时 ${storageBytes(reclaimable.temp)}）</small>
        <small class="muted">曲库细分：无损 ${storageBytes(breakdown.lossless)} · 播放 ${storageBytes(breakdown.streaming)} · 原文件 ${storageBytes(breakdown.originals)} · 参考 ${storageBytes(breakdown.reference)} · 缓存 ${storageBytes(breakdown.playbackCache)} · 变调缓存 ${storageBytes(breakdown.pitchCache)} · 其他 ${storageBytes(breakdown.other)}</small>
      </div>
      <div class="record-card"><strong>自动清理</strong>
        <small class="muted">最近一次清理：${last ? storageTime(last.at) + ' · 释放 ' + storageBytes(last.bytes) : '暂无记录'}</small>
        <small class="muted">下次预计清理：录音 ${storageTime(next.recording)} · 存储 ${storageTime(next.storage)}</small>
        <small class="muted">等待空间的任务：${data.pausedTasks || 0} 个 · 统计更新时间：${storageTime(data.generatedAt)}</small>
      </div>
      <div class="row">
        <button class="secondary" data-action="storage-check">重新检查</button>
        <button class="secondary" data-action="storage-preview">预览清理</button>
        <button class="primary" data-action="storage-clean">清理安全缓存</button>
      </div>
      <div id="storage-result" aria-live="polite"></div>`;
    storageTimer = setTimeout(() => { if (panel === current) drawStorage(); }, 8000);
  } catch (error) {
    if (panel === current && content.isConnected) {
      content.innerHTML = `<p class="muted">${esc(error.message)}</p><button class="secondary" data-action="storage-check">重试</button>`;
    }
  }
}

async function drawSeparationHelpers() {
  const current = panel, content = document.getElementById('separation-helper-content');
  if (current?.name !== 'separation-helpers' || !content) return;
  const request = (current.helperRequest || 0) + 1;
  current.helperRequest = request;
  try {
    const data = await api(helperRoute());
    if (panel !== current || request !== current.helperRequest || !content.isConnected) return;
    const code = current.pairCode?.expires > Date.now() ? current.pairCode : null;
    const devices = data.workers.map(worker => {
      const status = worker.busy ? `处理中 · ${Math.round(worker.progress * 100)}%` : !worker.online ? '离线' : worker.ready ? '空闲' : '正在准备';
      return `<div class="record-card"><div class="row"><div class="lineitem-main"><strong>${esc(worker.name)}</strong><small>${esc([status, worker.device, worker.global ? '公共曲库' : '限配对房间'].filter(Boolean).join(' · '))}</small>${worker.title ? `<small>${esc(worker.title)}</small>` : ''}</div><button class="quiet" data-action="helper-revoke" data-helper="${esc(worker.id)}">取消配对</button></div></div>`;
    });
    const local = data.local.map(song => {
      const targets = song.targets.map(id => data.workers.find(worker => worker.id === id)).filter(Boolean);
      const controls = song.transferring ? '<small>正在转交</small>' : !targets.length ? '<small>等待空闲显卡</small>'
        : `<div class="row"><select aria-label="选择接手的分离助手">${targets.map(worker => `<option value="${esc(worker.id)}">${esc(worker.name)}</option>`).join('')}</select><button class="secondary" data-action="helper-transfer" data-song="${esc(song.id)}">转交</button></div>`;
      return `<div class="record-card helper-job"><strong>${esc(song.title)}</strong><small class="muted">服务器分离 · ${Math.round(song.progress * 100)}%</small>${controls}</div>`;
    });
    content.innerHTML = `<div class="row"><button class="primary" data-action="helper-create-code">生成配对码</button><button class="icon-button" data-action="helper-refresh" aria-label="刷新协作状态">${icon('refresh')}</button></div>
      ${data.global ? `<label class="check"><input type="checkbox" id="helper-site-wide" ${current.siteWide ? 'checked' : ''}>允许处理公共曲库的待分离歌曲</label>` : ''}
      ${code ? `<div class="notice"><strong>${esc(code.code)}</strong> <button class="quiet" data-action="helper-copy-code">复制</button><small> · 15 分钟内限用一次</small></div>` : ''}
      <p class="muted">请把配对码交给信任的朋友。分离助手会下载领取的原唱，并将伴奏和人声传回。</p>
      <strong>协作电脑</strong>${devices.join('') || '<div class="muted">还没有配对的电脑</div>'}
      <strong>服务器任务</strong>${local.join('') || '<div class="muted">服务器当前没有分离中的歌曲</div>'}
      <a class="secondary" href="${esc(new URL('?downloads=software', base).href)}" target="_blank" rel="noopener">下载分离助手</a>`;
  } catch (error) {
    if (panel === current && request === current.helperRequest && content.isConnected) {
      content.innerHTML = `<p class="muted">${esc(error.message)}</p><button class="secondary" data-action="helper-refresh">重试</button>`;
    }
  }
}

async function showDownloadVersion(current, releaseRequest) {
  const strip = document.getElementById('download-version');
  const unavailable = () => ({version: null, canInstall: false});
  const [release, client] = await Promise.all([releaseRequest.catch(() => null), installed ? updateBridge().catch(unavailable) : null]);
  if (panel !== current || strip !== document.getElementById('download-version')) return;
  current.installer = client;
  const latest = release?.version;
  const hasUpdate = latest && client?.version && newerVersion(latest, client.version);
  const fallback = new URL('?downloads=software', base);
  strip.innerHTML = `<span>网页版本 ${VERSION}${installed ? ` · 安装版本 ${esc(client?.version || '请在系统中查看')}` : ''}</span>
    ${latest && latest !== VERSION ? `<span>公开下载版本 ${esc(latest)}</span>` : ''}
    ${installed && client?.canInstall && hasUpdate ? '<button class="secondary" data-action="install-update">下载并安装更新</button>'
      : installed && hasUpdate ? `<a class="secondary update-browser" href="${esc(fallback.href)}" target="_blank" rel="noopener">打开网页下载</a>` : ''}`;
}

async function checkStartupUpdate() {
  if (!installed) return;
  const [client,response] = await Promise.all([
    updateBridge(),fetch(new URL('downloads',apiBase),{cache:'no-store',signal:AbortSignal.timeout(7500)}),
  ]);
  if (!client?.version || !response.ok) return;
  const release = await response.json();
  if (!newerVersion(release.version,client.version)) return;
  const windows = !!window.hanDesktop, version = release.version;
  const name = windows
    ? client.canInstall ? `HanSing-Setup-${version}.exe` : `HanSing-${version}-Windows-portable.zip`
    : `HanSing-${version}-test.apk`;
  const file = release.files?.find(item=>item.name===name&&item.version===version);
  if (!file || sessionStorage.getItem('han.update-offered')===version) return;
  pendingStartupUpdate={client,version,name};
  offerStartupUpdate();
}

function offerStartupUpdate() {
  if (!pendingStartupUpdate || panel || isSinger()) return;
  const {client,version,name}=pendingStartupUpdate;
  pendingStartupUpdate=null;
  sessionStorage.setItem('han.update-offered',version);
  panel={name:'startup-update',installer:client};
  layer('发现新版本',`<div class="stack">
    <p>憨唱 ${esc(version)} 已发布，当前安装版本为 ${esc(client.version)}。</p>
    ${backupNotice()}
    <small class="muted">请先保存身份码并导出重要录音。安装失败时请保留原应用和数据。</small>
    ${client.canInstall ? '<button class="primary" data-action="install-update">下载并安装更新</button>'
      : `<a class="secondary" href="${esc(new URL('downloads/'+name,apiBase).href)}" target="_blank" rel="noopener">下载最新免安装版</a>`}
    <button class="quiet" data-action="close">稍后</button>
  </div>`,'startup-update');
  paintBackupStatus();
}

async function drawDownloads() {
  const current = panel;
  const tabs = installed ? '' : `<div class="tabs" role="tablist" aria-label="下载分类"><button role="tab" aria-selected="${current.tab === 'recordings'}" data-action="downloadtab" data-tab="recordings">我的录音</button><button role="tab" aria-selected="${current.tab === 'software'}" data-action="downloadtab" data-tab="software">下载 App</button></div>`;
  // The version only matters where an app is installed or about to be.
  const versions = installed || current.tab === 'software';
  layer(installed ? '我的录音' : '录音与下载', `${tabs}<div id="download-content" class="stack"></div>${versions ? `<div class="version-strip" id="download-version">网页版本 ${VERSION}</div>` : ''}`, 'downloads');
  const releaseRequest = api('downloads');
  if (versions) void showDownloadVersion(current, releaseRequest);
  const content = document.getElementById('download-content');
  if (current.tab === 'software' && !installed) {
    content.innerHTML = '<p class="muted" role="status">正在读取安装包…</p>';
    try {
      const release = await releaseRequest;
      if (panel !== current || current.tab !== 'software') return;
      content.innerHTML = release.files.map(f =>
        `<a class="secondary package-download" href="${esc(new URL('downloads/' + f.name, apiBase).href)}" download="${esc(f.name)}"><span>${icon('download')} ${esc(f.platform)}</span><span class="muted">${(f.size / 1024 / 1024).toFixed(1)} MB</span></a>`
      ).join('') + `<p class="muted">${release.files.length ? '' : '安装包正在准备。'}${esc(release.ios?.reason || '')}<br>安卓请用系统浏览器下载。换设备或安装前，先在原应用保存身份码、检查补传并导出重要作品。遇到签名不一致，请保留原应用，切勿直接卸载。</p>`;
    } catch (e) { if (panel === current) content.textContent = e.message; }
    return;
  }
  if (!identity?.token) {
    content.innerHTML = '<p class="muted">进入歌房或恢复身份后，就能下载自己的录音。</p><button class="secondary" data-action="restore">恢复身份</button>';
    return;
  }
  content.innerHTML = `${backupNotice()}<form class="record-filters" data-form="record-filters">
    <input name="q" type="search" aria-label="按歌名搜索" placeholder="搜索歌名" maxlength="100" enterkeyhint="search" autocomplete="off" value="${esc(downloadFilters.q)}">
    <select id="record-singer" name="singer" aria-label="按演唱者筛选" hidden><option value="">全部演唱者</option></select>
    <button class="icon-button" type="button" data-action="record-refresh" aria-label="刷新录音" title="刷新">${icon('refresh')}</button>
  </form>
  <div id="record-results" aria-live="polite"></div>
  <details class="notice">
    <summary>录音保留 72 小时</summary>
    <p>演唱结束后 24 小时内可补传，72 小时内可下载。你能下载自己的录音，站点管理员能下载全部录音。到期后停止下载，文件另行定时清理。</p>
    <p>换设备前请保存身份码、确认同步并导出重要作品。身份码不能恢复只存在本机的片段。请勿先卸载或清理数据。</p>
    <button class="secondary" data-action="identity">保存我的身份码</button>
  </details>`;
  paintBackupStatus();
  await loadRecordings();
}

async function loadRecordings() {
  const current = panel, request = ++recordRequest, results = document.getElementById('record-results');
  if (!results) return;
  results.innerHTML = '<p class="muted" role="status">正在读取录音…</p>';
  try {
    const data = await api('recordings?' + new URLSearchParams(downloadFilters));
    if (panel !== current || current.tab !== 'recordings' || request !== recordRequest || !results.isConnected) return;
    const singer = document.getElementById('record-singer');
    singer.innerHTML = '<option value="">全部演唱者</option>' + data.singers.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    singer.value = downloadFilters.singer;
    singer.hidden = data.singers.length < 2 && !downloadFilters.singer;
    const filtered = downloadFilters.q || downloadFilters.singer, several = !singer.hidden;
    const short = {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'};
    results.innerHTML = (filtered ? `<div class="record-summary"><span>找到 ${data.total} 段</span><button class="quiet" type="button" data-action="record-reset">清除筛选</button></div>` : '') + (data.items.length ? data.items.map(p => {
      const date = new Date(p.started);
      const fileStamp = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, '0')).join('-');
      const name = (p.name + '-' + p.title + '-' + fileStamp).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
      // The tag goes into the saved file's name; the label is what the button says.
      const button = (file, tag, label = tag) => `<button class="secondary" data-action="recordfile" data-performance="${esc(p.id)}" data-file="${file}" data-filename="${esc(name + '-' + tag + file.slice(file.lastIndexOf('.')))}">${label}</button>`;
      const vocal = p.captureFormat === 'f32le' && modernRecordingFormats ? 'vocal-original.wav' : 'vocal-original.flac';
      const status = [(several ? p.name + '，' : '') + date.toLocaleString('zh-CN', short), ...p.expired ? ['已超过 72 小时保留期'] : !p.ended ? ['录制中，结束后可下载'] : [
        fmt(p.seconds),
        p.complete ? '' : p.missing ? '部分片段还在补传' : '正在收尾',
        p.hasBacking && p.mixPending && !p.mixReady ? '混音准备中' : '',
      ]];
      if (p.alignment?.reason === 'no_effective_voice') status.push('未检测到有效人声');
      if (p.expiresAt && !p.expired) status.push(new Date(p.expiresAt).toLocaleString('zh-CN', short) + ' 到期');
      return `<article class="record-card">
        <strong>${esc(p.title)}</strong>
        <div class="record-meta">${esc(status.filter(Boolean).join(' · '))}</div>
        ${p.downloadable ? `<div class="record-buttons">
          <button class="secondary" data-action="record-preview" data-performance="${esc(p.id)}" data-mixed="${p.hasBacking}">${icon('headphones')}试听</button>
          ${p.hasBacking ? button('mix.mp3', 'MP3', '下载 MP3') : button(vocal, '原始人声', '下载人声')}
          <button class="secondary" data-action="record-mv" data-performance="${esc(p.id)}" data-title="${esc(p.title)}" data-author="${esc(p.name)}" data-avatar="${esc(p.avatar||'')}">生成 MV</button>
          ${p.hasBacking ? `<details class="record-more"><summary>更多</summary><div>
            ${modernRecordingFormats ? button('mix.flac', '无损混音 FLAC') : ''}${button(vocal, '原始人声')}${button('backing.flac', '伴奏')}
            <button class="secondary" data-action="record-sync" data-performance="${p.id}">同步校正</button>
          </div></details>` : ''}
        </div>` : p.ended && !p.expired ? '<div class="record-meta">尚未收到人声</div>' : ''}
      </article>`;
    }).join('') : `<div class="record-empty">${filtered ? '没有符合条件的录音' : '还没有录音。唱完一首歌，它会出现在这里。'}</div>`)
      + (data.pages > 1 ? `<div class="record-pager"><button class="secondary" data-action="record-page" data-page="${data.page - 1}" ${data.page <= 1 ? 'disabled' : ''}>上一页</button><span>${data.page} / ${data.pages}</span><button class="secondary" data-action="record-page" data-page="${data.page + 1}" ${data.page >= data.pages ? 'disabled' : ''}>下一页</button></div>` : '');
  } catch (e) {
    if (panel === current && request === recordRequest) results.innerHTML = '<p class="muted">' + esc(e.message) + '</p><button class="secondary" data-action="record-refresh">重试</button>';
  }
}

async function showRecordingPreview(performance, mixed) {
  panel={name:'record-preview',performance,previewRequest:0};
  layer('录音试听',`<div class="stack">
    <div class="row" aria-label="试听音轨">
      ${mixed ? '<button class="secondary" data-action="preview-track" data-track="mix">混音</button>' : ''}
      <button class="secondary" data-action="preview-track" data-track="vocal">原始人声</button>
      ${mixed ? '<button class="secondary" data-action="preview-track" data-track="backing">伴奏</button>' : ''}
    </div>
    <div class="record-preview" id="record-media" aria-live="polite"></div>
  </div>`,'record-preview');
  await playRecordingPreview(mixed?'mix':'vocal');
}

async function playRecordingPreview(track) {
  const current=panel,request=++current.previewRequest;
  const target=document.getElementById('record-media');
  const active=()=>panel===current&&current.previewRequest===request&&target.isConnected;
  target.textContent='正在准备试听…';
  for(const delay of [0,500,1000,2000,3000,4000]){
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    if(!active())return;
    try{
      const data=await api('recordings/'+current.performance+'/preview',{method:'POST',body:{track}});
      if(!active())return;
      target.innerHTML=`<span class="muted">${esc(data.label)}</span>
        <audio class="inline-audio" controls preload="metadata" src="${esc(new URL(data.route,apiBase).href)}"></audio>`;
      return;
    }catch(error){
      if(!active())return;
      if(error.status===409&&/正在补传|暂未准备好|正在生成|收尾/.test(error.message)&&delay<4000){
        target.textContent='录音还在收尾，准备好后会自动显示播放器。';
        continue;
      }
      target.innerHTML=`<p>${esc(error.message)}</p><button class="secondary" data-action="preview-track" data-track="${esc(track)}">重新试听</button>`;
      return;
    }
  }
}

function showRecordingMV({performance,title,author,avatar}) {
  const current={name:'record-mv',performance,title,avatar,movieWatch:0};
  panel=current;
  layer('生成 MV',`<form class="stack" data-form="record-mv">
    <strong>${esc(title)}</strong>
    <small>画面为版式示意，示例歌词和波形仅供排版。服务器将在房主结束聚会、资源空闲后制作。</small>
    ${movieStudioMarkup()}
    <div class="row"><button class="primary" type="submit">加入 MV 队列</button>
    ${installed && movieType() ? '<button type="submit" value="local" class="secondary">本机生成</button>' : ''}</div>
    <div class="record-preview" id="record-media" aria-live="polite"></div>
  </form><div id="movie-versions" class="stack"></div>`,'record-mv');
  const form=document.querySelector('[data-form=record-mv]');
  current.readConfiguration=mountMovieStudio(form,{title,author,avatar:avatar?new URL('avatars/'+avatar,apiBase).href:null,onError:notify});
  void showMovieVersions(current);
}

async function showMovieVersions(current) {
  try{
    const data=await api('recordings/'+current.performance+'/movies');
    if(panel!==current)return;
    const list=document.getElementById('movie-versions');
    const labels={ready:'成片',queued:'排队中',rendering:'生成中',failed:'生成失败'};
    list.innerHTML=data.jobs.length?'<strong>已有 MV</strong>'+data.jobs.map(job=>
      `<button class="secondary" type="button" data-action="record-mv-existing" data-layout="${esc(job.layout)}">${esc(job.ratio)} · ${labels[job.status]||'本机生成中'}</button>`).join(''):'';
  }catch{}
}

async function generateRecordingMV(layout, initial) {
  const current=panel,target=document.getElementById('record-media');
  const watch=++current.movieWatch;
  const viewing=()=>panel===current&&current.movieWatch===watch;
  const route='recordings/'+current.performance+'/mv/'+layout;
  target.textContent='正在生成 MP4，可以返回录音列表，稍后再打开这段录音查看。';
  void showMovieVersions(current);
  try {
    let result=initial||await api(route);
    while(viewing()&&['queued','running','local'].includes(result.status)) {
      target.textContent={queued:'已排队。房主结束聚会且服务器空闲后开始制作，离开页面不影响队列。',running:'服务器正在生成 MP4。',local:'正在由本机助力处理。'}[result.status];
      await new Promise(resolve=>setTimeout(resolve,4000));
      if(!viewing())return;
      result=await api(route);
    }
    if(!viewing())return;
    if(result.status!=='ready')throw new Error(result.error||'生成已中断，请重新生成');
    const url=new URL(result.route,apiBase);
    const downloadUrl=new URL(url);
    downloadUrl.searchParams.set('download','1');
    const client=installed ? await updateBridge().catch(()=>null) : null;
    if(!viewing())return;
    target.innerHTML=`<video controls playsinline preload="metadata" src="${esc(url.href)}"></video>
      ${client?.canSaveMV && (!layout.startsWith('design-') || !newerVersion('0.1.19',client.version))
        ? `<button type="button" class="secondary" data-action="save-record-mv" data-route="recordings/${esc(current.performance)}/mv-${esc(layout)}.mp4" data-filename="${esc(current.title.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_')+'-MV.mp4')}">下载 MP4</button>`
        : `<a class="secondary" href="${esc(downloadUrl.href)}" ${installed ? 'target="_blank" rel="noopener"' : 'download'}>下载 MP4</a>`}`;
  } catch(error) {
    if(viewing())target.textContent=error.message;
  } finally {
    if(viewing())void showMovieVersions(current);
  }
}

let localWork=null;
let computeShareAuto=true;
let computeShareState={running:false,phase:'idle',message:'',song:null,error:null};
let computeShare=null;
let computeTaskResult=null;

function desktopCompute(){
  return !!window.hanDesktop?.runSeparation;
}

function paintComputeTasks(){
  if(panel?.name!=='compute'||!computeTaskResult)return;
  const tasks=document.getElementById('compute-tasks');
  if(!tasks)return;
  const desktop=desktopCompute(),busy=!!computeShareState.running,localMV=!!movieType(),result=computeTaskResult;
  tasks.innerHTML=`${desktop?`<strong>歌曲分离</strong>${(result.songs||[]).map(song=>`<div class="record-card row">
    <strong>${esc(song.title)}</strong><button class="secondary" data-action="compute-separate" data-song="${esc(song.id)}"
    data-server="${song.assigned==='server'?1:0}" ${song.assigned==='device'||busy||song.claimable===false?'disabled':''}>
    ${song.assigned==='device'?'已由电脑接领':song.finishing?'正在收尾':song.claimable===false?'等待可领取':busy?'持续共享中':song.assigned==='server'?'从服务器接手':'本机分离'}</button></div>`).join('')||'<small class="muted">暂无待分离曲目</small>'}`:''}
    <strong>我的 MV</strong>${localMV?(result.movies||[]).map(item=>`<div class="record-card row"><strong>${esc(item.title)} · ${esc(item.ratio||(item.layout==='wide'?'横屏':'竖屏'))}</strong>
    <button class="secondary" data-action="compute-movie" data-performance="${esc(item.performance)}" data-layout="${esc(item.layout)}"
    ${busy||item.status.startsWith('local-')?'disabled':''}>${item.status.startsWith('local-')?'设备处理中':item.status==='rendering'?'从服务器接手':'本机生成'}</button></div>`).join('')||'<small class="muted">请先在歌曲录音里加入 MV 队列</small>':'<small class="muted">当前设备的系统组件不支持本机 MP4 编码，可使用服务器生成。</small>'}`;
}

function renderComputeStatus(){
  const element=document.getElementById('compute-progress');
  if(element){element.hidden=!localWork;element.textContent=localWork?.message||'';}
  const share=document.getElementById('compute-share-status');
  if(share){share.hidden=!computeShareState.message;share.textContent=computeShareState.message||'';}
  const start=document.getElementById('compute-share-start');
  if(start)start.hidden=!desktopCompute()||computeShareState.running||computeShareAuto;
  const shareStop=document.getElementById('compute-share-stop');
  if(shareStop)shareStop.hidden=!computeShareState.running;
  const stop=document.getElementById('compute-stop');
  if(stop)stop.hidden=!localWork||computeShareState.running;
}

function startComputeShare(){
  if(!desktopCompute())return;
  computeShareAuto=true;
  const sharing=getComputeShare();
  if(sharing.running)return;
  sharing.start();
  notify('持续共享已开启');
}

function stopComputeShare(){
  computeShareAuto=false;
  if(!computeShare?.running)return;
  computeShare.stop();
  notify('持续共享已停止');
}

function getComputeShare(){
  if(computeShare)return computeShare;
  computeShare=new ComputeSharing({
    tasks:async()=>{
      const result=await api('compute/tasks?'+new URLSearchParams({desktop:'1',room:state?.party?.id||''}));
      computeTaskResult=result;
      paintComputeTasks();
      return result.songs||[];
    },
    claim:song=>api('compute/separation',{method:'POST',body:{song:song.id,room:state?.party?.id}}),
    run:(token,song)=>runComputerSeparation(token,song),
    stop:()=>window.hanDesktop?.stopSeparation?.(),
    blocked:()=>{
      if(!desktopCompute()||!installed)return '当前客户端不支持持续共享';
      if(isSinger())return '你正在演唱，结束后会自动继续接取任务';
      if(localWork?.kind==='movie')return '本机正在生成 MV，结束后会自动继续接取任务';
      if(localWork?.kind==='separation')return '本机正在分离其他任务，结束后会自动继续';
      return '';
    },
    onState:next=>{
      const wasRunning=computeShareState.running;
      if(!next.running&&next.phase==='error')computeShareAuto=false;
      computeShareState=next;
      renderComputeStatus();
      if(wasRunning!==next.running&&panel?.name==='compute')paintComputeTasks();
    },
    idleMs:5000,
    retryMs:8000,
  });
  return computeShare;
}

async function runComputerSeparation(token,song){
  if(!window.hanDesktop?.runSeparation)throw Error('当前客户端不支持本机分离');
  if(localWork)throw Error('本机正在处理其他任务');
  if(isSinger())throw Error('请在下麦后再接领算力任务');
  const work={kind:'separation',message:'正在准备分离'};
  localWork=work;renderComputeStatus();
  const unlisten=window.hanDesktop.onComputeStatus(message=>{work.message=message;renderComputeStatus();});
  try{await window.hanDesktop.runSeparation({token});}
  finally{unlisten();if(localWork===work){localWork=null;renderComputeStatus();}}
}

async function showCompute(){
  if(!installed) return;
  if(!identity?.token)throw Error('请先登录');
  const desktop=desktopCompute();
  const localMV=!!movieType();
  const current={name:'compute'};
  panel=current;
  layer('算力共享',`<div class="stack">
    ${desktop?`<div class="stack">
      <strong>持续共享</strong>
      <small class="muted">开启后会自动领取服务器上的分离任务，完成后继续下一首；直到你手动停止或退出憨唱。</small>
      <div class="row">
        <button class="primary" id="compute-share-start" data-action="compute-share-start" hidden>开始持续共享</button>
        <button class="secondary" id="compute-share-stop" data-action="compute-share-stop" hidden>停止持续共享</button>
      </div>
      <div class="notice" id="compute-share-status" aria-live="polite" hidden></div>
    </div>`:''}
    <div class="row">
      <button class="secondary" type="button" data-action="compute">刷新任务</button>
      <button class="quiet" id="compute-stop" data-action="compute-stop" hidden>停止本机任务</button>
    </div>
    <div class="notice" id="compute-progress" aria-live="polite" hidden></div>
    <div class="stack" id="compute-tasks">正在读取任务…</div>
  </div>`,'compute');
  renderComputeStatus();
  const params=new URLSearchParams({desktop:desktop?'1':'0',room:state?.party?.id||''});
  const result=await api('compute/tasks?'+params);
  if(panel!==current)return;
  computeTaskResult=result;
  paintComputeTasks();
  renderComputeStatus();
  if(desktop&&computeShareAuto&&!computeShare?.running)startComputeShare();
}

async function startLocalSeparation(song, takeOver) {
  if(!window.hanDesktop?.runSeparation||localWork)throw Error('请等待本机任务结束');
  if(computeShareState.running)throw Error('请先停止持续共享');
  if(isSinger())throw Error('请在下麦后再接领算力任务');
  if(takeOver&&!window.confirm('接手后服务器会停止处理这首歌，由你的电脑从头分离。继续吗？'))return;
  const work={kind:'separation',message:'正在准备分离'};
  localWork=work;renderComputeStatus();
  const unlisten=window.hanDesktop.onComputeStatus(message=>{work.message=message;renderComputeStatus();});
  try{
    const {token}=await api('compute/separation',{method:'POST',body:{song,room:state?.party?.id}});
    await window.hanDesktop.runSeparation({token});
    notify('分离结果已提交');
  }finally{unlisten();localWork=null;renderComputeStatus();}
}

async function startLocalMovie(performance,layout,configuration=null) {
  if(!installed||!movieType()||localWork)throw Error('本机现在无法接领 MV');
  if(computeShareState.running)throw Error('请先停止持续共享');
  if(isSinger())throw Error('请在下麦后再生成 MV');
  const context=new AudioContext(),ready=context.resume();
  let route='recordings/'+performance+'/mv/'+layout;
  const work={kind:'movie',abort:new AbortController(),message:'正在准备 MV 素材'};
  let lease,renew,polling=false;
  localWork=work;renderComputeStatus();
  const report=message=>{
    work.message=message;renderComputeStatus();
    const target=document.getElementById('record-media');
    if(panel?.name==='record-mv'&&target)target.textContent=message;
  };
  try{
    await ready;
    if(configuration){
      const task=await api(route,{method:'POST',body:configuration});
      layout=task.layout;route='recordings/'+performance+'/mv/'+layout;
      if(task.status==='ready')return layout;
    }
    ({lease}=await api(route+'/local',{method:'POST',body:{}}));
    const options={method:'POST',lease,signal:work.abort.signal};
    let data;
    do{
      data=await api(route+'/local/status',options);
      if(data.status==='ready')break;
      await new Promise(resolve=>setTimeout(resolve,2800));
      work.abort.signal.throwIfAborted();
    }while(true);
    renew=setInterval(async()=>{
      if(polling)return;polling=true;
      try{await api(route+'/local/status',options);}
      catch(error){work.abort.abort(error);}
      finally{polling=false;}
    },25000);
    await renderLocalMovie({plan:data.plan,layout,context,signal:work.abort.signal,
      audioURL:new URL(data.audio,apiBase).href,photoURL:new URL(data.photo,apiBase).href,
      backgroundURL:data.background?new URL(data.background,apiBase).href:null,
      upload:(part,offset)=>api(route+'/local/chunk?offset='+offset,{...options,method:'PUT',body:part,raw:true}),
      progress:progress=>report('本机生成 '+Math.round(progress)+'%'),
    });
    clearInterval(renew);
    report('正在检查并保存视频');
    await api(route+'/local/complete',options);
    lease=null;
    notify('本机 MV 已保存');
    return layout;
  }finally{
    clearInterval(renew);
    if(lease)await api(route+'/local/release',{method:'POST',lease}).catch(()=>{});
    await context.close().catch(()=>{});
    localWork=null;renderComputeStatus();
  }
}

async function showRecordSync(performance) {
  panel = {name: 'record-sync', performance};
  const current = panel;
  layer('录音同步', '<p class="muted">正在准备同步报告和试听…</p>', 'record-sync');
  try {
    const report = await api('recordings/' + performance + '/sync');
    const response = await fetch(new URL('recordings/' + performance + '/mix.mp3', apiBase), {headers: {Authorization: 'Bearer ' + identity.token}});
    if (!response.ok) throw new Error('录音试听暂未就绪');
    const blob = await response.blob();
    if (panel !== current) return;
    const url = URL.createObjectURL(blob), offset = report.appliedMs || 0;
    const hint = report.reason === 'no_effective_voice' ? '没有采集到有效人声，请检查麦克风。未录到的演唱无法从此文件恢复。'
      : report.confidence === 'high' ? '已按多段参考比对自动同步，可试听后微调。'
      : report.confidence === 'manual' ? '当前使用你保存的同步设置。'
      : '未能可靠判断设备延迟，可试听后手动微调。';
    layer('录音同步', `<form class="stack" data-form="record-sync">
      <div class="notice">${esc(hint)}</div>
      <audio class="inline-audio" controls src="${url}"></audio>
      <label>同步方式<select name="mode"><option value="auto" ${report.confidence === 'high' ? 'selected' : ''}>自动参考对齐</option><option value="manual" ${report.reason === 'user_adjustment' ? 'selected' : ''}>手动调整</option><option value="original" ${report.reason === 'original_timeline' ? 'selected' : ''}>按原始时间记录</option></select></label>
      <p class="muted">人声比伴奏慢就填正数，快就填负数。可以先试 50 毫秒。修改数字会切到手动，原始录音保留。</p>
      <label>${report.duet ? '主唱' : '人声'}提前量（毫秒）<input name="offsetMs" type="number" min="-2000" max="2000" step="1" value="${Number(offset)}"></label>
      ${report.duet ? `<label>合唱搭档提前量（毫秒）<input name="partnerOffsetMs" type="number" min="-2000" max="2000" step="1" value="${Number(report.partnerAppliedMs ?? offset)}"></label>` : ''}
      <button class="primary">保存并重新试听</button>
      <button class="quiet" type="button" data-action="recordings">返回录音下载</button>
    </form>`, 'record-sync');
  } catch (e) {
    if (panel === current) document.getElementById('panel-body').innerHTML = '<p class="muted">' + esc(e.message) + '</p><button class="secondary" data-action="recordings">返回录音下载</button>';
  }
}

let holdTimer, held = false;
function stopHold() {
  clearTimeout(holdTimer);
  if (held) { held = false; engine?.stopTalk(); }
  document.getElementById('mic-button')?.classList.remove('holding');
}
let micGesture;
root.addEventListener('click', event=>{
  const b=event.target.closest('#mic-button');
  if(!b||b.disabled||b.dataset.mode!=='toggle')return;
  if(event.detail && micGesture!=='toggle')return;
  if (engine) voiceUI.toggle().catch(e=>notify(e.message));
});
root.addEventListener('pointerdown', event => {
  const b = event.target.closest('#mic-button');
  micGesture=b?.dataset.mode;
  if (!b || b.disabled || event.button !== 0 || engine?.testingMic || b.dataset.mode==='toggle') return;
  b.setPointerCapture(event.pointerId);
  holdTimer = setTimeout(async () => {
    held = true;
    try { await engine.startTalk(); } catch (e) { held = false; notify(e.message); }
  }, 300);
});
root.addEventListener('pointerup', stopHold);
root.addEventListener('pointercancel', stopHold);
root.addEventListener('lostpointercapture', stopHold);
root.addEventListener('pointermove', event => {
  if (!held) return;
  const r = document.getElementById('mic-button').getBoundingClientRect();
  if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) stopHold();
});
root.addEventListener('contextmenu', event => { if (event.target.closest('#mic-button')) event.preventDefault(); });
window.addEventListener('blur', stopHold);
document.addEventListener('visibilitychange', () => { if (document.hidden) stopHold(); });
document.addEventListener('keydown', event => {
  if (event.code !== 'Space' || event.repeat || !pttArmed || !state || panel || engine?.testingMic
    || (/INPUT|TEXTAREA|SELECT|BUTTON|A/.test(document.activeElement.tagName) && document.activeElement.id !== 'mic-button')) return;
  if(document.getElementById('mic-button')?.dataset.mode==='toggle')return;
  event.preventDefault();
  held = true;
  engine.startTalk().catch(e => notify(e.message));
});
document.addEventListener('keyup', event => { if (event.code === 'Space') stopHold(); });

let lyricScrollTimer;
root.addEventListener('scroll', event => {
  const el = event.target;
  if (el.id !== 'lyrics' || !el.classList.contains('manual') || !isSinger() || performance.now() < (el._autoScrollUntil || 0)) return;
  el._holdUntil = Date.now() + 6000;
  state.live.lyricScrollAt = Date.now();
  const ratio = el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight);
  state.live.lyricScroll = ratio;
  if (lyricScrollTimer) return;
  lyricScrollTimer = setTimeout(() => {
    lyricScrollTimer = null;
    if (isSinger()) api('parties/' + state.party.id + '/action', {method: 'POST', body: {action: 'lyric-scroll', ratio: state.live.lyricScroll}}).catch(e => notify(e.message));
  }, 250);
}, true);

function viewport() {
  document.documentElement.style.setProperty('--view-height', `${window.visualViewport?.height || window.innerHeight}px`);
}
window.addEventListener('resize', viewport);
window.visualViewport?.addEventListener('resize', viewport);
viewport();
window.addEventListener('beforeunload', () => engine?.flushBatch());

drawHome().then(async () => {
  void checkStartupUpdate().catch(()=>{});
  if (!installed && query.get('downloads') === 'software') {
    panel = {name: 'downloads', tab: 'software'};
    await drawDownloads();
  }
}).catch(e => notify(e.message));
