"""Linux conversion checks. Synthetic music and public test vectors only."""
from pathlib import Path
import sys,subprocess,tempfile,hashlib,json
base=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(base/'server/audioshift'));sys.path.insert(0,str(base/'tests/fixtures'))
from builders import build_ncm
from decrypt import decrypt_file

def run(*args):return subprocess.run(args,check=True,capture_output=True)
report={'ok':False,'formats':[],'qmcVectors':[],'boundary':'Synthetic files and five independent public QMC vectors; no user music library or real client version certification.'}
with tempfile.TemporaryDirectory(prefix='han-sing-format-') as directory:
 root=Path(directory);source=root/'tone.wav'
 run('ffmpeg','-nostdin','-y','-v','error','-f','lavfi','-i','sine=frequency=440:duration=1.3:sample_rate=48000','-ac','2',str(source))
 for ext,codec in [('wav','pcm_s16le'),('mp3','libmp3lame'),('flac','flac'),('m4a','aac'),('aac','aac'),('ogg','libvorbis'),('opus','libopus'),('wma','wmav2'),('aiff','pcm_s16be')]:
  file=root/('input.'+ext);run('ffmpeg','-nostdin','-y','-v','error','-i',str(source),'-c:a',codec,str(file));before=hashlib.sha256(file.read_bytes()).hexdigest();out=root/('converted-'+ext)
  result=json.loads(run(sys.executable,str(base/'server/convert.py'),str(file),str(out)).stdout)
  assert result['duration']>1 and result['sha256']==before
  run('ffmpeg','-nostdin','-v','error','-i',str(out/'backing.m4a'),'-f','null','-')
  report['formats'].append(ext)
 flac=root/'input.flac';encrypted=root/'test.ncm';encrypted.write_bytes(build_ncm(flac.read_bytes(),b'Only-synthetic-key',{'format':'flac','musicName':'Generated test'}))
 before=hashlib.sha256(encrypted.read_bytes()).hexdigest();out=root/'ncm';run(sys.executable,str(base/'server/convert.py'),str(encrypted),str(out))
 assert hashlib.sha256(encrypted.read_bytes()).hexdigest()==before
 original=run('ffmpeg','-nostdin','-v','error','-i',str(flac),'-ar','48000','-ac','2','-f','s16le','-').stdout
 assert (out/'backing.s16').read_bytes()==original;report['formats'].append('ncm (synthetic FLAC container)')
 for name,ext in [('mflac0_rc4','.mflac0'),('mflac_rc4','.mflac'),('mflac_map','.mflac'),('mgg_map','.mgg'),('qmc0_static','.qmc0')]:
  fixture=base/'tests/fixtures';file=root/(name+ext);file.write_bytes((fixture/(name+'_raw.bin')).read_bytes()+(fixture/(name+'_suffix.bin')).read_bytes());out=root/(name+'.decoded');decrypt_file(file,out,{},lambda *x:None,lambda:None);assert out.read_bytes()==(fixture/(name+'_target.bin')).read_bytes();report['qmcVectors'].append(name)
 invalid=root/'broken.ncm';invalid.write_bytes(b'CTENFDAM'+bytes(20));result=subprocess.run([sys.executable,str(base/'server/convert.py'),str(invalid),str(root/'broken')],capture_output=True);assert result.returncode!=0
 report['corruptFileRejected']=True
 playlist=root/'playlist.m3u8';playlist.write_text('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.3,\n'+str(source)+'\n#EXT-X-ENDLIST\n')
 result=subprocess.run([sys.executable,str(base/'server/convert.py'),str(playlist),str(root/'playlist-output')],capture_output=True);assert result.returncode!=0
 report['externalFilePlaylistRejected']=True
report['ok']=True
print(json.dumps(report,ensure_ascii=False))
