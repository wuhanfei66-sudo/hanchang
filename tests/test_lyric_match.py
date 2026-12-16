import importlib.util,unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('lyrics',Path(__file__).resolve().parents[1]/'server/align_lyrics.py');module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
class Matching(unittest.TestCase):
    def test_repeated_chorus_stays_monotonic(self):
        words=[{'word':c,'start':t,'end':t+.5} for c,t in zip('你好世界你好',[1,2,5,6,10,11])]
        rows=module.align({'lyrics':'你好\n世界\n你好','words':words,'duration':20})
        self.assertEqual([r['time'] for r in rows],[1,5,10]);self.assertEqual(rows[2]['segments'][1]['end'],11.5)
    def test_missing_line_is_preserved_without_invented_times(self):
        rows=module.align({'lyrics':'你好\n完全没识别\n世界','words':[{'word':'你好','start':1,'end':2},{'word':'世界','start':5,'end':6}],'duration':10})
        self.assertEqual(rows[1]['text'],'完全没识别');self.assertIsNone(rows[1]['time']);self.assertEqual(rows[1]['segments'],[]);self.assertTrue(rows[0]['segments'][0]['estimated'])
    def test_char_timestamps_keep_real_gaps_and_supplied_punctuation(self):
        row=module.align({'lyrics':'你，好！','words':[{'word':'你','start':1,'end':1.4},{'word':'好','start':2,'end':3}],'duration':10,'offset':.2})[0]
        self.assertEqual(''.join(s['text'] for s in row['segments']),'你，好！');self.assertAlmostEqual(row['segments'][2]['start'],2.2);self.assertFalse(row['segments'][0]['estimated']);self.assertIsNone(row['segments'][1]['start'])
    def test_partial_evidence_is_retained_for_recovery_but_not_given_a_fake_line_time(self):
        row=module.align({'lyrics':'完全没有识别到的句子','words':[{'word':'句子','start':8,'end':9}],'duration':10})[0]
        self.assertIsNone(row['time']);self.assertTrue(row['segments']);self.assertEqual(row['segments'][-1]['end'],9)
    def test_impossible_line_span_and_invalid_word_times_are_not_accepted(self):
        row=module.align({'lyrics':'你好','words':[{'word':'你','start':1,'end':2},{'word':'好','start':90,'end':91},{'word':'好','start':float('nan'),'end':3}],'duration':100})[0]
        self.assertIsNone(row['time']);self.assertTrue(row['review'])
    def test_repeated_line_does_not_swallow_a_partially_recognised_verse(self):
        words=[{'word':c,'start':i+1,'end':i+1.5} for i,c in enumerate('中间旋律今晚一起唱')]
        rows=module.align({'lyrics':'今晚一起唱\n中间的旋律\n今晚一起唱','words':words,'duration':20})
        self.assertIsNone(rows[0]['time']);self.assertEqual(rows[1]['time'],1);self.assertEqual(rows[2]['time'],5)
        pairs=list(module.linear_matches(list('今晚一起唱中间的旋律今晚一起唱'),list('中间旋律今晚一起唱')))
        self.assertEqual(''.join('今晚一起唱中间的旋律今晚一起唱'[i] for i,j in pairs),'中间旋律今晚一起唱')
    def test_local_homophone_uses_actual_asr_time_and_stays_flagged_for_review(self):
        words=[{'word':c,'start':i+1,'end':i+1.5} for i,c in enumerate('伤口难遇时光如水')]
        rows=module.align({'lyrics':'伤口难愈\n时光如水','words':words,'duration':20})
        self.assertEqual(rows[0]['segments'][3]['start'],4);self.assertTrue(rows[0]['segments'][3]['phonetic']);self.assertTrue(rows[0]['review']);self.assertEqual(rows[0]['text'],'伤口难愈')
        tail=module.align({'lyrics':'伤口难愈','words':words[:4],'duration':20})[0];self.assertEqual(tail['segments'][3]['start'],4)
        self.assertFalse(module.same_sound('吕','鲁'))
if __name__=='__main__':unittest.main(verbosity=2)
