const {app,BrowserWindow,ipcMain,dialog,shell,session,desktopCapturer}=require('electron');
const path=require('node:path');
const fs=require('node:fs/promises');
const APP_ORIGIN='https://47.100.163.186';
const smokeDir=process.env.HAN_SING_SMOKE_DIR?path.resolve(process.env.HAN_SING_SMOKE_DIR):null;if(smokeDir)app.setPath('userData',path.join(smokeDir,'profile'));
app.setName('憨唱');
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
app.whenReady().then(()=>{
 session.defaultSession.setPermissionCheckHandler((contents,permission,origin)=>origin===APP_ORIGIN&&['media','display-capture','clipboard-sanitized-write','fullscreen','screen-wake-lock'].includes(permission));
 session.defaultSession.setPermissionRequestHandler((contents,permission,callback)=>{let good=false;try{good=new URL(contents.getURL()).origin===APP_ORIGIN;}catch{}callback(good&&['media','display-capture','clipboard-sanitized-write','fullscreen','screen-wake-lock'].includes(permission));});
 session.defaultSession.setDisplayMediaRequestHandler(async(request,callback)=>{try{if(!request.frame?.url?.startsWith(APP_ORIGIN+'/sing/'))return callback({});const answer=await dialog.showMessageBox({type:'question',buttons:['共享系统音频','取消'],defaultId:1,cancelId:1,message:'将电脑播放的声音作为伴奏',detail:'仅传输音频；请使用耳机，其他应用的提示音也可能被录入。'});if(answer.response!==0)return callback({});const sources=await desktopCapturer.getSources({types:['screen'],thumbnailSize:{width:0,height:0}});callback({video:sources[0],audio:'loopback'});}catch{callback({});}},{useSystemPicker:true});
 const window=new BrowserWindow({show:!smokeDir,width:1160,height:850,minWidth:780,minHeight:600,backgroundColor:'#0b0d14',autoHideMenuBar:true,title:'憨唱',icon:path.join(process.resourcesPath,'han-sing.ico'),webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
 if(smokeDir){window.webContents.setAudioMuted(true);window.webContents.once('did-finish-load',async()=>{try{await fs.mkdir(smokeDir,{recursive:true});const visible=await window.webContents.executeJavaScript(`({title:document.title,hasHome:!!document.querySelector('[data-form="join"],[data-form="create"]'),native:!!window.hanDesktop,ui:document.querySelector('script[src*="app.js"]')?.getAttribute('src'),hasDownload:!!document.querySelector('[data-action="downloads"]')})`);await fs.writeFile(path.join(smokeDir,'desktop-smoke.json'),JSON.stringify({ok:!!(visible.hasHome&&visible.native&&visible.hasDownload),version:app.getVersion(),...visible},null,2));await fs.writeFile(path.join(smokeDir,'desktop-start.png'),(await window.webContents.capturePage()).toPNG());}finally{app.quit();}});}
 window.loadURL(APP_ORIGIN+'/sing/');
 window.webContents.setWindowOpenHandler(({url})=>{if(/^https:\/\//.test(url))shell.openExternal(url);return {action:'deny'};});
 window.webContents.on('will-navigate',(event,url)=>{try{if(new URL(url).origin!==APP_ORIGIN){event.preventDefault();shell.openExternal(url);}}catch{event.preventDefault();}});
 ipcMain.handle('save-file',async(event,{filename,buffer})=>{if(event.sender!==window.webContents||!event.senderFrame.url.startsWith(APP_ORIGIN+'/sing/'))throw Error('Untrusted file request');if(!(buffer instanceof ArrayBuffer)||buffer.byteLength>300*1024*1024)throw Error('File too large');const result=await dialog.showSaveDialog(window,{defaultPath:path.basename(filename)});if(result.canceled)return {canceled:true};await fs.writeFile(result.filePath,Buffer.from(buffer));return {saved:true};});
 require('./recording-download.cjs').install({ipcMain,window,dialog,session});
 require('./software-update.cjs').install({ipcMain,window,dialog,session,shell,app});
 require('./compute.cjs').install({ipcMain,window,session,app});
});
app.on('window-all-closed',()=>app.quit());
