"""Independent numerical checks for the streaming DSP, with no model inference."""
import importlib.util
import json
from pathlib import Path
import tempfile
import numpy as np
from scipy import signal, fft
import soundfile as sf

spec = importlib.util.spec_from_file_location('separate_uvr', Path(__file__).parents[1] / 'separate_uvr.py')
uvr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(uvr)


def verify():
    rng = np.random.default_rng(44)
    transform = uvr.MdxTransform(dim_f=3841)
    samples = (rng.standard_normal((2, transform.chunk)) * 0.02).astype(np.float32)
    packed = transform.stft(samples)
    restored = transform.istft(packed)
    reconstruction_error = float(np.max(np.abs(samples - restored)))
    assert reconstruction_error < 5e-7
    # scipy.signal is an independent STFT implementation with spectrum scaling.
    padded = np.pad(samples, ((0, 0), (transform.trim, transform.trim)), mode='reflect')
    _, _, reference = signal.stft(padded, fs=1, window=transform.window, nperseg=transform.n_fft, noverlap=transform.n_fft-transform.hop, nfft=transform.n_fft, boundary=None, padded=False, axis=-1)
    reference *= transform.window.sum()
    unpacked = packed.reshape(2, 2, 3841, 256)
    complex_spectrum = unpacked[:, 0] + 1j * unpacked[:, 1]
    spectrum_error = float(np.max(np.abs(reference - complex_spectrum)))
    assert spectrum_error < 1e-5
    frames = 44100 * 8 + 137
    timeline = np.arange(frames) / 44100
    mixture = np.stack((.23*np.sin(timeline*440*2*np.pi)+.12*np.sin(timeline*1337*2*np.pi), .21*np.sin(timeline*880*2*np.pi))).astype(np.float32)
    guide = np.stack((.12*np.sin(timeline*1337*2*np.pi), .02*np.sin(timeline*880*2*np.pi))).astype(np.float32)
    with tempfile.TemporaryDirectory() as folder:
        p = Path(folder)
        sf.write(p/'original.wav', mixture.T, 44100, subtype='FLOAT')
        sf.write(p/'guide.wav', guide.T, 44100, subtype='FLOAT')
        uvr.make_backing(p/'original.wav', p/'guide.wav', p/'backing.wav', frames)
        streamed, rate = sf.read(p/'backing.wav', dtype='float32', always_2d=True)
        window = uvr.hann(2048, True)
        specs=[]
        for wave in (mixture, guide):
            padded = np.pad(wave, ((0, 0), (1024, 1024)))
            values = np.lib.stride_tricks.sliding_window_view(padded, 2048, axis=-1)[:, ::512]
            spectrum = fft.rfft(values*window, axis=-1)
            spectrum[:, :, 1023:] = 0
            specs.append(spectrum)
        x, y = specs
        inversion = np.maximum(np.abs(x), np.abs(y))*np.exp(1j*np.angle(x))-y
        # scipy independent overlap-add, boundary=False after explicit centering.
        _, full = signal.istft(inversion.transpose(0, 2, 1) / window.sum(), fs=1, window=window, nperseg=2048, noverlap=1536, nfft=2048, input_onesided=True, boundary=False, time_axis=-1, freq_axis=-2)
        full = full[:,1024:1024+frames].T
        error = float(np.max(np.abs(full - streamed)))
        assert streamed.shape == (frames, 2) and rate == 44100
        assert error < 1 / 32768 + 5e-7
    return {'ok':True,'modelTransformMaxAbsError':reconstruction_error,'scipyStftMaxAbsError':spectrum_error,'streamingBackingVsFullIstftMaxAbsError':error,'frames':frames}


if __name__ == '__main__':
    print(json.dumps(verify()))
