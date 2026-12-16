"""Private Windows co-worker for the Han Sing separation queue."""
import argparse
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import queue
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener
import wave
APP = Path(__file__).resolve().parent
sys.path.insert(0, str(APP))
from windows_device import adapters, safe_bytes

CONFIG = APP / 'uvr' / 'settings.json'
BASE = 'https://47.100.163.186/sing/api/separation-worker/'
CHUNK = 4 * 1024 * 1024
MODEL_NAME = 'UVR_MDXNET_Main.onnx'
GUID = re.compile(r'^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$')
NO_WINDOW = subprocess.CREATE_NO_WINDOW
PRINT_LOCK = threading.Lock()


def emit(message, **details):
    with PRINT_LOCK:
        print(json.dumps({'message':message, **details}, ensure_ascii=False), flush=True)


def digest(path):
    with path.open('rb') as source:
        return file_digest(source, 'sha256').hexdigest()


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class Server:
    def __init__(self, url):
        self.url = url
        self.token = None
        self.opener = build_opener(NoRedirect(), HTTPSHandler(context=ssl.create_default_context()))

    def request(self, endpoint, *, body=None, method=None, run=None):
        headers = {'User-Agent':'HanSing-Helper/1.0', 'Accept':'application/json'}
        if self.token:
            headers['Authorization'] = 'Bearer ' + self.token
        if run:
            headers['X-Worker-Run'] = run
        if body is not None:
            if isinstance(body, bytes):
                headers['Content-Type'] = 'application/octet-stream'
            else:
                body = json.dumps(body, ensure_ascii=False).encode('utf-8')
                headers['Content-Type'] = 'application/json'
        request = Request(self.url + endpoint, data=body, method=method, headers=headers)
        try:
            return self.opener.open(request, timeout=12)
        except HTTPError as error:
            with error:
                try:
                    reason = json.loads(error.read(4096))['error']
                except (ValueError, KeyError):
                    reason = '服务器返回 ' + str(error.code)
            raise RequestError(error.code, reason) from None
        except (URLError, TimeoutError, ConnectionError):
            raise RequestError(0, '暂时无法连接憨唱服务器') from None

    def json(self, endpoint, **kwargs):
        with self.request(endpoint, **kwargs) as response:
            return json.load(response)

    def download(self, endpoint, target, expected_hash, max_bytes, active, progress=lambda _:None, run=None):
        count = 0
        checksum = sha256()
        with self.request(endpoint, run=run) as response, target.open('wb') as output:
            total = int(response.headers.get('Content-Length', max_bytes))
            if not 0 < total <= max_bytes:
                raise ValueError('下载超过预期大小')
            while True:
                active()
                block = response.read(256 * 1024)
                if not block:
                    break
                count += len(block)
                if count > max_bytes:
                    raise ValueError('下载超过预期大小')
                checksum.update(block)
                output.write(block)
                progress(count / total)
        if checksum.hexdigest() != expected_hash:
            raise ValueError('下载校验失败，将重新领取任务')
        return count


def stop_process(process):
    if process is None or process.poll() is not None:
        return
    # Also stop SoX if the engine was in its noise reduction step.
    taskkill = Path(os.environ['SystemRoot']) / 'System32' / 'taskkill.exe'
    subprocess.run([str(taskkill), '/F', '/T', '/PID', str(process.pid)],
                   creationflags=NO_WINDOW, capture_output=True, timeout=6, check=False)
    if process.poll() is None:
        process.kill()
    process.wait(timeout=4)


class Job:
    def __init__(self, server, task, stop):
        self.server = server
        self.song, self.run = task['song'], task['run']
        if not all(GUID.fullmatch(value) for value in (self.song, self.run)):
            raise ValueError('分离编号无效')
        self.endpoint = 'jobs/' + self.song + '/'
        self.title = str(task['title'])
        self.stop = stop
        self.finished = threading.Event()
        self.lost = threading.Event()
        self.duration = task['leaseSeconds']
        self.until = time.monotonic() + self.duration - 5
        self.state = ('downloading', 0)
        self.thread = threading.Thread(target=self.renew, daemon=True)
        self.last_display = 0

    def renew(self):
        while not self.finished.wait(7):
            if self.stop.is_set():
                return
            sent = time.monotonic()
            stage, progress = self.state
            try:
                result = self.server.json(self.endpoint + 'heartbeat', body={'stage':stage,'progress':progress}, run=self.run)
                self.until = sent + result['leaseSeconds'] - 5
            except RequestError as error:
                if error.status in (401, 404, 409) or time.monotonic() >= self.until:
                    self.lost.set()
                    return

    def active(self):
        if self.stop.is_set():
            raise InterruptedError('已停止协作，歌曲将交还服务器')
        if self.lost.is_set() or time.monotonic() >= self.until:
            raise InterruptedError('领取已失效，歌曲将重新派发')

    def progress(self, stage, fraction, force=False):
        self.state = (stage, fraction)
        now = time.monotonic()
        if force or now - self.last_display > 0.4:
            label = dict(downloading='正在下载原唱', separating='正在分离伴奏和人声', uploading='正在回传音轨')[stage]
            emit(label, title=self.title, progress=round(100 * fraction), state='working')
            self.last_display = now

    def submit(self):
        self.active()
        self.server.json(self.endpoint + 'complete', body={}, run=self.run)

    def upload(self, stem, file, base):
        size = file.stat().st_size
        with file.open('rb') as source:
            offset = 0
            while offset < size:
                self.active()
                source.seek(offset)
                data = source.read(CHUNK)
                for attempt in range(3):
                    self.active()
                    try:
                        result = self.server.json(self.endpoint + 'stems/' + stem + '?offset=' + str(offset),
                                                  body=data, method='PUT', run=self.run)
                        break
                    except RequestError as error:
                        if error.status not in (0, 502, 503, 504) or attempt == 2:
                            raise
                        self.stop.wait(1 + attempt)
                received = result['received']
                if not offset < received <= size:
                    raise ValueError('服务器返回的上传位置无效')
                offset = received
                self.progress('uploading', base + 0.09 * offset / size)

    def end(self, success):
        self.finished.set()
        if not success and not self.lost.is_set():
            try:
                self.server.json(self.endpoint + 'release', body={}, run=self.run)
            except RequestError:
                pass  # The lease expires even if the network is unavailable.


def run_engine(arguments, active, progress=lambda _:None):
    command = [sys.executable, '-u', str(APP / 'separate_uvr.py'), *map(str, arguments)]
    process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                               text=True, encoding='utf-8', errors='replace',
                               creationflags=NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS,
                               env={**os.environ, 'PYTHONUTF8':'1', 'PYTHONIOENCODING':'utf-8'})
    messages = queue.Queue()

    def read():
        with process.stdout:
            for line in process.stdout:
                try:
                    messages.put(json.loads(line))
                except ValueError:
                    continue

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    result = None
    try:
        while process.poll() is None or reader.is_alive() or not messages.empty():
            active()
            try:
                item = messages.get(timeout=0.35)
            except queue.Empty:
                continue
            if isinstance(item.get('progress'), (int, float)):
                progress(item['progress'])
            else:
                result = item
        if process.returncode != 0 or not result:
            raise ValueError((result or {}).get('error', '分离引擎没有正常启动，请检查显卡驱动'))
        return result
    finally:
        stop_process(process)


def get_model(server, directory, expected_hash, active):
    installed = Path('C:/Ultimate Vocal Remover/models/MDX_Net_Models') / MODEL_NAME
    model = directory / MODEL_NAME
    for candidate in (model, installed):
        active()
        if candidate.is_file() and digest(candidate) == expected_hash:
            return candidate
    emit('首次使用，正在下载分离模型', state='starting')
    pending = model.with_suffix('.partial')
    try:
        def progress(fraction):
            emit('首次使用，正在下载分离模型', state='starting', progress=round(100 * fraction))
        # The model size is bounded even if a response advertises a longer file.
        server.download('model', pending, expected_hash, 96 * 1024 * 1024, active, progress=progress)
        pending.replace(model)
    finally:
        pending.unlink(missing_ok=True)
    return model


def stems_valid(directory, frames):
    for name in ('backing', 'guide'):
        with wave.open(str(directory / (name + '.wav')), 'rb') as file:
            if (file.getnchannels(), file.getsampwidth(), file.getframerate(), file.getnframes()) != (2, 2, 44100, frames):
                raise ValueError('分离音轨长度或音质格式不符')


def process_job(server, task, directory, options, status, stop):
    job = Job(server, task, stop)
    success = False
    job.thread.start()
    try:
        with tempfile.TemporaryDirectory(prefix='song-', dir=directory) as folder:
            folder = Path(folder)
            if shutil.disk_usage(folder).free < 400 * 1024 ** 2 + 6 * task['size']:
                raise ValueError('电脑的可用空间不足，歌曲已交还服务器')
            original = folder / 'source.wav'
            stems = folder / 'stems'
            job.progress('downloading', 0, force=True)
            size = server.download(job.endpoint + 'source', original, task['sha256'], task['size'],
                                   job.active, lambda amount:job.progress('downloading', 0.1 * amount), run=job.run)
            if size != task['size']:
                raise ValueError('原唱下载不完整')
            job.progress('separating', 0.1, force=True)
            report = run_engine([original, stems, *options], job.active,
                                lambda amount:job.progress('separating', 0.1 + 0.7 * amount))
            if report.get('runtime', {}).get('provider') != status:
                raise ValueError('分离使用了其他计算设备')
            stems_valid(stems, task['frames'])
            job.progress('uploading', 0.8, force=True)
            job.upload('backing', stems / 'backing.wav', 0.8)
            job.upload('guide', stems / 'guide.wav', 0.9)
            job.submit()
            success = True
        emit('分离完成，服务器正在生成可播放音轨', title=job.title, progress=100, state='complete',
             provider=status, seconds=report.get('elapsed_seconds'))
    finally:
        job.end(success)


def run(server, directory, initial, stop, once=False):
    directory.mkdir(parents=True, exist_ok=True)
    credentials = directory / 'pairing.dat'
    code = str(initial.get('code', '')).strip()
    config_hash = digest(CONFIG)

    def active():
        if stop.is_set():
            raise InterruptedError('已停止协作')

    if initial.get('taskToken'):
        server.token = initial['taskToken']
        info = server.json('info')
    elif code:
        info = server.json('pair', body={'code':code, 'name':initial.get('name', '')})
        server.token = info['token']
        pending = credentials.with_suffix('.next')
        pending.write_bytes(safe_bytes(server.token.encode('ascii')))
        pending.replace(credentials)
    elif credentials.exists():
        server.token = safe_bytes(credentials.read_bytes(), decrypt=True).decode('ascii')
        info = server.json('info')
    else:
        emit('请输入管理员提供的配对码', state='unpaired')
        return
    if info['protocol'] != 1 or info['configSha256'] != config_hash:
        raise ValueError('请下载与服务器设置一致的新版分离助手')

    gpu = initial.get('cpu') is not True and bool(adapters())
    devices = adapters() if gpu else [{'index':0, 'label':'本机 CPU'}]
    if not devices:
        raise ValueError('找不到可用显卡。可以选择「允许用 CPU」后重试。')
    model = get_model(server, directory, info['modelSha256'], active)
    sox = APP / 'sox' / 'sox_ng.exe'
    if not sox.is_file():
        raise ValueError('缺少音频工具。请完整解压分离助手。')
    provider = 'DmlExecutionProvider' if gpu else 'CPUExecutionProvider'
    options = None
    for device in devices:
        emit('正在检测计算设备', device=device['label'], state='starting')
        candidate = ['--model', model, '--config', CONFIG, '--sox', sox,
                     '--backend', 'directml' if gpu else 'cpu', '--device', device['index'], '--threads', '2']
        try:
            probe = run_engine(['--probe', *candidate], active)
            if probe.get('provider') == provider:
                options = candidate
                break
        except ValueError:
            continue
    if options is None:
        raise ValueError('计算设备无法启动。请更新显卡驱动，或选择「允许用 CPU」。')
    beat = {'protocol':1,'configSha256':config_hash,'gpu':gpu,'device':device['label'],'ready':True}
    emit('已连接，等待待分离的歌曲', device=device['label'], state='waiting')
    failures = 0
    try:
        while not stop.is_set():
            try:
                result = server.json('poll', body=beat)
                task = result['job']
                if task:
                    process_job(server, task, directory, options, provider, stop)
                    if once:
                        return
                    failures = 0
                    if stop.wait(2):
                        return
                    emit('已连接，等待下一首', state='waiting')
                elif failures:
                    emit('已重新连接，等待待分离的歌曲', state='waiting')
                    failures = 0
            except (RequestError, InterruptedError, OSError, ValueError, wave.Error) as error:
                if stop.is_set() or once:
                    raise
                if isinstance(error, RequestError) and error.status in (401, 426):
                    raise
                failures += 1
                emit(str(error)[:140], state='retrying')
                if stop.wait(min(30, 4 * failures)):
                    return
            stop.wait(4)
    finally:
        try:
            server.json('poll', body={**beat, 'ready':False})
        except RequestError:
            pass


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser()
    parser.add_argument('--test-url')
    parser.add_argument('--test-dir', type=Path)
    parser.add_argument('--once', action='store_true')
    parser.add_argument('--devices', action='store_true')
    args = parser.parse_args()
    if args.devices:
        print(json.dumps(adapters(), ensure_ascii=False))
        return
    if args.test_url:
        url = urlsplit(args.test_url)
        if url.scheme != 'http' or url.hostname != '127.0.0.1' or not args.test_dir:
            parser.error('Test mode requires a loopback server and isolated state folder')
    initial = json.loads(sys.stdin.readline())
    stop = threading.Event()

    def watch():
        while True:
            data = os.read(sys.stdin.fileno(), 256)
            if not data or b'stop' in data:
                break
        stop.set()

    threading.Thread(target=watch, daemon=True).start()
    directory = args.test_dir or Path(os.environ['LOCALAPPDATA']) / 'HanSingHelper'
    try:
        run(Server(args.test_url or BASE), directory, initial, stop, once=args.once)
    except InterruptedError:
        emit('已停止协作', state='stopped')
    except RequestError as error:
        if error.status == 401 and not initial.get('code') and not initial.get('taskToken'):
            (directory / 'pairing.dat').unlink(missing_ok=True)
        emit(str(error), state='error')
        sys.exit(1)
    except Exception as error:
        emit(str(error)[:240], state='error')
        sys.exit(1)


if __name__ == '__main__':
    main()
