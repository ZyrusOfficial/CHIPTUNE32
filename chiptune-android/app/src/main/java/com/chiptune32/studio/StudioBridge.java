package com.chiptune32.studio;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.webkit.JavascriptInterface;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * JavascriptInterface bridge exposed as window.AndroidBridge inside the Studio WebView.
 * Provides durable internal storage, native SAF file pickers/exporters, clipboard/browser helpers,
 * and background CORS-free Cloudflare Pages Direct Upload + Cloud Pull execution.
 */
public final class StudioBridge {
    private final MainActivity activity;
    private final CatalogStore store;
    private final CloudflareClient cloudflare;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    public StudioBridge(MainActivity activity, CatalogStore store, CloudflareClient cloudflare) {
        this.activity = activity;
        this.store = store;
        this.cloudflare = cloudflare;
    }

    public void shutdown() {
        worker.shutdownNow();
    }

    private static String okJson(Map<String, Object> extra) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        if (extra != null) m.putAll(extra);
        return MiniJson.stringify(m);
    }

    private static String errJson(Throwable t) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", false);
        String msg = t.getMessage();
        m.put("error", (msg == null || msg.isEmpty()) ? t.toString() : msg);
        return MiniJson.stringify(m);
    }

    @JavascriptInterface
    public String getDeviceInfoJson() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("platform", "android");
        m.put("manufacturer", android.os.Build.MANUFACTURER);
        m.put("model", android.os.Build.MODEL);
        m.put("sdkInt", android.os.Build.VERSION.SDK_INT);
        m.put("release", android.os.Build.VERSION.RELEASE);
        return MiniJson.stringify(m);
    }

    @JavascriptInterface
    public String getStateJson(String builtinProfilesJson) {
        try {
            List<Object> builtins = (builtinProfilesJson != null && !builtinProfilesJson.isEmpty())
                ? MiniJson.parseArray(builtinProfilesJson)
                : new ArrayList<>();
            Map<String, Object> state = store.buildStatePayload(builtins);
            state.put("ok", true);
            return MiniJson.stringify(state);
        } catch (Throwable t) {
            return errJson(t);
        }
    }

    @JavascriptInterface
    @SuppressWarnings("unchecked")
    public String saveConvertedSong(String payloadJson) {
        try {
            Map<String, Object> body = MiniJson.parseObject(payloadJson);
            String rawBase = MiniJson.getString(body, "rawBase", "song");
            String title = MiniJson.getString(body, "title", "Untitled");
            String ctText = MiniJson.getString(body, "ctText", "");
            String midiB64 = MiniJson.getString(body, "midiBase64", "");
            String origName = MiniJson.getString(body, "originalMidiName", rawBase + ".mid");
            String replaceFile = MiniJson.getString(body, "replaceFile", "");
            Map<String, Object> reportMeta = body.get("reportMeta") instanceof Map
                ? (Map<String, Object>) body.get("reportMeta")
                : null;
            byte[] midiBytes = midiB64.isEmpty() ? new byte[0] : Base64.getDecoder().decode(midiB64);

            String savedCt = store.saveConvertedSong(
                rawBase,
                title,
                ctText,
                midiBytes,
                origName,
                replaceFile.isEmpty() ? null : replaceFile,
                reportMeta
            );
            Map<String, Object> res = new LinkedHashMap<>();
            res.put("file", savedCt);
            res.put("title", title);
            return okJson(res);
        } catch (Throwable t) {
            return errJson(t);
        }
    }

    @JavascriptInterface
    public String loadSongPayloadJson(String ctFile) {
        try {
            String ctText = store.readSongCt(ctFile);
            byte[] midiBytes = store.readSongMidi(ctFile);
            Map<String, Object> meta = store.getSongMeta(ctFile);
            Map<String, Object> res = new LinkedHashMap<>();
            res.put("file", ctFile);
            res.put("size", ctText.getBytes(StandardCharsets.UTF_8).length);
            res.put("ctText", ctText);
            res.put("meta", meta);
            res.put("hasSourceMidi", midiBytes != null && Crc32Util.isValidMidiBytes(midiBytes));
            if (midiBytes != null && Crc32Util.isValidMidiBytes(midiBytes)) {
                res.put("midiBase64", Base64.getEncoder().encodeToString(midiBytes));
            } else {
                res.put("midiBase64", "");
            }
            return okJson(res);
        } catch (Throwable t) {
            return errJson(t);
        }
    }

    @JavascriptInterface
    public String reorderSongs(String orderArrayJson) {
        try {
            List<Object> arr = MiniJson.parseArray(orderArrayJson);
            List<String> order = new ArrayList<>();
            for (Object o : arr) if (o != null) order.add(String.valueOf(o));
            store.reorderSongs(order);
            return okJson(null);
        } catch (Throwable t) {
            return errJson(t);
        }
    }

    @JavascriptInterface
    public String renameSong(String ctFile, String cleanedTitle) {
        try {
            String t = store.renameSong(ctFile, cleanedTitle);
            Map<String, Object> res = new LinkedHashMap<>();
            res.put("title", t);
            return okJson(res);
        } catch (Throwable t) {
            return errJson(t);
        }
    }

    @JavascriptInterface
    public String deleteSongs(String filesArrayJson) {
        try {
            List<Object> arr = MiniJson.parseArray(filesArrayJson);
            List<String> files = new ArrayList<>();
            for (Object o : arr) if (o != null) files.add(String.valueOf(o));
            store.deleteSongs(files);
            return okJson(null);
        } catch (Throwable t) {
            return errJson(t);
        }
    }

    @JavascriptInterface
    @SuppressWarnings("unchecked")
    public String saveCustomProfile(String profileJson) {
        try {
            Map<String, Object> body = MiniJson.parseObject(profileJson);
            String name = MiniJson.getString(body, "name", "Custom Profile");
            if (name.length() > 36) name = name.substring(0, 36);
            String desc = MiniJson.getString(body, "description", "Custom arrangement profile");
            if (desc.length() > 90) desc = desc.substring(0, 90);
            String id = "user_" + Long.toString(System.currentTimeMillis(), 36);

            Map<String, Object> prof = new LinkedHashMap<>();
            prof.put("id", id);
            prof.put("name", name);
            prof.put("description", desc);
            prof.put("custom", true);
            prof.put("options", body.get("options") instanceof Map ? body.get("options") : new LinkedHashMap<String, Object>());

            List<Object> list = store.loadUserProfiles();
            list.add(prof);
            store.saveUserProfiles(list);

            Map<String, Object> res = new LinkedHashMap<>();
            res.put("id", id);
            return okJson(res);
        } catch (Throwable t) {
            return errJson(t);
        }
    }

    @JavascriptInterface
    @SuppressWarnings("unchecked")
    public String deleteCustomProfile(String profileId) {
        try {
            List<Object> cur = store.loadUserProfiles();
            List<Object> kept = new ArrayList<>();
            for (Object o : cur) {
                if (o instanceof Map) {
                    String id = MiniJson.getString((Map<String, Object>) o, "id", "");
                    if (!id.equals(profileId)) kept.add(o);
                }
            }
            store.saveUserProfiles(kept);
            return okJson(null);
        } catch (Throwable t) {
            return errJson(t);
        }
    }

    @JavascriptInterface
    public String clearResponseCurve() {
        try {
            store.clearResponseCurve();
            return okJson(null);
        } catch (Throwable t) {
            return errJson(t);
        }
    }

    @JavascriptInterface
    public String saveResponseCurveText(String jsonText) {
        try {
            store.saveResponseCurveJson(jsonText);
            return okJson(null);
        } catch (Throwable t) {
            return errJson(t);
        }
    }

    @JavascriptInterface
    public void pickMidiFiles(final boolean allowMultiple) {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                activity.launchMidiFilePicker(allowMultiple);
            }
        });
    }

    @JavascriptInterface
    public void pickResponseJson() {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                activity.launchResponseJsonPicker();
            }
        });
    }

    @JavascriptInterface
    public void exportCatalogFile(final String ctFile, final String kind) {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    File dir = store.getCatalogDir();
                    if ("catalog".equals(kind)) {
                        File cf = new File(dir, "catalog.txt");
                        if (!cf.exists()) {
                            activity.dispatchToJsEvent("exportDone", errMap("catalog.txt does not exist yet."));
                            return;
                        }
                        activity.launchDocumentExporter(cf, "catalog.txt", "text/plain");
                        return;
                    }
                    if (!CatalogStore.SONG_FILE_RE.matcher(ctFile).matches()) {
                        activity.dispatchToJsEvent("exportDone", errMap("Invalid song filename."));
                        return;
                    }
                    if ("midi".equals(kind)) {
                        File mf = new File(dir, ctFile.replaceAll("\\.ct$", ".mid"));
                        if (!mf.exists()) {
                            activity.dispatchToJsEvent("exportDone", errMap("Editable .mid file not found for this song."));
                            return;
                        }
                        Map<String, Object> sm = store.getSongMeta(ctFile);
                        String suggest = sm != null ? MiniJson.getString(sm, "sourceMidi", mf.getName()) : mf.getName();
                        if (!suggest.toLowerCase().endsWith(".mid") && !suggest.toLowerCase().endsWith(".midi")) {
                            suggest += ".mid";
                        }
                        activity.launchDocumentExporter(mf, suggest, "audio/midi");
                    } else {
                        File sf = new File(dir, ctFile);
                        if (!sf.exists()) {
                            activity.dispatchToJsEvent("exportDone", errMap("Song .ct file not found."));
                            return;
                        }
                        activity.launchDocumentExporter(sf, ctFile, "text/plain");
                    }
                } catch (Throwable t) {
                    activity.dispatchToJsEvent("exportDone", errMap(t.getMessage()));
                }
            }
        });
    }

    @JavascriptInterface
    public void copyToClipboard(final String label, final String text) {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                ClipboardManager cm = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText(label == null ? "CHIPTUNE32" : label, text == null ? "" : text));
                }
            }
        });
    }

    @JavascriptInterface
    public void openExternalUrl(final String url) {
        if (url == null || (!url.startsWith("https://") && !url.startsWith("http://"))) return;
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    activity.startActivity(i);
                } catch (Throwable ignored) {}
            }
        });
    }

    // ---- Background Cloudflare Pages Operations ----

    @JavascriptInterface
    public void verifyCloudTokenAsync(final String reqId, final String apiToken, final String accountId) {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    Map<String, Object> res = cloudflare.verifyAndDiscover(apiToken, accountId, new CloudflareClient.Logger() {
                        @Override
                        public void log(String line) {
                            emitCloudLog(reqId, line);
                        }
                    });
                    emitCloudDone(reqId, res);
                } catch (Throwable t) {
                    emitCloudDone(reqId, errMap(t.getMessage()));
                }
            }
        });
    }

    @JavascriptInterface
    public void saveCloudConfigAsync(final String reqId, final String payloadJson) {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    Map<String, Object> body = MiniJson.parseObject(payloadJson);
                    String project = MiniJson.getString(body, "project", "");
                    String baseUrl = MiniJson.getString(body, "baseUrl", "");
                    String accountId = MiniJson.getString(body, "accountId", "");
                    String apiToken = MiniJson.getString(body, "apiToken", "");
                    boolean existingOnly = MiniJson.getBoolean(body, "existing", false);
                    boolean autoPull = MiniJson.getBoolean(body, "autoPull", false);

                    CloudflareClient.Logger logger = new CloudflareClient.Logger() {
                        @Override
                        public void log(String line) {
                            emitCloudLog(reqId, line);
                        }
                    };
                    Map<String, Object> res = cloudflare.saveAndSetupProject(
                        project, baseUrl, accountId, apiToken, existingOnly, logger
                    );
                    if (autoPull) {
                        emitCloudLog(reqId, "Syncing existing online catalog & MIDI files...");
                        Map<String, Object> pullRes = cloudflare.pullFromCloud("merge", logger);
                        res.put("pullResult", pullRes);
                    }
                    emitCloudDone(reqId, res);
                } catch (Throwable t) {
                    emitCloudDone(reqId, errMap(t.getMessage()));
                }
            }
        });
    }

    @JavascriptInterface
    public void pullCloudAsync(final String reqId, final String mode) {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    Map<String, Object> res = cloudflare.pullFromCloud(mode, new CloudflareClient.Logger() {
                        @Override
                        public void log(String line) {
                            emitCloudLog(reqId, line);
                        }
                    });
                    res.put("ok", MiniJson.getLong(res, "code", 1) != 1);
                    emitCloudDone(reqId, res);
                } catch (Throwable t) {
                    emitCloudDone(reqId, errMap(t.getMessage()));
                }
            }
        });
    }

    @JavascriptInterface
    public void publishCloudAsync(final String reqId, final boolean forceOverwrite) {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    Map<String, Object> res = cloudflare.publishLibrary(forceOverwrite, true, new CloudflareClient.Logger() {
                        @Override
                        public void log(String line) {
                            emitCloudLog(reqId, line);
                        }
                    });
                    res.put("ok", MiniJson.getLong(res, "code", 1) == 0);
                    emitCloudDone(reqId, res);
                } catch (Throwable t) {
                    emitCloudDone(reqId, errMap(t.getMessage()));
                }
            }
        });
    }

    private void emitCloudLog(String reqId, String line) {
        Map<String, Object> p = new LinkedHashMap<>();
        p.put("reqId", reqId);
        p.put("line", line);
        activity.dispatchToJsEvent("cloudLog", p);
    }

    private void emitCloudDone(String reqId, Map<String, Object> result) {
        Map<String, Object> p = new LinkedHashMap<>();
        p.put("reqId", reqId);
        p.put("result", result);
        activity.dispatchToJsEvent("cloudDone", p);
    }

    private static Map<String, Object> errMap(String msg) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", false);
        m.put("error", msg == null ? "Operation failed" : msg);
        return m;
    }
}
