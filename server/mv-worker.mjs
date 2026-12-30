import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {Store} from './store.mjs';
import {cleanupMovies,initMovies,nextMovie,processMovie} from './mv-jobs.mjs';
import {StorageGuard} from './storage-guard.mjs';

const data=process.env.DATA_DIR||'/var/lib/han-sing';
const store=new Store(data);
initMovies(store);
function roomBusy(){
  try{const live=JSON.parse(fs.readFileSync(path.join(data,'room-load.json'),'utf8'));return (!!live.active || live.deferUntil>Date.now()) && Date.now()-live.at<15000;}catch{return false;}
}
try{
  if(process.argv.includes('--once')){
    // The launcher holds the shared OS lock during orphan recovery and processing.
    store.run(`UPDATE recording_movies SET status=CASE WHEN attempts<3 THEN 'queued' ELSE 'failed' END,
      error='服务器渲染中断，请重试',run=NULL WHERE status='rendering'`);
    store.run(`UPDATE recording_movies SET status='failed',error='服务器准备素材中断，请重试',run=NULL,
      lease=NULL,owner=NULL,expires=NULL WHERE status='local-preparing' AND attempts>=3`);
    cleanupMovies(store,data);
    const job=nextMovie(store,Date.now(),roomBusy()||process.argv.includes('--local-only'));
    if(job)await processMovie(store,data,job);
  }else{
    const entry=fileURLToPath(import.meta.url);
    const guard=new StorageGuard(data);
    while(true){
      cleanupMovies(store,data);
      const busy=roomBusy();
      const low=guard.low();
      const candidate=nextMovie(store,Date.now(),busy||low);
      const orphan=!busy&&!low&&store.get("SELECT 1 FROM recording_movies WHERE status='rendering'");
      const available=Number(fs.readFileSync('/proc/meminfo','utf8').match(/^MemAvailable:\s+(\d+)/m)?.[1]||0);
      const pressure=Number(fs.readFileSync('/proc/pressure/memory','utf8').match(/^full avg10=(\d+(?:\.\d+)?)/m)?.[1]||0);
      if((candidate||orphan)&&!low&&available>=700*1024&&pressure<0.5){
        const processJob=spawnSync('flock',['-n',path.join(data,'.offline-media.lock'),process.execPath,entry,'--once',...(busy?['--local-only']:[])],{stdio:'inherit'});
        if(processJob.error)console.warn('MV worker:',processJob.error.message);
      }
      await delay(4000);
    }
    guard.close();
  }
}finally{store.close();}
