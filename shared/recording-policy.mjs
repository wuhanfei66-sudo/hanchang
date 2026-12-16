export const RECORDING_RETENTION_HOURS=72;
export const RECORDING_TTL_MS=RECORDING_RETENTION_HOURS*3600000;
export const recordingExpiry=p=>p.ended?Number(p.ended)+RECORDING_TTL_MS:null;
export const recordingExpired=(p,now=Date.now())=>!!p.recording_deleted_at||!!p.ended&&recordingExpiry(p)<=now;
