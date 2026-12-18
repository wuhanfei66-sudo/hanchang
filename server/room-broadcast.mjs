import {createHash} from 'node:crypto';
import {canSendLive} from './mix-clock.mjs';
import {aiSettings} from './ai-config.mjs';
import {AUDIO31} from './asr-models.mjs';
import {currentAtmosphere} from './atmosphere.mjs';
import {voiceRoute} from './voice-mix.mjs';
import {voiceSnapshot} from './voice.mjs';

// TEMP triggers cover writes made through this connection, including raw SQL.
// data_version covers commits by other connections (UVR, MV, maintenance).
// Never publish or cache an uncommitted catalogue under a reusable revision.
export function catalogueCache(store, budget = 8 * 1024 * 1024) {
 const {db} = store;
 db.exec(`CREATE TEMP TABLE IF NOT EXISTS catalogue_revision (revision INTEGER NOT NULL);
   INSERT INTO catalogue_revision SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM catalogue_revision);`);
 for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS catalogue_${op} AFTER ${op} ON main.songs
    BEGIN UPDATE catalogue_revision SET revision=revision+1; END;`);
 }
 const local = db.prepare('SELECT revision FROM catalogue_revision');
 const external = db.prepare('PRAGMA main.data_version');
 const cache = new Map();
 let bytes = 0, lastLocal, lastExternal;
 return (party, liveSong, heardSong) => {
  const cacheable = !db.isTransaction;
  if (cacheable) {
   const revision = local.get().revision, version = external.get().data_version;
   if (lastLocal !== revision || lastExternal !== version) {
    cache.clear();
    bytes = 0;
    lastLocal = revision;
    lastExternal = version;
   }
   const hit = cache.get(party);
   if (hit && hit.liveSong === liveSong && hit.heardSong === heardSong) return hit;
  }
  const json = JSON.stringify(store.songList(party, liveSong, heardSong));
  const key = createHash('sha256').update(json).digest('hex');
  const entry = {json, key, liveSong, heardSong, bytes: json.length * 2};
  if (cacheable && entry.bytes <= budget) {
   if (cache.has(party)) {
    bytes -= cache.get(party).bytes;
    cache.delete(party);
   }
   while (cache.size >= 8 || bytes + entry.bytes > budget) {
    const oldest = cache.keys().next().value;
    bytes -= cache.get(oldest).bytes;
    cache.delete(oldest);
   }
   cache.set(party, entry);
   bytes += entry.bytes;
  }
  return entry;
 };
}

// A reliable state frame cannot be dropped: later frames can refer to its songs.
// A reconnect restores a complete snapshot. Allow one large initial catalogue.
export function sendControl(client, data, stateFrame = false) {
 const {ws} = client;
 if (ws.readyState !== 1) return false;
 const size = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(data);
 if (client.awaitingState && !stateFrame) {
  client.earlyBytes = (client.earlyBytes || 0) + size;
  if (client.earlyBytes > 16384) ws.terminate();
  else (client.earlyControls ??= []).push(data);
  return false;
 }
 if (ws.bufferedAmount > Math.max(2 * 1024 * 1024, (client.largeFrame || 0) + 262144)) {
  ws.terminate();
  return false;
 }
 if (!ws.bufferedAmount) client.largeFrame = 0;
 client.largeFrame = Math.max(client.largeFrame || 0, size);
 ws.send(data, {binary: false});
 return true;
}

// All rooms share one egress allowance. A 250 ms burst at 160 Mbps leaves
// room below the 200 Mbps peak for HTTP, uploads and reliable WS controls.
// Reserve the final 20% for programme and duet audio, dropping a whole
// frame before fan-out so listener order cannot disadvantage a slow room.
const budgets = new WeakMap();
const BYTES_PER_MS = 20000, CAPACITY = 250 * BYTES_PER_MS;
export function sendAudio(clients, party, room, data, meta) {
 const now = Date.now(), route = meta[voiceRoute];
 let budget = budgets.get(clients);
 if (!budget) {
  budget = {at: now, bytes: CAPACITY};
  budgets.set(clients, budget);
 }
 budget.bytes = Math.min(CAPACITY, budget.bytes + Math.max(0, now - budget.at) * BYTES_PER_MS);
 budget.at = now;
 if (budget.bytes <= (meta.kind === 'talk' ? CAPACITY / 5 : 0)) return;
 for (const c of clients) {
  if (c.party !== party || c.ws.readyState !== 1 || c.awaitingState) continue;
  if (meta.kind === 'programme' && (meta.user === c.user.id || meta.partner === c.user.id)) continue;
  if (meta.kind === 'duet-monitor' && (meta.to !== c.user.id || !room.live?.playing ||
      room.live.id !== meta.performance || room.live.epoch !== meta.epoch)) continue;
  if (route) {
   // One destination per block. A shared mix never goes to a contributor.
   if (route.to === null ? route.omit.has(c.user.id) : route.to !== c.user.id) continue;
  } else if (meta.kind === 'talk' && meta.user === c.user.id) continue;
  if (canSendLive(c, now)) {
   c.ws.send(data, {binary:true});
   budget.bytes -= data.length + 100; // WS, TLS and network header estimate
  }
 }
}

export function roomBroadcast({store, clients, rooms, room}) {
 const catalogue = catalogueCache(store);
 const waiting = new Map();
 let closed = false;
 function commonState(party) {
  const online = [...clients].filter(c => c.party === party && c.ws.readyState === 1).map(c => c.user.id);
  const current = rooms.get(party), heardSong = current?.playback?.song ?? null;
  const {wallets, live, ...common} = store.snapshot(party, online, current?.current() || null,
   heardSong, {includeSongs: false});
  common.now = Date.now();
  common.voice = voiceSnapshot(common.party.status === 'active' ? current : null, common.now);
  common.atmosphere = common.party.status === 'active' ? currentAtmosphere(store, party, live) : null;
  common.audioAvailable = !!(common.party.status === 'active' && room(party)?.encoder.ready);
  const owner = common.party.owner;
  const localOwner = store.setting('member-room:' + party, false) && !store.setting('admin-user:' + owner, false) ? owner : null;
  const catalog = catalogue(party, live?.song ?? null, heardSong);
  return {common, live, catalog, localOwner, balances: new Map(wallets.map(w => [w.user, w.balance]))};
 }
 function personal(party, user, shared, member) {
  const {live, balances, localOwner} = shared;
  const s = {live: live?.duet?.partner === user ? {...live, recording: live.recording?.partner} : live,
   balance: balances.get(user) ?? 0, localOwner: user === localOwner};
  if (!s.localOwner && member.role === 'admin') {
   if (!shared.adminSettings) {
    const config = aiSettings(store, party);
    shared.adminSettings = {provider: config.provider || 'openai',
     endpoint: config.endpoint || 'https://api.openai.com/v1/audio/transcriptions',
     model: config.provider === 'qwen-filetrans' ? AUDIO31 : config.model || 'whisper-1',
     recognitionPolicy: 'qwen-audio-3.1-and-qwen3', maxPasses: 3,
     maxCalls: config.maxCalls || 30, referenceOffset: config.referenceOffset || 0};
   }
   s.aiSettings = shared.adminSettings;
  }
  return s;
 }
 // shared, when supplied, belongs to the synchronous broadcast of this action.
 // Keep the large, already encoded songs array separate from private fields.
 function stateJson(party, user, extra = {}, shared, knownCatalog) {
  const member = store.membership(party, user);
  shared ??= commonState(party);
  const {key, json} = shared.catalog;
  const fields = {...shared.common, ...personal(party, user, shared, member), ...extra, catalogKey:key};
  if (knownCatalog === key) return JSON.stringify({...fields, reuseSongs:true});
  return JSON.stringify(fields).slice(0,-1) + ',"songs":' + json + '}';
 }
 function state(party, user) {
  return JSON.parse(stateJson(party, user));
 }
 function broadcast(party, legacyOnly = false) {
  if (closed) return;
  if (!legacyOnly && waiting.has(party)) {
   clearTimeout(waiting.get(party));
   waiting.delete(party);
  }
  const audience = [...clients].filter(c => c.party === party && c.ws.readyState === 1 && (!legacyOnly || !c.messagesV1));
  if (!audience.length) return;
  const shared = commonState(party);
  const members = new Map(shared.common.members.map(m => [m.id, m]));
  const {json, key} = shared.catalog;
  const base = '{"type":"state","state":' + JSON.stringify(shared.common).slice(0, -1) + ',';
  const compact = base + '"reuseSongs":true,';
  const complete = base + '"catalogKey":"' + key + '","songs":' + json + ',';
  // Most listeners have identical personal fields. Keep only the last encoding
  // of each format, and compare the entire private suffix before sharing bytes.
  const last = [];
  for (const c of audience) {
   const member = members.get(c.user.id);
   if (!member) continue;
   const reuse = c.catalogV1 && c.lastCatalog === key ? 1 : 0;
   const suffix = JSON.stringify(personal(party, c.user.id, shared, member)).slice(1) + '}';
   if (last[reuse]?.suffix !== suffix) {
    last[reuse] = {suffix, bytes: Buffer.from((reuse ? compact : complete) + suffix)};
   }
   if (sendControl(c, last[reuse].bytes, true)) {
    c.lastCatalog = key;
    c.awaitingState = false;
    if (c.earlyControls) {
     for (const data of c.earlyControls) sendControl(c, data);
     delete c.earlyControls;
     delete c.earlyBytes;
    }
   }
  }
  return shared;
 }
 // Coalesce presence bursts and defer synchronous audio events until the
 // queue mutation is complete. An explicit action flushes the pending update.
 function presence(party, delay = 20) {
  if (closed || waiting.has(party)) return;
  waiting.set(party, setTimeout(() => {
   try { broadcast(party); }
   catch (error) {
    console.warn('Presence update failed:', error.code || error.name);
    for (const c of clients) if (c.party === party && c.awaitingState) c.ws.terminate();
   }
  }, delay).unref());
 }
 function voice(party, voice) {
  if (closed) return;
  let bytes;
  for (const c of clients) {
   if (c.party !== party || !c.voiceV1 || c.awaitingState || c.ws.readyState !== 1) continue;
   bytes ??= Buffer.from(JSON.stringify({type: 'voice', voice}));
   sendControl(c, bytes);
  }
 }
 function close() {
  closed = true;
  for (const timer of waiting.values()) clearTimeout(timer);
  waiting.clear();
 }
 return {state, stateJson, broadcast, presence, voice, close};
}
