package com.chiptune32.studio;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.DialogInterface;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Android 14 (API 34) host Activity for CHIPTUNE32 Studio, tailored for vivo Y18
 * (720x1612 20:9 IPS display, Funtouch OS 14, Helio G85 arm64-v8a).
 */
public final class MainActivity extends Activity {
    public static final String VIRTUAL_ASSET_HOST = "appassets.androidplatform.net";
    public static final String STUDIO_ENTRY_URL = "https://" + VIRTUAL_ASSET_HOST + "/assets/index.html";

    private static final int REQ_PICK_MIDI = 1001;
    private static final int REQ_PICK_RESPONSE_JSON = 1002;
    private static final int REQ_EXPORT_FILE = 1003;
    private static final int CHASSIS_BG_COLOR = 0xFF0D0F12;
    private static final int CHASSIS_PANEL_COLOR = 0xFF14171D;

    private FrameLayout rootLayout;
    private WebView webView;
    private CatalogStore catalogStore;
    private CloudflareClient cloudflareClient;
    private StudioBridge studioBridge;
    private final ExecutorService ioPool = Executors.newSingleThreadExecutor();

    private File pendingExportSource;
    private String pendingExportDisplayName;
    private volatile boolean pageLoaded = false;
    private final List<Uri> pendingIncomingMidiUris = new ArrayList<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(CHASSIS_BG_COLOR);

        // CRITICAL ANDROID 11-15 RULE: Always call setContentView() BEFORE touching
        // Window/DecorView/WindowInsetsController. Calling Window.getInsetsController()
        // before setContentView() throws NullPointerException inside PhoneWindow because mDecor is null.
        setContentView(rootLayout);
        configureSystemBarsAfterContentView();
        installAndroid15EdgeToEdgeIfNeeded(rootLayout);

        try {
            catalogStore = new CatalogStore(getFilesDir());
            cloudflareClient = new CloudflareClient(catalogStore);
            studioBridge = new StudioBridge(this, catalogStore, cloudflareClient);
            captureIncomingMidiIntent(getIntent());
            mountWebView();
        } catch (Throwable t) {
            showStartupFallbackError(t);
        }
    }

    private void mountWebView() {
        pageLoaded = false;
        if (webView != null) {
            try {
                rootLayout.removeView(webView);
                webView.removeJavascriptInterface("AndroidBridge");
                webView.destroy();
            } catch (Throwable ignored) {}
            webView = null;
        }
        rootLayout.removeAllViews();

        WebView wv = new WebView(this);
        wv.setBackgroundColor(CHASSIS_BG_COLOR);
        configureWebView(wv);
        webView = wv;

        rootLayout.addView(
            wv,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        );
        wv.loadUrl(STUDIO_ENTRY_URL);
    }

    private void showStartupFallbackError(Throwable t) {
        rootLayout.removeAllViews();
        int pad = (int) (20 * getResources().getDisplayMetrics().density);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(CHASSIS_BG_COLOR);

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("CHIPTUNE32 Studio - Startup Diagnostic");
        title.setTextColor(Color.WHITE);
        title.setTextSize(17f);
        box.addView(title);

        StringWriter sw = new StringWriter();
        t.printStackTrace(new PrintWriter(sw));

        TextView body = new TextView(this);
        body.setText("\nEnsure Android System WebView is enabled and up to date.\n\nDetails:\n" + sw);
        body.setTextColor(0xFFCBD5E1);
        body.setTextSize(12.5f);
        box.addView(body);

        Button retry = new Button(this);
        retry.setText("Retry Launch");
        retry.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                try {
                    mountWebView();
                } catch (Throwable err) {
                    showStartupFallbackError(err);
                }
            }
        });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        lp.topMargin = pad;
        lp.gravity = Gravity.START;
        box.addView(retry, lp);

        scroll.addView(box);
        rootLayout.addView(
            scroll,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        );
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureIncomingMidiIntent(intent);
        if (pageLoaded) {
            flushPendingIncomingMidis();
        }
    }

    @SuppressWarnings("deprecation")
    private void configureSystemBarsAfterContentView() {
        try {
            Window window = getWindow();
            if (window == null) return;
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS);
            window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
            window.setStatusBarColor(CHASSIS_PANEL_COLOR);
            window.setNavigationBarColor(CHASSIS_PANEL_COLOR);
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                View decor = window.getDecorView();
                if (decor != null) {
                    WindowInsetsController ctrl = decor.getWindowInsetsController();
                    if (ctrl != null) {
                        // Crisp white status/navigation icons on #14171D hardware bar
                        ctrl.setSystemBarsAppearance(
                            0,
                            WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                        );
                    }
                }
            }
        } catch (Throwable ignored) {
            // Never allow OEM cosmetic bar APIs to interrupt app launch
        }
    }

    private void installAndroid15EdgeToEdgeIfNeeded(final View container) {
        // On Android 8..14 (API 26..34, including vivo Y18), DecorFitsSystemWindows defaults to true
        // so the OS automatically pads around status/nav bars and soft keyboard.
        // On Android 15+ (API 35+), OS enforces edge-to-edge, so pad root container explicitly.
        if (Build.VERSION.SDK_INT >= 35) {
            container.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
                @Override
                public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                    int mask = WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout()
                        | WindowInsets.Type.ime();
                    Insets bars = insets.getInsets(mask);
                    v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                    return insets;
                }
            });
        }
    }

    private static String guessAssetMimeType(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".woff2")) return "font/woff2";
        return "application/octet-stream";
    }

    public WebResourceResponse interceptLocalAssetRequest(Uri u) {
        if (u == null) return null;
        if (!"https".equalsIgnoreCase(u.getScheme()) && !"http".equalsIgnoreCase(u.getScheme())) {
            return null;
        }
        if (!VIRTUAL_ASSET_HOST.equalsIgnoreCase(u.getHost())) {
            return null;
        }
        String rawPath = u.getPath();
        if (rawPath == null || !rawPath.startsWith("/assets/")) {
            return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null, null);
        }
        String rel = rawPath.substring("/assets/".length());
        if (rel.isEmpty()) rel = "index.html";
        if (rel.contains("..")) {
            return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", null, null);
        }
        try {
            InputStream stream = getAssets().open(rel);
            String mime = guessAssetMimeType(rel);
            String encoding = (mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json"))
                ? "UTF-8"
                : null;
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store, no-cache, must-revalidate");
            headers.put("Access-Control-Allow-Origin", "https://" + VIRTUAL_ASSET_HOST);
            return new WebResourceResponse(mime, encoding, 200, "OK", headers, stream);
        } catch (IOException e) {
            return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null, null);
        }
    }

    @SuppressWarnings("deprecation")
    private void configureWebView(WebView wv) {
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);

        wv.addJavascriptInterface(studioBridge, "AndroidBridge");

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (request != null) {
                    WebResourceResponse intercepted = interceptLocalAssetRequest(request.getUrl());
                    if (intercepted != null) return intercepted;
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request != null ? request.getUrl() : null;
                if (u != null && ("http".equalsIgnoreCase(u.getScheme()) || "https".equalsIgnoreCase(u.getScheme()))) {
                    if (VIRTUAL_ASSET_HOST.equalsIgnoreCase(u.getHost())) {
                        return false;
                    }
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, u));
                    } catch (Throwable ignored) {}
                    return true;
                }
                return false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageLoaded = true;
                flushPendingIncomingMidis();
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // Recover cleanly without crashing the host Activity if OS reclaims WebView renderer
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        if (!isFinishing()) {
                            try {
                                mountWebView();
                            } catch (Throwable t) {
                                showStartupFallbackError(t);
                            }
                        }
                    }
                });
                return true;
            }
        });

        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView view, String url, String message, final JsResult result) {
                if (isFinishing()) {
                    result.cancel();
                    return true;
                }
                new AlertDialog.Builder(MainActivity.this)
                    .setTitle("CHIPTUNE32 Studio")
                    .setMessage(message)
                    .setPositiveButton("OK", new DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(DialogInterface dialog, int which) {
                            result.confirm();
                        }
                    })
                    .setOnCancelListener(new DialogInterface.OnCancelListener() {
                        @Override
                        public void onCancel(DialogInterface dialog) {
                            result.cancel();
                        }
                    })
                    .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, final JsResult result) {
                if (isFinishing()) {
                    result.cancel();
                    return true;
                }
                new AlertDialog.Builder(MainActivity.this)
                    .setTitle("Confirm")
                    .setMessage(message)
                    .setPositiveButton("OK", new DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(DialogInterface dialog, int which) {
                            result.confirm();
                        }
                    })
                    .setNegativeButton("Cancel", new DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(DialogInterface dialog, int which) {
                            result.cancel();
                        }
                    })
                    .setOnCancelListener(new DialogInterface.OnCancelListener() {
                        @Override
                        public void onCancel(DialogInterface dialog) {
                            result.cancel();
                        }
                    })
                    .show();
                return true;
            }

            @Override
            public boolean onJsPrompt(
                WebView view,
                String url,
                String message,
                String defaultValue,
                final JsPromptResult result
            ) {
                if (isFinishing()) {
                    result.cancel();
                    return true;
                }
                final EditText input = new EditText(MainActivity.this);
                input.setSingleLine(true);
                input.setTextColor(Color.WHITE);
                if (defaultValue != null) {
                    input.setText(defaultValue);
                    input.setSelection(defaultValue.length());
                }
                int pad = (int) (18 * getResources().getDisplayMetrics().density);
                FrameLayout wrap = new FrameLayout(MainActivity.this);
                wrap.setPadding(pad, pad / 2, pad, 0);
                wrap.addView(input);

                new AlertDialog.Builder(MainActivity.this)
                    .setTitle(message)
                    .setView(wrap)
                    .setPositiveButton("Save", new DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(DialogInterface dialog, int which) {
                            result.confirm(input.getText().toString());
                        }
                    })
                    .setNegativeButton("Cancel", new DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(DialogInterface dialog, int which) {
                            result.cancel();
                        }
                    })
                    .setOnCancelListener(new DialogInterface.OnCancelListener() {
                        @Override
                        public void onCancel(DialogInterface dialog) {
                            result.cancel();
                        }
                    })
                    .show();
                return true;
            }
        });
    }

    public void launchMidiFilePicker(boolean allowMultiple) {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple);
            startActivityForResult(intent, REQ_PICK_MIDI);
        } catch (Throwable t) {
            Map<String, Object> err = new LinkedHashMap<>();
            err.put("ok", false);
            err.put("error", "Could not open file picker: " + t.getMessage());
            dispatchToJsEvent("midiPicked", err);
        }
    }

    public void launchResponseJsonPicker() {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            startActivityForResult(intent, REQ_PICK_RESPONSE_JSON);
        } catch (Throwable t) {
            Map<String, Object> err = new LinkedHashMap<>();
            err.put("ok", false);
            err.put("error", "Could not open file picker: " + t.getMessage());
            dispatchToJsEvent("responseLoaded", err);
        }
    }

    public void launchDocumentExporter(File sourceFile, String suggestedName, String mimeType) {
        this.pendingExportSource = sourceFile;
        this.pendingExportDisplayName = suggestedName;
        try {
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType(mimeType == null ? "application/octet-stream" : mimeType);
            intent.putExtra(Intent.EXTRA_TITLE, suggestedName);
            startActivityForResult(intent, REQ_EXPORT_FILE);
        } catch (Throwable t) {
            Map<String, Object> err = new LinkedHashMap<>();
            err.put("ok", false);
            err.put("error", "Could not open Save dialog: " + t.getMessage());
            dispatchToJsEvent("exportDone", err);
        }
    }

    @SuppressWarnings("deprecation")
    private void captureIncomingMidiIntent(Intent intent) {
        if (intent == null) return;
        try {
            String action = intent.getAction();
            if (Intent.ACTION_VIEW.equals(action)) {
                Uri u = intent.getData();
                if (u != null) {
                    synchronized (pendingIncomingMidiUris) {
                        pendingIncomingMidiUris.add(u);
                    }
                }
            } else if (Intent.ACTION_SEND.equals(action)) {
                Uri u = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
                    : (Uri) intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (u != null) {
                    synchronized (pendingIncomingMidiUris) {
                        pendingIncomingMidiUris.add(u);
                    }
                }
            } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
                ArrayList<Uri> list = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class)
                    : intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (list != null) {
                    synchronized (pendingIncomingMidiUris) {
                        pendingIncomingMidiUris.addAll(list);
                    }
                }
            }
        } catch (Throwable ignored) {}
    }

    private void flushPendingIncomingMidis() {
        final List<Uri> batch;
        synchronized (pendingIncomingMidiUris) {
            if (pendingIncomingMidiUris.isEmpty()) return;
            batch = new ArrayList<>(pendingIncomingMidiUris);
            pendingIncomingMidiUris.clear();
        }
        readAndDeliverMidiUris(batch, true);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_PICK_MIDI) {
            if (resultCode != RESULT_OK || data == null) return;
            List<Uri> uris = new ArrayList<>();
            ClipData clip = data.getClipData();
            if (clip != null) {
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri u = clip.getItemAt(i).getUri();
                    if (u != null) uris.add(u);
                }
            } else if (data.getData() != null) {
                uris.add(data.getData());
            }
            if (!uris.isEmpty()) {
                readAndDeliverMidiUris(uris, false);
            }
        } else if (requestCode == REQ_PICK_RESPONSE_JSON) {
            if (resultCode != RESULT_OK || data == null || data.getData() == null) return;
            final Uri uri = data.getData();
            ioPool.execute(new Runnable() {
                @Override
                public void run() {
                    Map<String, Object> msg = new LinkedHashMap<>();
                    try {
                        byte[] raw = readUriBytes(uri, 2 * 1024 * 1024);
                        String jsonText = Crc32Util.decodeUtf8NoBom(raw);
                        catalogStore.saveResponseCurveJson(jsonText);
                        msg.put("ok", true);
                        msg.put("fileName", queryDisplayName(uri, "response.json"));
                    } catch (Throwable t) {
                        msg.put("ok", false);
                        msg.put("error", t.getMessage() == null ? "Invalid response.json" : t.getMessage());
                    }
                    dispatchToJsEvent("responseLoaded", msg);
                }
            });
        } else if (requestCode == REQ_EXPORT_FILE) {
            final File src = pendingExportSource;
            final String disp = pendingExportDisplayName;
            pendingExportSource = null;
            pendingExportDisplayName = null;
            if (resultCode != RESULT_OK || data == null || data.getData() == null || src == null) return;
            final Uri destUri = data.getData();
            ioPool.execute(new Runnable() {
                @Override
                public void run() {
                    Map<String, Object> msg = new LinkedHashMap<>();
                    try (InputStream in = new FileInputStream(src);
                         OutputStream out = getContentResolver().openOutputStream(destUri, "wt")) {
                        if (out == null) throw new IOException("Cannot open destination URI");
                        byte[] buf = new byte[16384];
                        int r;
                        while ((r = in.read(buf)) >= 0) {
                            out.write(buf, 0, r);
                        }
                        out.flush();
                        msg.put("ok", true);
                        msg.put("fileName", disp != null ? disp : src.getName());
                    } catch (Throwable t) {
                        msg.put("ok", false);
                        msg.put("error", t.getMessage() == null ? "Failed writing file" : t.getMessage());
                    }
                    dispatchToJsEvent("exportDone", msg);
                }
            });
        }
    }

    private void readAndDeliverMidiUris(final List<Uri> uris, final boolean openedExternally) {
        ioPool.execute(new Runnable() {
            @Override
            public void run() {
                List<Object> files = new ArrayList<>();
                List<Object> skipped = new ArrayList<>();
                for (Uri u : uris) {
                    String name = queryDisplayName(u, "song.mid");
                    try {
                        byte[] raw = readUriBytes(u, 25 * 1024 * 1024);
                        if (!Crc32Util.isValidMidiBytes(raw)) {
                            skipped.add(name + " (not a valid Standard MIDI file)");
                            continue;
                        }
                        Map<String, Object> item = new LinkedHashMap<>();
                        item.put("fileName", name);
                        item.put("size", raw.length);
                        item.put("base64", Base64.getEncoder().encodeToString(raw));
                        files.add(item);
                    } catch (Throwable t) {
                        skipped.add(name + " (" + t.getMessage() + ")");
                    }
                }
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("ok", true);
                payload.put("openedExternally", openedExternally);
                payload.put("files", files);
                payload.put("skipped", skipped);
                dispatchToJsEvent("midiPicked", payload);
            }
        });
    }

    private byte[] readUriBytes(Uri uri, int maxBytes) throws IOException {
        try (InputStream in = getContentResolver().openInputStream(uri)) {
            if (in == null) throw new IOException("Cannot read selected file");
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int total = 0;
            int r;
            while ((r = in.read(buf)) >= 0) {
                total += r;
                if (total > maxBytes) {
                    throw new IOException("File exceeds 25 MB limit");
                }
                bos.write(buf, 0, r);
            }
            return bos.toByteArray();
        }
    }

    private String queryDisplayName(Uri uri, String fallback) {
        Cursor cursor = null;
        try {
            cursor = getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String n = cursor.getString(idx);
                    if (n != null && !n.trim().isEmpty()) return n.trim();
                }
            }
        } catch (Throwable ignored) {
        } finally {
            if (cursor != null) cursor.close();
        }
        String last = uri.getLastPathSegment();
        if (last != null && !last.isEmpty()) {
            int slash = last.lastIndexOf('/');
            return slash >= 0 ? last.substring(slash + 1) : last;
        }
        return fallback;
    }

    public void dispatchToJsEvent(final String eventType, final Map<String, Object> payload) {
        final Map<String, Object> env = new LinkedHashMap<>();
        env.put("type", eventType);
        if (payload != null) env.putAll(payload);
        final String json = MiniJson.stringify(env);

        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (webView != null && !isFinishing()) {
                    webView.evaluateJavascript(
                        "window.__onAndroidEvent && window.__onAndroidEvent(" + json + ");",
                        null
                    );
                }
            }
        });
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (webView != null && pageLoaded) {
            webView.evaluateJavascript(
                "(function(){ return window.__handleAndroidBack ? window.__handleAndroidBack() : false; })()",
                new android.webkit.ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        if (!"true".equals(value) && !isFinishing()) {
                            MainActivity.super.onBackPressed();
                        }
                    }
                }
            );
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            try {
                webView.evaluateJavascript("window.__onAndroidLifecycle && window.__onAndroidLifecycle('pause');", null);
                webView.onPause();
            } catch (Throwable ignored) {}
        }
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            try {
                webView.onResume();
                webView.evaluateJavascript("window.__onAndroidLifecycle && window.__onAndroidLifecycle('resume');", null);
            } catch (Throwable ignored) {}
        }
    }

    @Override
    protected void onDestroy() {
        if (studioBridge != null) {
            studioBridge.shutdown();
        }
        ioPool.shutdownNow();
        if (webView != null) {
            try {
                if (rootLayout != null) {
                    rootLayout.removeView(webView);
                }
                webView.removeJavascriptInterface("AndroidBridge");
                webView.stopLoading();
                webView.destroy();
            } catch (Throwable ignored) {}
            webView = null;
        }
        super.onDestroy();
    }
}
