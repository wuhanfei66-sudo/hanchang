'use strict';
// A sine-window STFT with 50% overlap. Suppress coherent centre bins,
// retain low bass and decorrelated side content. Envelope is sampled at 20 Hz.
const N=2048,H=N/2;
const sin=Float64Array.from({length:N},(_,i)=>Math.sin(2*Math.PI*i/N));
const win=Float32Array.from({length:N},(_,i)=>Math.sin(Math.PI*(i+.5)/N));
function fft(re,im,inverse=false){
 for(let i=1,j=0;i<N;i++){
  let bit=N>>1;while(j&bit){j^=bit;bit>>=1;}j^=bit;
  if(i<j){let x=re[i];re[i]=re[j];re[j]=x;x=im[i];im[i]=im[j];im[j]=x;}
 }
 for(let step=2;step<=N;step*=2){
  const half=step/2;
  for(let a=0;a<N;a+=step)for(let j=0;j<half;j++){
   const k=j*N/step,c=sin[k+N/4],s=inverse?sin[k]:-sin[k],i=j+a,b=i+half;
   const r=c*re[b]-s*im[b],m=c*im[b]+s*re[b];
   re[b]=re[i]-r;im[b]=im[i]-m;re[i]+=r;im[i]+=m;
  }
 }
}
self.onmessage=({data:{left,right,rate,keep}})=>{
 const count=left.length,env=new Float32Array(Math.ceil(count/rate*20)+1);
 const mid=new Float32Array(N),im=new Float32Array(N),side=new Float32Array(N),si=new Float32Array(N);
 const previous=new Float32Array(H);
 let space=0,all=0;
 for(let i=0;i<count;i+=8){space+=(left[i]-right[i])**2;all+=left[i]**2+right[i]**2;}
 const mono=space<all*.001;
 for(let pos=-H;pos<count;pos+=H){
  for(let i=0;i<N;i++){
   const a=left[pos+i]||0,b=right[pos+i]||0;
   mid[i]=.5*(a+b)*win[i];side[i]=.5*(a-b)*win[i];im[i]=si[i]=0;
  }
  fft(mid,im);fft(side,si);
  let energy=0;
  for(let i=0;i<=H;i++){
   const hz=i*rate/N,m=mid[i]**2+im[i]**2,s=side[i]**2+si[i]**2;
   const centre=Math.max(0,(m-1.25*s)/(m+s+1e-9));
   const band=Math.min(1,Math.max(0,(hz-90)/100),Math.max(0,(12000-hz)/5000));
   const gain=keep?1:1-(mono?.45:.95)*band*centre;
   if(hz>130&&hz<4800)energy+=m*centre*centre;
   mid[i]*=gain;im[i]*=gain;
   if(i>0&&i<H){mid[N-i]=mid[i];im[N-i]=-im[i];}
  }
  const bin=Math.floor((pos+H)*20/rate);env[bin]+=Math.sqrt(energy);
  fft(mid,im,true);
  for(let i=0;i<H;i++){
   const j=pos+i;
   if(j>=0&&j<count&&!keep){
    const m=previous[i]+mid[i]*win[i]/N,s=(left[j]-right[j])*.5;
    left[j]=m+s;right[j]=m-s;
   }
   previous[i]=mid[H+i]*win[H+i]/N;
  }
  if(!(pos%(H*256)))self.postMessage({progress:Math.round(100*pos/count)});
 }
 self.postMessage({left,right,env,mono},[left.buffer,right.buffer,env.buffer]);
};
