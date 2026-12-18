"""Compatibility CLI for the lossless mastering engine."""
import json,pathlib,sys,os
if sys.platform.startswith('linux'):
    os.nice(10)
def render(base, performance):
    if os.getenv('HAN_DEFER_EXPORTS')=='1':
        from media_slot import media_slot
        with media_slot(base) as available:
            if not available:
                raise SystemExit(75)
            # Import NumPy/SciPy only once admission has succeeded.
            from record_master import export
            return export(base,performance)
    from record_master import export
    return export(base,performance)

if __name__=='__main__':
    try:print(json.dumps(render(pathlib.Path(sys.argv[1]),json.loads(sys.argv[2]))))
    except Exception as error:
        print(json.dumps({'error':str(error) if isinstance(error,AssertionError) else '录音暂未准备好，请稍后重试'}));raise SystemExit(1)
