package cn.hanchang.app;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "AppUpdates")
public class AppUpdatesPlugin extends Plugin {
    private static final String RELEASE = "https://hansing.cloud/sing/api/downloads";
    private static final int MAX_APK = 64 * 1024 * 1024;
    private final AtomicBoolean busy = new AtomicBoolean();

    @PluginMethod public void getVersion(PluginCall call) {
        try {
            call.resolve(new JSObject().put("version", installedInfo(0).versionName).put("canInstall", true).put("canSaveMV", true));
        } catch (Exception error) {
            call.reject("无法读取客户端版本");
        }
    }

    @PluginMethod public void installLatest(PluginCall call) {
        if (!busy.compareAndSet(false, true)) {
            call.reject("正在下载更新");
            return;
        }
        try {
            if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
                Intent permission = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName()));
                startActivityForResult(call, permission, "afterInstallPermission");
                return;
            }
            download(call);
        } catch (Exception error) {
            busy.set(false);
            call.reject("无法打开安装设置，请从系统浏览器下载");
        }
    }

    @ActivityCallback private void afterInstallPermission(PluginCall call, ActivityResult ignored) {
        if (call == null || !getContext().getPackageManager().canRequestPackageInstalls()) {
            busy.set(false);
            if (call != null) call.reject("请在系统设置允许憨唱安装更新");
            return;
        }
        download(call);
    }

    private PackageInfo installedInfo(int flags) throws PackageManager.NameNotFoundException {
        return getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), flags);
    }

    private HttpURLConnection open(String url) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setConnectTimeout(12000);
        connection.setReadTimeout(30000);
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        if (connection.getResponseCode() != 200) {
            connection.disconnect();
            throw new Exception("下载服务暂时不可用");
        }
        return connection;
    }

    private JSONObject manifest() throws Exception {
        HttpURLConnection connection = open(RELEASE);
        try (InputStream input = connection.getInputStream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            byte[] chunk = new byte[8192];
            int size;
            while ((size = input.read(chunk)) != -1) {
                if (bytes.size() + size > 1048576) throw new Exception("版本信息异常");
                bytes.write(chunk, 0, size);
            }
            return new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
        } finally {
            connection.disconnect();
        }
    }

    private boolean newer(String candidate, String current) {
        if (!candidate.matches("\\d{1,5}(\\.\\d{1,5}){2}") || !current.matches("\\d{1,5}(\\.\\d{1,5}){2}")) return false;
        String[] left = candidate.split("\\."), right = current.split("\\.");
        for (int index = 0; index < 3; index++) {
            int change = Integer.parseInt(left[index]) - Integer.parseInt(right[index]);
            if (change != 0) return change > 0;
        }
        return false;
    }

    @SuppressWarnings("deprecation")
    private long buildCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    @SuppressWarnings("deprecation")
    private void verifyPackage(File file, String version) throws Exception {
        int flags = PackageManager.GET_SIGNATURES;
        PackageInfo installed = installedInfo(flags);
        PackageInfo archive = getContext().getPackageManager().getPackageArchiveInfo(file.getAbsolutePath(), flags);
        if (archive == null || !installed.packageName.equals(archive.packageName) ||
                !version.equals(archive.versionName) || buildCode(archive) <= buildCode(installed) ||
                installed.signatures == null || !Arrays.equals(installed.signatures, archive.signatures)) {
            throw new Exception("安装包版本或签名不匹配");
        }
    }

    private void download(PluginCall call) {
        new Thread(() -> {
            File temporary = null;
            try {
                JSONObject release = manifest();
                String version = release.getString("version");
                if (!newer(version, installedInfo(0).versionName)) {
                    call.resolve(new JSObject().put("current", true));
                    return;
                }
                String name = "HanSing-" + version + "-test.apk";
                JSONArray files = release.getJSONArray("files");
                JSONObject packageFile = null;
                for (int index = 0; index < files.length(); index++) {
                    JSONObject item = files.getJSONObject(index);
                    if (name.equals(item.optString("name")) && version.equals(item.optString("version"))) packageFile = item;
                }
                if (packageFile == null) throw new Exception("最新安卓安装包尚未发布");
                long expected = packageFile.getLong("size");
                String sha256 = packageFile.getString("sha256");
                if (expected < 1048576 || expected > MAX_APK || !sha256.matches("[a-f0-9]{64}")) {
                    throw new Exception("安装包信息异常");
                }
                File directory = new File(getContext().getCacheDir(), "han-sing-update");
                if (!directory.isDirectory() && !directory.mkdirs()) throw new Exception("无法创建下载位置");
                temporary = File.createTempFile("download-", ".apk", directory);
                HttpURLConnection connection = open(RELEASE + "/" + name);
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                long downloaded = 0;
                try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(temporary)) {
                    byte[] block = new byte[65536];
                    int size;
                    while ((size = input.read(block)) != -1) {
                        downloaded += size;
                        if (downloaded > expected) throw new Exception("安装包大小异常");
                        output.write(block, 0, size);
                        digest.update(block, 0, size);
                    }
                } finally {
                    connection.disconnect();
                }
                StringBuilder hex = new StringBuilder();
                for (byte value : digest.digest()) hex.append(String.format(java.util.Locale.ROOT, "%02x", value & 255));
                if (downloaded != expected || !sha256.contentEquals(hex)) throw new Exception("安装包校验失败");
                verifyPackage(temporary, version);
                File ready = new File(directory, "HanSing-update.apk");
                if (!temporary.renameTo(ready)) throw new Exception("无法保存安装包");
                temporary = null;
                launchInstaller(call, ready);
            } catch (Exception error) {
                call.reject(error.getMessage() == null ? "更新失败，请重试" : error.getMessage());
            } finally {
                if (temporary != null) temporary.delete();
                busy.set(false);
            }
        }, "HanSing-update").start();
    }

    private void launchInstaller(PluginCall call, File file) {
        getActivity().runOnUiThread(() -> {
            try {
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
                Intent install = new Intent(Intent.ACTION_VIEW);
                install.setDataAndType(uri, "application/vnd.android.package-archive");
                install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                getActivity().startActivity(install);
                call.resolve(new JSObject().put("launched", true));
            } catch (Exception error) {
                call.reject("无法打开系统安装程序，请从浏览器下载安装包");
            }
        });
    }
}
