package cn.hanchang.app;
import android.os.Bundle;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;
public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle savedInstanceState) {
        registerPlugin(RoomAudioPlugin.class);
        registerPlugin(AppUpdatesPlugin.class);
        registerPlugin(MicInputPlugin.class);
        super.onCreate(savedInstanceState);
        syncSystemColors(getResources().getConfiguration());
        getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                getBridge().getWebView().evaluateJavascript(
                    "(()=>{const cancel=document.querySelector('dialog[open] #cancel-check');if(cancel){cancel.click();return true;}const back=document.querySelector('#layer [data-action=\"close\"]');if(back){back.click();return true;}return false;})()",
                    result -> {
                        if (!"true".equals(result)) {
                            setEnabled(false);
                            getOnBackPressedDispatcher().onBackPressed();
                            setEnabled(true);
                        }
                    });
            }
        });
    }
    @Override public void onResume() {
        super.onResume();
        // Bind hardware volume keys to media. Never set the global volume or
        // steal the communications route from a phone call.
        setVolumeControlStream(android.media.AudioManager.STREAM_MUSIC);
        if (getBridge() != null) getBridge().triggerWindowJSEvent("han-visible");
    }
    @Override public void onStop() {
        if (getBridge() != null) getBridge().triggerWindowJSEvent("han-hidden");
        super.onStop();
    }
    private void syncSystemColors(android.content.res.Configuration config) {
        boolean dark = (config.uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        int color = android.graphics.Color.parseColor(dark ? "#211e26" : "#fffcf9");
        getWindow().setNavigationBarColor(color);
        getWindow().setStatusBarColor(color);
        androidx.core.view.WindowInsetsControllerCompat controls =
                androidx.core.view.WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controls.setAppearanceLightNavigationBars(!dark);
        controls.setAppearanceLightStatusBars(!dark);
    }
    @Override public void onConfigurationChanged(android.content.res.Configuration config) {
        super.onConfigurationChanged(config);
        syncSystemColors(config);
    }
}
