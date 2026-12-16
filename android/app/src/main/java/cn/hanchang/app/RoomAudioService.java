package cn.hanchang.app;

import android.app.Service;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Intent;
import android.os.IBinder;
import android.os.Build;
import android.os.PowerManager;

public class RoomAudioService extends Service {
    private PowerManager.WakeLock lock;
    @Override public void onCreate() {
        super.onCreate();
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(new NotificationChannel("han-sing-mic", "演唱与讲话", NotificationManager.IMPORTANCE_LOW));
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, "han-sing-mic") : new Notification.Builder(this);
        Notification notification = builder.setContentTitle("憨唱").setContentText("正在使用麦克风").setSmallIcon(android.R.drawable.ic_btn_speak_now).setOngoing(true).build();
        startForeground(1007, notification);
        PowerManager power = (PowerManager)getSystemService(POWER_SERVICE);
        lock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "hanchang:microphone"); lock.acquire();
    }
    @Override public int onStartCommand(Intent intent, int flags, int startId) { return START_NOT_STICKY; }
    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public void onDestroy() { if (lock != null && lock.isHeld()) lock.release(); super.onDestroy(); }
}
