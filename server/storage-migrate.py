"""Lossless storage migration and rollback for Han Sing.

1. verify S16 PCM tracks are byte-for-byte identical to decoding their FLAC.
2. optionally delete verified S16 files; the app rebuilds them on demand as a
   bounded playback cache.
3. convert separation-source.wav references to lossless separation-source.flac
   and update songs.reference. The app decodes a temporary WAV only when a
   song actually needs re-separation.
4. --rollback restores legacy WAV references and S16 files for the previous
   release, so switching /opt/han-sing/current back is safe.
"""
import argparse
import collections
import fcntl
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

DEFAULT_DATA = '/var/lib/han-sing'
HOME = Path('/opt/han-sing')


def _atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name('.' + path.name + '.tmp')
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=1))
    temp.replace(path)


def _flac(path):
    try:
        with Path(path).open('rb') as f:
            head = f.read(42)
        if len(head) < 42 or head[:4] != b'fLaC' or (head[4] & 0x7f) != 0:
            return None
        raw = int.from_bytes(head[18:26], 'big')
        info = {'rate': raw >> 44, 'channels': ((raw >> 41) & 7) + 1, 'bits': ((raw >> 36) & 31) + 1,
                'frames': raw & ((1 << 36) - 1), 'size': Path(path).stat().st_size}
        if not (0 < info['frames'] <= 48000 * 1800):
            return None
        return info
    except OSError:
        return None


def _m4a(path):
    try:
        if Path(path).stat().st_size <= 4096:
            return False
        with Path(path).open('rb') as f:
            head = f.read(4096)
        return len(head) >= 8 and head[4:8] == b'ftyp' and b'moov' in head[8:]
    except OSError:
        return False


def _file_hash(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def _pcm_hash_flac(flac):
    proc = subprocess.Popen(['ffmpeg', '-nostdin', '-v', 'error', '-threads', '1', '-i', str(flac),
                             '-map', '0:a:0', '-f', 's16le', '-c:a', 'pcm_s16le', '-'], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    h = hashlib.sha256()
    size = 0
    while True:
        block = proc.stdout.read(1024 * 1024)
        if not block:
            break
        h.update(block)
        size += len(block)
    err = proc.stderr.read().decode(errors='replace')
    if proc.wait() != 0:
        raise RuntimeError(err[:200] or 'ffmpeg failed')
    return h.hexdigest(), size


def _decode_flac_to(flac, target, codec):
    cmd = ['ffmpeg', '-nostdin', '-v', 'error', '-y', '-threads', '1', '-i', str(flac), '-map', '0:a:0']
    if codec == 's16le':
        cmd += ['-f', 's16le', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', str(target)]
    else:
        cmd += ['-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2', '-f', 'wav', str(target)]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=300)


def _wave_hash(path):
    import wave
    h = hashlib.sha256()
    frames = 0
    with wave.open(str(path), 'rb') as w:
        if w.getframerate() != 44100 or w.getnchannels() != 2 or w.getsampwidth() != 2:
            raise ValueError('参考音频需为44.1kHz双声道PCM16')
        frames = w.getnframes()
        while True:
            block = w.readframes(44100)
            if not block:
                break
            h.update(block)
    return h.hexdigest(), frames


def _idle(root, db):
    try:
        report = json.loads((root / 'room-load.json').read_text())
        now = int(time.time() * 1000)
        if abs(now - report.get('at', 0)) < 15000 and (report.get('active') or report.get('deferUntil', 0) > now):
            return False, 'room-active'
    except (OSError, ValueError, KeyError, TypeError):
        pass
    if db.execute("SELECT 1 FROM performances WHERE status IN ('singing','preparing','paused') LIMIT 1").fetchone():
        return False, 'live-performance'
    return True, ''


class Locks:
    def __init__(self, root, home=HOME):
        self.paths = [Path(home) / '.hanchang-publish.lock', Path(home) / '.deploy.lock',
                      Path(home) / '.web-assets.lock', root / '.storage-cleanup.lock']
        self.files = []

    def __enter__(self):
        for path in self.paths:
            try:
                f = path.open('a+b')
                os.chmod(path, 0o600)
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.files.append(f)
            except (BlockingIOError, OSError):
                self.__exit__(None, None, None)
                return False
        return True

    def __exit__(self, *args):
        for f in self.files:
            try:
                fcntl.flock(f, fcntl.LOCK_UN)
                f.close()
            except OSError:
                pass
        self.files = []


def _songs(root):
    db = sqlite3.connect('file:' + str(root / 'han-sing.sqlite') + '?mode=ro', uri=True, timeout=15)
    db.row_factory = sqlite3.Row
    rows = db.execute("SELECT * FROM songs WHERE deleted_at IS NULL AND status IN ('ready','aligning') ORDER BY id").fetchall()
    db.close()
    return rows


def verify_cache(root, rows):
    report = {'ok': True, 'checked': 0, 'eligible': 0, 'mismatch': [], 'missing': [], 'verified': []}
    for row in rows:
        sid = row['id']
        folder = root / 'songs' / sid
        tracks = ['backing', 'guide'] if row['guide_ready'] else ['backing']
        for track in tracks:
            s16 = folder / (track + '.s16')
            flac = folder / (track + '.flac')
            if not s16.exists():
                continue
            report['checked'] += 1
            info = _flac(flac)
            ok_source = bool(info and info['rate'] == 48000 and info['channels'] == 2 and info['bits'] == 16
                             and _m4a(folder / (track + '.m4a'))
                             and abs(info['frames'] / 48000 - (row['duration'] or 0)) <= 0.05)
            st = s16.stat()
            if not ok_source or st.st_size != info['frames'] * 4:
                report['missing'].append({'song': sid, 'track': track, 'reason': 'source-or-size'})
                continue
            s16_hash = _file_hash(s16)
            decoded_hash, decoded_size = _pcm_hash_flac(flac)
            if decoded_hash != s16_hash or decoded_size != st.st_size:
                report['mismatch'].append({'song': sid, 'track': track})
                report['ok'] = False
                continue
            report['eligible'] += 1
            report['verified'].append({'song': sid, 'track': track, 'sha256': s16_hash, 'bytes': st.st_size})
    return report


def apply_cache(root, rows, verified, apply=False, log=None):
    allowed = {(v['song'], v['track']) for v in verified}
    report = {'applied': apply, 'removed': 0, 'bytes': 0, 'songs': []}
    for row in rows:
        sid = row['id']
        folder = root / 'songs' / sid
        if folder.is_symlink() or folder.resolve() != folder:
            continue
        for track in (['backing', 'guide'] if row['guide_ready'] else ['backing']):
            if (sid, track) not in allowed:
                continue
            s16 = folder / (track + '.s16')
            if not s16.exists() or s16.is_symlink():
                continue
            size = s16.stat().st_size
            if apply:
                s16.unlink()
                report['removed'] += 1
                report['bytes'] += size
                report['songs'].append({'song': sid, 'track': track, 'bytes': size})
    if apply and log is not None:
        log({'action': 'migrate-s16-to-cache', 'removed': report['removed'], 'bytes': report['bytes']})
    return report


def migrate_reference(root, rows, apply=False, log=None):
    report = {'applied': apply, 'migrated': 0, 'bytesBefore': 0, 'bytesAfter': 0, 'failed': [], 'songs': []}
    for row in rows:
        sid = row['id']
        folder = root / 'songs' / sid
        wav = folder / 'separation-source.wav'
        flac = folder / 'separation-source.flac'
        ref = row['reference'] or ''
        if not wav.exists() or (ref and Path(ref).name != 'separation-source.wav'):
            continue
        try:
            wav_hash, wav_frames = _wave_hash(wav)
            temp = folder / '.separation-source.flac.tmp'
            if not flac.exists() or not _flac(flac):
                if apply:
                    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-threads', '1', '-i', str(wav),
                                    '-map', '0:a:0', '-c:a', 'flac', '-sample_fmt', 's16', '-compression_level', '5',
                                    '-ar', '44100', '-ac', '2', '-f', 'flac', str(temp)], check=True, timeout=300)
                    info = _flac(temp)
                    if not info or info['rate'] != 44100 or info['channels'] != 2 or info['bits'] != 16 or info['frames'] != wav_frames:
                        temp.unlink(missing_ok=True)
                        raise ValueError('flac header mismatch')
                    decoded_hash, decoded_size = _pcm_hash_flac(temp)
                    if decoded_hash != wav_hash:
                        temp.unlink(missing_ok=True)
                        raise ValueError('pcm mismatch')
                    temp.replace(flac)
                else:
                    # Dry-run: still verify encoding output in a temporary path.
                    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-threads', '1', '-i', str(wav),
                                    '-map', '0:a:0', '-c:a', 'flac', '-sample_fmt', 's16', '-compression_level', '5',
                                    '-ar', '44100', '-ac', '2', '-f', 'flac', str(temp)], check=True, timeout=300)
                    info = _flac(temp)
                    decoded_hash, _ = _pcm_hash_flac(temp)
                    temp.unlink(missing_ok=True)
                    if not info or info['frames'] != wav_frames or decoded_hash != wav_hash:
                        raise ValueError('verification failed')
            else:
                info = _flac(flac)
                decoded_hash, _ = _pcm_hash_flac(flac)
                if not info or info['frames'] != wav_frames or decoded_hash != wav_hash:
                    raise ValueError('existing flac mismatch')
            before = wav.stat().st_size
            after = flac.stat().st_size if apply or flac.exists() else temp.stat().st_size if temp.exists() else 0
            if apply:
                db = sqlite3.connect(str(root / 'han-sing.sqlite'), timeout=15)
                try:
                    with db:
                        if ref and Path(ref).name == 'separation-source.wav':
                            db.execute('UPDATE songs SET reference=? WHERE id=?', (str(flac), sid))
                    if flac.exists() and flac.stat().st_size > 0:
                        wav.unlink()
                finally:
                    db.close()
            report['migrated'] += 1
            report['bytesBefore'] += before
            report['bytesAfter'] += flac.stat().st_size if flac.exists() else 0
            report['songs'].append({'song': sid, 'frames': wav_frames, 'before': before})
        except Exception as error:
            report['failed'].append({'song': sid, 'error': str(error)[:160]})
    if apply and log is not None:
        log({'action': 'migrate-reference-to-flac', 'migrated': report['migrated'],
             'bytesBefore': report['bytesBefore'], 'bytesAfter': report['bytesAfter'], 'failed': len(report['failed'])})
    return report


def rollback(root, apply=False, log=None):
    report = {'applied': apply, 's16': 0, 'wav': 0, 'errors': []}
    rows = _songs(root)
    db = sqlite3.connect(str(root / 'han-sing.sqlite'), timeout=15)
    db.row_factory = sqlite3.Row
    try:
        for row in rows:
            sid = row['id']
            folder = root / 'songs' / sid
            for track in (['backing', 'guide'] if row['guide_ready'] else ['backing']):
                flac = folder / (track + '.flac')
                s16 = folder / (track + '.s16')
                info = _flac(flac)
                expected = info['frames'] * 4 if info and info['rate'] == 48000 and info['channels'] == 2 and info['bits'] == 16 else None
                if expected and s16.exists() and s16.stat().st_size == expected:
                    continue
                if not expected or not apply:
                    continue
                temp = folder / ('.' + track + '.s16.rollback.tmp')
                try:
                    _decode_flac_to(flac, temp, 's16le')
                    if temp.stat().st_size != expected:
                        raise ValueError('s16 size mismatch')
                    temp.replace(s16)
                    report['s16'] += 1
                except Exception as error:
                    temp.unlink(missing_ok=True)
                    report['errors'].append(sid + ':' + track + ':' + str(error)[:80])
            flac_ref = folder / 'separation-source.flac'
            wav = folder / 'separation-source.wav'
            ref = row['reference'] or ''
            if flac_ref.exists() and (ref == str(flac_ref) or not wav.exists() and ref.endswith('.flac')):
                info = _flac(flac_ref)
                if info and info['rate'] == 44100 and info['channels'] == 2 and info['bits'] == 16:
                    need = not wav.exists() or wav.stat().st_size < 44
                    if apply and need:
                        temp = folder / '.separation-source.wav.rollback.tmp'
                        try:
                            _decode_flac_to(flac_ref, temp, 'wav')
                            temp.replace(wav)
                            report['wav'] += 1
                        except Exception as error:
                            temp.unlink(missing_ok=True)
                            report['errors'].append(sid + ':wav:' + str(error)[:80])
                    if apply and wav.exists():
                        with db:
                            if ref == str(flac_ref):
                                db.execute('UPDATE songs SET reference=? WHERE id=?', (str(wav), sid))
    finally:
        db.close()
    if apply and log is not None:
        log({'action': 'rollback-legacy-files', 's16': report['s16'], 'wav': report['wav'], 'errors': len(report['errors'])})
    return report


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', default=os.environ.get('DATA_DIR', DEFAULT_DATA))
    ap.add_argument('--verify-cache', action='store_true')
    ap.add_argument('--apply-cache', action='store_true')
    ap.add_argument('--migrate-reference', action='store_true')
    ap.add_argument('--apply-reference', action='store_true')
    ap.add_argument('--rollback', action='store_true')
    ap.add_argument('--apply', action='store_true')
    args = ap.parse_args()
    root = Path(args.data).resolve(strict=True)
    logfile = root / 'storage' / 'events.jsonl'

    def log(event):
        logfile.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with logfile.open('a', encoding='utf-8') as out:
            out.write(json.dumps({'at': int(time.time() * 1000), **event}, ensure_ascii=False) + '\n')

    rows = _songs(root)
    if args.rollback:
        if args.apply:
            with Locks(root) as ok:
                if not ok:
                    raise SystemExit('busy')
                db = sqlite3.connect('file:' + str(root / 'han-sing.sqlite') + '?mode=ro', uri=True)
                idle, why = _idle(root, db); db.close()
                if not idle:
                    raise SystemExit('room busy: ' + why)
                print(json.dumps(rollback(root, apply=True, log=log), ensure_ascii=False))
        else:
            print(json.dumps(rollback(root, apply=False), ensure_ascii=False))
        return
    report = {}
    if args.verify_cache or args.apply_cache:
        verification = verify_cache(root, rows)
        report['verify'] = {k: v for k, v in verification.items() if k != 'verified'}
        report['verifiedCount'] = len(verification['verified'])
        if args.apply_cache:
            if not verification['ok']:
                raise SystemExit('S16 verification failed; refusing to remove any legacy track')
            if args.apply:
                with Locks(root) as ok:
                    if not ok:
                        raise SystemExit('busy')
                    db = sqlite3.connect('file:' + str(root / 'han-sing.sqlite') + '?mode=ro', uri=True)
                    idle, why = _idle(root, db); db.close()
                    if not idle:
                        raise SystemExit('room busy: ' + why)
                    report['applyCache'] = apply_cache(root, rows, verification['verified'], apply=True, log=log)
            else:
                report['applyCache'] = apply_cache(root, rows, verification['verified'], apply=False)
    if args.migrate_reference or args.apply_reference:
        do_apply = bool(args.apply_reference and args.apply)
        if do_apply:
            with Locks(root) as ok:
                if not ok:
                    raise SystemExit('busy')
                db = sqlite3.connect('file:' + str(root / 'han-sing.sqlite') + '?mode=ro', uri=True)
                idle, why = _idle(root, db); db.close()
                if not idle:
                    raise SystemExit('room busy: ' + why)
                report['reference'] = migrate_reference(root, rows, apply=True, log=log)
        else:
            report['reference'] = migrate_reference(root, rows, apply=False)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == '__main__':
    main()
