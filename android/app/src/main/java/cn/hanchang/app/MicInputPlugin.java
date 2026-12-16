package cn.hanchang.app;

import android.Manifest;
import android.content.Context;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTimestamp;
import android.media.MediaRecorder;
import android.os.Build;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(name = "MicInput", permissions = @Permission(alias = "microphone", strings = Manifest.permission.RECORD_AUDIO))
public class MicInputPlugin extends Plugin {
    private static final int RATE = 48000;
    private static final int FRAMES = 960;
    private volatile AudioRecord active;
    private String activeSession;
    private boolean stopped;
    private static String choice(AudioDeviceInfo d) {
        switch (d.getType()) {
            case AudioDeviceInfo.TYPE_BUILTIN_MIC: return "builtin";
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_DEVICE: return "external-" + d.getId();
            default: return null;
        }
    }
    @Override protected synchronized void handleOnStop() {
        stopped = true;
        stop();
    }
    @Override protected synchronized void handleOnResume() { stopped = false; }

    private final AudioDeviceCallback routeCallback = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] devices) { notifyListeners("routeChanged", new JSObject()); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] devices) { notifyListeners("routeChanged", new JSObject()); }
    };

    private AudioManager manager() {
        return (AudioManager)getContext().getSystemService(Context.AUDIO_SERVICE);
    }

    @Override public void load() {
        manager().registerAudioDeviceCallback(routeCallback, null);
    }

    @PluginMethod public void listInputs(PluginCall call) {
        JSArray inputs = new JSArray();
        boolean builtin = false;
        for (AudioDeviceInfo device : manager().getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (Build.VERSION.SDK_INT < 24) break;
            String key = choice(device);
            if (key == null || (builtin && key.equals("builtin"))) continue;
            if (key.equals("builtin")) builtin = true;
            JSObject item = new JSObject();
            item.put("id", key);
            item.put("label", key.equals("builtin") ? "手机自带麦克风" : "有线或 USB 输入 · " + device.getProductName());
            inputs.put(item);
        }
        JSObject result = new JSObject();
        result.put("inputs", inputs);
        JSArray outputs = new JSArray();
        for (AudioDeviceInfo device : manager().getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            outputs.put(device.getType() + ":" + device.getId() + ":" + device.getProductName());
        }
        result.put("outputs", outputs);
        result.put("communication", manager().getMode() == AudioManager.MODE_IN_COMMUNICATION || manager().getMode() == AudioManager.MODE_IN_CALL);
        call.resolve(result);
    }

    @PluginMethod public void clock(PluginCall call) {
        JSObject result = new JSObject();
        result.put("milliseconds", System.nanoTime() / 1e6);
        call.resolve(result);
    }

    @PluginMethod public void startInput(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "microphonePermission");
            return;
        }
        open(call);
    }

    @PermissionCallback private void microphonePermission(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) open(call);
        else call.reject("麦克风权限未开启");
    }

    private synchronized void open(PluginCall call) {
        String session = call.getString("session");
        String requested = call.getString("device", "");
        if (stopped || Build.VERSION.SDK_INT < 24 || session == null || requested.isEmpty()) {
            call.reject("当前系统无法单独选择手机麦克风");
            return;
        }
        AudioDeviceInfo preferred = null;
        for (AudioDeviceInfo device : manager().getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (requested.equals(choice(device))) { preferred = device; break; }
        }
        if (preferred == null) { call.reject("所选麦克风已断开，请重新选择"); return; }
        stop();
        AudioRecord record = null;
        try {
            int source = "true".equals(manager().getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED))
                ? MediaRecorder.AudioSource.UNPROCESSED : MediaRecorder.AudioSource.VOICE_RECOGNITION;
            int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (min <= 0) throw new IllegalStateException();
            record = new AudioRecord(source, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, FRAMES * 4));
            if (record.getState() != AudioRecord.STATE_INITIALIZED || !record.setPreferredDevice(preferred)) throw new IllegalStateException();
            record.startRecording();
            active = record;
            activeSession = session;
            AudioRecord started = record;
            new Thread(() -> read(started, session, requested, call), "han-sing-mic").start();
        } catch (RuntimeException error) {
            if (record != null) record.release();
            call.reject("未能打开所选麦克风");
        }
    }

    private void read(AudioRecord record, String session, String requested, PluginCall startup) {
        AudioTimestamp timestamp = new AudioTimestamp();
        byte[] samples = new byte[FRAMES * 2];
        long frame = 0;
        int filled = 0;
        boolean ready = false;
        try {
            while (active == record) {
                int read = record.read(samples, filled, samples.length - filled);
                if (read <= 0) break;
                filled += read;
                if (filled < samples.length) continue;
                filled = 0;
                AudioDeviceInfo routed = record.getRoutedDevice();
                if (routed == null || !requested.equals(choice(routed))) {
                    if (!ready && frame < RATE / 5) { frame += FRAMES; continue; }
                    break;
                }
                if (!ready) { ready = true; startup.resolve(); }
                long now = System.nanoTime();
                boolean watched = record.getTimestamp(timestamp, AudioTimestamp.TIMEBASE_MONOTONIC) == AudioRecord.SUCCESS;
                long nanos = watched ? timestamp.nanoTime + Math.round((frame - timestamp.framePosition) * 1e9 / RATE) : 0;
                watched = watched && timestamp.framePosition > 0 && nanos <= now && now - nanos < 1_000_000_000L;
                JSObject packet = new JSObject();
                packet.put("session", session);
                packet.put("frame", frame);
                packet.put("milliseconds", (watched ? nanos : now - 20_000_000L) / 1e6);
                packet.put("hardware", watched);
                packet.put("pcm", Base64.encodeToString(samples, Base64.NO_WRAP));
                notifyListeners("inputFrame", packet);
                frame += FRAMES;
            }
        } catch (RuntimeException ignored) {
            // Route loss and stop can both interrupt a blocking read.
        } finally {
            if (!ready) startup.reject("系统没有使用所选输入，请检查设备或通话占用");
            synchronized (this) {
                if (active == record) {
                    active = null;
                    activeSession = null;
                    JSObject event = new JSObject();
                    event.put("session", session);
                    notifyListeners("inputEnded", event);
                }
            }
            record.release();
        }
    }

    @PluginMethod public synchronized void stopInput(PluginCall call) {
        if (call.getString("session", "").equals(activeSession)) stop();
        call.resolve();
    }

    private void stop() {
        AudioRecord record = active;
        active = null;
        activeSession = null;
        if (record != null) { try { record.stop(); } catch (IllegalStateException ignored) {} }
    }

    @Override protected synchronized void handleOnDestroy() {
        manager().unregisterAudioDeviceCallback(routeCallback);
        stop();
    }
}
