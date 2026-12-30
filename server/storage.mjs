import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {check} from './store.mjs';
import {command} from './jobs.mjs';
import {RESUME_WATERMARK} from './storage-guard.mjs';

const PY = () => process.env.PYTHON || 'python3';
const SCRIPT = fileURLToPath(new URL('./storage-maintenance.py', import.meta.url));

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function nextHourAt(minute) {
  const now = new Date();
  const next = new Date(now);
  next.setMinutes(minute, 0, 0);
  if (next <= now) next.setHours(next.getHours() + 1);
  return next.toISOString();
}

export function installStorage(app, {store, dataDir, guard, trackCache, refreshIntervalMs = 60000}) {
  const storageDir = path.join(dataDir, 'storage');
  fs.mkdirSync(storageDir, {recursive:true, mode:0o700});
  let cached = readJson(path.join(storageDir, 'stats.json'), null);
  let cachedAt = cached?.generatedAt || 0;
  let refreshing = null;
  let busy = null;

  function siteAdmin(req) {
    check(req.user && store.setting('admin-user:' + req.user.id, false), '需要站点管理员权限', 403);
  }

  async function runJanitor(args, timeout = 120000) {
    const output = await command(PY(), [SCRIPT, '--data', dataDir, ...args], timeout);
    const lines = output.trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try { return JSON.parse(lines[i]); } catch {}
    }
    throw new Error('存储维护任务没有返回结果');
  }

  async function refreshStats() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const result = await runJanitor(['--mode', 'status'], 90000);
        cached = result;
        cachedAt = Date.now();
        return result;
      } catch (error) {
        console.warn('存储统计刷新:', error.message);
        return cached;
      } finally { refreshing = null; }
    })();
    return refreshing;
  }

  function lastCleanup() {
    const last = readJson(path.join(storageDir, 'last-janitor.json'), null);
    if (last) {
      const recycle = last.recycle || {};
      const inter = last.intermediates || {};
      const bytes = (recycle.bytes || 0) + Object.values(inter.bytes || {}).reduce((a, b) => a + b, 0);
      return {at:last.at, applied:last.applied, bytes, recycle:{deleted:recycle.deleted || 0, bytes:recycle.bytes || 0, skipped:(recycle.skipped || []).length}, intermediates:{files:Object.values(inter.files || {}).reduce((a, b) => a + b, 0), bytes:Object.values(inter.bytes || {}).reduce((a, b) => a + b, 0)}};
    }
    for (const name of ['last-recycle.json', 'last-intermediates.json']) {
      const value = readJson(path.join(storageDir, name), null);
      if (value) return {at:value.at || cachedAt, applied:value.applied !== false, bytes:value.bytes || 0, recycle:name === 'last-recycle.json' ? {deleted:value.deleted || 0, bytes:value.bytes || 0, skipped:value.skipped || []} : null, intermediates:name === 'last-intermediates.json' ? {files:Object.values(value.files || {}).reduce((a, b) => a + b, 0), bytes:Object.values(value.bytes || {}).reduce((a, b) => a + b, 0)} : null};
    }
    return null;
  }

  function combine(stats) {
    const disk = guard.stat();
    const snapshot = guard.snapshot();
    const cacheEntries = trackCache ? trackCache.listCache() : [];
    const cacheBytes = cacheEntries.reduce((sum, item) => sum + (item.exists ? item.bytes : 0), 0);
    const evictable = cacheEntries.filter(item => item.cacheable && item.exists && !item.pinned && !item.active).reduce((sum, item) => sum + item.bytes, 0);
    const base = stats || {library:{bytes:0, songs:0, breakdown:{}}, recordings:{bytes:0, folders:0}, temp:{bytes:0, files:0}, deletedPending:{bytes:0, songs:0}, pausedTasks:0};
    const tempBytes = base.temp?.bytes || 0;
    return {
      ...base,
      generatedAt: cachedAt || Date.now(),
      refreshedAt: new Date().toISOString(),
      cache: {bytes:cacheBytes, capBytes:trackCache?.capBytes || 0, entries:cacheEntries.filter(item => item.exists).length},
      disk: {...disk},
      guard: snapshot,
      pausedTasks: base.pausedTasks || 0,
      reclaimable: {cache:evictable, temp:tempBytes, total:evictable + tempBytes},
      lastCleanup: lastCleanup(),
      nextCleanup: {recording:nextHourAt(5), storage:nextHourAt(15)},
      notice: guard.notice(),
    };
  }

  function stats({fresh = false} = {}) {
    const stale = Date.now() - cachedAt > refreshIntervalMs;
    if (!cached) {
      refreshing ??= refreshStats();
    } else if (fresh) {
      // caller awaits refreshStats explicitly
    } else if (stale) {
      refreshStats().catch(() => {});
    }
    return {data:combine(cached), cachedAt, refreshing:!!refreshing && !cached};
  }

  app.get('/api/admin/storage', async (req, res) => {
    siteAdmin(req);
    if (!cached) await refreshStats();
    const result = stats();
    res.set('Cache-Control', 'no-store').json({...result.data, cacheRefreshing:!!refreshing});
  });

  app.post('/api/admin/storage/check', async (req, res) => {
    siteAdmin(req);
    const result = await refreshStats();
    res.set('Cache-Control', 'no-store').json({...combine(result || cached), cacheRefreshing:false});
  });

  app.post('/api/admin/storage/preview', async (req, res) => {
    siteAdmin(req);
    if (busy) return res.status(409).json({error:'存储维护任务正在进行，请稍候'});
    busy = 'preview';
    try {
      const report = await runJanitor(['--mode', 'all'], 120000);
      const cachePreview = trackCache ? await trackCache.evict({targetBytes:0, dryRun:true, force:false}) : {freed:0, evicted:[]};
      res.set('Cache-Control', 'no-store').json({ok:true, preview:report, cache:cachePreview});
    } catch (error) {
      res.status(500).json({error:'预览清理失败：' + error.message});
    } finally { busy = null; }
  });

  app.post('/api/admin/storage/clean', async (req, res) => {
    siteAdmin(req);
    if (busy) return res.status(409).json({error:'存储维护任务正在进行，请稍候'});
    busy = 'clean';
    try {
      const cacheResult = trackCache ? await trackCache.evict({targetBytes:0, force:false}) : {freed:0, evicted:[]};
      const janitor = await runJanitor(['--mode', 'all', '--apply'], 180000);
      await refreshStats();
      res.set('Cache-Control', 'no-store').json({ok:true, freedCache:cacheResult.freed, evicted:cacheResult.evicted.length, janitor, stats:combine(cached)});
    } catch (error) {
      res.status(500).json({error:'清理安全缓存失败：' + error.message});
    } finally { busy = null; }
  });

  const timer = setInterval(() => {
    if (Date.now() - cachedAt > refreshIntervalMs) refreshStats().catch(() => {});
  }, Math.min(refreshIntervalMs, 30000));
  timer.unref();

  return {
    stats,
    refreshStats,
    close() { clearInterval(timer); },
  };
}
