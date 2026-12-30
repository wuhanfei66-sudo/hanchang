import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

// Hard safety reserve kept for the operating system and live karaoke/recording.
export const MIN_FREE = 3 * 1024 ** 3;
// Enter low-space protection a little above the hard reserve, and only leave it
// after a clear recovery margin so background tasks cannot flap near the edge.
export const LOW_WATERMARK = Math.round(3.5 * 1024 ** 3);
export const RESUME_WATERMARK = Math.round(4.5 * 1024 ** 3);
export const RESERVATION_TTL = 10 * 60 * 1000;

const TABLE = `CREATE TABLE IF NOT EXISTS disk_reservations (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  ref TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS disk_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`;

export class StorageGuard {
  constructor(dataDir, {lockFile = null, now = () => Date.now()} = {}) {
    this.dataDir = path.resolve(dataDir);
    this.storageDir = path.join(this.dataDir, 'storage');
    this.stateFile = path.join(this.storageDir, 'disk-state.json');
    this.now = now;
    this.lastSnapshot = 0;
    const spool = path.join(this.dataDir, 'uvr-jobs');
    fs.mkdirSync(spool, {recursive:true, mode:0o700});
    fs.mkdirSync(this.storageDir, {recursive:true, mode:0o700});
    this.db = new DatabaseSync(path.join(spool, 'coordination.sqlite'));
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;' + TABLE);
    this.lastFreed = 0;
  }

  close() { try { this.db.close(); } catch {} }

  stat() {
    const s = fs.statfsSync(this.dataDir);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return {total, free, used: Math.max(0, total - free), percent: total ? Math.round((total - free) / total * 1000) / 10 : 0};
  }

  prune(now = this.now()) {
    this.db.prepare('DELETE FROM disk_reservations WHERE expires<=?').run(now);
  }

  reserved(now = this.now()) {
    this.prune(now);
    return this.db.prepare('SELECT COALESCE(SUM(bytes),0) bytes FROM disk_reservations WHERE expires>?').get(now).bytes;
  }

  reservations(now = this.now()) {
    this.prune(now);
    return this.db.prepare('SELECT id,owner,ref,bytes,created,expires,note FROM disk_reservations WHERE expires>? ORDER BY created').all(now);
  }

  _stateRow(key, fallback) {
    const row = this.db.prepare('SELECT value FROM disk_state WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }

  _setState(key, value) {
    this.db.prepare('INSERT INTO disk_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
  }

  // Hysteresis-aware effective free space. Never trusts a single low reading to
  // bounce jobs on and off.
  state({save = true} = {}) {
    const now = this.now();
    const disk = this.stat();
    this.prune(now);
    const reserved = this.db.prepare('SELECT COALESCE(SUM(bytes),0) bytes FROM disk_reservations WHERE expires>?').get(now).bytes;
    const effective = disk.free - reserved;
    let mode = this._stateRow('mode', 'normal');
    let lowSince = this._stateRow('lowSince', 0);
    if (effective < LOW_WATERMARK) {
      if (mode !== 'low') lowSince = now;
      mode = 'low';
    } else if (mode === 'low' && effective >= RESUME_WATERMARK) {
      mode = 'normal';
      lowSince = 0;
    }
    if (save) {
      this._setState('mode', mode);
      this._setState('lowSince', lowSince);
      this._snapshot({at: now, disk, reserved, effective, mode, lowSince, cleaningUntil: this._stateRow('cleaningUntil', 0)});
    }
    return {at: now, disk, reserved, effective, mode, lowSince};
  }

  _snapshot(snapshot) {
    const now = this.now();
    if (now - this.lastSnapshot < 1000 && fs.existsSync(this.stateFile)) return;
    this.lastSnapshot = now;
    try {
      const temp = this.stateFile + '.next-' + process.pid;
      fs.writeFileSync(temp, JSON.stringify(snapshot), {mode:0o600});
      fs.renameSync(temp, this.stateFile);
    } catch {}
  }

  snapshot() {
    const state = this.state();
    return {
      at: state.at,
      disk: state.disk,
      reserved: state.reserved,
      effective: state.effective,
      mode: state.mode,
      lowSince: state.lowSince,
      cleaningUntil: this._stateRow('cleaningUntil', 0),
      minFree: MIN_FREE,
      lowWatermark: LOW_WATERMARK,
      resumeWatermark: RESUME_WATERMARK,
    };
  }

  setCleaning(until = this.now() + 60000) {
    this._setState('cleaningUntil', until);
  }

  low() {
    return this.state({save:false}).mode === 'low';
  }

  // Shared by the main service, UVR supervisor and helper leases. Caller may
  // pass an existing connection to keep the check and insert in one transaction.
  reserveWith(db, owner, bytes, {ttl = RESERVATION_TTL, note = '', emergency = false, now = this.now()} = {}) {
    if (!Number.isFinite(bytes) || bytes < 0) return null;
    db.prepare('DELETE FROM disk_reservations WHERE expires<=?').run(now);
    const disk = this.stat();
    const reserved = db.prepare('SELECT COALESCE(SUM(bytes),0) bytes FROM disk_reservations WHERE expires>?').get(now).bytes;
    const effective = disk.free - reserved;
    let mode = this._stateRow('mode', 'normal');
    if (effective < LOW_WATERMARK) mode = 'low';
    else if (mode === 'low' && effective >= RESUME_WATERMARK) mode = 'normal';
    const threshold = emergency ? MIN_FREE : mode === 'low' ? RESUME_WATERMARK : LOW_WATERMARK;
    if (effective - bytes < threshold) return null;
    const id = randomUUID();
    db.prepare('INSERT INTO disk_reservations(id,owner,ref,bytes,created,expires,note) VALUES(?,?,?,?,?,?,?)')
      .run(id, owner, '', Math.ceil(bytes), now, now + ttl, String(note).slice(0, 200));
    return {id, owner, bytes: Math.ceil(bytes), expires: now + ttl};
  }

  reserve(owner, bytes, options = {}) {
    try {
      this.db.exec('BEGIN IMMEDIATE');
      let lease;
      try {
        lease = this.reserveWith(this.db, owner, bytes, options);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      try { this.state(); } catch {}
      return lease;
    } catch (error) {
      if (String(error.code || '').includes('SQLITE_BUSY')) return null;
      throw error;
    }
  }

  // Compatibility helper for caller-owned transactions.
  reserveIn(db, owner, bytes, options = {}) {
    const lease = this.reserveWith(db, owner, bytes, options);
    return lease;
  }

  renew(id, ttl = RESERVATION_TTL) {
    const now = this.now();
    this.db.prepare('UPDATE disk_reservations SET expires=? WHERE id=?').run(now + ttl, id);
  }

  release(id) {
    if (!id) return;
    try {
      this.db.prepare('DELETE FROM disk_reservations WHERE id=?').run(id);
      this.state();
    } catch {}
  }

  releaseRef(ref) {
    try {
      this.db.prepare('DELETE FROM disk_reservations WHERE ref=?').run(ref);
      this.state();
    } catch {}
  }

  // Non-mutating admission check for helper polling and uploads.
  canReserve(bytes = 0, {emergency = false} = {}) {
    const state = this.state({save:false});
    const threshold = emergency ? MIN_FREE : state.mode === 'low' ? RESUME_WATERMARK : LOW_WATERMARK;
    return state.effective - bytes >= threshold;
  }

  reserveEmergency(owner, bytes, options = {}) {
    return this.reserve(owner, bytes, {...options, emergency:true});
  }

  async withReservation(owner, bytes, work, options = {}) {
    const lease = this.reserve(owner, bytes, options);
    if (!lease) {
      const error = new Error('服务器正在整理空间，等待自动继续');
      error.code = 'LOW_DISK';
      error.status = 507;
      throw error;
    }
    try {
      return await work(lease);
    } finally {
      this.release(lease.id);
    }
  }

  notice() {
    return this.low() ? '服务器正在整理空间，歌曲已加入等待队列，恢复后将自动继续' : null;
  }
}

export function lowDiskError(message = '服务器正在整理空间，等待自动继续') {
  return Object.assign(new Error(message), {code:'LOW_DISK', status:507});
}
