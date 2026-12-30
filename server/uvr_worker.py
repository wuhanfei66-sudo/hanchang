"""Single-job UVR supervisor; model memory stays outside the live room service.

The queue accepts identifiers, never executable commands or caller supplied paths.
Only the child imports the numerical/model runtime. State and heartbeat files use
the same owner-only atomic JSON format as the room's private data.
"""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import selectors
import shutil
import signal
import subprocess
import sys
import time
import uuid
import wave
from contextlib import contextmanager
from separation_coordinator import Coordination

SONG_ID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
MODEL_SHA256 = '8289784cda38543ff431add4070662813311a8cccfc0112ca82f76d9dba2b4ca'
MAX_TIMEOUT = 7200
MAX_STALL = 600
MIN_FREE = 3 * 1024 ** 3
SPACE_ADMIN_AFTER_MS = 30 * 60 * 1000
MAIN_PRIORITY_TTL = 8.0


def cpu_timeout(source):
    """Budget up to 30x real time for long tracks. No-progress cutoff stays separate."""
    if os.name != 'posix':
        return MAX_TIMEOUT
    try:
        with wave.open(str(source), 'rb') as stream:
            duration = stream.getnframes() / stream.getframerate()
        if 0 < duration <= 1800:
            return max(MAX_TIMEOUT, int(duration * 30))
    except (wave.Error, OSError, EOFError, ZeroDivisionError):
        pass
    return MAX_TIMEOUT


def offline_slot(data):
    from media_slot import media_slot
    return media_slot(data,950)


def live_audio_busy(data):
    # Ignore a stale heartbeat after an unclean room-service shutdown.
    try:
        load = read_json(Path(data) / 'room-load.json')
        at = now()
        return -2000 <= at - load['at'] < 15000 and bool(load.get('active') or load.get('deferUntil', 0) > at)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return False


def main_priority_pending(data):
    """True while the main service has finished tracks to convert or lyrics to align."""
    try:
        return time.time() - (Path(data) / '.main-media-priority').stat().st_mtime < MAIN_PRIORITY_TTL
    except OSError:
        return False


def now():
    return int(time.time() * 1000)


def atomic_json(target, value):
    target = Path(target)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = target.with_name('.' + target.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        with temporary.open('x', encoding='utf-8') as output:
            os.chmod(temporary, 0o600)
            json.dump(value, output, ensure_ascii=False)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)


def read_json(file):
    if file.is_symlink() or file.stat().st_size > 128 * 1024:
        raise ValueError('invalid queue file')
    result = json.loads(file.read_text(encoding='utf-8'))
    if not isinstance(result, dict):
        raise ValueError('invalid queue object')
    return result


def digest(file):
    result = hashlib.sha256()
    with file.open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def paths(data, song):
    if not isinstance(song, str) or not SONG_ID.fullmatch(song):
        raise ValueError('invalid song identifier')
    songs = data / 'songs'
    folder = songs / song
    # Resolve every component below the trusted data directory before touching
    # model inputs or outputs; paths are never taken from queue JSON fields.
    for file in (songs, folder, folder / 'separation-source.wav', folder / 'separated'):
        if file.is_symlink():
            raise ValueError('symlinks are not valid song paths')
    folder.resolve().relative_to(data.resolve())
    return folder, folder / 'separation-source.wav', folder / 'separated'


def validate_outputs(output, source_hash, config_hash):
    report_file = output / 'separation.json'
    files = [output / name for name in ('backing.wav', 'guide.wav')]
    if any(file.is_symlink() or not file.is_file() for file in files + [report_file]):
        raise ValueError('missing separation outputs')
    report = read_json(report_file)
    if report.get('model_sha256') != MODEL_SHA256 or report.get('source_sha256') != source_hash:
        raise ValueError('separation provenance mismatch')
    lengths = []
    for file in files:
        with wave.open(str(file), 'rb') as audio:
            if audio.getframerate() != 44100 or audio.getnchannels() != 2 or audio.getsampwidth() != 2:
                raise ValueError('invalid stem audio format')
            lengths.append(audio.getnframes())
    if lengths[0] != lengths[1] or lengths[0] != report.get('frames') or not 0 < lengths[0] <= 44100 * 1800:
        raise ValueError('stem duration mismatch')
    # The sidecar is written by this supervisor, after validation, and guards
    # reuse when a future release changes DSP settings but keeps model weights.
    marker = output / 'worker-cache.json'
    if marker.exists():
        cache = read_json(marker)
        if cache.get('configSha256') != config_hash or cache.get('sourceSha256') != source_hash:
            raise ValueError('configuration cache mismatch')
    return report


class Worker:
    def __init__(self, data=None, python=None, model=None, script=None, config=None):
        self.data = Path(data or os.environ.get('DATA_DIR', '/var/lib/han-sing')).resolve()
        self.queue = self.data / 'uvr-jobs'
        if self.queue.is_symlink():
            raise ValueError('symlinks are not valid queue paths')
        self.queue.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.python = str(python or os.environ.get('UVR_PYTHON', '/opt/han-sing/uvr-venv/bin/python'))
        self.model = Path(model or os.environ.get('UVR_MODEL', '/opt/han-sing/uvr/models/UVR_MDXNET_Main.onnx'))
        self.script = Path(script or Path(__file__).parent / 'separate_uvr.py')
        self.config = Path(config or Path(__file__).parent / 'uvr' / 'settings.json')
        self.stopping = False
        self.child = None
        self.current = None
        self.last_heartbeat = 0
        self.coordination = Coordination(self.queue, self.data / 'han-sing.sqlite')

    def heartbeat(self, force=False):
        if not force and time.monotonic() - self.last_heartbeat < 4:
            return
        state = 'stopping' if self.stopping else 'running' if self.current else 'idle'
        value = {'version': 1, 'state': state, 'updated': now(), 'pid': os.getpid()}
        if self.current:
            value.update({key: self.current[key] for key in ('song', 'progress', 'stage') if key in self.current})
        atomic_json(self.queue / 'worker.json', value)
        self.last_heartbeat = time.monotonic()

    def save(self, job_file, job):
        job['updated'] = now()
        atomic_json(job_file, job)

    def stop(self, *_):
        self.stopping = True
        self.terminate_child()

    def terminate_child(self):
        child = self.child
        if child is None or child.poll() is not None:
            return
        try:
            if os.name == 'posix':
                os.killpg(child.pid, signal.SIGTERM)
            else:
                child.terminate()
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            if os.name == 'posix':
                os.killpg(child.pid, signal.SIGKILL)
            else:
                child.kill()
            child.wait(timeout=3)
        except ProcessLookupError:
            pass

    def queue_files(self):
        result = []
        for file in self.queue.glob('*.json'):
            if SONG_ID.fullmatch(file.stem) and not file.is_symlink():
                try:
                    job = read_json(file)
                    if job.get('version') == 1 and job.get('song') == file.stem:
                        result.append((file, job))
                except (OSError, ValueError):
                    continue
        return sorted(result, key=lambda item: item[1].get('created', 0) if isinstance(item[1].get('created', 0), (int, float)) else 0)

    def space_label(self, job):
        now_ms = now()
        cleaning = False
        try:
            import json as _json
            guard = _json.loads((self.data / 'storage' / 'disk-state.json').read_text(encoding='utf-8'))
            cleaning = int(guard.get('cleaningUntil') or 0) > now_ms
        except (OSError, ValueError, AttributeError):
            pass
        if cleaning:
            return 'cleaning'
        if now_ms - int(job.get('waitingSince') or now_ms) > SPACE_ADMIN_AFTER_MS:
            return 'admin'
        return 'waiting'

    def wait_for_space(self, job):
        """Pause without failing or spending a retry; resume after hysteresis."""
        now_ms = now()
        job.update(state='waiting_space', stage='waiting_space', progress=0,
                   spaceStage='waiting', waitingSince=job.get('waitingSince') or now_ms,
                   errorCode='low_disk', retryable=True)
        job.pop('error', None)
        job['spaceStage'] = self.space_label(job)

    def retry_waiting_space(self, file, job):
        source = self.data / 'songs' / job.get('song', '') / 'separation-source.wav'
        try:
            size = source.stat().st_size
        except OSError:
            size = 64 * 1024 ** 2
        need = max(256 * 1024 ** 2, size * 4)
        if self.coordination.disk_admits(self.data, need):
            job.update(state='queued', spaceStage='resuming', stage='resuming', progress=0)
            job.pop('errorCode', None)
            job.pop('error', None)
            self.save(file, job)
            return True
        label = self.space_label(job)
        if job.get('spaceStage') != label:
            job['spaceStage'] = label
            self.save(file, job)
        return False

    def recover(self):
        for file, job in self.queue_files():
            if job.get('state') == 'running':
                if self.coordination.handing_off(job['song']):
                    job.update(state='queued', progress=0, stage='handoff')
                else:
                    job.update(state='failed', error='分离进程中断，等待自动恢复', errorCode='interrupted', retryable=True, finished=now())
                self.save(file, job)
            elif job.get('state') == 'failed' and job.get('errorCode') == 'invalid_input' and '空间不足' in str(job.get('error', '')):
                # Legacy low-disk failures were wrongly permanent; make them wait again.
                job.update(state='waiting_space', stage='waiting_space', progress=0, spaceStage='waiting',
                           waitingSince=now(), errorCode='low_disk', retryable=True)
                job.pop('error', None); job.pop('finished', None)
                self.save(file, job)
        self.coordination.recover()

    def run_job(self, file, job):
        if main_priority_pending(self.data) or live_audio_busy(self.data):
            return False
        if self.coordination.external_helper_available(job['song']):
            return False
        with offline_slot(self.data) as available:
            if not available:
                return False
            claimed = self.coordination.claim(job['song'], lambda: read_json(file))
            if claimed is None:
                return False
            current, run = claimed
            try:
                self.process_job(file, current, run)
            finally:
                self.coordination.release(current['song'], run)
            return True

    def job_superseded(self, file, job):
        # A reset removes the job file; a new attempt writes its own identity.
        try:
            current = read_json(Path(file))
        except (OSError, ValueError):
            return True
        return current.get('song') != job.get('song') or current.get('created') != job.get('created')

    def attempt_superseded(self, file, job, run):
        if run is not None and not self.coordination.still_owned(job.get('song'), run):
            return True
        return self.job_superseded(file, job)

    def process_job(self, file, job, run=None):
        self.current = job
        job.update(state='running', started=now(), stage='preparing', progress=0)
        job.pop('error', None)
        job.pop('cached', None)
        job.pop('report', None)
        job.pop('spaceStage', None)
        job.pop('waitingSince', None)
        job.pop('errorCode', None)
        self.save(file, job)
        self.heartbeat(force=True)
        disk_lease = None
        superseded = False
        try:
            folder, source, output = paths(self.data, job['song'])
            if (folder / '.deleted').exists():
                job['cancelled'] = True
                raise ValueError('song deleted')
            if not source.is_file():
                raise ValueError('missing prepared source')
            source_hash = digest(source)
            if job.get('inputSha256') and job['inputSha256'] != source_hash:
                raise ValueError('prepared source changed')
            config_hash = digest(self.config)
            output.mkdir(mode=0o700, exist_ok=True)
            if any((output / name).is_symlink() for name in ('backing.wav', 'guide.wav', 'separation.json', 'worker-cache.json')):
                raise ValueError('invalid stem output path')
            # Only a completed matching marker permits reuse, never stray WAVs
            # left behind by an interrupted subprocess.
            if (output / 'worker-cache.json').is_file():
                try:
                    report = validate_outputs(output, source_hash, config_hash)
                    job.update(state='ready', progress=1, stage='ready', finished=now(), cached=True, report=report)
                    self.save(file, job)
                    return
                except (OSError, ValueError, wave.Error):
                    pass
            # Disk pressure pauses the job without failing it or spending retries.
            need = max(256 * 1024 ** 2, source.stat().st_size * 4)
            disk_lease = self.coordination.reserve_disk(self.data, 'uvr', need, MAX_TIMEOUT * 1000 + 10 * 60 * 1000)
            if disk_lease is None:
                self.wait_for_space(job)
                return
            (output / 'worker-cache.json').unlink(missing_ok=True)
            # Only engine-owned abandoned temporary directories are disposable.
            # Uploaded sources, stems, recordings and all other files survive.
            for abandoned in output.glob('.uvr-*'):
                if abandoned.is_dir() and not abandoned.is_symlink():
                    abandoned.resolve().relative_to(output.resolve())
                    shutil.rmtree(abandoned)
            args = [self.python, str(self.script), str(source), str(output), '--model', str(self.model), '--config', str(self.config), '--threads', '1']
            log_file = folder / 'separation.log'
            if log_file.is_symlink():
                raise ValueError('invalid log file')
            if self.stopping:
                raise ValueError('worker stopping')
            time_limit = cpu_timeout(source)
            started = time.monotonic()
            last_progress = started
            highest_progress = -1
            with log_file.open('w', encoding='utf-8') as log:
                os.chmod(log_file, 0o600)
                env = os.environ.copy()
                if os.name == 'posix':
                    env['HAN_UVR_LOW_MEMORY'] = '1'
                    env['HAN_UVR_WORK_CACHE'] = str(self.queue / '.cpu-windows')
                self.child = subprocess.Popen(args, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.PIPE, start_new_session=(os.name == 'posix'))
                # The Linux server uses selector-safe nonblocking pipes. Reading
                # bounded chunks also handles a child that writes no newline.
                selector = selectors.DefaultSelector()
                selector.register(self.child.stderr, selectors.EVENT_READ)
                pending = b''
                try:
                    while self.child.poll() is None:
                        if self.attempt_superseded(file, job, run):
                            superseded = True
                            self.terminate_child()
                            raise ValueError('job superseded')
                        if (folder / '.deleted').exists():
                            job['cancelled'] = True
                            self.terminate_child()
                            raise ValueError('song deleted')
                        if self.stopping:
                            self.terminate_child()
                            raise ValueError('worker stopping')
                        if self.coordination.handing_off(job['song']):
                            self.terminate_child()
                            job.update(state='queued', progress=0, stage='handoff', deferCpuUntil=0)
                            return
                        # Recheck the live room and device state after claiming.
                        # A voluntary yield never spends a song retry.
                        if (live_audio_busy(self.data) or main_priority_pending(self.data)
                                or self.coordination.external_helper_available(job['song'])):
                            self.terminate_child()
                            job.update(state='queued', progress=0, stage='handoff', deferCpuUntil=0)
                            return
                        if time.monotonic() - started > time_limit:
                            job['error'] = '分离处理超时，请稍后重试'
                            self.terminate_child()
                            raise ValueError('separation timed out')
                        if time.monotonic() - last_progress > MAX_STALL:
                            job['error'] = '分离长时间没有进度，等待自动恢复'
                            self.terminate_child()
                            raise ValueError('separation stalled')
                        for key, _ in selector.select(timeout=0.5):
                            block = os.read(key.fd, 8192)
                            if not block:
                                selector.unregister(key.fileobj)
                                continue
                            log.write(block.decode('utf-8', errors='replace'))
                            log.flush()
                            pending = (pending + block)[-65536:]
                            lines = pending.split(b'\n')
                            pending = lines.pop()
                            for line in lines:
                                try:
                                    progress = json.loads(line)
                                    value = progress.get('progress')
                                    if isinstance(value, (int, float)) and math.isfinite(value):
                                        if value > highest_progress:
                                            highest_progress = value
                                            last_progress = time.monotonic()
                                        job['progress'] = max(0, min(1, value))
                                        job['stage'] = 'backing' if progress.get('stage') == 'backing' else 'separating'
                                        self.save(file, job)
                                except (ValueError, AttributeError):
                                    pass
                        self.heartbeat()
                    # Drain trailing diagnostics after process exit; the child
                    # cannot fill its stdout because stdout is a regular file.
                    for trailing in iter(lambda: self.child.stderr.read(8192), b''):
                        log.write(trailing.decode('utf-8', errors='replace'))
                    if self.child.returncode:
                        raise ValueError('separation subprocess failed')
                finally:
                    selector.close()
                    self.child.stderr.close()
            if (folder / '.deleted').exists():
                job['cancelled'] = True
                raise ValueError('song deleted')
            if self.attempt_superseded(file, job, run):
                superseded = True
                raise ValueError('job superseded')
            report = validate_outputs(output, source_hash, config_hash)
            if self.attempt_superseded(file, job, run):
                superseded = True
                raise ValueError('job superseded')
            atomic_json(output / 'worker-cache.json', {'version': 1, 'configSha256': config_hash, 'sourceSha256': source_hash, 'modelSha256': MODEL_SHA256})
            job.update(state='ready', progress=1, stage='ready', finished=now(), report=report)
        except Exception as error:
            self.terminate_child()
            if not superseded:
                permanent = isinstance(error, (FileNotFoundError, PermissionError)) or str(error) in ('prepared source changed', 'missing prepared source', 'invalid stem output path')
                job.update(state='cancelled' if job.get('cancelled') else 'failed', finished=now(), retryable=not permanent and not job.get('cancelled'), errorCode='cancelled' if job.get('cancelled') else 'interrupted' if self.stopping else 'invalid_input' if permanent else 'separation_failed', error=job.get('error') or ('歌曲已删除' if job.get('cancelled') else '分离进程中断，等待自动恢复' if self.stopping else '原唱分离失败，可点击恢复处理；仍失败时联系管理员检查文件或服务'))
        finally:
            self.child = None
            if disk_lease:
                self.coordination.release_disk(disk_lease)
            if not superseded:
                self.save(file, job)
            self.current = None
            self.heartbeat(force=True)

    def run(self):
        self.recover()
        self.heartbeat(force=True)
        while not self.stopping:
            worked = False
            for file, job in self.queue_files():
                if job.get('state') == 'waiting_space':
                    self.retry_waiting_space(file, job)
                elif job.get('state') == 'queued' and self.run_job(file, job):
                    worked = True
                    break
            self.heartbeat()
            # Give the MV worker one polling interval to claim the shared slot.
            time.sleep(5 if worked else 0.5)
        self.heartbeat(force=True)


def main():
    os.umask(0o077)
    worker = Worker()
    signal.signal(signal.SIGTERM, worker.stop)
    signal.signal(signal.SIGINT, worker.stop)
    worker.run()


if __name__ == '__main__':
    main()
