export const MAX_AUTO_RECOVERIES=2;
export const recoveryDelay=attempt=>[30000,120000][Math.max(0,Math.min(1,attempt-1))];
export const temporarySeparationError=message=>Object.assign(new Error(message),{retryableSeparation:true});
export function recoveryPlan(song,error,now=Date.now()){
 const used=Number(song.processing_retries)||0;
 if(!error.retryableSeparation)return null;
 if(used>=MAX_AUTO_RECOVERIES)return {status:'failed',detail:'自动恢复已尝试2次，请点击“恢复处理”；仍失败时联系管理员检查服务或存储',retryAt:0,retries:used};
 const retries=used+1,delay=recoveryDelay(retries);
 return {status:'queued',detail:`分离中断，${delay/1000}秒后自动恢复（${retries}/${MAX_AUTO_RECOVERIES}）`,retryAt:now+delay,retries};
}
