"""Functional conversion checks using the real local/system FFmpeg."""
import hashlib
import json
import math
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
import wave

CONVERTER = Path(__file__).parents[1] / 'convert.py'


class ConversionModes(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.folder = Path(self.temporary.name)
        self.source = self.folder / 'song.wav'
        self.env = {**os.environ, 'PYTHONIOENCODING': 'utf-8', 'PYTHONUTF8': '1'}
        ffmpeg = os.environ.get('FFMPEG_EXE')
        if ffmpeg:
            self.env['PATH'] = str(Path(ffmpeg).parent) + os.pathsep + self.env.get('PATH', '')
        with wave.open(str(self.source), 'wb') as audio:
            audio.setnchannels(2)
            audio.setsampwidth(2)
            audio.setframerate(48000)
            frames = b''.join(struct.pack('<hh', round(8000 * math.sin(n * 440 * math.tau / 48000)), round(7000 * math.sin(n * 660 * math.tau / 48000))) for n in range(12000))
            audio.writeframes(frames)

    def convert(self, *flags, source=None):
        destination = self.folder / ('out-' + str(len(list(self.folder.iterdir()))))
        result = subprocess.run([sys.executable, str(CONVERTER), str(source or self.source), str(destination), *flags], env=self.env, capture_output=True, text=True, encoding='utf-8', timeout=30)
        try:
            body = json.loads(result.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError) as exc:
            raise AssertionError(result.stderr) from exc
        return destination, result, body

    def test_prepare_original_does_not_publish_original_as_backing(self):
        folder, process, body = self.convert('--prepare-original')
        self.assertEqual(process.returncode, 0, body)
        self.assertEqual(set(p.name for p in folder.iterdir()), {'separation-source.wav'})
        with wave.open(str(folder/'separation-source.wav'), 'rb') as audio:
            self.assertEqual((audio.getframerate(), audio.getnchannels(), audio.getsampwidth()), (44100, 2, 2))
            self.assertEqual(audio.getnframes(), 11025)
        self.assertAlmostEqual(body['duration'], .25)
        self.assertEqual(body['sha256'], hashlib.sha256(self.source.read_bytes()).hexdigest())

    def test_guide_outputs_are_separate_from_backing(self):
        folder, process, body = self.convert('--guide')
        self.assertEqual(process.returncode, 0, body)
        self.assertEqual(set(p.name for p in folder.iterdir()), {'guide.s16', 'guide.m4a', 'guide.flac'})
        self.assertEqual((folder/'guide.s16').stat().st_size, 12000 * 4)
        self.assertEqual(body['track'], 'guide')

    def test_encrypted_original_prepares_same_audio_without_modifying_upload(self):
        base=CONVERTER.parents[1]
        sys.path.insert(0,str(base/'server/audioshift'))
        sys.path.insert(0,str(base/'tests/fixtures'))
        from builders import build_ncm
        encrypted=self.folder/'original.ncm'
        encrypted.write_bytes(build_ncm(self.source.read_bytes(),b'Only-synthetic-test-key',{'format':'wav','musicName':'Synthetic original'}))
        before=hashlib.sha256(encrypted.read_bytes()).hexdigest()
        plain,p1,b1=self.convert('--prepare-original')
        decoded,p2,b2=self.convert('--prepare-original',source=encrypted)
        self.assertEqual(p1.returncode,0,b1);self.assertEqual(p2.returncode,0,b2)
        with wave.open(str(plain/'separation-source.wav'),'rb') as a,wave.open(str(decoded/'separation-source.wav'),'rb') as b:
            self.assertEqual(a.getparams(),b.getparams())
            self.assertEqual(a.readframes(a.getnframes()),b.readframes(b.getnframes()))
        self.assertEqual(b2['sha256'],before)
        self.assertEqual(hashlib.sha256(encrypted.read_bytes()).hexdigest(),before)
        self.assertFalse(any(decoded.glob('backing.*')))

    def test_default_backing_contract_remains(self):
        folder, process, body = self.convert()
        self.assertEqual(process.returncode, 0, body)
        self.assertEqual(set(p.name for p in folder.iterdir()), {'backing.s16', 'backing.m4a', 'backing.flac'})
        self.assertEqual((folder/'backing.s16').stat().st_size, 12000 * 4)
        self.assertAlmostEqual(body['duration'], .25)

    def test_missing_encryption_key_still_has_distinct_error(self):
        encrypted = self.folder/'key-required.kgg'
        head = bytearray(256)
        head[:16] = bytes.fromhex('7cd532eb86027f4ba8afa68e0fff9914')
        struct.pack_into('<III', head, 16, 128, 5, 1)
        identifier = b'unit-test-song'
        struct.pack_into('<I', head, 68, len(identifier))
        head[72:72+len(identifier)] = identifier
        encrypted.write_bytes(head + bytes(256))
        folder, process, body = self.convert('--prepare-original', source=encrypted)
        self.assertEqual(process.returncode, 2, body)
        self.assertTrue(body['missingKey'])
        self.assertFalse(any(folder.glob('backing.*')))


if __name__ == '__main__':
    unittest.main(verbosity=2)
