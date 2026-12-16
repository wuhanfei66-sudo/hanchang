package cn.hanchang.studio;

import android.app.Activity;
import android.os.*;
import android.content.*;
import android.net.Uri;
import android.media.*;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.*;
import android.webkit.*;
import java.io.*;
import java.util.*;

public class Studio extends Activity {
 private WebView web;
 private ValueCallback<Uri[]> picked;
 private volatile boolean visible;
 private volatile int session;
 private static final String ORIGIN="https://studio.invalid/";
 private final Bridge phone=new Bridge();
 private void post(String js){runOnUiThread(()->{if(web!=null)web.evaluateJavascript(js,null);});}
 @Override public void onCreate(Bundle saved){
  super.onCreate(saved);
  web=new WebView(this);
  setContentView(web);
  web.setOnApplyWindowInsetsListener((v,i)->{v.setPadding(i.getSystemWindowInsetLeft(),i.getSystemWindowInsetTop(),i.getSystemWindowInsetRight(),i.getSystemWindowInsetBottom());return i;});
  WebSettings cfg=web.getSettings();
  cfg.setJavaScriptEnabled(true);
  cfg.setAllowFileAccess(false);
  cfg.setAllowContentAccess(false);
  cfg.setMediaPlaybackRequiresUserGesture(false);
  cfg.setDomStorageEnabled(true);
  web.addJavascriptInterface(phone,"StudioPhone");
  web.setWebViewClient(new WebViewClient(){
   @Override public boolean shouldOverrideUrlLoading(WebView v,WebResourceRequest req){return true;}
   @Override public WebResourceResponse shouldInterceptRequest(WebView v,WebResourceRequest req){
    String url=req.getUrl().toString();
    if(url.startsWith(ORIGIN)){
     String file=url.substring(ORIGIN.length());
     if(file.matches("index[.]html|studio[.]js|screen[.]css|dsp[.]js"))try{
      return new WebResourceResponse(file.endsWith(".js")?"text/javascript":file.endsWith(".css")?"text/css":"text/html","utf-8",getAssets().open(file));
     }catch(IOException ignored){}
    }
    return new WebResourceResponse("text/plain","utf-8",403,"Blocked",null,new ByteArrayInputStream(new byte[0]));
   }
  });
  web.setWebChromeClient(new WebChromeClient(){
   @Override public boolean onShowFileChooser(WebView v,ValueCallback<Uri[]>cb,FileChooserParams params){
    if(picked!=null)picked.onReceiveValue(null);
    picked=cb;
    Intent request=new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_LOCAL_ONLY,true);
    try{startActivityForResult(request,12);}catch(Exception e){cb.onReceiveValue(null);picked=null;}return true;
   }
  });
  web.loadUrl(ORIGIN+"index.html");
 }
 @Override protected void onActivityResult(int code,int result,Intent data){
  super.onActivityResult(code,result,data);
  if(code==12&&picked!=null){
   Uri u=result==RESULT_OK&&data!=null?data.getData():null;
   picked.onReceiveValue(u!=null&&"content".equals(u.getScheme())?new Uri[]{u}:null);picked=null;
  }
 }
 @Override protected void onResume(){super.onResume();visible=true;web.onResume();}
 @Override protected void onPause(){visible=false;phone.stop();post("window.pauseStudio?.()");web.onPause();super.onPause();}
 @Override protected void onDestroy(){phone.stop();phone.cancel();web.removeJavascriptInterface("StudioPhone");web.destroy();web=null;super.onDestroy();}
 @Override public void onRequestPermissionsResult(int id,String[] names,int[] grants){
  if(id==18)post("window.micPermission("+ (grants.length>0&&grants[0]==0)+")");
 }
 public class Bridge {
  private OutputStream out;
  private Uri pending;
  @JavascriptInterface public void awake(boolean yes){runOnUiThread(()->{if(yes)getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);});}
  @JavascriptInterface public double clock(){return System.nanoTime()/1e6;}
  @JavascriptInterface public boolean granted(){
   if(checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)==0)return true;
   runOnUiThread(()->requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO},18));return false;
  }
  @JavascriptInterface public synchronized void stop(){session++;}
  @JavascriptInterface public synchronized int start(){
   if(!visible||checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)!=0)return -1;
   final int id=++session;
   new Thread(()->record(id),"StudioCapture").start();return id;
  }
  private void record(int id){
   AudioRecord rec=null;
   try{
    AudioManager audio=(AudioManager)getSystemService(AUDIO_SERVICE);
    int src="true".equals(audio.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED))?MediaRecorder.AudioSource.UNPROCESSED:MediaRecorder.AudioSource.VOICE_RECOGNITION;
    int mono=AudioFormat.CHANNEL_IN_MONO,pcm=AudioFormat.ENCODING_PCM_16BIT;
    rec=new AudioRecord(src,48000,mono,pcm,Math.max(24576,AudioRecord.getMinBufferSize(48000,mono,pcm)*4));
    for(AudioDeviceInfo d:audio.getDevices(AudioManager.GET_DEVICES_INPUTS))if(d.getType()==AudioDeviceInfo.TYPE_BUILTIN_MIC){rec.setPreferredDevice(d);break;}
    rec.startRecording();
    byte[] data=new byte[7680];long frames=0;
    AudioTimestamp ts=new AudioTimestamp();
    while(visible&&session==id){
     int n=rec.read(data,0,data.length,AudioRecord.READ_BLOCKING);
     if(n<=0)throw new IOException();
     double origin=clock()-(frames+n/2)/48.0;
     if(rec.getTimestamp(ts,AudioTimestamp.TIMEBASE_MONOTONIC)==AudioRecord.SUCCESS)origin=ts.nanoTime/1e6-ts.framePosition/48.0;
     if(!visible||session!=id)break;
     post("window.micBlock("+id+","+frames+","+origin+",'"+Base64.encodeToString(data,0,n,Base64.NO_WRAP)+"')");
     frames+=n/2;
    }
   }catch(Exception e){if(session==id)post("window.micError("+id+")");}
   finally{if(rec!=null){try{rec.stop();}catch(Exception ignored){}rec.release();}}
  }
  @JavascriptInterface public synchronized boolean begin(String ext){
   cancel();
   if(!Arrays.asList("wav","webm","lrc").contains(ext))return false;
   try{
    ContentValues c=new ContentValues();
    c.put(MediaStore.MediaColumns.DISPLAY_NAME,"憨唱-"+System.currentTimeMillis()+"."+ext);
    c.put(MediaStore.MediaColumns.MIME_TYPE,ext.equals("wav")?"audio/wav":ext.equals("webm")?"video/webm":"text/plain");
    c.put(MediaStore.MediaColumns.RELATIVE_PATH,"Download/HanSing");
    c.put(MediaStore.MediaColumns.IS_PENDING,1);
    pending=getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI,c);
    out=getContentResolver().openOutputStream(pending);
    return out!=null;
   }catch(Exception e){cancel();return false;}
  }
  @JavascriptInterface public synchronized boolean append(String chunk){
   try{out.write(Base64.decode(chunk,Base64.NO_WRAP));return true;}catch(Exception e){cancel();return false;}
  }
  @JavascriptInterface public synchronized boolean finish(){
   try{
    out.close();out=null;ContentValues c=new ContentValues();c.put(MediaStore.MediaColumns.IS_PENDING,0);
    if(getContentResolver().update(pending,c,null,null)!=1)throw new IOException();
    pending=null;return true;
   }catch(Exception e){cancel();return false;}
  }
  @JavascriptInterface public synchronized void cancel(){
   try{if(out!=null)out.close();}catch(Exception ignored){}
   try{if(pending!=null)getContentResolver().delete(pending,null,null);}catch(Exception ignored){}
   out=null;pending=null;
  }
 }
}
