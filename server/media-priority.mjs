import fs from 'node:fs';
import path from 'node:path';

// The marker is refreshed by the main service every two seconds.  The CPU
// separator uses its mtime as a short-lived lease so a crashed main service
// cannot block separation forever.
export const MAIN_PRIORITY_FILE='.main-media-priority';

export function needsMainMediaPriority(store,dir){
 const rows=store.all("SELECT id,status,retry_at FROM songs WHERE deleted_at IS NULL AND status IN ('aligning','separating')");
 for(const row of rows){
  // A scheduled retry has no CPU work to run yet. Never interrupt a
  // separation just because the recognizer is waiting for a later retry.
  if(row.status==='aligning'){
   if(!(row.retry_at>Date.now()))return true;
   continue;
  }
  if(row.status!=='separating')continue;
  let job;
  try{job=JSON.parse(fs.readFileSync(path.join(dir,'uvr-jobs',row.id+'.json'),'utf8'));}catch{continue;}
  if(job?.song===row.id&&job.state==='ready')return true;
 }
 return false;
}

export function syncMainMediaPriority(store,dir){
 const active=needsMainMediaPriority(store,dir);
 const file=path.join(dir,MAIN_PRIORITY_FILE);
 if(active)fs.writeFileSync(file,String(Date.now()),{mode:0o600});
 else fs.rmSync(file,{force:true});
 return active;
}
