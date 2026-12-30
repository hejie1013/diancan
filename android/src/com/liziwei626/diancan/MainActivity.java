package com.liziwei626.diancan;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/**
 * Native Android shell. Catalogue browsing is served from bundled offline assets; cart,
 * orders, combo and account synchronization use the same HTTPS API as the website.
 * Notifications are driven by the server event stream, never by the local role alone.
 */
public class MainActivity extends Activity implements NativeOrders.Host {
    private static final String HOME = "https://liziwei626.github.io/diancan/";
    private static final String API = "https://diancan-live.hejieyanghomei520.workers.dev";
    private static final String CH_ADMIN = "admin_orders";
    private static final String CH_USER = "user_orders";
    private static final int REQ_NOTIFY = 1001;
    private static final String BUNDLE_VERSION = "2.2";

    private FrameLayout root;
    private WebView webView;
    private NativeOrders nativeOrders;
    private String nativePage;
    private String detailReturnPage;
    private String detailReturnOrder;
    private String currentWebUrl = "";
    private AlertDialog closeDialog;
    private String nativeOrderId;
    private String username;
    private String role = "user";
    private String token;
    private long expires;
    private String cursor;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService apiPool = Executors.newCachedThreadPool();
    private final AtomicBoolean eventBusy = new AtomicBoolean(false);
    private final OkHttpClient socketClient = new OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS).readTimeout(0, TimeUnit.MILLISECONDS).build();
    private WebSocket liveSocket;
    private long socketGeneration;
    private volatile boolean socketReady;
    private boolean polling;
    private boolean foreground = true;
    private boolean disposed;
    private AppUpdater updater;
    private AlertDialog closedDialog;
    private long sessionSerial = 1;
    private final java.util.Set<String> knownOrders = Collections.synchronizedSet(new java.util.HashSet<>());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        createChannels();
        root = new FrameLayout(this);
        setContentView(root);
        updater = new AppUpdater(this);
        buildBrowser();
        username = getSharedPreferences("diancan-account", MODE_PRIVATE).getString("username", null);
        role = getSharedPreferences("diancan-account", MODE_PRIVATE).getString("role", "user");
        token = getSharedPreferences("diancan-account", MODE_PRIVATE).getString("token", null);
        expires = getSharedPreferences("diancan-account", MODE_PRIVATE).getLong("expires", 0);
        if (token != null && expires > System.currentTimeMillis()) { connectLive(); pollEventsOnce(); }
        loadBrowser(HOME);
        requestNotificationPermissionIfNeeded();
        updater.check(false);
    }

    private void buildBrowser() {
        webView = new WebView(this);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " DiancanNativeApp/2.2");
        s.setBlockNetworkImage(false);
        webView.setBackgroundColor(0xfffffaf3);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url != null && (url.startsWith(HOME) || url.startsWith("file:///android_asset/"))) return false;
                if (url != null && url.startsWith(API + "/app/")) {
                    updater.check(true);
                    return true;
                }
                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); }
                catch (Exception ignored) { toast("没有可处理此链接的应用"); }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                currentWebUrl = url == null ? "" : url;
                if (!"recipe.html".equals(pageLeaf(currentWebUrl))) {
                    detailReturnPage = null;
                    detailReturnOrder = null;
                }
                // Native container can open a local cart/orders/admin page without a web round trip.
                injectSession(view);
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onJsAlert(WebView v, String url, String message, final JsResult result) {
                closeDialog = new AlertDialog.Builder(MainActivity.this).setMessage(message)
                        .setPositiveButton("确定", (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
            @Override public boolean onJsConfirm(WebView v, String url, String message, final JsResult result) {
                closeDialog = new AlertDialog.Builder(MainActivity.this).setMessage(message)
                        .setPositiveButton("确定", (d, w) -> result.confirm())
                        .setNegativeButton("取消", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
            @Override public boolean onJsPrompt(WebView v, String url, String message, String defaultValue, final JsPromptResult result) {
                final EditText input = new EditText(MainActivity.this);
                input.setText(defaultValue == null ? "" : defaultValue);
                closeDialog = new AlertDialog.Builder(MainActivity.this).setMessage(message).setView(input)
                        .setPositiveButton("确定", (d, w) -> result.confirm(input.getText().toString()))
                        .setNegativeButton("取消", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
        });
        webView.addJavascriptInterface(new WebBridge(), "DiancanNative");
        root.addView(webView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void loadBrowser(String url) {
        if (webView != null) webView.loadUrl(url);
    }
    private void injectSession(WebView view) {
        if (view == null || token == null) return;
        view.evaluateJavascript("(function(){try{window.DiancanApp&&window.DiancanApp.account(" + jsonString(sessionJson()) + ");}catch(e){}})();", null);
    }

    private String sessionJson() {
        try {
            JSONObject o = new JSONObject();
            if (username != null && token != null) {
                o.put("token", token); o.put("username", username); o.put("role", role);
                o.put("expires", expires); o.put("cursor", Long.parseLong(cursor == null ? "0" : cursor));
            }
            return o.toString();
        } catch (Exception e) { return "null"; }
    }

    private static String jsonString(String s) {
        return JSONObject.quote(s == null ? "null" : s);
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, REQ_NOTIFY);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NOTIFY) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                toast("通知权限已开启");
            } else {
                toast("未开启通知权限，订单通知将无法显示；仍可在订单页查看状态");
            }
        }
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT >= 26) {
            try {
                Class<?> nc = Class.forName("android.app.NotificationChannel");
                java.lang.reflect.Constructor<?> ctor = nc.getConstructor(String.class, CharSequence.class, int.class);
                Object adminCh = ctor.newInstance(CH_ADMIN, "管理员订单通知", 4);
                Object userCh = ctor.newInstance(CH_USER, "用户订单通知", 4);
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                java.lang.reflect.Method m = NotificationManager.class.getMethod("createNotificationChannel", nc);
                m.invoke(nm, adminCh); m.invoke(nm, userCh);
            } catch (Exception ignored) {}
        }
    }

    private void sendNotification(String channel, int id, String title, String text, String orderId, String page) {
        try {
            if (Build.VERSION.SDK_INT >= 33 &&
                    checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) return;
            Notification.Builder b;
            if (Build.VERSION.SDK_INT >= 26) {
                try { b = new Notification.Builder(this, channel); }
                catch (Exception e) { b = new Notification.Builder(this); }
            } else b = new Notification.Builder(this);
            Intent target = new Intent(this, MainActivity.class);
            target.putExtra("page", page);
            target.putExtra("order", orderId);
            target.setData(Uri.parse("diancan://order/" + Uri.encode(page) + "/" + Uri.encode(orderId)));
            int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
            b.setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle(title).setContentText(text)
                    .setAutoCancel(true).setDefaults(Notification.DEFAULT_ALL).setPriority(Notification.PRIORITY_HIGH)
                    .setOnlyAlertOnce(true)
                    .setContentIntent(PendingIntent.getActivity(this, orderId.hashCode() + channel.hashCode(), target, piFlags));
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            nm.notify(id, b.build());
        } catch (Exception ignored) {}
    }

    private void dispatchSessionEvent() {
        if (webView == null) return;
        webView.evaluateJavascript("(function(){try{window.DiancanApp&&window.DiancanApp.account(" + jsonString(sessionJson()) + ");}catch(e){}})();", null);
    }
    private void dispatchRefresh() {
        if (webView == null) return;
        webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('diancan:change',{detail:{kind:'refresh'}}));", null);
    }

    private void nativeView(String page, String orderId) {
        nativeView(page, orderId, false);
    }

    private void nativeView(String page, String orderId, boolean backFromDetail) {
        if ("cart".equals(page) || "orders".equals(page) || "admin".equals(page)) {
            String requestedOrder = orderId;
            if (backFromDetail && requestedOrder == null && detailReturnPage != null && page.equals(detailReturnPage)) {
                requestedOrder = detailReturnOrder;
            }
            boolean returningFromDetail = backFromDetail && "recipe.html".equals(pageLeaf(currentWebUrl)) &&
                    detailReturnPage != null && page.equals(detailReturnPage);
            detailReturnPage = null;
            detailReturnOrder = null;
            if (returningFromDetail && webView != null && webView.canGoBack()) webView.goBack();
            nativePagesHideWeb(true);
            nativePage = page; nativeOrderId = requestedOrder;
            View view = nativeOrders == null ? null : nativeOrders.resume(page, requestedOrder);
            if (view == null) {
                if (nativeOrders == null) nativeOrders = new NativeOrders(this, this);
                view = nativeOrders.show(page, requestedOrder);
            }
            if (view.getParent() == null) root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            view.setVisibility(View.VISIBLE);
            if (Build.VERSION.SDK_INT >= 28) view.setAccessibilityPaneTitle("admin".equals(page) ? "接单管理" : "cart".equals(page) ? "购物车" : "我的订单");
            return;
        }
        String previousNative = nativePage;
        String previousOrder = nativeOrderId;
        boolean keepNative = nativeOrders != null &&
                ("cart".equals(previousNative) || "orders".equals(previousNative) || "admin".equals(previousNative)) &&
                page != null && page.startsWith("recipe?id=");
        nativePage = null;
        if (!keepNative && nativeOrders != null) { nativeOrders.dispose(); nativeOrders = null; }
        String url;
        if (page == null || page.isEmpty() || "index".equals(page) || "home".equals(page) || "recipe".equals(page)) url = HOME;
        else if ("login".equals(page)) url = HOME + "login.html";
        else if ("combo".equals(page)) url = HOME + "combo.html";
        else if ("register".equals(page)) url = HOME + "register.html";
        else if (page.startsWith("recipe?id=") && page.substring(10).matches("\\d+")) {
            url = HOME + "recipe.html?id=" + page.substring(10);
            if ("cart".equals(previousNative) || "orders".equals(previousNative) || "admin".equals(previousNative)) {
                detailReturnPage = previousNative;
                detailReturnOrder = previousOrder;
                url += "&from=" + previousNative;
            }
        }
        else if (page.startsWith(HOME)) url = page;
        else if (page.startsWith("https://") || page.startsWith("http://")) {
            try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(page))); } catch (Exception e) { toast("没有可处理此链接的应用"); }
            return;
        } else url = HOME;
        nativePagesHideWeb(false);
        loadBrowser(url);
    }
    private static String pageLeaf(String url) {
        try {
            String path = Uri.parse(url == null ? "" : url).getPath();
            if (path == null) return "";
            int slash = path.lastIndexOf('/');
            return slash < 0 ? path : path.substring(slash + 1);
        } catch (Exception e) { return ""; }
    }
    private void showBrowser() {
        if (nativeOrders != null) nativeOrders.dispose();
        nativeOrders = null;
        nativePage = null;
        nativeOrderId = null;
        nativePagesHideWeb(false);
    }
    private void nativePagesHideWeb(boolean hide) {
        if (webView != null) webView.setVisibility(hide ? View.GONE : View.VISIBLE);
        for (int i = 1; i < root.getChildCount(); i++) {
            View v = root.getChildAt(i);
            if (!hide) v.setVisibility(View.GONE);
        }
    }

    // NativeOrders.Host implementation: execute on a worker thread, callback on UI thread.
    @Override
    public void api(String method, String path, JSONObject inputBody, NativeOrders.Reply cb) {
        if (!foreground) { main.post(() -> cb.done(null, "应用不在前台，请稍后重试")); return; }
        apiPool.execute(() -> {
            String err = null; Object value = null;
            try {
                if (!path.startsWith("/api/")) throw new Exception("请求地址无效");
                JSONObject body = inputBody == null ? null : new JSONObject(inputBody.toString());
                if (!"GET".equals(method) && body != null) {
                    body.put("request_id", uuid());
                    if (path.equals("/api/orders") || (path.startsWith("/api/cart/") && !"POST".equals(method))) {
                        if (body.optLong("version", -1) < 0) body.put("version", cartVersion());
                    }
                }
                value = request(method, path, body, true);
                if (value instanceof JSONObject) {
                    JSONObject result = (JSONObject) value;
                    if (path.startsWith("/api/cart") && result.has("version")) setCartVersion(result.getLong("version"));
                    if (path.equals("/api/orders") && "POST".equals(method)) setCartVersion(-1);
                }
            } catch (Exception e) { err = readable(e); }
            final Object result = value; final String error = err;
            main.post(() -> { if (!disposed) cb.done(result, error); });
        });
    }

    private long cartVersion() { return getSharedPreferences("diancan-account", MODE_PRIVATE).getLong("cartVersion", -1); }
    private void setCartVersion(long v) { getSharedPreferences("diancan-account", MODE_PRIVATE).edit().putLong("cartVersion", v).apply(); }

    private Object request(String method, String path, JSONObject body, boolean authorized) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(API + path).openConnection();
        try {
            c.setConnectTimeout(10000); c.setReadTimeout(16000); c.setRequestMethod(method);
            c.setInstanceFollowRedirects(false); c.setUseCaches(false);
            c.setRequestProperty("Accept", "application/json"); c.setRequestProperty("User-Agent", "DiancanNative/2.2");
            if (authorized && token != null) c.setRequestProperty("Authorization", "Bearer " + token);
            if (body != null) { c.setDoOutput(true); c.setRequestProperty("Content-Type", "application/json; charset=utf-8"); c.getOutputStream().write(body.toString().getBytes("UTF-8")); }
            int code = c.getResponseCode();
            InputStream s = code >= 400 ? c.getErrorStream() : c.getInputStream();
            StringBuilder out = new StringBuilder();
            if (s != null) try (BufferedReader r = new BufferedReader(new InputStreamReader(s, "UTF-8"))) {
                char[] buf = new char[2048]; int n; while ((n = r.read(buf)) != -1) { out.append(buf, 0, n); if (out.length() > 2000000) throw new Exception("服务返回内容过大"); }
            }
            Object j = null;
            try { if (out.length() > 0) j = new JSONTokener(out.toString()).nextValue(); } catch (Exception ignored) {}
            if (code == 401 && authorized) { main.post(this::clearSession); }
            if (code >= 400) {
                String msg = j instanceof JSONObject ? ((JSONObject) j).optString("detail", "请求失败") : "请求失败（" + code + "）";
                throw new ApiError(msg, code);
            }
            if (j == null) throw new Exception("服务返回格式异常");
            if (j instanceof JSONObject && ((JSONObject) j).has("data") && ((JSONObject) j).optBoolean("ok", false) && ((JSONObject) j).opt("data") != null) return ((JSONObject) j).opt("data");
            return j;
        } finally { c.disconnect(); }
    }

    private static final class ApiError extends Exception {
        final int code;
        ApiError(String m, int c) { super(m); code = c; }
    }
    private String readable(Throwable e) {
        if (e instanceof ApiError) return e.getMessage();
        if (e instanceof java.net.SocketTimeoutException) return "请求超时，请检查网络后重试";
        if (e instanceof java.net.UnknownHostException) return "网络不可用，请检查连接后重试";
        if (e instanceof java.io.IOException) return "网络连接中断，请重试";
        return e.getMessage() == null ? "请求失败，请重试" : e.getMessage();
    }

    private static String uuid() { return java.util.UUID.randomUUID().toString().replace("-", ""); }

    private void saveSession(JSONObject o) {
        if (o == null) { clearSession(); return; }
        token = o.optString("token", null); username = o.optString("username", null);
        role = o.optString("role", "user"); expires = o.optLong("expires", 0);
        cursor = o.optString("cursor", "0");
        if (token == null || token.isEmpty()) { clearSession(); return; }
        getSharedPreferences("diancan-account", MODE_PRIVATE).edit()
                .putString("token", token).putString("username", username).putString("role", role)
                .putLong("expires", expires).putString("cursor", cursor).putLong("cartVersion", -1).apply();
        sessionSerial++;
        knownOrders.clear();
        dispatchSessionEvent();
        connectLive();
        pollEventsOnce();
    }
    private synchronized void clearSession() {
        token = null; username = null; role = "user"; expires = 0; cursor = null; polling = false;
        getSharedPreferences("diancan-account", MODE_PRIVATE).edit().clear().apply();
        sessionSerial++;
        socketGeneration++;
        WebSocket ws = liveSocket; liveSocket = null; socketReady = false;
        if (ws != null) try { ws.close(1000, "signed out"); } catch (Exception ignored) {}
        knownOrders.clear();
        if (nativeOrders != null) { nativeOrders.dispose(); nativeOrders = null; }
        dispatchSessionEvent();
    }
    private void injectSessionIfReady() {
        if (webView == null || token == null) return;
        webView.evaluateJavascript("(function(){try{window.DiancanApp&&window.DiancanApp.account(" + jsonString(sessionJson()) + ");}catch(e){}})();", null);
    }

    private void connectLive() {
        if (!foreground || disposed || token == null || expires <= System.currentTimeMillis()) return;
        final long serial = ++socketGeneration;
        WebSocket old = liveSocket;
        if (old != null) try { old.cancel(); } catch (Exception ignored) {}
        socketReady = false;
        final String currentToken = token;
        Request request = new Request.Builder().url(API.replaceFirst("^https://", "wss://") + "/ws")
                .header("Origin", "https://liziwei626.github.io").build();
        WebSocket ws = socketClient.newWebSocket(request, new WebSocketListener() {
            @Override public void onOpen(WebSocket webSocket, Response response) { webSocket.send(currentToken); }
            @Override public void onMessage(WebSocket webSocket, String text) {
                if (serial != socketGeneration || webSocket != liveSocket) return;
                if ("ready".equals(text)) { socketReady = true; dispatchRefresh(); refreshNative(); }
                else if ("change".equals(text)) { dispatchRefresh(); refreshNative(); pollEventsOnce(); }
            }
            @Override public void onClosing(WebSocket webSocket, int code, String reason) { webSocket.close(1000, null); }
            @Override public void onClosed(WebSocket webSocket, int code, String reason) { reconnectSocket(serial, code); }
            @Override public void onFailure(WebSocket webSocket, Throwable t, Response response) { reconnectSocket(serial, -1); }
        });
        liveSocket = ws;
    }
    private void reconnectSocket(long serial, int code) {
        if (serial != socketGeneration || !foreground || disposed || token == null) return;
        socketReady = false;
        if (code == 4001) pollEventsOnce();
        main.removeCallbacks(reconnectRunnable);
        main.postDelayed(reconnectRunnable, 2000);
    }
    private final Runnable reconnectRunnable = new Runnable() {
        @Override public void run() {
            if (foreground && !disposed && token != null && !socketReady) connectLive();
        }
    };
    private void refreshNative() {
        final NativeOrders orders = nativeOrders;
        if (orders != null) main.post(() -> { if (orders == nativeOrders && !disposed) orders.refresh(); });
    }
    private void pollEventsOnce() {
        if (!foreground || disposed || token == null || !eventBusy.compareAndSet(false, true)) return;
        final long serial = sessionSerial;
        apiPool.execute(() -> {
            try {
                long since = cursor == null ? 0 : Long.parseLong(cursor);
                Object parsed = request("GET", "/api/events?after=" + since, null, true);
                if (!(parsed instanceof JSONObject) || serial != sessionSerial) return;
                JSONObject res = (JSONObject) parsed;
                JSONArray items = res.optJSONArray("items");
                if (res.has("cursor")) cursor = res.getString("cursor");
                getSharedPreferences("diancan-account", MODE_PRIVATE).edit().putString("cursor", cursor).apply();
                if (items != null) for (int i = 0; i < items.length(); i++) handleEvent(items.optJSONObject(i));
                if (items != null && items.length() > 0) { dispatchRefresh(); refreshNative(); }
                if ("admin".equals(role)) loadPendingForBadge();
            } catch (Exception ignored) {}
            finally { eventBusy.set(false); }
        });
    }

    private void loadPendingForBadge() {
        apiPool.execute(() -> {
            try {
                Object value = request("GET", "/api/admin/orders?status=pending", null, true);
                if (!(value instanceof JSONArray)) return;
                JSONArray arr = (JSONArray) value;
                // Notify the administrator for unseen pending orders as a foreground supplement.
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.getJSONObject(i);
                    if (o.optString("status").equals("pending")) notifyOrderOnce(o, true, "new");
                }
            } catch (Exception ignored) {}
        });
    }

    private void handleEvent(JSONObject e) {
        String kind = e.optString("kind");
        long oid = e.optLong("oid", 0); String status = e.optString("status", "");
        String owner = e.optString("username", "");
        if (("new".equals(kind) || "status".equals(kind)) && oid > 0) {
            if (("admin".equals(role) && "new".equals(kind)) || (username != null && username.equals(owner))) {
                // Fetch the authoritative order before showing a notification, so stale/forged event fields cannot notify wrong user.
                try {
                    Object res = request("GET", "admin".equals(role) ? "/api/admin/orders" : "/api/orders", null, true);
                    JSONArray arr = res instanceof JSONArray ? (JSONArray) res : null;
                    if (arr != null) for (int i = 0; i < arr.length(); i++) {
                        JSONObject o = arr.optJSONObject(i);
                        if (o == null || o.optLong("id") != oid) continue;
                        boolean forAdmin = "admin".equals(role) && "new".equals(kind) && "pending".equals(status);
                        boolean forOwner = username != null && username.equals(o.optString("username"));
                        if (forAdmin) notifyOrderOnce(o, true, kind);
                        else if (forOwner && "new".equals(kind)) notifyOrderOnce(o, false, kind);
                        else if (forOwner && "status".equals(kind)) notifyOrderOnce(o, false, kind);
                    }
                } catch (Exception ignored) {}
            }
        }
    }

    private void notifyOrderOnce(JSONObject o, boolean admin, String kind) {
        long id = o.optLong("id"); long version = o.optLong("version");
        String key = (admin ? "a:" : "u:") + id + ":" + version + ":" + kind;
        if (!knownOrders.add(key)) return;
        String title, text;
        if (admin) {
            title = "管理员：新订单待确认";
            JSONArray items = o.optJSONArray("items");
            text = "订单 #" + id + " · " + (items == null ? 0 : items.length()) + " 道菜，等待确认";
            sendNotification(CH_ADMIN, 2000 + (int) (id % 1000), title, text, String.valueOf(id), "admin");
        } else if ("new".equals(kind)) {
            title = "下单成功";
            text = "订单 #" + id + " · 已提交，等待管理员确认";
            sendNotification(CH_USER, 1000 + (int) (id % 1000), title, text, String.valueOf(id), "orders");
        } else {
            String status = o.optString("status");
            title = "订单状态更新";
            text = "订单 #" + id + " · " + ("confirmed".equals(status) ? "已确认" : "cancelled".equals(status) ? "已取消" : "待确认");
            sendNotification(CH_USER, 1000 + (int) (id % 1000), title, text, String.valueOf(id), "orders");
        }
    }

    @Override public void navigate(String page) {
        if ("back".equals(page)) { main.post(this::onBackPressed); return; }
        main.post(() -> nativeView(page, null));
    }
    @Override public void toast(String text) { main.post(() -> Toast.makeText(this, text, Toast.LENGTH_SHORT).show()); }
    @Override public void back() { main.post(this::onBackPressed); }

    // Keep Browser for catalogue/login and native views for live account operations.
    private class WebBridge {
        @JavascriptInterface public void account(final String raw) {
            main.post(() -> {
                try {
                    JSONObject o = (raw == null || raw.equals("null")) ? null : new JSONObject(raw);
                    if (o == null || o.optString("token", "").isEmpty()) {
                        // A fresh WebView has no localStorage yet. Never clear the native login
                        // just because that page loaded before the session was injected.
                    } else if (token == null || !o.optString("token").equals(token)) saveSession(o);
                    else { username = o.optString("username"); role = o.optString("role", role); }
                } catch (Exception ignored) {}
                if (webView != null) webView.evaluateJavascript("(function(){try{window.DiancanApp&&window.DiancanApp.account(" + jsonString(sessionJson()) + ");}catch(e){}})();", null);
            });
        }
        @JavascriptInterface public void logout() { main.post(MainActivity.this::clearSession); }
        @JavascriptInterface public void navigate(final String page, final String id) { MainActivity.this.navigate(page + (id == null ? "" : "?id=" + id)); }
        @JavascriptInterface public void openNative(final String page) { main.post(() -> nativeView(page, null)); }
        @JavascriptInterface public void openNativeBack(final String page) {
            main.post(() -> nativeView(page, null, true));
        }
        @JavascriptInterface public void checkUpdate() { main.post(() -> updater.check(true)); }
        @JavascriptInterface public void reply(final String key, final String payload) {
            main.post(() -> { if (webView != null) webView.evaluateJavascript("(function(){window.DiancanAppReply&&window.DiancanAppReply(" + jsonString(key) + "," + jsonString(payload) + ");})();", null); });
        }
        @JavascriptInterface public void toastMsg(final String text) { toast(text); }
    }

    private final Runnable pollRunnable = new Runnable() {
        @Override public void run() {
            if (!foreground || disposed) return;
            if (token != null && expires > System.currentTimeMillis()) {
                if (!socketReady) connectLive();
                pollEventsOnce();
                if (nativeOrders != null) nativeOrders.refresh();
            }
            main.postDelayed(this, 8000);
        }
    };
    private void handleLaunchIntent(Intent intent) {
        if (intent == null) return;
        String page = intent.getStringExtra("page");
        if (page == null) return;
        String order = intent.getStringExtra("order");
        intent.removeExtra("page");
        intent.removeExtra("order");
        if (token == null || expires <= System.currentTimeMillis()) loadBrowser(HOME + "login.html");
        else nativeView(page, order);
    }
    @Override public void onNewIntent(Intent intent) { super.onNewIntent(intent); setIntent(intent); handleLaunchIntent(intent); }
    @Override protected void onResume() {
        super.onResume(); foreground = true;
        if (updater != null) updater.onResume();
        if (token != null && expires > System.currentTimeMillis()) { connectLive(); pollEventsOnce(); }
        if (nativeOrders != null) nativeOrders.refresh();
        dispatchRefresh();
        main.removeCallbacks(pollRunnable);
        main.postDelayed(pollRunnable, 8000);
        handleLaunchIntent(getIntent());
    }
    @Override protected void onPause() {
        foreground = false;
        main.removeCallbacks(pollRunnable);
        main.removeCallbacks(reconnectRunnable);
        socketGeneration++;
        WebSocket ws = liveSocket; liveSocket = null; socketReady = false;
        if (ws != null) try { ws.close(1000, "background"); } catch (Exception ignored) {}
        super.onPause();
    }

    @Override public void onBackPressed() {
        if (nativePage != null) { showBrowser(); return; }
        if (detailReturnPage != null && "recipe.html".equals(pageLeaf(currentWebUrl))) {
            String page = detailReturnPage, order = detailReturnOrder;
            nativeView(page, order, true);
            return;
        }
        if (webView != null && webView.canGoBack()) webView.goBack(); else super.onBackPressed();
    }

    @Override protected void onDestroy() {
        disposed = true; polling = false; foreground = false;
        if (updater != null) updater.destroy();
        if (nativeOrders != null) nativeOrders.dispose();
        if (webView != null) { webView.stopLoading(); webView.destroy(); }
        socketGeneration++;
        WebSocket ws = liveSocket; liveSocket = null;
        if (ws != null) try { ws.close(1000, "destroyed"); } catch (Exception ignored) {}
        socketClient.dispatcher().executorService().shutdown();
        apiPool.shutdownNow();
        main.removeCallbacksAndMessages(null);
        if (closeDialog != null) closeDialog.dismiss();
        super.onDestroy();
    }
}
