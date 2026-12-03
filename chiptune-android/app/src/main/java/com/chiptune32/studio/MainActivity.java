package com.chiptune32.studio;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.DialogInterface;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Android 14 (API 34) host Activity for CHIPTUNE32 Studio, tailored for vivo Y18
 * (720x1612 20:9 IPS display, Funtouch OS 14, Helio G85 arm64-v8a).
 */
public final class MainActivity extends Activity {
    private static final int REQ_PICK_MIDI = 1001;
    private static final int REQ_PICK_RESPONSE_JSON = 1002;
    private static final int REQ_EXPORT_FILE = 1003;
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
        configureSystemBars();

        catalogStore = new CatalogStore(getFilesDir());
        cloudflareClient = new CloudflareClient(catalogStore);
        studioBridge = new StudioBridge(this, catalogStore, cloudflareClient);

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(CHASSIS_PANEL_COLOR);
        installSafeWindowInsets(rootLayout);

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#0D0F12"));
        configureWebView(webView);

        rootLayout.addView(
            webView,
            new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        );
        setContentView(rootLayout);

        captureIncomingMidiIntent(getIntent());
        webView.loadUrl("file:///android_asset/index.html");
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
    private void configureSystemBars() {
        Window window = getWindow();
        if (window == null) return;
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS);
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
        window.setStatusBarColor(CHASSIS_PANEL_COLOR);
        window.setNavigationBarColor(CHASSIS_PANEL_COLOR);
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false);
            WindowInsetsController ctrl = window.getInsetsController();
            if (ctrl != null) {
                // Keep crisp light (white) icons against dark #14171D hardware bar
                ctrl.setSystemBarsAppearance(
                    0,
                    WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                );
            }
        }
    }

    @SuppressWarnings("deprecation")
    private void installSafeWindowInsets(final View container) {
        container.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    int mask = WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout()
                        | WindowInsets.Type.ime();
                    Insets bars = insets.getInsets(mask);
                    v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                    return WindowInsets.CONSUMED;
                } else {
                    v.setPadding(
                        insets.getSystemWindowInsetLeft(),
                        insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(),
                        insets.getSystemWindowInsetBottom()
                    );
                    return insets.consumeSystemWindowInsets();
                }
            }
        });
    }

    @SuppressWarnings("deprecation")
    private void configureWebView(WebView wv) {
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(true);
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
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (u != null && ("http".equalsIgnoreCase(u.getScheme()) || "https".equalsIgnoreCase(u.getScheme()))) {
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
            // Use */* so Vivo File Manager / Downloads / Drive never grey out .mid files
            // whose provider reports application/octet-stream or audio/x-midi; we validate MThd bytes directly.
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
                    Map<String, Object> payload = new LinkedHashMap<>();
                    try {
                        byte[] bytes = readUriBytes(uri, 4 * 1024 * 1024);
                        catalogStore.saveResponseCurveJson(Crc32Util.decodeUtf8NoBom(bytes));
                        payload.put("ok", true);
                        payload.put("fileName", queryDisplayName(uri, "response.json"));
                    } catch (Throwable t) {
                        payload.put("ok", false);
                        payload.put("error", t.getMessage());
                    }
                    dispatchToJsEvent("responseLoaded", payload);
                }
            });
        } else if (requestCode == REQ_EXPORT_FILE) {
            final File src = pendingExportSource;
            final String disp = pendingExportDisplayName;
            pendingExportSource = null;
            pendingExportDisplayName = null;
            if (resultCode != RESULT_OK || data == null || data.getData() == null || src == null) return;
            final Uri dstUri = data.getData();
            ioPool.execute(new Runnable() {
                @Override
                public void run() {
                    Map<String, Object> payload = new LinkedHashMap<>();
                    try (InputStream in = new FileInputStream(src);
                         OutputStream out = getContentResolver().openOutputStream(dstUri, "wt")) {
                        if (out == null) throw new IOException("Could not open destination file.");
                        byte[] buf = new byte[16384];
                        int r;
                        while ((r = in.read(buf)) >= 0) {
                            out.write(buf, 0, r);
                        }
                        out.flush();
                        payload.put("ok", true);
                        payload.put("fileName", disp != null ? disp : src.getName());
                    } catch (Throwable t) {
                        payload.put("ok", false);
                        payload.put("error", t.getMessage());
                    }
                    dispatchToJsEvent("exportDone", payload);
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
                            skipped.add(name + " (not a Standard MIDI MThd file)");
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
        ContentResolver cr = getContentResolver();
        try (InputStream in = cr.openInputStream(uri)) {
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
                        if (!"true".equals(value)) {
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
            webView.evaluateJavascript("window.__onAndroidLifecycle && window.__onAndroidLifecycle('pause');", null);
            webView.onPause();
        }
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
            webView.evaluateJavascript("window.__onAndroidLifecycle && window.__onAndroidLifecycle('resume');", null);
        }
    }

    @Override
    protected void onDestroy() {
        if (studioBridge != null) {
            studioBridge.shutdown();
        }
        ioPool.shutdownNow();
        if (webView != null) {
            if (rootLayout != null) {
                rootLayout.removeView(webView);
            }
            webView.removeJavascriptInterface("AndroidBridge");
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
