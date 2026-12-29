package com.liziwei626.diancan;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Application;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.JsonReader;
import android.util.JsonToken;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.StringReader;
import java.net.ConnectException;
import java.net.CookieHandler;
import java.net.ProtocolException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLException;

/** User-mediated self-update for the standalone APK. Call the public API on the main thread. */
@SuppressWarnings("deprecation")
public final class AppUpdater {
    private static final String PACKAGE = "com.liziwei626.diancan";
    private static final String BASE = "https://diancan-live.hejieyanghomei520.workers.dev/app/";
    private static final String VERSION_URL = BASE + "version.json";
    private static final String APK_URL = BASE + "latest.apk";
    private static final int MAX_METADATA = 16 * 1024;
    private static final int MAX_APK = 64 * 1024 * 1024;
    private static final long AUTO_INTERVAL = 6 * 60 * 60 * 1000L;
    private static final long SETTINGS_TIMEOUT = 30 * 60 * 1000L;

    static final class Problem extends IOException {
        private static final long serialVersionUID = 1L;
        Problem(String message) { super(message); }
    }

    static final class Release {
        final int code, size;
        final String name, notes, hash, json;

        private Release(int code, String name, String notes, String hash, int size, String json) {
            this.code = code;
            this.name = name;
            this.notes = notes;
            this.hash = hash;
            this.size = size;
            this.json = json;
        }

        boolean newerThan(long installed) { return code > installed; }
    }

    // Do not coerce strings, doubles, booleans, or duplicate keys into trusted release values.
    static Release parseRelease(String json) throws Problem {
        if (json == null || json.isEmpty() || json.length() > MAX_METADATA
                || json.getBytes(StandardCharsets.UTF_8).length > MAX_METADATA) {
            throw new Problem("版本信息为空或超过 16 KiB。");
        }
        int code = 0, size = 0;
        String name = null, notes = null, hash = null;
        Set<String> seen = new HashSet<>();
        try (JsonReader in = new JsonReader(new StringReader(json))) {
            in.setLenient(false);
            in.beginObject();
            while (in.hasNext()) {
                String key = in.nextName();
                if (!seen.add(key)) throw new Problem("版本信息含有重复字段。");
                switch (key) {
                    case "versionCode": code = positiveInt(in, key, Integer.MAX_VALUE); break;
                    case "size": size = positiveInt(in, key, MAX_APK); break;
                    case "versionName":
                        name = text(in, key, 64);
                        if (name.trim().isEmpty() || name.matches("(?s).*\\p{Cc}.*")) {
                            throw new Problem("版本名称无效。");
                        }
                        break;
                    case "notes": notes = text(in, key, 2048); break;
                    case "sha256":
                        hash = text(in, key, 64);
                        if (!hash.matches("[A-Fa-f0-9]{64}")) throw new Problem("SHA-256 格式错误。");
                        hash = hash.toLowerCase(Locale.ROOT);
                        break;
                    case "url":
                        if (!APK_URL.equals(text(in, key, 256))) throw new Problem("安装包地址不是指定的 HTTPS 更新地址。");
                        break;
                    default: throw new Problem("版本信息包含未约定的字段。");
                }
            }
            in.endObject();
            if (in.peek() != JsonToken.END_DOCUMENT) throw new Problem("版本信息末尾包含额外内容。");
        } catch (Problem e) {
            throw e;
        } catch (IOException | IllegalStateException | NumberFormatException e) {
            throw new Problem("版本信息不是有效的 JSON 对象。");
        }
        for (String key : new String[]{"versionCode", "versionName", "size", "sha256", "url", "notes"}) {
            if (!seen.contains(key)) throw new Problem("版本信息缺少字段：" + key + "。");
        }
        return new Release(code, name, notes, hash, size, json);
    }

    private static int positiveInt(JsonReader in, String key, int max) throws IOException {
        if (in.peek() == JsonToken.NUMBER) {
            String number = in.nextString();
            if (number.matches("[1-9][0-9]{0,9}") && Long.parseLong(number) <= max) {
                return Integer.parseInt(number);
            }
        }
        throw new Problem(key + " 必须是 1 到 " + max + " 之间的整数。");
    }

    private static String text(JsonReader in, String key, int max) throws IOException {
        if (in.peek() != JsonToken.STRING) throw new Problem(key + " 必须是字符串。");
        String value = in.nextString();
        if (value.length() > max || value.matches("(?s).*[\\x00\\u202A-\\u202E\\u2066-\\u2069].*")) {
            throw new Problem(key + " 过长或含有不支持的控制字符。");
        }
        return value;
    }

    // No WebView state, referrer, device/account identifiers, authentication or redirects.
    // A global java.net cookie jar could add headers behind our back. Never modify it globally.
    private static final class Job {
        volatile boolean cancelled;
        volatile HttpsURLConnection connection;
        Future<?> task;
        boolean manual;
        String status;

        void ensureActive() throws InterruptedIOException {
            if (cancelled || Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
        }

        HttpsURLConnection connect(boolean apk, int size) throws IOException {
            ensureActive();
            if (CookieHandler.getDefault() != null) {
                throw new Problem("系统网络组件启用了共享 Cookie，已停止更新以保护登录信息。");
            }
            URL url = new URL(apk ? APK_URL : VERSION_URL);
            HttpsURLConnection c = (HttpsURLConnection) url.openConnection();
            connection = c;
            c.setConnectTimeout(10000);
            c.setReadTimeout(15000);
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setAllowUserInteraction(false);
            c.setRequestMethod("GET");
            c.setRequestProperty("User-Agent", "Diancan-Updater/1");
            c.setRequestProperty("Accept", apk ? AppUpdateProvider.MIME + ", application/octet-stream" : "application/json");
            c.setRequestProperty("Accept-Encoding", "identity");
            c.setRequestProperty("Cache-Control", "no-store");
            ensureActive();
            int statusCode = c.getResponseCode();
            if (statusCode >= 300 && statusCode < 400) throw new Problem("更新服务器要求重定向，出于安全考虑已拒绝。");
            if (statusCode == 404) {
                throw new Problem(apk ? "服务器尚未发布该安装包（HTTP 404）。" : "服务器尚未发布版本信息（HTTP 404）。");
            }
            if (statusCode != 200) {
                throw new Problem((apk ? "获取安装包" : "获取版本信息") + "失败（HTTP " + statusCode + "）。");
            }
            if (!url.toExternalForm().equals(c.getURL().toExternalForm())) throw new Problem("更新地址发生变化，已停止。");
            String encoding = c.getContentEncoding();
            if (encoding != null && !"identity".equalsIgnoreCase(encoding)) throw new Problem("更新响应使用了不支持的压缩格式。");
            long length = c.getContentLengthLong();
            if (apk && length >= 0 && length != size) throw new Problem("安装包响应长度与版本信息不一致。");
            if (!apk && length > MAX_METADATA) throw new Problem("版本信息超过 16 KiB。");
            return c;
        }

        void disconnect() {
            HttpsURLConnection c = connection;
            if (c != null) c.disconnect();
        }

        Release fetchRelease() throws IOException {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            long start = System.nanoTime();
            try (InputStream input = connect(false, 0).getInputStream()) {
                byte[] buffer = new byte[4096];
                int n;
                while ((n = input.read(buffer)) != -1) {
                    ensureActive();
                    if (System.nanoTime() - start > 30000000000L) throw new SocketTimeoutException();
                    if (bytes.size() + n > MAX_METADATA) throw new Problem("版本信息超过 16 KiB。");
                    bytes.write(buffer, 0, n);
                }
                long length = connection.getContentLengthLong();
                if (length >= 0 && length != bytes.size()) throw new Problem("版本信息传输不完整。");
            } finally {
                disconnect();
            }
            try {
                return parseRelease(StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes.toByteArray())).toString());
            } catch (CharacterCodingException e) {
                throw new Problem("版本信息不是有效的 UTF-8 文本。");
            }
        }
    }

    private File download(Job job, Release release) throws Exception {
        File dir = AppUpdateProvider.directory(activity);
        if (!dir.isDirectory() && !dir.mkdirs()) throw new Problem("无法创建应用私有更新目录。");
        AppUpdateProvider.prune(activity);
        if (dir.getUsableSpace() < release.size + 1024L * 1024) throw new Problem("可用空间不足，请清理存储空间后重试。");
        String id = UUID.randomUUID().toString().replace("-", "");
        // Android's archive parser can require a .apk suffix. The provider rejects this staging name.
        File pending = new File(dir, id + ".part.apk");
        File ready = new File(dir, id + ".apk");
        long start = System.nanoTime();
        try {
            try (InputStream input = job.connect(true, release.size).getInputStream()) {
                if (!pending.createNewFile()) throw new Problem("无法创建新的下载文件。");
                try (FileOutputStream output = new FileOutputStream(pending)) {
                    byte[] buffer = new byte[32768];
                    int n, total = 0, previous = -1;
                    while ((n = input.read(buffer)) != -1) {
                        job.ensureActive();
                        if (System.nanoTime() - start > 300000000000L) throw new SocketTimeoutException();
                        total += n;
                        if (total > release.size) throw new Problem("安装包超过声明的大小，已中止下载。");
                        output.write(buffer, 0, n);
                        int percent = (int) (100L * total / release.size);
                        if (percent != previous) {
                            previous = percent;
                            progress(job, "正在下载更新… " + percent + "%");
                        }
                    }
                    if (total != release.size) throw new Problem("安装包下载不完整，请重新下载。");
                    output.getFD().sync();
                }
            } finally {
                job.disconnect();
            }
            job.ensureActive();
            progress(job, "正在校验安装包及签名…");
            if (!pending.setReadOnly()) throw new Problem("无法保护下载文件，已取消更新。");
            verify(job, release, pending);
            job.ensureActive();
            if (ready.exists() || !pending.renameTo(ready)) throw new Problem("无法保存已校验的更新，请重新下载。");
            return ready;
        } finally {
            if (pending.exists()) pending.delete();
        }
    }

    private static long version(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    private PackageInfo installed(int flags) throws Problem {
        try {
            if (!PACKAGE.equals(activity.getPackageName())) throw new Problem("当前应用包名不匹配。");
            return activity.getPackageManager().getPackageInfo(PACKAGE, flags);
        } catch (PackageManager.NameNotFoundException e) {
            throw new Problem("无法读取本机应用版本。");
        }
    }

    private static Signature[] signers(PackageInfo info) {
        if (Build.VERSION.SDK_INT >= 28) {
            return info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
        }
        return info.signatures;
    }

    // Deliberately compare the exact current signer set, not historical signing certificates.
    static boolean sameSigners(Signature[] current, Signature[] apk) {
        if (current == null || apk == null || current.length == 0 || current.length != apk.length) return false;
        Set<Signature> signers = new HashSet<>(Arrays.asList(current));
        return !signers.contains(null) && signers.size() == current.length && signers.equals(new HashSet<>(Arrays.asList(apk)));
    }

    private void verify(Job job, Release release, File file) throws Exception {
        if (!file.isFile() || file.length() != release.size) throw new Problem("缓存的安装包已丢失或长度不符，请重新下载。");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[32768];
            int n, total = 0;
            while ((n = input.read(buffer)) != -1) {
                job.ensureActive();
                total += n;
                if (total > release.size) throw new Problem("安装包长度不符。");
                digest.update(buffer, 0, n);
            }
            if (total != release.size) throw new Problem("安装包长度不符。");
        }
        byte[] expected = new byte[32];
        for (int i = 0; i < expected.length; i++) {
            expected[i] = (byte) Integer.parseInt(release.hash.substring(i * 2, i * 2 + 2), 16);
        }
        if (!MessageDigest.isEqual(expected, digest.digest())) throw new Problem("安装包 SHA-256 校验失败，已阻止安装。");
        job.ensureActive();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo current = installed(flags);
        PackageInfo apk = activity.getPackageManager().getPackageArchiveInfo(file.getAbsolutePath(), flags);
        if (apk == null) throw new Problem("安装包无法解析、签名无效或与此设备不兼容。");
        if (!PACKAGE.equals(apk.packageName)) throw new Problem("安装包不是本应用，已阻止安装。");
        if (version(apk) != release.code) throw new Problem("安装包版本码与更新信息不一致。");
        if (!release.newerThan(version(current))) throw new Problem("安装包不是更高版本，已阻止安装。");
        if (!sameSigners(signers(current), signers(apk))) throw new Problem("安装包签名与本机应用不一致，已阻止安装。");
    }

    private final Activity activity;
    private final SharedPreferences prefs;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private Job active;
    private AlertDialog dialog;
    private Runnable deferred;
    private boolean resumed, destroyed;

    // The public host API only has onResume/destroy. Observe pauses so asynchronous results never
    // start another activity or show an alert while the user is in a different app.
    private final Application.ActivityLifecycleCallbacks lifecycle = new Application.ActivityLifecycleCallbacks() {
        @Override public void onActivityPaused(Activity a) { if (a == activity) resumed = false; }
        @Override public void onActivityCreated(Activity a, Bundle state) {}
        @Override public void onActivityResumed(Activity a) {}
        @Override public void onActivityStarted(Activity a) {}
        @Override public void onActivityStopped(Activity a) {}
        @Override public void onActivitySaveInstanceState(Activity a, Bundle state) {}
        @Override public void onActivityDestroyed(Activity a) { if (a == activity) destroy(); }
    };

    public AppUpdater(Activity activity) {
        this.activity = activity;
        prefs = activity.getSharedPreferences("apk-update-v1", Context.MODE_PRIVATE);
        activity.getApplication().registerActivityLifecycleCallbacks(lifecycle);
    }

    public void check(boolean manual) {
        if (!alive()) return;
        if (active != null) {
            // A manual check can take over an automatic check, even during its last callback.
            if (manual) {
                active.manual = true;
                if (resumed) showProgress(active);
            }
            return;
        }
        if (prefs.contains("pending")) {
            if (resumed) resumeInstall();
            return;
        }
        if (dialog != null && dialog.isShowing()) return;
        if (!manual) {
            long now = System.currentTimeMillis();
            long age = now - prefs.getLong("lastCheck", 0);
            if (age >= 0 && age < AUTO_INTERVAL) return;
            prefs.edit().putLong("lastCheck", now).apply();
        }
        run(manual, "正在检查新版本…", job -> {
            PackageInfo current = installed(0);
            Release release = job.fetchRelease();
            return () -> {
                if (release.newerThan(version(current))) {
                    String message = "当前版本：" + current.versionName + "（" + version(current) + "）"
                            + "\n新版本：" + release.name + "（" + release.code + "）"
                            + "\n下载大小：" + release.size + " 字节"
                            + (release.notes.trim().isEmpty() ? "" : "\n\n更新说明：\n" + release.notes)
                            + "\n\n仅在你确认后下载，安装需在系统界面再次确认。";
                    ask("发现新版本", message, "下载更新", () -> downloadConfirmed(release));
                } else if (job.manual) {
                    info("无需更新", "当前版本 " + current.versionName + "（" + version(current) + "），没有更高版本。");
                }
            };
        });
    }

    public void onResume() {
        if (!alive()) return;
        resumed = true;
        if (deferred != null) {
            Runnable action = deferred;
            deferred = null;
            action.run();
        } else if (active != null) {
            if (active.manual) showProgress(active);
        } else if (prefs.contains("pending")) {
            resumeInstall();
        }
    }

    public void destroy() {
        if (destroyed) return;
        destroyed = true;
        activity.getApplication().unregisterActivityLifecycleCallbacks(lifecycle);
        cancel();
        io.shutdownNow();
        dismiss();
    }

    private boolean alive() { return !destroyed && !activity.isFinishing() && !activity.isDestroyed(); }

    private interface Work { Runnable execute(Job job) throws Exception; }

    private void run(boolean manual, String status, Work work) {
        if (!alive() || active != null) return;
        Job job = new Job();
        job.manual = manual;
        job.status = status;
        active = job;
        if (manual && resumed) showProgress(job);
        job.task = io.submit(() -> {
            try {
                Runnable outcome = work.execute(job);
                main.post(() -> finish(job, outcome));
            } catch (Exception failure) {
                main.post(() -> finish(job, () -> {
                    if (job.manual) info("更新未完成", explain(failure));
                }));
            }
        });
    }

    private void finish(Job job, Runnable outcome) {
        if (job != active || !alive()) return;
        if (!resumed) {
            deferred = () -> finish(job, outcome);
            return;
        }
        active = null;
        dismiss();
        outcome.run();
    }

    private void cancel() {
        deferred = null;
        Job job = active;
        active = null;
        if (job != null) {
            job.cancelled = true;
            if (job.task != null) job.task.cancel(true);
            // disconnect() may block on Android; do not execute it on the UI thread.
            if (job.connection != null) new Thread(job::disconnect, "update-cancel").start();
        }
    }

    private void progress(Job job, String status) {
        main.post(() -> {
            if (job != active || !alive()) return;
            job.status = status;
            if (resumed && dialog != null) dialog.setMessage(status);
        });
    }

    private void showProgress(Job job) {
        if (dialog != null && dialog.isShowing()) {
            dialog.setMessage(job.status);
            return;
        }
        dialog = new AlertDialog.Builder(activity).setTitle("应用更新").setMessage(job.status)
                .setNegativeButton("取消", (d, which) -> cancel())
                .setOnCancelListener(d -> cancel()).show();
        dialog.setCanceledOnTouchOutside(false);
    }

    private void dismiss() {
        if (dialog != null) {
            dialog.dismiss();
            dialog = null;
        }
    }

    private void ask(String title, String message, String button, Runnable action) {
        dismiss();
        dialog = new AlertDialog.Builder(activity).setTitle(title).setMessage(message)
                .setPositiveButton(button, (d, which) -> {
                    dismiss();
                    if (alive() && resumed) action.run();
                }).setNegativeButton("取消", null).show();
    }

    private void info(String title, String message) {
        dismiss();
        dialog = new AlertDialog.Builder(activity).setTitle(title).setMessage(message)
                .setPositiveButton("知道了", null).show();
    }

    private static String explain(Exception e) {
        if (e instanceof Problem) return e.getMessage();
        if (e instanceof UnknownHostException) return "无法解析更新服务器地址，请检查网络和 DNS。";
        if (e instanceof SocketTimeoutException) return "更新请求超时，请在网络稳定后重试。";
        if (e instanceof SSLException) return "HTTPS 安全连接失败，请检查系统时间和网络证书。";
        if (e instanceof ConnectException) return "无法连接更新服务器，请检查网络后重试。";
        if (e instanceof EOFException || e instanceof ProtocolException) return "更新响应中断或格式错误，请重新检查更新。";
        if (e instanceof FileNotFoundException) return "无法访问更新缓存，请清理存储空间后重新下载。";
        if (e instanceof SecurityException) return "系统拒绝访问，请检查应用的网络和安装权限。";
        if (e instanceof IOException) return "网络传输或缓存读写失败，请检查连接与剩余空间后重试。";
        return "设备无法完成更新检查（" + e.getClass().getSimpleName() + "）。";
    }

    private void downloadConfirmed(Release release) {
        run(true, "正在连接更新服务器…", job -> {
            File file = download(job, release);
            return () -> installOrExplain(release, file);
        });
    }

    private void installOrExplain(Release release, File file) {
        if (!alive() || !resumed) return;
        try {
            if (activity.getPackageManager().canRequestPackageInstalls()) {
                launchInstaller(file);
                return;
            }
            ask("需要安装授权", "更新包已通过校验。请在系统设置中允许本应用安装未知应用。"
                            + "返回后将重新校验，仍需由你在系统安装界面确认。",
                    "前往设置", () -> openSettings(release, file));
        } catch (SecurityException e) {
            info("无法申请安装", "系统拒绝安装请求，请检查安装未知应用权限或设备管理策略。");
        }
    }

    private void openSettings(Release release, File file) {
        // Settings may kill the caller when this special permission changes. Keep enough private
        // state for a single return, never an arbitrary URL, path, or instruction to install silently.
        prefs.edit().putString("pending", file.getName()).putString("release", release.json)
                .putLong("requested", System.currentTimeMillis()).apply();
        try {
            activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.fromParts("package", PACKAGE, null)));
        } catch (ActivityNotFoundException | SecurityException e) {
            clearPending();
            info("无法打开授权页", "请在系统设置中搜索“安装未知应用”，为本应用授权后再手动检查更新。");
        }
    }

    private void clearPending() {
        prefs.edit().remove("pending").remove("release").remove("requested").apply();
    }

    private void resumeInstall() {
        String name = prefs.getString("pending", "");
        String json = prefs.getString("release", null);
        long age = System.currentTimeMillis() - prefs.getLong("requested", 0);
        clearPending();
        if (!name.matches("[0-9a-f]{32}\\.apk") || age < 0 || age > SETTINGS_TIMEOUT) {
            info("更新请求已失效", "请再次检查更新。");
            return;
        }
        try {
            if (!activity.getPackageManager().canRequestPackageInstalls()) {
                info("未授权安装", "未获得安装未知应用权限，已停止。需要更新时请再次手动检查。");
                return;
            }
        } catch (SecurityException e) {
            info("无法读取安装权限", "请检查系统安装设置或设备管理限制。");
            return;
        }
        run(true, "正在重新校验更新包…", job -> {
            Release release = parseRelease(json);
            File file = new File(AppUpdateProvider.directory(activity), name);
            verify(job, release, file);
            return () -> installOrExplain(release, file);
        });
    }

    private static ComponentName installer(PackageManager pm, ResolveInfo match) {
        if (match == null || match.activityInfo == null || !match.activityInfo.exported) return null;
        String pkg = match.activityInfo.packageName;
        ApplicationInfo app = match.activityInfo.applicationInfo;
        // Exclude framework choosers as well as system file browsers that only handle the MIME type.
        if ("android".equals(pkg) || app == null || (app.flags & ApplicationInfo.FLAG_SYSTEM) == 0
                || pm.checkPermission(android.Manifest.permission.INSTALL_PACKAGES, pkg)
                    != PackageManager.PERMISSION_GRANTED) return null;
        return new ComponentName(pkg, match.activityInfo.name);
    }

    private void launchInstaller(File file) {
        Uri uri = AppUpdateProvider.uriFor(file);
        Intent view = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, AppUpdateProvider.MIME);
        view.setClipData(ClipData.newRawUri("APK", uri));
        view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        PackageManager pm = activity.getPackageManager();
        int flags = PackageManager.MATCH_SYSTEM_ONLY | PackageManager.MATCH_DEFAULT_ONLY;
        ComponentName target = installer(pm, pm.resolveActivity(view, flags));
        if (target == null) {
            // Some OEMs register multiple system handlers. Pick an actual privileged installer
            // from that same narrowly filtered query, never an implicit fallback.
            for (ResolveInfo match : pm.queryIntentActivities(view, flags)) {
                target = installer(pm, match);
                if (target != null) break;
            }
        }
        if (target == null) {
            info("未找到系统安装器", "没有可用的系统安装器，请检查它是否已启用。");
            return;
        }
        view.setComponent(target);
        try {
            activity.startActivity(view);
        } catch (ActivityNotFoundException e) {
            info("无法打开安装器", "系统安装器不可用，请检查它是否已启用。");
        }
    }
}
