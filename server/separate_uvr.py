"""Bounded-memory CPU port of the installed UVR 5.4 MDX-Net workflow.

UVR algorithm attribution and the exact resolved desktop settings are in uvr/.
No Torch, GUI, network access, model download, or shell command interpolation.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

# Prevent numerical libraries from taking every CPU before importing them.
for _name in ('OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS'):
    os.environ.setdefault(_name, '1')

import numpy as np
from scipy import fft
import soundfile as sf
import onnxruntime as ort

RATE = 44100
EXPECTED_MODEL_SHA256 = '8289784cda38543ff431add4070662813311a8cccfc0112ca82f76d9dba2b4ca'


def digest(file):
    result = hashlib.sha256()
    with Path(file).open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def hann(size, periodic):
    return np.hanning(size + 1 if periodic else size)[:size].astype(np.float32)


class MdxTransform:
    """Match models.py Conv_TDF_net_trim's symmetric Hann, Torch centering."""
    def __init__(self, n_fft=7680, dim_f=3072, dim_t=256, hop=1024):
        self.n_fft, self.dim_f, self.dim_t, self.hop = n_fft, dim_f, dim_t, hop
        self.chunk = hop * (dim_t - 1)
        self.trim = n_fft // 2
        self.generated = self.chunk - n_fft
        self.window = hann(n_fft, periodic=False)
        self.envelope = np.zeros((dim_t - 1) * hop + n_fft, dtype=np.float32)
        for frame in range(dim_t):
            start = frame * hop
            self.envelope[start:start + n_fft] += self.window ** 2

    def stft(self, wave):
        assert wave.shape == (2, self.chunk)
        padded = np.pad(wave, ((0, 0), (self.trim, self.trim)), mode='reflect')
        frames = np.lib.stride_tricks.sliding_window_view(padded, self.n_fft, axis=-1)[:, ::self.hop, :]
        spectrum = fft.rfft(frames * self.window, axis=-1, workers=1).transpose(0, 2, 1)
        spectrum = spectrum[:, :self.dim_f, :]
        packed = np.stack((spectrum.real, spectrum.imag), axis=1).reshape(1, 4, self.dim_f, self.dim_t)
        return np.ascontiguousarray(packed, dtype=np.float32)

    def istft(self, packed):
        values = packed.reshape(2, 2, self.dim_f, self.dim_t)
        spectrum = np.zeros((2, self.n_fft // 2 + 1, self.dim_t), dtype=np.complex64)
        spectrum[:, :self.dim_f] = values[:, 0] + 1j * values[:, 1]
        frames = fft.irfft(spectrum, n=self.n_fft, axis=1, workers=1).transpose(0, 2, 1)
        output = np.zeros((2, self.envelope.size), dtype=np.float32)
        for frame in range(self.dim_t):
            start = frame * self.hop
            output[:, start:start + self.n_fft] += frames[:, frame] * self.window
        output = output[:, self.trim:-self.trim]
        output /= self.envelope[self.trim:-self.trim]
        return output


def infer_segment(wave, model, transform, cache=None, advance=None):
    """UVR demix_base: zero padding, trimmed prediction, one model batch at a time."""
    length = wave.shape[1]
    padding = transform.generated - length % transform.generated
    padded = np.pad(wave, ((0, 0), (transform.trim, padding + transform.trim)))
    output = np.empty((2, length), dtype=np.float32)
    for start in range(0, length + padding, transform.generated):
        window = padded[:, start:start + transform.chunk]
        def predict():
            spectrum = transform.stft(window)
            prediction = model.run(None, {'input': spectrum})[0]
            return transform.istft(prediction)[:, transform.trim:-transform.trim]
        signal = cache.evaluate(window, transform.generated, predict) if cache else predict()
        count = min(transform.generated, length - start)
        if count > 0:
            output[:, start:start + count] = signal[:, :count]
        if advance:
            advance(min(start + transform.generated, length))
        del signal
    return output


def read_zero_padded(source, start, count):
    """Read global coordinates; librosa 0.9.1 in the installed app pads with zero."""
    output = np.zeros((2, count), dtype=np.float32)
    begin, end = max(0, start), min(source.frames, start + count)
    if end > begin:
        source.seek(begin)
        block = source.read(end - begin, dtype='float32', always_2d=True).T
        output[:, begin - start:end - start] = block
    return output


def make_backing(original_path, guide_path, target, frames):
    """Stream UVR invert_p, FFT 2048/hop 512; no whole-song spectrogram.

    Matches spec_utils 1band_sr44100_hl512, including bin 1023 low-pass.
    Source phase gets max(source magnitude, guide magnitude), then guide is
    subtracted. The undefined original Nyquist allocation is made zero.
    """
    size, hop, batch = 2048, 512, 128
    window = hann(size, periodic=True)
    frame_count = frames // hop + 1
    tail, tail_envelope = None, None
    written = 0
    peak = 0.0
    with sf.SoundFile(original_path) as original, sf.SoundFile(guide_path) as guide, sf.SoundFile(target, mode='w', samplerate=RATE, channels=2, subtype='PCM_16') as output:
        for first in range(0, frame_count, batch):
            count = min(batch, frame_count - first)
            global_start = first * hop - size // 2
            read_count = (count - 1) * hop + size
            specs = []
            for source in (original, guide):
                wave = read_zero_padded(source, global_start, read_count)
                windows = np.lib.stride_tricks.sliding_window_view(wave, size, axis=-1)[:, ::hop]
                spectrum = fft.rfft(windows * window, axis=-1, workers=1)
                spectrum[:, :, 1023:] = 0
                specs.append(spectrum)
            mix, vocals = specs
            spectrum = np.maximum(np.abs(mix), np.abs(vocals)) * np.exp(1j * np.angle(mix)) - vocals
            windows = fft.irfft(spectrum, n=size, axis=-1, workers=1)
            length = count * hop + size - hop
            wave = np.zeros((2, length), dtype=np.float32)
            envelope = np.zeros(length, dtype=np.float32)
            if tail is not None:
                wave[:, :tail.shape[1]] += tail
                envelope[:tail_envelope.size] += tail_envelope
            for frame in range(count):
                begin = frame * hop
                wave[:, begin:begin + size] += windows[:, frame] * window
                envelope[begin:begin + size] += window ** 2
            final = first + count == frame_count
            emit = length if final else count * hop
            # Global overlap-add coordinate 0 corresponds to source sample -1024.
            begin = max(0, size // 2 - first * hop)
            end = min(emit, frames + size // 2 - first * hop)
            if end > begin:
                block = wave[:, begin:end] / np.maximum(envelope[begin:end], np.finfo(np.float32).tiny)
                if not np.isfinite(block).all():
                    raise ValueError('伴奏合成出现无效样本')
                peak = max(peak, float(np.max(np.abs(block))))
                output.write(block.T)
                written += block.shape[1]
            tail = wave[:, emit:].copy()
            tail_envelope = envelope[emit:].copy()
    if written != frames:
        raise ValueError('伴奏长度校验失败')
    return peak


def auto_cpu_chunks():
    # The legacy GUI batches every window in a chunk. This backend serializes
    # fixed batch-1 windows, so waveform storage is bounded to about 22 seconds
    # while avoiding one padded neural inference for every single second.
    # This preserves the Auto preset's intent, not its old 1-second boundaries.
    return 20


def load_model(args):
    model_path = Path(args.model).resolve(strict=True)
    config_path = Path(args.config).resolve(strict=True)
    config = json.loads(config_path.read_text(encoding='utf-8'))
    effective = config['effective']
    model_hash = digest(model_path)
    if model_hash != config['model_sha256'] or model_hash != EXPECTED_MODEL_SHA256:
        raise ValueError('UVR模型与当前设置不匹配')
    use_gpu = args.backend == 'directml'
    provider = 'DmlExecutionProvider' if use_gpu else 'CPUExecutionProvider'
    if provider not in ort.get_available_providers():
        raise ValueError('本机分离运行环境缺少 ' + provider)
    options = ort.SessionOptions()
    options.intra_op_num_threads = args.threads
    options.inter_op_num_threads = 1
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.enable_mem_pattern = not use_gpu
    options.enable_mem_reuse = True
    options.enable_cpu_mem_arena = False
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_EXTENDED
    options.add_free_dimension_override_by_name('batch_size', 1)
    providers = [(provider, {'device_id': str(args.device)}), 'CPUExecutionProvider'] if use_gpu else [provider]
    if not use_gpu and os.environ.get('HAN_UVR_LOW_MEMORY') == '1':
        from uvr_tiles import Bounded, partitions
        options.enable_mem_pattern = False
        # Sessions own their weights. Release shape-construction buffers
        # before opening audio. No input recording is stored by this helper.
        chain = [ort.InferenceSession(raw, sess_options=options, providers=providers)
                 for raw in partitions(model_path)]
        return config, model_hash, config_path, Bounded(chain), provider
    model = ort.InferenceSession(str(model_path), sess_options=options, providers=providers)
    if model.get_providers()[0] != provider:
        raise ValueError('无法启动所选显卡')
    input_shape = model.get_inputs()[0].shape
    expected = [4, effective['dim_f'], effective['dim_t']]
    if model.get_inputs()[0].name != 'input' or input_shape[-3:] != expected:
        raise ValueError('UVR模型输入维度与预设不一致')
    return config, model_hash, config_path, model, provider


def run(args):
    started = time.monotonic()
    config, model_hash, config_path, model, provider = load_model(args)
    effective = config['effective']
    source = Path(args.input).resolve(strict=True)
    output = Path(args.output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    info = sf.info(source)
    if info.samplerate != RATE or info.channels != 2 or not 0 < info.frames <= RATE * 1800:
        raise ValueError('分离输入需为44.1kHz双声道WAV，最长30分钟')
    executable = args.sox or shutil.which('sox')
    if not executable:
        raise ValueError('分离服务缺少SoX，不能保留当前降噪设置')
    profile = (config_path.parent / effective['noise_profile']).resolve(strict=True)
    if digest(profile) != config['profile_sha256'][profile.name]:
        raise ValueError('UVR降噪配置损坏')
    transform = MdxTransform(effective['n_fft'], effective['dim_f'], effective['dim_t'], effective['hop'])
    chunk_seconds = auto_cpu_chunks() if effective['chunks'] == 'Auto' else int(effective['chunks'])
    chunk = chunk_seconds * RATE
    margin = min(int(effective['margin']), chunk)
    peak_vocal = 0.0
    inference_calls = 0
    cache = None
    if args.backend == 'cpu' and os.environ.get('HAN_UVR_LOW_MEMORY') == '1' and os.getenv('HAN_UVR_WORK_CACHE'):
        from uvr_progress import WindowCache
        cache = WindowCache(os.environ['HAN_UVR_WORK_CACHE'], digest(source), digest(config_path), model_hash)
    with tempfile.TemporaryDirectory(prefix='.uvr-', dir=output) as temporary:
        temp = Path(temporary)
        unreduced = temp / 'guide-unreduced.wav'
        reduced = temp / 'guide-reduced.wav'
        with sf.SoundFile(source) as audio, sf.SoundFile(unreduced, mode='w', samplerate=RATE, channels=2, subtype='PCM_16') as target:
            for skip in range(0, info.frames, chunk):
                start = max(0, skip - margin)
                end = min(skip + chunk + margin, info.frames)
                audio.seek(start)
                wave = audio.read(end - start, dtype='float32', always_2d=True).T
                def advance(n):
                    completed = min(start + n, skip + chunk, info.frames)
                    print(json.dumps({'stage': 'separating', 'progress': min(0.9, 0.9 * completed / info.frames)}),
                          file=sys.stderr, flush=True)
                vocals = infer_segment(wave, model, transform, cache, advance if cache else None) * np.float32(effective['compensate'])
                trim_start = 0 if skip == 0 else margin
                trim_end = vocals.shape[1] if end == info.frames else vocals.shape[1] - margin
                result = vocals[:, trim_start:trim_end]
                if not np.isfinite(result).all():
                    raise ValueError('分离模型返回无效样本')
                peak_vocal = max(peak_vocal, float(np.max(np.abs(result))))
                target.write(result.T)
                inference_calls += (wave.shape[1] // transform.generated + 1)
                if skip % (RATE * 10) == 0:
                    print(json.dumps({'stage': 'separating', 'progress': min(0.9, 0.9 * min(skip + chunk, info.frames) / info.frames)}), file=sys.stderr, flush=True)
                if end == info.frames:
                    break
        del model
        subprocess.run([str(executable), str(unreduced), str(reduced), 'noisered', str(profile), str(effective['noise_reduction'])], check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=300)
        reduced_info = sf.info(reduced)
        # SoX preserves the timeline origin. Pad/crop only its trailing endpoint,
        # so all derived files share the uploaded track's duration.
        with sf.SoundFile(reduced) as src, sf.SoundFile(output / 'guide.wav', mode='w', samplerate=RATE, channels=2, subtype='PCM_16') as dst:
            remaining = info.frames
            while remaining:
                count = min(RATE * 5, remaining)
                block = src.read(count, dtype='float32', always_2d=True)
                if block.shape[0] < count:
                    block = np.pad(block, ((0, count - block.shape[0]), (0, 0)))
                dst.write(block)
                remaining -= count
        print(json.dumps({'stage': 'backing', 'progress': 0.95}), file=sys.stderr, flush=True)
        peak_backing = make_backing(source, output / 'guide.wav', output / 'backing.wav', info.frames)
    report = {'engine': 'UVR-5.4-MDX-Net', 'model_sha256': model_hash, 'profile_sha256': digest(profile), 'source_sha256': digest(source), 'effective': effective, 'runtime': {'provider': provider, 'chunk_seconds': chunk_seconds, 'legacy_low_memory_auto_chunk_seconds': 1, 'streaming_auto_adaptation': effective['chunks']=='Auto', 'margin_samples': margin, 'threads': args.threads, 'inference_calls': inference_calls, 'graph_optimization':'extended', 'memory_pattern':args.backend=='cpu' and os.environ.get('HAN_UVR_LOW_MEMORY')!='1', 'bounded_cpu':args.backend=='cpu' and os.environ.get('HAN_UVR_LOW_MEMORY')=='1', 'cpu_arena':False, 'batch':1}, 'sample_rate': RATE, 'channels': 2, 'frames': info.frames, 'duration': info.duration, 'sox_frames': reduced_info.frames, 'vocal_peak_before_pcm_clip': peak_vocal, 'backing_peak_before_pcm_clip': peak_backing, 'elapsed_seconds': round(time.monotonic() - started, 3), 'numeric_note': 'Same weights, FFT, compensation, margin and SoX settings; Auto uses 20-second streaming chunks. Lossless PCM16 stems.'}
    (output / 'separation.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    if cache:
        cache.clean()
    return report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('input', nargs='?')
    parser.add_argument('output', nargs='?')
    parser.add_argument('--model', required=True)
    parser.add_argument('--config', default=str(Path(__file__).parent / 'uvr' / 'settings.json'))
    parser.add_argument('--sox')
    parser.add_argument('--threads', type=int, choices=(1, 2), default=1)
    parser.add_argument('--backend', choices=('cpu', 'directml'), default='cpu')
    parser.add_argument('--device', type=int, default=0)
    parser.add_argument('--probe', action='store_true')
    args = parser.parse_args()
    if args.probe:
        config, _, _, model, provider = load_model(args)
        settings = config['effective']
        data = np.zeros((1, 4, settings['dim_f'], settings['dim_t']), dtype=np.float32)
        if not np.isfinite(model.run(None, {'input': data})[0]).all():
            raise ValueError('分离模型返回无效样本')
        print(json.dumps({'provider': provider, 'device': args.device}))
        return
    if not args.input or not args.output:
        parser.error('Input and output are required')
    print(json.dumps(run(args), ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(json.dumps({'error': str(exc)[:600]}, ensure_ascii=False))
        sys.exit(1)
