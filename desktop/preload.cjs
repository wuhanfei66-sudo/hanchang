const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('hanDesktop',{
 saveFile:(filename,buffer)=>ipcRenderer.invoke('save-file',{filename,buffer}),
 downloadRecording:input=>ipcRenderer.invoke('download-recording',input),
 getUpdateInfo:()=>ipcRenderer.invoke('update-info'),
 installUpdate:()=>ipcRenderer.invoke('install-han-sing-update'),
 runSeparation:input=>ipcRenderer.invoke('compute-separate',input),
 stopSeparation:()=>ipcRenderer.invoke('compute-stop'),
 onComputeStatus:callback=>{
  const listener=(_event,message)=>callback(message);
  ipcRenderer.on('compute-status',listener);
  return ()=>ipcRenderer.removeListener('compute-status',listener);
 },
});
