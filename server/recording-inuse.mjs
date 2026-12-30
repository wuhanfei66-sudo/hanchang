import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';

// Temporary in-use marker for an active download / preview stream. The
// retention worker checks these markers and skips the recording while present.
export function markRecordingAccess(folder, res) {
  const token = '.active-' + process.pid + '-' + randomBytes(6).toString('hex');
  const file = path.join(folder, token);
  try {
    fs.writeFileSync(file, JSON.stringify({pid:process.pid, at:Date.now()}), {mode:0o600, flag:'wx'});
  } catch { return () => {}; }
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    try { fs.unlinkSync(file); } catch {}
  };
  res.once('close', cleanup);
  res.once('finish', cleanup);
  return cleanup;
}
