"""Compatibility CLI for the lossless mastering engine."""
import json,pathlib,sys,os
if sys.platform.startswith('linux'):
    os.nice(10)
from record_master import export
if __name__=='__main__':
    try:print(json.dumps(export(pathlib.Path(sys.argv[1]),json.loads(sys.argv[2]))))
    except Exception as error:
        print(json.dumps({'error':str(error) if isinstance(error,AssertionError) else '录音暂未准备好，请稍后重试'}));raise SystemExit(1)
