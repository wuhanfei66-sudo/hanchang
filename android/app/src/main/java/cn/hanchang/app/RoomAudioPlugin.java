package cn.hanchang.app;

import android.content.Intent;
import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.app.Activity;
import android.net.Uri;
import android.provider.DocumentsContract;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.annotation.ActivityCallback;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.atomic.AtomicBoolean;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name="RoomAudio")
public class RoomAudioPlugin extends Plugin {
    private volatile boolean enabled = false;
    private volatile boolean stopped;
    private final AtomicBoolean savingRecording = new AtomicBoolean(false);
    private void validateRecording(PluginCall call) throws Exception {
        URL url = new URL(call.getString("url", ""));
        String token = call.getString("token", "");
        if (!"https".equals(url.getProtocol()) || !"hansing.cloud".equals(url.getHost()) ||
            (url.getPort() != -1 && url.getPort() != 443) || url.getUserInfo() != null || url.getQuery() != null || url.getRef() != null ||
            !url.getPath().matches("/sing/api/recordings/[a-fA-F0-9-]{36}/(mix\\.(mp3|flac)|vocal-(original\\.(flac|wav)|aligned\\.flac)|backing\\.flac|mv-(wide|portrait|design-[a-f0-9]{24})\\.mp4)") ||
            !token.matches("[A-Za-z0-9_-]{20,200}")) throw new Exception("下载地址无效");
    }
    @PluginMethod public void recordingFormats(PluginCall call) { JSObject result = new JSObject(); result.put("losslessMaster", true); result.put("version", "0.1.8"); call.resolve(result); }
    @PluginMethod public void saveRecording(PluginCall call) {
        try { validateRecording(call); } catch (Exception error) { call.reject("下载地址无效"); return; }
        if (!savingRecording.compareAndSet(false, true)) { call.reject("已有录音正在保存，请稍候"); return; }
        String filename = call.getString("filename", "演唱录音.mp3").replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(filename.endsWith(".mp4") ? "video/mp4" : filename.endsWith(".wav") ? "audio/wav" : filename.endsWith(".flac") ? "audio/flac" : "audio/mpeg");
        intent.putExtra(Intent.EXTRA_TITLE, filename);
        try { startActivityForResult(call, intent, "recordingDestination"); }
        catch (Exception error) { savingRecording.set(false); call.reject("无法打开文件保存位置"); }
    }
    @ActivityCallback private void recordingDestination(PluginCall call, ActivityResult result) {
        if (call == null) { savingRecording.set(false); return; }
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            savingRecording.set(false); JSObject response = new JSObject(); response.put("canceled", true); call.resolve(response); return;
        }
        Uri destination = result.getData().getData();
        new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                validateRecording(call);
                connection = (HttpURLConnection) new URL(call.getString("url")).openConnection();
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(15000); connection.setReadTimeout(300000);
                connection.setRequestProperty("Authorization", "Bearer " + call.getString("token"));
                int status = connection.getResponseCode();
                if (status != 200) {
                    String message = status == 403 ? "无权下载这段录音" : status == 401 ? "身份已失效，请重新登录" : "录音尚未就绪，请稍后重试";
                    throw new Exception(message);
                }
                try (InputStream input = connection.getInputStream(); OutputStream output = getContext().getContentResolver().openOutputStream(destination, "w")) {
                    if (output == null) throw new Exception("无法写入这个保存位置");
                    byte[] buffer = new byte[65536]; int count; long total = 0;
                    while ((count = input.read(buffer)) != -1) {
                        total += count; if (total > 1024L * 1024 * 1024) throw new Exception("文件超过保存大小限制");
                        output.write(buffer, 0, count);
                    }
                    if (total == 0) throw new Exception("录音文件为空，请稍后重试");
                }
                JSObject response = new JSObject(); response.put("saved", true); call.resolve(response);
            } catch (Exception error) {
                try { DocumentsContract.deleteDocument(getContext().getContentResolver(), destination); } catch (Exception ignored) { }
                call.reject(error.getMessage() == null ? "录音保存失败" : error.getMessage());
            } finally { if (connection != null) connection.disconnect(); savingRecording.set(false); }
        }, "recording-download").start();
    }
    @PluginMethod public void keepAlive(PluginCall call) {
        boolean next = call.getBoolean("enabled", false);
        if (next && stopped) { call.reject("应用已在后台"); return; }
        if (next && getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            call.reject("Microphone permission is required"); return;
        }
        try {
            if (next != enabled) {
                Intent intent = new Intent(getContext(), RoomAudioService.class);
                if (next) {
                    if (Build.VERSION.SDK_INT >= 26) getContext().startForegroundService(intent);
                    else getContext().startService(intent);
                } else getContext().stopService(intent);
                enabled = next;
            }
            JSObject result = new JSObject(); result.put("enabled", enabled); call.resolve(result);
        } catch (Exception error) { call.reject("Unable to manage microphone foreground service"); }
    }
    @Override protected void handleOnStop() {
        stopped = true;
        getContext().stopService(new Intent(getContext(), RoomAudioService.class));
        enabled = false;
    }
    @Override protected void handleOnResume() { stopped = false; }
    @Override protected void handleOnDestroy() {
        getContext().stopService(new Intent(getContext(), RoomAudioService.class)); enabled = false;
    }
}
