package app.agenthub.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Bundle;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.view.ActionMode;
import android.view.Gravity;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.spec.ECGenParameterSpec;
import java.util.Base64;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.net.ssl.SSLException;

public final class MainActivity extends Activity {
    private static final String PREFS = "agent-hub-mobile";
    private static final String PREF_URL = "server-url";
    private static final String PREF_DEVICE_ID = "device-id";
    private static final String LANGUAGE_PREFIX = "interface-language:";
    private static final Set<String> INTERFACE_LANGUAGES = Set.of("ru", "en", "es", "fr", "de", "zh-Hans");
    private static final String KEY_ALIAS = "agent-hub-device-v1";
    private static final int MAX_RESPONSE_BYTES = 1024 * 1024;
    private static final long MAX_UPDATE_BYTES = 100L * 1024L * 1024L;
    private static final long UPDATE_CHECK_INTERVAL_MS = 5L * 60L * 1000L;
    private static final int REQUEST_IMAGE_CHOOSER = 1202;
    private static final int REQUEST_SAVE_RESOURCE = 1203;
    private static final int REQUEST_MICROPHONE = 1204;
    private static final int MAX_RESOURCE_BYTES = 20 * 1024 * 1024;
    private static final int MENU_ANNOTATE_SELECTION = 0x41485542;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private volatile String accessToken = "";
    private volatile boolean updateCheckInFlight = false;
    private volatile long lastUpdateCheckAt = 0L;
    private volatile String activeServerUrl = "";
    private String shownUpdateState = "";
    private WebView webView;
    private PermissionRequest pendingMicrophone;
    private ValueCallback<Uri[]> pendingFileChooser;
    private byte[] pendingResourceBytes;
    private String pendingResourceName = "attachment";
    private String pendingResourceType = "application/octet-stream";
    private final OnBackInvokedCallback backCallback = this::handleBackNavigation;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                backCallback
            );
        }
        String configuredUrl = getPreferences().getString(PREF_URL, normalizeUrl(BuildConfig.AGENT_HUB_URL));
        String deviceId = getPreferences().getString(PREF_DEVICE_ID, "");
        if (!configuredUrl.isBlank() && !deviceId.isBlank() && keyExists()) {
            showBusy(text(R.string.hub_connecting));
            authenticate(configuredUrl, deviceId, false);
        } else {
            showPairing(configuredUrl, "");
        }
    }

    @Override
    protected void onDestroy() {
        UpdateInstaller.pause(this);
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
        }
        denyPendingMicrophone();
        if (webView != null) {
            webView.removeJavascriptInterface("AgentHubAndroid");
            webView.destroy();
        }
        if (pendingFileChooser != null) {
            pendingFileChooser.onReceiveValue(null);
            pendingFileChooser = null;
        }
        pendingResourceBytes = null;
        UpdateInstallWork.cancelReturned(worker.shutdownNow());
        super.onDestroy();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQUEST_MICROPHONE || pendingMicrophone == null) return;
        PermissionRequest request = pendingMicrophone;
        pendingMicrophone = null;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED
                && sameOrigin(Uri.parse(activeServerUrl), request.getOrigin())) {
            request.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
        } else {
            request.deny();
        }
    }

    private void denyPendingMicrophone() {
        if (pendingMicrophone != null) {
            pendingMicrophone.deny();
            pendingMicrophone = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_IMAGE_CHOOSER) {
            ValueCallback<Uri[]> callback = pendingFileChooser;
            pendingFileChooser = null;
            if (callback != null) callback.onReceiveValue(selectedFiles(resultCode, data));
            return;
        }
        if (requestCode == REQUEST_SAVE_RESOURCE) {
            byte[] bytes = pendingResourceBytes;
            pendingResourceBytes = null;
            if (resultCode == Activity.RESULT_OK && data != null && data.getData() != null && bytes != null) {
                Uri target = data.getData();
                worker.execute(() -> {
                    try (OutputStream output = getContentResolver().openOutputStream(target, "w")) {
                        if (output == null) throw new IllegalStateException(text(R.string.hub_file_write_unavailable));
                        output.write(bytes);
                        output.flush();
                        runOnUiThread(() -> Toast.makeText(this, text(R.string.hub_file_saved), Toast.LENGTH_SHORT).show());
                    } catch (Exception error) {
                        runOnUiThread(() -> Toast.makeText(this, text(R.string.hub_file_save_failed), Toast.LENGTH_LONG).show());
                    }
                });
            }
            return;
        }
        if (requestCode == UpdateInstaller.SOURCE_PERMISSION) {
            try { UpdateInstaller.sourcePermissionResult(this); }
            catch (Exception error) { UpdateInstaller.diagnostic("SOURCE_PERMISSION_RESULT_UNAVAILABLE"); }
        }
        if (requestCode >= 4096) UpdateInstaller.externalResult(this, requestCode, resultCode);
    }

    @Override
    public void onBackPressed() {
        handleBackNavigation();
    }

    private void handleBackNavigation() {
        if (webView != null) {
            webView.evaluateJavascript(
                "Boolean(window.AgentHub && window.AgentHub.navigateBack && window.AgentHub.navigateBack())",
                handled -> {
                    if ("true".equalsIgnoreCase(String.valueOf(handled))) return;
                    runOnUiThread(this::finishBackNavigation);
                }
            );
            return;
        }
        finishBackNavigation();
    }

    private void finishBackNavigation() {
        // Agent Hub owns navigation inside its single WebView. At the task
        // list root a system edge-back is a no-op instead of closing the app
        // or navigating to an authentication/bootstrap document.
        if (webView != null) return;
        finish();
    }

    private android.content.SharedPreferences getPreferences() {
        return getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static String interfaceText(Context context, int label) {
        android.content.SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String url = prefs.getString(PREF_URL, "");
        String language = prefs.getString(LANGUAGE_PREFIX + url, "ru");
        android.content.res.Configuration config = new android.content.res.Configuration(context.getResources().getConfiguration());
        config.setLocale(Locale.forLanguageTag(language));
        return context.createConfigurationContext(config).getString(label);
    }

    private String text(int label) {
        return interfaceText(this, label);
    }

    private void showBusy(String text) {
        LinearLayout root = screen();
        ProgressBar progress = new ProgressBar(this);
        TextView label = label(text, 17);
        label.setGravity(Gravity.CENTER);
        root.setGravity(Gravity.CENTER);
        root.addView(progress);
        root.addView(label, margins(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0, 24, 0, 0));
        setContentView(root);
    }

    private void showPairing(String currentUrl, String error) {
        denyPendingMicrophone();
        LinearLayout root = screen();
        root.setPadding(dp(28), dp(40), dp(28), dp(28));
        TextView title = label("Agent Hub", 28);
        title.setTextColor(Color.rgb(141, 221, 203));
        root.addView(title);
        TextView hint = label(text(R.string.hub_add_trusted_device), 17);
        root.addView(hint, margins(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0, 8, 0, 24));

        EditText url = input(text(R.string.hub_hub_address), currentUrl);
        EditText code = input(text(R.string.hub_pair_code), "");
        root.addView(url);
        root.addView(code, margins(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0, 12, 0, 0));

        TextView errorView = label(error, 14);
        errorView.setTextColor(Color.rgb(255, 139, 139));
        errorView.setVisibility(error.isBlank() ? View.GONE : View.VISIBLE);
        root.addView(errorView, margins(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0, 14, 0, 0));

        Button pair = new Button(this);
        pair.setText(text(R.string.hub_add_phone));
        pair.setAllCaps(false);
        pair.setOnClickListener(view -> {
            String serverUrl = normalizeUrl(url.getText().toString());
            String pairingCode = code.getText().toString().trim();
            if (serverUrl.isBlank() || pairingCode.isBlank()) {
                errorView.setText(text(R.string.hub_address_and_code));
                errorView.setVisibility(View.VISIBLE);
                return;
            }
            showBusy(text(R.string.hub_pairing));
            pair(serverUrl, pairingCode);
        });
        root.addView(pair, margins(ViewGroup.LayoutParams.MATCH_PARENT, dp(52), 0, 22, 0, 0));
        setContentView(root);
    }

    private void pair(String serverUrl, String pairingCode) {
        worker.execute(() -> {
            try {
                ensureKey();
                JSONObject request = new JSONObject()
                    .put("code", pairingCode)
                    .put("name", android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL)
                    .put("platform", "Android " + android.os.Build.VERSION.RELEASE)
                    .put("publicKey", publicKey());
                JSONObject response = post(serverUrl + "/api/device/pair", request);
                String deviceId = response.getJSONObject("device").getString("id");
                getPreferences().edit()
                    .putString(PREF_URL, serverUrl)
                    .putString(PREF_DEVICE_ID, deviceId)
                    .apply();
                authenticate(serverUrl, deviceId, true);
            } catch (Exception error) {
                runOnUiThread(() -> showPairing(serverUrl, readableError(error)));
            }
        });
    }

    private void authenticate(String serverUrl, String deviceId, boolean alreadyOnWorker) {
        Runnable operation = () -> {
            try {
                JSONObject challenge = post(serverUrl + "/api/device/challenge", new JSONObject().put("deviceId", deviceId));
                String challengeId = challenge.getString("challengeId");
                String challengeValue = challenge.getString("challenge");
                // The server origin is signed as well, so this signature cannot be
                // relayed to a different Agent Hub endpoint.
                String message = String.join(
                    "\n",
                    "agent-hub-device-session-v2",
                    serverUrl,
                    deviceId,
                    challengeId,
                    challengeValue
                );
                JSONObject session = post(serverUrl + "/api/device/session", new JSONObject()
                    .put("deviceId", deviceId)
                    .put("challengeId", challengeId)
                    .put("signature", sign(message)));
                accessToken = session.getString("token");
                storeSessionCookie(serverUrl, accessToken);
                runOnUiThread(() -> {
                    showHub(serverUrl);
                    checkForUpdate(serverUrl, true);
                });
            } catch (Exception error) {
                accessToken = "";
                storeSessionCookie(serverUrl, "");
                runOnUiThread(() -> showPairing(serverUrl, readableError(error)));
            }
        };
        if (alreadyOnWorker) operation.run(); else worker.execute(operation);
    }

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    private void showHub(String serverUrl) {
        denyPendingMicrophone();
        activeServerUrl = serverUrl;
        webView = new AgentHubWebView(this);
        webView.setBackgroundColor(Color.rgb(7, 17, 22));
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        webView.getSettings().setAllowFileAccess(false);
        // File-system paths stay disabled. Content access is required only for
        // image URIs explicitly selected through Android's document picker.
        webView.getSettings().setAllowContentAccess(true);
        webView.getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        if (android.os.Build.VERSION.SDK_INT >= 26) webView.getSettings().setSafeBrowsingEnabled(true);
        webView.addJavascriptInterface(new DeviceAuthBridge(), "AgentHubAndroid");
        Uri trustedOrigin = Uri.parse(serverUrl);
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                if (!sameOrigin(trustedOrigin, request.getOrigin())
                        || !sameOrigin(Uri.parse(activeServerUrl), request.getOrigin())
                        || request.getResources().length != 1
                        || !PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(request.getResources()[0])) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
                } else if (pendingMicrophone != null) {
                    request.deny();
                } else {
                    pendingMicrophone = request;
                    requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, REQUEST_MICROPHONE);
                }
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (pendingMicrophone == request) pendingMicrophone = null;
            }

            @Override
            public boolean onShowFileChooser(
                WebView view,
                ValueCallback<Uri[]> callback,
                FileChooserParams params
            ) {
                if (pendingFileChooser != null) pendingFileChooser.onReceiveValue(null);
                pendingFileChooser = callback;
                Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("image/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(picker, REQUEST_IMAGE_CHOOSER);
                    return true;
                } catch (ActivityNotFoundException error) {
                    pendingFileChooser = null;
                    callback.onReceiveValue(null);
                    Toast.makeText(MainActivity.this, text(R.string.hub_image_picker_unavailable), Toast.LENGTH_LONG).show();
                    return false;
                }
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                if (sameOrigin(trustedOrigin, target)) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, target));
                } catch (ActivityNotFoundException ignored) {
                    // No external browser is available.
                }
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (sameOrigin(trustedOrigin, request.getUrl())) return null;
                return new WebResourceResponse(
                    "text/plain",
                    "UTF-8",
                    403,
                    "Blocked",
                    java.util.Map.of("Cache-Control", "no-store"),
                    new java.io.ByteArrayInputStream(new byte[0])
                );
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, android.net.http.SslError error) {
                handler.cancel();
                showPairing(serverUrl, text(R.string.hub_certificate_failed));
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showPairing(serverUrl, text(R.string.hub_hub_unavailable));
            }
        });
        setHubContentView();
        webView.loadUrl(serverUrl);
    }

    private void setHubContentView() {
        if (Build.VERSION.SDK_INT < 35) {
            setContentView(webView);
            return;
        }
        FrameLayout content = new FrameLayout(this);
        content.setBackgroundColor(Color.rgb(7, 17, 22));
        content.addView(webView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // WebView M139+ exposes the keyboard by resizing the visual viewport.
        // Older providers need native IME padding to keep the composer visible.
        int viewportInsets = WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
            | (webViewResizesForKeyboard() ? 0 : WindowInsets.Type.ime());
        content.setOnApplyWindowInsetsListener((view, insets) -> {
            Insets viewport = insets.getInsets(viewportInsets);
            view.setPadding(viewport.left, viewport.top, viewport.right, viewport.bottom);
            // Keep dispatching changes, but only apply each inset once.
            return new WindowInsets.Builder(insets).setInsets(viewportInsets, Insets.NONE).build();
        });
        setContentView(content);
        content.requestApplyInsets();
    }

    private static boolean webViewResizesForKeyboard() {
        PackageInfo provider = WebView.getCurrentWebViewPackage();
        String version = provider == null ? null : provider.versionName;
        if (version == null) return false;
        int separator = version.indexOf('.');
        try {
            return Integer.parseInt(separator < 0 ? version : version.substring(0, separator)) >= 139;
        } catch (NumberFormatException ignored) {
            return false;
        }
    }

    private Uri[] selectedFiles(int resultCode, Intent data) {
        if (resultCode != Activity.RESULT_OK || data == null) return null;
        ClipData clip = data.getClipData();
        if (clip != null) {
            Uri[] values = new Uri[clip.getItemCount()];
            for (int index = 0; index < clip.getItemCount(); index++) {
                values[index] = clip.getItemAt(index).getUri();
            }
            return values;
        }
        Uri single = data.getData();
        return single == null ? null : new Uri[] {single};
    }

    private final class AgentHubWebView extends WebView {
        AgentHubWebView(Context context) {
            super(context);
        }

        private ActionMode.Callback withAnnotationAction(ActionMode.Callback original) {
            return new ActionMode.Callback2() {
                private void ensureAnnotationAction(Menu menu) {
                    if (menu.findItem(MENU_ANNOTATE_SELECTION) != null) return;
                    MenuItem annotation = menu.add(
                        Menu.NONE,
                        MENU_ANNOTATE_SELECTION,
                        Menu.CATEGORY_SECONDARY,
                        text(R.string.hub_quote)
                    );
                    annotation.setShowAsAction(
                        MenuItem.SHOW_AS_ACTION_ALWAYS | MenuItem.SHOW_AS_ACTION_WITH_TEXT
                    );
                }

                @Override
                public boolean onCreateActionMode(ActionMode mode, Menu menu) {
                    boolean created = original.onCreateActionMode(mode, menu);
                    if (created) ensureAnnotationAction(menu);
                    return created;
                }

                @Override
                public boolean onPrepareActionMode(ActionMode mode, Menu menu) {
                    boolean prepared = original.onPrepareActionMode(mode, menu);
                    ensureAnnotationAction(menu);
                    return prepared;
                }

                @Override
                public boolean onActionItemClicked(ActionMode mode, MenuItem item) {
                    if (item.getItemId() == MENU_ANNOTATE_SELECTION) {
                        evaluateJavascript(
                            "Boolean(window.AgentHub && window.AgentHub.addSelectedAnnotation && window.AgentHub.addSelectedAnnotation())",
                            null
                        );
                        mode.finish();
                        return true;
                    }
                    return original.onActionItemClicked(mode, item);
                }

                @Override
                public void onDestroyActionMode(ActionMode mode) {
                    original.onDestroyActionMode(mode);
                }

                @Override
                public void onGetContentRect(ActionMode mode, View view, Rect outRect) {
                    if (original instanceof ActionMode.Callback2) {
                        ((ActionMode.Callback2) original).onGetContentRect(mode, view, outRect);
                    } else {
                        outRect.set(0, 0, view.getWidth(), view.getHeight());
                    }
                }
            };
        }

        @Override
        public ActionMode startActionMode(ActionMode.Callback callback) {
            return super.startActionMode(withAnnotationAction(callback));
        }

        @Override
        public ActionMode startActionMode(ActionMode.Callback callback, int type) {
            return super.startActionMode(withAnnotationAction(callback), type);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        UpdateInstaller.onActivityResume(this);
        if (!activeServerUrl.isBlank() && !accessToken.isBlank()) checkForUpdate(activeServerUrl, false);
    }

    @Override
    protected void onPause() {
        UpdateInstaller.pause(this);
        super.onPause();
    }

    private boolean sameOrigin(Uri left, Uri right) {
        return "https".equalsIgnoreCase(right.getScheme())
            && left.getHost() != null
            && left.getHost().equalsIgnoreCase(right.getHost())
            && effectivePort(left) == effectivePort(right);
    }

    private int effectivePort(Uri uri) {
        return uri.getPort() == -1 ? 443 : uri.getPort();
    }

    private synchronized void checkForUpdate(String serverUrl, boolean force) {
        long now = System.currentTimeMillis();
        if (updateCheckInFlight || serverUrl.isBlank() || accessToken.isBlank()) return;
        if (!force && now - lastUpdateCheckAt < UPDATE_CHECK_INTERVAL_MS) return;
        try { if (UpdateInstaller.blocksCheck(this)) return; }
        catch (Exception error) { UpdateInstaller.diagnostic("RECEIPT_UNREADABLE"); return; }
        updateCheckInFlight = true;
        lastUpdateCheckAt = now;
        String checkId = java.util.UUID.randomUUID().toString();
        worker.execute(() -> {
            try {
                UpdateInstaller.checkStage(this, checkId, "MANIFEST");
                JSONObject manifest = getJson(serverUrl + "/api/mobile/update");
                int versionCode = manifest.getInt("versionCode");
                if (versionCode <= BuildConfig.VERSION_CODE || !UpdateInstaller.needsVersion(this, versionCode)) {
                    UpdateInstaller.checkStage(this, checkId, "NO_NEW_TARGET");
                    return;
                }
                String versionName = manifest.getString("versionName").trim();
                if (!MobileVersion.allowsUpgrade(BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE, versionName, versionCode)) return;
                String expectedHash = manifest.getString("sha256").trim().toLowerCase();
                long expectedBytes = manifest.getLong("bytes");
                String downloadPath = manifest.getString("downloadUrl").trim();
                if (
                    versionName.isEmpty()
                    || !expectedHash.matches("[a-f0-9]{64}")
                    || expectedBytes < 1 || expectedBytes > MAX_UPDATE_BYTES
                    || !"/api/mobile/update.apk".equals(downloadPath)
                ) {
                    throw new IllegalStateException("Некорректный manifest обновления.");
                }
                URL hub = new URL(serverUrl);
                URL download = new URL(hub, downloadPath);
                if (!sameOrigin(hub, download)) throw new SSLException("Источник обновления не доверен.");
                UpdateInstaller.checkStage(this, checkId, "DOWNLOAD");
                File apk = downloadVerifiedUpdate(download, versionCode, expectedBytes, expectedHash);
                UpdateInstaller.prepare(this, apk, versionCode, expectedBytes, expectedHash);
                UpdateInstaller.checkVerified(this, checkId, versionCode, expectedHash);
                if (isFinishing() || isDestroyed()) return;
                runOnUiThread(() -> UpdateInstaller.resume(this));
            } catch (Exception error) {
                // Diagnostics are bounded; raw transport errors may contain private URLs or credentials.
                UpdateInstaller.diagnostic("CHECK_OR_DOWNLOAD_" + UpdateInstaller.reason(error));
                UpdateInstaller.checkStage(this, checkId, "FAILED_" + UpdateInstaller.reason(error));
            } finally {
                updateCheckInFlight = false;
            }
        });
    }

    private File downloadVerifiedUpdate(
        URL download,
        int versionCode,
        long expectedBytes,
        String expectedHash
    ) throws Exception {
        File directory = new File(getCacheDir(), "updates");
        if (!directory.isDirectory() && !directory.mkdirs()) {
            throw new IllegalStateException("Не удалось подготовить каталог обновления.");
        }
        File temporary = new File(directory, "AgentHub-Mobile-" + versionCode + ".apk.tmp");
        File target = new File(directory, "AgentHub-Mobile-" + versionCode + ".apk");
        HttpURLConnection connection = trustedGet(download);
        try {
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) throw new IllegalStateException("HTTP_" + status);
            long advertisedBytes = connection.getContentLengthLong();
            if (advertisedBytes != -1 && advertisedBytes != expectedBytes) {
                throw new IllegalStateException("Размер APK не совпадает с manifest.");
            }
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long total = 0;
            try (
                InputStream input = connection.getInputStream();
                FileOutputStream output = new FileOutputStream(temporary, false)
            ) {
                byte[] buffer = new byte[32 * 1024];
                for (int count; (count = input.read(buffer)) != -1;) {
                    total += count;
                    if (total > expectedBytes || total > MAX_UPDATE_BYTES) {
                        throw new IllegalStateException("APK больше заявленного размера.");
                    }
                    digest.update(buffer, 0, count);
                    output.write(buffer, 0, count);
                }
                output.getFD().sync();
            }
            if (total != expectedBytes || !expectedHash.equals(hex(digest.digest()))) {
                throw new IllegalStateException("SHA-256 APK не совпадает с manifest.");
            }
            if (target.exists() && !target.delete()) {
                throw new IllegalStateException("Не удалось заменить старое обновление.");
            }
            if (!temporary.renameTo(target)) {
                throw new IllegalStateException("Не удалось сохранить обновление.");
            }
            return target;
        } finally {
            connection.disconnect();
            if (temporary.exists() && !temporary.delete()) temporary.deleteOnExit();
        }
    }

    void runUpdateWorker(Runnable operation) { worker.execute(operation); }

    private synchronized void restoreUpdateArtifact(UpdateInstallState state) {
        if (updateCheckInFlight || activeServerUrl.isBlank() || accessToken.isBlank()) return;
        updateCheckInFlight = true;
        String server = activeServerUrl;
        worker.execute(() -> {
            try {
                // Restore only the original bytes. A changed same-version server artifact cannot replace this identity.
                URL origin = new URL(server);
                URL download = new URL(origin, "/api/mobile/update.apk");
                if (!sameOrigin(origin, download)) throw new SSLException("Untrusted update origin");
                downloadVerifiedUpdate(download, state.version, state.bytes, state.sha256);
                UpdateInstaller.artifactRestored(this, state);
                runOnUiThread(() -> { shownUpdateState = ""; UpdateInstaller.resume(this); });
            } catch (Exception error) {
                UpdateInstaller.diagnostic("RESTORE_" + UpdateInstaller.reason(error));
                runOnUiThread(() -> Toast.makeText(this,
                    "Не удалось загрузить исходный APK. Новая установка не запущена; получи согласованный APK у владельца Hub.", Toast.LENGTH_LONG).show());
            } finally { updateCheckInFlight = false; }
        });
    }

    void showUpdateState(UpdateInstallState state) {
        String key = state.id + ":" + state.stage + ":" + state.code;
        if (isFinishing() || isDestroyed() || shownUpdateState.equals(key)) return;
        shownUpdateState = key;
        if (state.stage == UpdateInstallState.Stage.SUCCESS) return;
        if (state.stage == UpdateInstallState.Stage.READY && Build.VERSION.SDK_INT >= 31
            && getPackageManager().canRequestPackageInstalls()) {
            UpdateInstaller.request(this, state.id, false);
            return;
        }
        AlertDialog.Builder dialog = new AlertDialog.Builder(this)
            .setTitle(text(R.string.hub_update_title))
            .setNegativeButton(text(R.string.hub_later), null)
            .setNeutralButton(text(R.string.hub_copy_diagnostics), (item, which) -> {
                android.content.ClipboardManager clipboard = getSystemService(android.content.ClipboardManager.class);
                clipboard.setPrimaryClip(ClipData.newPlainText("Agent Hub update", state.diagnostic(Build.VERSION.SDK_INT)));
                Toast.makeText(this, text(R.string.hub_diagnostics_copied), Toast.LENGTH_SHORT).show();
            });
        switch (state.stage) {
            case READY:
                dialog.setMessage(text(R.string.hub_apk_verified))
                    .setPositiveButton(text(R.string.hub_install), (item, which) -> requestUpdateFromDialog(key, state.id, false));
                break;
            case PERMISSION:
                dialog.setMessage(text(R.string.hub_install_permission))
                    .setPositiveButton(text(R.string.hub_continue_action), (item, which) -> requestUpdateFromDialog(key, state.id, state.external));
                break;
            case USER_ACTION:
                dialog.setMessage(text(R.string.hub_installer_waiting))
                    .setPositiveButton(text(R.string.hub_confirm), (item, which) -> UpdateInstaller.openConfirmation(this, state.id));
                break;
            case FAILED:
                String failure = state.status > 0 ? text(R.string.hub_update_rejected) : text(R.string.hub_update_preparation_failed);
                if ("ACTIVITY_NOT_VISIBLE".equals(state.code)) {
                    failure = text(R.string.hub_minimized);
                }
                dialog.setMessage(failure
                    + text(R.string.hub_open_verified_apk))
                    .setPositiveButton(text(R.string.hub_open_apk), (item, which) -> requestUpdateFromDialog(key, state.id, true));
                if (state.code.matches("APK_(PATH|SIZE|HASH|PARSE)")) {
                    dialog.setPositiveButton(text(R.string.hub_download_apk), (item, which) -> restoreUpdateArtifact(state));
                }
                break;
            default:
                dialog.setMessage("Результат установки пока неизвестен. Повторная установка автоматически не запускается. "
                    + "Вернись после завершения системной установки. Если она не завершилась — скопируй диагностику; не удаляй приложение.");
                if (!state.external && state.session >= 0) {
                    dialog.setPositiveButton(text(R.string.hub_cancel_install), (item, which) -> new AlertDialog.Builder(this)
                        .setMessage(text(R.string.hub_cancel_update_prompt))
                        .setNegativeButton(text(R.string.hub_keep), null)
                        .setPositiveButton(text(R.string.hub_cancel), (confirm, button) -> UpdateInstaller.cancelOwnedSession(this, state.id)).show());
                }
        }
        dialog.show();
    }

    private void requestUpdateFromDialog(String displayedKey, String operationId, boolean external) {
        // The button dismisses this dialog; the original receipt may need to be shown again unchanged.
        if (shownUpdateState.equals(displayedKey)) shownUpdateState = "";
        UpdateInstaller.request(this, operationId, external);
    }

    private JSONObject getJson(String endpoint) throws Exception {
        URL url = new URL(endpoint);
        HttpURLConnection connection = trustedGet(url);
        try {
            int status = connection.getResponseCode();
            InputStream input = status >= 200 && status < 300
                ? connection.getInputStream()
                : connection.getErrorStream();
            JSONObject result = new JSONObject(new String(readBounded(input), StandardCharsets.UTF_8));
            if (status < 200 || status >= 300) {
                throw new IllegalStateException(result.optString("error", "HTTP " + status));
            }
            return result;
        } finally {
            connection.disconnect();
        }
    }

    private HttpURLConnection trustedGet(URL url) throws Exception {
        if (!"https".equalsIgnoreCase(url.getProtocol())) throw new SSLException("Разрешён только HTTPS.");
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(15_000);
        connection.setReadTimeout(60_000);
        connection.setRequestProperty("Authorization", "device " + accessToken);
        connection.setRequestProperty("Accept-Encoding", "identity");
        return connection;
    }

    private boolean sameOrigin(URL left, URL right) {
        return "https".equalsIgnoreCase(right.getProtocol())
            && left.getHost().equalsIgnoreCase(right.getHost())
            && effectivePort(left) == effectivePort(right);
    }

    private int effectivePort(URL url) {
        return url.getPort() == -1 ? url.getDefaultPort() : url.getPort();
    }

    private String hex(byte[] value) {
        StringBuilder result = new StringBuilder(value.length * 2);
        for (byte item : value) result.append(String.format(java.util.Locale.ROOT, "%02x", item & 0xff));
        return result.toString();
    }

    private void ensureKey() throws Exception {
        if (keyExists()) return;
        KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY
        )
            .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .setUserAuthenticationRequired(false)
            .build();
        generator.initialize(spec);
        generator.generateKeyPair();
    }

    private boolean keyExists() {
        try {
            KeyStore store = KeyStore.getInstance("AndroidKeyStore");
            store.load(null);
            return store.containsAlias(KEY_ALIAS);
        } catch (Exception ignored) {
            return false;
        }
    }

    private String publicKey() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        Certificate certificate = store.getCertificate(KEY_ALIAS);
        if (certificate == null) throw new IllegalStateException("Ключ устройства не найден.");
        return base64Url(certificate.getPublicKey().getEncoded());
    }

    private String sign(String value) throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        Signature signature = Signature.getInstance("SHA256withECDSA");
        signature.initSign((java.security.PrivateKey) store.getKey(KEY_ALIAS, null));
        signature.update(value.getBytes(StandardCharsets.UTF_8));
        return base64Url(derToP1363(signature.sign()));
    }

    private byte[] derToP1363(byte[] der) {
        int[] cursor = {0};
        if (readByte(der, cursor) != 0x30) throw new IllegalArgumentException("Invalid ECDSA signature");
        readLength(der, cursor);
        byte[] result = new byte[64];
        readInteger(der, cursor, result, 0);
        readInteger(der, cursor, result, 32);
        return result;
    }

    private void readInteger(byte[] der, int[] cursor, byte[] result, int offset) {
        if (readByte(der, cursor) != 0x02) throw new IllegalArgumentException("Invalid ECDSA integer");
        int length = readLength(der, cursor);
        while (length > 32 && der[cursor[0]] == 0) {
            cursor[0]++;
            length--;
        }
        if (length > 32 || cursor[0] + length > der.length) throw new IllegalArgumentException("Invalid ECDSA integer");
        System.arraycopy(der, cursor[0], result, offset + 32 - length, length);
        cursor[0] += length;
    }

    private int readLength(byte[] der, int[] cursor) {
        int value = readByte(der, cursor);
        if ((value & 0x80) == 0) return value;
        int count = value & 0x7f;
        if (count < 1 || count > 2) throw new IllegalArgumentException("Invalid DER length");
        int length = 0;
        for (int index = 0; index < count; index++) length = (length << 8) | readByte(der, cursor);
        return length;
    }

    private int readByte(byte[] bytes, int[] cursor) {
        if (cursor[0] >= bytes.length) throw new IllegalArgumentException("Invalid DER value");
        return bytes[cursor[0]++] & 0xff;
    }

    private JSONObject post(String endpoint, JSONObject payload) throws Exception {
        URL url = new URL(endpoint);
        if (!"https".equalsIgnoreCase(url.getProtocol())) throw new SSLException("Разрешён только HTTPS.");
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(15_000);
        connection.setReadTimeout(30_000);
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        byte[] body = payload.toString().getBytes(StandardCharsets.UTF_8);
        connection.setFixedLengthStreamingMode(body.length);
        try (OutputStream output = connection.getOutputStream()) {
            output.write(body);
        }
        int status = connection.getResponseCode();
        InputStream input = status >= 200 && status < 300 ? connection.getInputStream() : connection.getErrorStream();
        byte[] response = readBounded(input);
        JSONObject result = new JSONObject(new String(response, StandardCharsets.UTF_8));
        if (status < 200 || status >= 300) throw new IllegalStateException(result.optString("error", "HTTP " + status));
        return result;
    }

    private byte[] readBounded(InputStream input) throws Exception {
        if (input == null) return "{}".getBytes(StandardCharsets.UTF_8);
        try (input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int total = 0;
            for (int count; (count = input.read(buffer)) != -1;) {
                total += count;
                if (total > MAX_RESPONSE_BYTES) throw new IllegalStateException("Слишком большой ответ сервера.");
                output.write(buffer, 0, count);
            }
            return output.toByteArray();
        }
    }

    private String readableError(Exception error) {
        String message = error.getMessage();
        return message == null || message.isBlank() ? text(R.string.hub_pair_failed) : message;
    }

    private String base64Url(byte[] value) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(value);
    }

    /**
     * Hands the device session to the WebView as an HttpOnly cookie. Page scripts
     * cannot read it, so a first-party scripting flaw cannot export the session.
     */
    private void storeSessionCookie(String serverUrl, String token) {
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setCookie(
            serverUrl,
            token.isBlank()
                ? "agent_hub_device=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0"
                : "agent_hub_device=" + token + "; Path=/; Secure; HttpOnly; SameSite=Strict"
        );
        cookies.flush();
    }

    private String normalizeUrl(String value) {
        String normalized = value == null ? "" : value.trim();
        while (normalized.endsWith("/")) normalized = normalized.substring(0, normalized.length() - 1);
        try {
            URL url = new URL(normalized);
            if (
                !"https".equalsIgnoreCase(url.getProtocol())
                || url.getHost().isBlank()
                || url.getUserInfo() != null
                || url.getQuery() != null
                || url.getRef() != null
                || !(url.getPath().isEmpty() || "/".equals(url.getPath()))
            ) return "";
            return url.getProtocol() + "://" + url.getAuthority();
        } catch (Exception ignored) {
            return "";
        }
    }

    private LinearLayout screen() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.rgb(7, 17, 22));
        return root;
    }

    private TextView label(String text, int sizeSp) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextColor(Color.rgb(225, 235, 237));
        view.setTextSize(sizeSp);
        return view;
    }

    private EditText input(String hint, String text) {
        EditText input = new EditText(this);
        input.setHint(hint);
        input.setHintTextColor(Color.rgb(115, 137, 141));
        input.setTextColor(Color.WHITE);
        input.setText(text);
        input.setSingleLine(true);
        return input;
    }

    private LinearLayout.LayoutParams margins(int width, int height, int left, int top, int right, int bottom) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(width, height);
        params.setMargins(dp(left), dp(top), dp(right), dp(bottom));
        return params;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    public final class DeviceAuthBridge {
        // The session token is deliberately not exposed here: the WebView carries
        // it as an HttpOnly cookie that page scripts cannot read.

        @JavascriptInterface
        public String getDeviceId() {
            return getPreferences().getString(PREF_DEVICE_ID, "");
        }

        @JavascriptInterface
        public void onHubRestarted(String releaseId) {
            runOnUiThread(() -> checkForUpdate(activeServerUrl, true));
        }

        @JavascriptInterface
        public void onInterfaceLanguageConfirmed() {
            runOnUiThread(() -> {
                WebView view = webView;
                String url = activeServerUrl;
                if (view == null || url.isBlank() || accessToken.isBlank() || view.getUrl() == null
                        || !sameOrigin(Uri.parse(url), Uri.parse(view.getUrl()))) return;
                // Read the confirmed value from the authenticated top-level page.
                // A frame invoking this bridge has no language argument to override it.
                view.evaluateJavascript("window.AgentHubInterfaceLanguage?.confirmedLanguage() ?? null", encoded -> {
                    if (webView != view || !url.equals(activeServerUrl) || view.getUrl() == null
                            || !sameOrigin(Uri.parse(url), Uri.parse(view.getUrl()))
                            || !url.equals(getPreferences().getString(PREF_URL, ""))) return;
                    for (String language : INTERFACE_LANGUAGES) {
                        if (JSONObject.quote(language).equals(encoded)) {
                            getPreferences().edit().putString(LANGUAGE_PREFIX + url, language).apply();
                            break;
                        }
                    }
                });
            });
        }

        @JavascriptInterface
        public void saveDataUrl(String name, String dataUrl) {
            worker.execute(() -> {
                try {
                    int comma = dataUrl == null ? -1 : dataUrl.indexOf(',');
                    String metadata = comma > 5 ? dataUrl.substring(5, comma) : "";
                    if (comma < 0 || !metadata.endsWith(";base64")) throw new IllegalArgumentException("Некорректный файл");
                    byte[] bytes = Base64.getDecoder().decode(dataUrl.substring(comma + 1));
                    if (bytes.length == 0 || bytes.length > MAX_RESOURCE_BYTES) throw new IllegalArgumentException("Недопустимый размер файла");
                    String mime = metadata.substring(0, metadata.length() - ";base64".length());
                    pendingResourceBytes = bytes;
                    String safeName = String.valueOf(name).replace('\\', '/');
                    pendingResourceName = new File(safeName).getName();
                    pendingResourceType = mime.isBlank() ? "application/octet-stream" : mime;
                    runOnUiThread(() -> {
                        Intent target = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                            .addCategory(Intent.CATEGORY_OPENABLE)
                            .setType(pendingResourceType)
                            .putExtra(Intent.EXTRA_TITLE, pendingResourceName);
                        try {
                            startActivityForResult(target, REQUEST_SAVE_RESOURCE);
                        } catch (ActivityNotFoundException error) {
                            pendingResourceBytes = null;
                            Toast.makeText(MainActivity.this, text(R.string.hub_file_picker_unavailable), Toast.LENGTH_LONG).show();
                        }
                    });
                } catch (Exception error) {
                    runOnUiThread(() -> Toast.makeText(MainActivity.this, text(R.string.hub_file_prepare_failed), Toast.LENGTH_LONG).show());
                }
            });
        }
    }
}
