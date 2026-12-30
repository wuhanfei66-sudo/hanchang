import importlib.util,json,os,pathlib,sqlite3,tempfile,unittest,uuid
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('retention',pathlib.Path(__file__).resolve().parents[1]/'server/recording_retention.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

@unittest.skipUnless(os.name=='posix','server cleanup uses POSIX file locks')
class RetentionTests(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=pathlib.Path(self.temp.name);self.now=1800000000000;self.db=sqlite3.connect(self.root/'han-sing.sqlite');self.addCleanup(self.db.close);self.db.executescript('CREATE TABLE performances(id TEXT PRIMARY KEY, ended INTEGER); CREATE TABLE gifts(performance TEXT,score INTEGER);');(self.root/'recordings').mkdir();(self.root/'songs').mkdir();(self.root/'songs/backing.flac').write_bytes(b'keep-library')
 def add(self,age=None):
  pid=str(uuid.uuid4());folder=self.root/'recordings'/pid;folder.mkdir();(folder/'vocal-original.f32').write_bytes(b'voice');(folder/'download-v2').mkdir();(folder/'download-v2/mix.flac').write_bytes(b'master');self.db.execute('INSERT INTO performances VALUES(?,?)',(pid,None if age is None else self.now-age*3600000));self.db.execute('INSERT INTO gifts VALUES(?,1)',(pid,));self.db.commit();return pid,folder
 def test_only_expired_files_deleted_statistics_and_library_retained(self):
  old,folder=self.add(73);fresh,recent=self.add(71);live,active=self.add();report=m.cleanup(self.root,self.now,dry_run=True);self.assertEqual(report['candidates'],1);self.assertTrue(folder.exists());report=m.cleanup(self.root,self.now);self.assertEqual(report['deleted'],1);self.assertFalse(folder.exists());self.assertTrue(recent.exists());self.assertTrue(active.exists());self.assertTrue((self.root/'songs/backing.flac').exists());self.assertEqual(self.db.execute('SELECT COUNT(*) FROM performances').fetchone()[0],3);self.assertEqual(self.db.execute('SELECT SUM(score) FROM gifts').fetchone()[0],3);self.assertEqual(m.cleanup(self.root,self.now)['deleted'],0)
 def test_exactly_72_hours_and_export_lock(self):
  pid,folder=self.add(72)
  with m.lock(folder/'.export.lock') as acquired:
   self.assertTrue(acquired);report=m.cleanup(self.root,self.now);self.assertEqual(report['busy'],1);self.assertTrue(folder.exists())
  self.assertEqual(m.cleanup(self.root,self.now)['deleted'],1)
 def test_symlink_never_deletes_external_target(self):
  pid=str(uuid.uuid4());outside=self.root/'outside';outside.mkdir();(outside/'keep').write_text('keep');(self.root/'recordings'/pid).symlink_to(outside,target_is_directory=True);self.db.execute('INSERT INTO performances VALUES(?,?)',(pid,self.now-73*3600000));self.db.commit();report=m.cleanup(self.root,self.now);self.assertFalse(report['ok']);self.assertTrue((outside/'keep').exists())
 def test_active_preview_and_movie_render_are_protected(self):
  pid,folder=self.add(73);marker=folder/'.active-test-token'
  marker.write_text(json.dumps({'pid':os.getpid(),'at':self.now}))
  report=m.cleanup(self.root,self.now);self.assertEqual(report['protected'],1);self.assertEqual(report['deleted'],0);self.assertTrue(folder.exists())
  marker.unlink()
  self.db.executescript('CREATE TABLE recording_movies(performance TEXT,layout TEXT,status TEXT, updated INTEGER);');self.db.execute("INSERT INTO recording_movies VALUES(?,?,?,?)",(pid,'wide','rendering',self.now));self.db.commit()
  report=m.cleanup(self.root,self.now);self.assertEqual(report['protected'],1);self.assertTrue(folder.exists())
  self.db.execute("UPDATE recording_movies SET status='ready' WHERE performance=?",(pid,));self.db.commit()
  report=m.cleanup(self.root,self.now);self.assertEqual(report['deleted'],1);self.assertFalse(folder.exists())

if __name__=='__main__':unittest.main()
