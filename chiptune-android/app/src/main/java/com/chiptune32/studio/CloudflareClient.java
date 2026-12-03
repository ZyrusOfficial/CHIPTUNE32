package com.chiptune32.studio;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;

/**
 * Pure Java Cloudflare Pages Direct Upload & Cloud Pull Sync client for Android.
 * Implements the exact Wrangler v4 Direct Upload REST flow (upload-token -> check-missing ->
 * bucketed assets/upload -> upsert-hashes -> multipart deployments + _headers) plus
 * multi-stage Cloud Pull (merge & mirror) with automatic subdomain & cache troubleshooting.
 */
public final class CloudflareClient {
    public static final String DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
    private static final int MAX_FILE_BYTES = 25 * 1024 * 1024;
    private static final int MAX_BUCKET_BYTES = 35 * 1024 * 1024;
    private static final int MAX_BUCKET_FILES = 500;

    public interface Logger {
        void log(String line);
    }

    private final CatalogStore store;
    private String apiBaseUrl = DEFAULT_API_BASE;
    private int verifyTries = 10;
    private long verifyDelayMs = 2000L;

    public CloudflareClient(CatalogStore store) {
        this.store = store;
    }

    public void setApiBaseUrl(String apiBaseUrl) {
        if (apiBaseUrl != null && !apiBaseUrl.trim().isEmpty()) {
            String u = apiBaseUrl.trim();
            while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
            this.apiBaseUrl = u;
        }
    }

    public void setVerifyRetryPolicy(int tries, long delayMs) {
        this.verifyTries = Math.max(1, tries);
        this.verifyDelayMs = Math.max(20L, delayMs);
    }

    public static final class HttpResult {
        public final int status;
        public final byte[] body;
        public final String error;

        public HttpResult(int status, byte[] body, String error) {
            this.status = status;
            this.body = body == null ? new byte[0] : body;
            this.error = error;
        }

        public String text() {
            return Crc32Util.decodeUtf8NoBom(body);
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        if (in == null) return new byte[0];
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int r;
        while ((r = in.read(buf)) >= 0) {
            bos.write(buf, 0, r);
        }
        return bos.toByteArray();
    }

    public HttpResult httpRequest(
        String method,
        String urlStr,
        Map<String, String> headers,
        byte[] requestBody,
        int timeoutMs
    ) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod(method);
            conn.setConnectTimeout(Math.min(15000, timeoutMs));
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            conn.setRequestProperty("User-Agent", "CHIPTUNE32-Android-Studio/2.2");
            if (headers != null) {
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    conn.setRequestProperty(e.getKey(), e.getValue());
                }
            }
            if (requestBody != null) {
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(requestBody.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(requestBody);
                }
            }
            int code = conn.getResponseCode();
            try (InputStream stream = code >= 400 ? conn.getErrorStream() : conn.getInputStream()) {
                byte[] resp = readAll(stream);
                return new HttpResult(code, resp, null);
            }
        } catch (Exception e) {
            return new HttpResult(0, new byte[0], e.getMessage() == null ? e.toString() : e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public HttpResult fetchBytesRobust(String url, int retries, int timeoutMs) {
        String lastErr = "no response";
        for (int attempt = 1; attempt <= retries; attempt++) {
            String sep = url.contains("?") ? "&" : "?";
            String bustUrl = url + sep + "_cb=" + System.currentTimeMillis() + "_" + attempt + "_" + ((int) (Math.random() * 100000));
            Map<String, String> hdrs = new LinkedHashMap<>();
            hdrs.put("Cache-Control", "no-cache, no-store, max-age=0");
            hdrs.put("Pragma", "no-cache");
            HttpResult r = httpRequest("GET", bustUrl, hdrs, null, timeoutMs);
            if (r.status == 0) {
                lastErr = r.error != null ? r.error : "network error";
            } else if (r.status >= 500 || r.status == 429) {
                lastErr = "HTTP " + r.status;
            } else {
                return r;
            }
            if (attempt < retries) {
                try {
                    Thread.sleep(attempt == 1 ? 250L : attempt == 2 ? 700L : 1400L);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
        return new HttpResult(0, new byte[0], lastErr);
    }

    public static final class CfApiException extends Exception {
        private static final long serialVersionUID = 1L;
        public final int httpStatus;
        public final int cfErrorCode;

        public CfApiException(String message, int httpStatus, int cfErrorCode) {
            super(message);
            this.httpStatus = httpStatus;
            this.cfErrorCode = cfErrorCode;
        }
    }

    @SuppressWarnings("unchecked")
    private Object cfApiJson(String method, String path, String bearerToken, Object jsonPayload, int timeoutMs)
        throws CfApiException {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Authorization", "Bearer " + bearerToken);
        headers.put("Accept", "application/json");
        byte[] body = null;
        if (jsonPayload != null) {
            headers.put("Content-Type", "application/json");
            body = MiniJson.stringify(jsonPayload).getBytes(StandardCharsets.UTF_8);
        }
        HttpResult res = httpRequest(method, apiBaseUrl + path, headers, body, timeoutMs);
        if (res.status == 0) {
            throw new CfApiException("Cannot reach Cloudflare API (" + res.error + ")", 0, 0);
        }
        Map<String, Object> parsed;
        try {
            parsed = MiniJson.parseObject(res.text());
        } catch (Exception e) {
            throw new CfApiException("Cloudflare API returned HTTP " + res.status + ": " + res.text(), res.status, 0);
        }
        boolean success = MiniJson.getBoolean(parsed, "success", res.status >= 200 && res.status < 300);
        if (!success || res.status >= 400) {
            int code = 0;
            String msg = "Cloudflare API HTTP " + res.status;
            Object errs = parsed.get("errors");
            if (errs instanceof List && !((List<Object>) errs).isEmpty()) {
                Object e0 = ((List<Object>) errs).get(0);
                if (e0 instanceof Map) {
                    Map<String, Object> em = (Map<String, Object>) e0;
                    code = (int) MiniJson.getLong(em, "code", 0);
                    String m = MiniJson.getString(em, "message", "");
                    if (!m.isEmpty()) msg = m + (code != 0 ? " (code " + code + ")" : "");
                }
            }
            throw new CfApiException(msg, res.status, code);
        }
        return parsed.get("result");
    }

    /**
     * Verifies a Cloudflare API token and discovers Account ID(s) + existing Cloudflare Pages projects.
     */
    @SuppressWarnings("unchecked")
    public Map<String, Object> verifyAndDiscover(String rawToken, String rawAccountId, Logger log) throws CfApiException {
        CatalogStore.CloudConfig existing = store.loadCloudConfig();
        String token = (rawToken == null || rawToken.trim().isEmpty())
            ? (existing != null ? existing.apiToken : "")
            : rawToken.trim();
        if (token.isEmpty()) {
            throw new CfApiException("Enter your Cloudflare API Token first (Account -> Cloudflare Pages -> Edit).", 400, 0);
        }

        String accountId = CatalogStore.extractAccountId(rawAccountId);
        if (accountId.isEmpty() && existing != null) {
            accountId = existing.accountId;
        }

        List<Object> accountsOut = new ArrayList<>();
        try {
            if (log != null) log.log("Checking Cloudflare accounts for API token...");
            Object res = cfApiJson("GET", "/accounts?per_page=20", token, null, 20000);
            if (res instanceof List) {
                for (Object item : (List<Object>) res) {
                    if (item instanceof Map) {
                        Map<String, Object> am = (Map<String, Object>) item;
                        String id = MiniJson.getString(am, "id", "");
                        String name = MiniJson.getString(am, "name", id);
                        if (!id.isEmpty()) {
                            Map<String, Object> a = new LinkedHashMap<>();
                            a.put("id", id);
                            a.put("name", name);
                            accountsOut.add(a);
                            if (accountId.isEmpty()) accountId = id;
                        }
                    }
                }
            }
        } catch (CfApiException e) {
            if (e.httpStatus == 401) throw e;
            // Some scoped tokens disallow /accounts; fall through to /memberships or explicit accountId
        }

        if (accountId.isEmpty()) {
            try {
                Object mres = cfApiJson("GET", "/memberships?per_page=20", token, null, 20000);
                if (mres instanceof List) {
                    for (Object item : (List<Object>) mres) {
                        if (item instanceof Map) {
                            Object acc = ((Map<String, Object>) item).get("account");
                            if (acc instanceof Map) {
                                Map<String, Object> am = (Map<String, Object>) acc;
                                String id = MiniJson.getString(am, "id", "");
                                String name = MiniJson.getString(am, "name", id);
                                if (!id.isEmpty()) {
                                    Map<String, Object> a = new LinkedHashMap<>();
                                    a.put("id", id);
                                    a.put("name", name);
                                    accountsOut.add(a);
                                    if (accountId.isEmpty()) accountId = id;
                                }
                            }
                        }
                    }
                }
            } catch (CfApiException ignored) {}
        }

        List<Object> projectsOut = new ArrayList<>();
        if (!accountId.isEmpty()) {
            if (log != null) log.log("Listing Cloudflare Pages projects on account " + accountId + "...");
            Object pres = cfApiJson("GET", "/accounts/" + accountId + "/pages/projects?per_page=25", token, null, 20000);
            if (pres instanceof List) {
                for (Object item : (List<Object>) pres) {
                    if (item instanceof Map) {
                        Map<String, Object> pm = (Map<String, Object>) item;
                        String name = MiniJson.getString(pm, "name", "");
                        String sub = MiniJson.getString(pm, "subdomain", name + ".pages.dev");
                        String prodBranch = MiniJson.getString(pm, "production_branch", "main");
                        if (!name.isEmpty()) {
                            Map<String, Object> p = new LinkedHashMap<>();
                            p.put("name", name);
                            p.put("subdomain", sub);
                            p.put("baseUrl", "https://" + sub.replaceAll("/+$", "") + "/");
                            p.put("productionBranch", prodBranch);
                            projectsOut.add(p);
                        }
                    }
                }
            }
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("accountId", accountId);
        out.put("accounts", accountsOut);
        out.put("projects", projectsOut);
        if (accountId.isEmpty()) {
            out.put("summary", "Token accepted, but Account ID could not be listed automatically \u2014 paste your 32-char Cloudflare Account ID (or dashboard URL).");
        } else {
            out.put("summary", "Verified! Account " + accountId + " \u00b7 " + projectsOut.size() + " Pages project(s) found.");
        }
        return out;
    }

    /**
     * Saves Cloudflare configuration (and optionally creates or verifies the Pages project if API token is provided).
     */
    @SuppressWarnings("unchecked")
    public Map<String, Object> saveAndSetupProject(
        String rawProject,
        String rawBaseUrl,
        String rawAccountId,
        String rawApiToken,
        boolean existingOnly,
        Logger log
    ) throws Exception {
        CatalogStore.CloudConfig prev = store.loadCloudConfig();
        String apiToken = (rawApiToken == null || rawApiToken.trim().isEmpty())
            ? (prev != null ? prev.apiToken : "")
            : rawApiToken.trim();
        String accountId = CatalogStore.extractAccountId(rawAccountId);
        if (accountId.isEmpty() && prev != null) accountId = prev.accountId;

        String project = rawProject == null ? "" : rawProject.trim().toLowerCase(Locale.ROOT);
        String baseUrl = CatalogStore.normalizeBaseUrl(rawBaseUrl);

        if (project.isEmpty() && baseUrl != null) {
            java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("^https?://([a-z0-9-]+)\\.pages\\.dev/$", java.util.regex.Pattern.CASE_INSENSITIVE)
                .matcher(baseUrl);
            if (m.find()) {
                project = m.group(1).toLowerCase(Locale.ROOT);
            } else {
                project = "chiptune-songs";
            }
        }

        if (!project.isEmpty() && !CatalogStore.PROJECT_NAME_RE.matcher(project).matches()) {
            throw new IllegalArgumentException(
                "Project name may only use lowercase letters, digits, and hyphens (up to 58 chars)."
            );
        }
        if (baseUrl == null && !project.isEmpty()) {
            baseUrl = "https://" + project + ".pages.dev/";
        }
        if (baseUrl == null) {
            throw new IllegalArgumentException("Enter your Cloudflare Pages project name or https://...pages.dev/ URL.");
        }

        String branch = (prev != null && !prev.branch.isEmpty()) ? prev.branch : "main";

        // If user provided an API token, auto-discover accountId if missing and verify/create the Pages project!
        if (!apiToken.isEmpty() && !project.isEmpty()) {
            if (accountId.isEmpty()) {
                Map<String, Object> disc = verifyAndDiscover(apiToken, "", log);
                accountId = MiniJson.getString(disc, "accountId", "");
            }
            if (!accountId.isEmpty()) {
                try {
                    Object projObj = cfApiJson("GET", "/accounts/" + accountId + "/pages/projects/" + project, apiToken, null, 20000);
                    if (projObj instanceof Map) {
                        Map<String, Object> pm = (Map<String, Object>) projObj;
                        String sub = MiniJson.getString(pm, "subdomain", "");
                        String pb = MiniJson.getString(pm, "production_branch", "main");
                        if (!pb.isEmpty()) branch = pb;
                        if (!sub.isEmpty() && (rawBaseUrl == null || rawBaseUrl.trim().isEmpty())) {
                            baseUrl = "https://" + sub.replaceAll("/+$", "") + "/";
                        }
                        if (log != null) log.log("Connected to existing Pages project '" + project + "' (" + baseUrl + ").");
                    }
                } catch (CfApiException e) {
                    if ((e.httpStatus == 404 || e.cfErrorCode == 8000007) && !existingOnly) {
                        if (log != null) log.log("Creating new Cloudflare Pages project '" + project + "'...");
                        Map<String, Object> createBody = new LinkedHashMap<>();
                        createBody.put("name", project);
                        createBody.put("production_branch", "main");
                        Map<String, Object> cfgs = new LinkedHashMap<>();
                        cfgs.put("production", new LinkedHashMap<String, Object>());
                        cfgs.put("preview", new LinkedHashMap<String, Object>());
                        createBody.put("deployment_configs", cfgs);
                        Object created = cfApiJson("POST", "/accounts/" + accountId + "/pages/projects", apiToken, createBody, 25000);
                        branch = "main";
                        if (created instanceof Map) {
                            String sub = MiniJson.getString((Map<String, Object>) created, "subdomain", "");
                            if (!sub.isEmpty()) {
                                baseUrl = "https://" + sub.replaceAll("/+$", "") + "/";
                            }
                        }
                        if (log != null) log.log("Created Pages project '" + project + "' -> " + baseUrl);
                    } else if (e.httpStatus != 404 && e.cfErrorCode != 8000007) {
                        throw e;
                    }
                }
            }
        }

        CatalogStore.CloudConfig next = new CatalogStore.CloudConfig();
        next.project = project;
        next.branch = branch;
        next.baseUrl = baseUrl;
        next.accountId = accountId;
        next.apiToken = apiToken;
        store.saveCloudConfig(next);
        if (log != null) log.log("Saved Cloud Sync configuration. Live URL: " + baseUrl);

        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("ok", true);
        resp.put("project", next.project);
        resp.put("branch", next.branch);
        resp.put("baseUrl", next.baseUrl);
        resp.put("accountId", next.accountId);
        resp.put("hasApiToken", !next.apiToken.isEmpty());
        return resp;
    }

    private static final class StagedAsset {
        final String webPath; // e.g. "/catalog.txt", "/001.ct"
        final String fileName;
        final String contentType;
        final byte[] bytes;
        final String hash;

        StagedAsset(String webPath, String fileName, String contentType, byte[] bytes) {
            this.webPath = webPath;
            this.fileName = fileName;
            this.contentType = contentType;
            this.bytes = bytes;
            this.hash = Blake3.cloudflarePagesAssetHash(bytes, fileName);
        }
    }

    private static String contentTypeFor(String fileName) {
        if (fileName.endsWith(".txt")) return "text/plain; charset=utf-8";
        if (fileName.endsWith(".html")) return "text/html; charset=utf-8";
        if (fileName.endsWith(".mid") || fileName.endsWith(".midi")) return "audio/midi";
        if (fileName.endsWith(".manifest") || fileName.endsWith(".json")) return "application/json; charset=utf-8";
        if (fileName.endsWith(".ct")) return "text/plain; charset=utf-8";
        return "application/octet-stream";
    }

    @SuppressWarnings("unchecked")
    private String fetchUploadJwt(String accountId, String project, String apiToken) throws CfApiException {
        Object res = cfApiJson("GET", "/accounts/" + accountId + "/pages/projects/" + project + "/upload-token", apiToken, null, 20000);
        if (res instanceof Map) {
            String jwt = MiniJson.getString((Map<String, Object>) res, "jwt", "");
            if (!jwt.isEmpty()) return jwt;
        }
        throw new CfApiException("Cloudflare did not return an upload JWT token.", 500, 0);
    }

    /**
     * Publishes the local catalog (.ct + .mid + catalog.txt + studio.manifest + index.html + _headers)
     * directly to Cloudflare Pages from Android without Node.js or Wrangler CLI.
     */
    @SuppressWarnings("unchecked")
    public Map<String, Object> publishLibrary(boolean forceOverwrite, boolean verifyLive, final Logger log) {
        final List<String> lines = new ArrayList<>();
        Logger tee = new Logger() {
            @Override
            public void log(String s) {
                lines.add(s);
                if (log != null) log.log(s);
            }
        };

        try {
            CatalogStore.CloudConfig cfg = store.loadCloudConfig();
            if (cfg == null || cfg.project.isEmpty()) {
                tee.log("Cloudflare Pages is not configured yet. Open the Cloud tab, enter your API Token + Project Name, and tap Save.");
                return buildPublishResponse(1, lines, null);
            }
            if (cfg.apiToken.isEmpty()) {
                tee.log("Cloudflare API Token is required to upload songs. Open the Cloud tab and paste a token with 'Account -> Cloudflare Pages -> Edit'.");
                return buildPublishResponse(1, lines, cfg.baseUrl);
            }

            if (cfg.accountId.isEmpty()) {
                tee.log("Auto-detecting Cloudflare Account ID from API Token...");
                Map<String, Object> disc = verifyAndDiscover(cfg.apiToken, "", tee);
                cfg.accountId = MiniJson.getString(disc, "accountId", "");
                if (cfg.accountId.isEmpty()) {
                    tee.log("Could not auto-detect Account ID. Please paste your 32-char Cloudflare Account ID in the Cloud tab.");
                    return buildPublishResponse(1, lines, cfg.baseUrl);
                }
                store.saveCloudConfig(cfg);
            }

            // Safe-Sync Guard: if this phone has never synced with Cloud yet, pull & merge existing online songs first!
            Map<String, Object> preMeta = store.loadStudioMeta();
            if (preMeta.get("lastPublishedCatalogCrc") == null && !forceOverwrite && !cfg.baseUrl.isEmpty()) {
                tee.log("[Safe-Sync] Checking Cloud for existing songs before first publish from this phone...");
                Map<String, Object> pullRes = pullFromCloud("merge", tee);
                int pCode = (int) MiniJson.getLong(pullRes, "code", 0);
                // Code 0 = merged existing cloud songs, Code 2 = brand-new empty project; only abort if existing project errored unexpectedly
                if (pCode == 1 && hasExistingDeployments(cfg)) {
                    tee.log("[Safe-Sync] Stopped before publish because your existing cloud catalog could not be reached. Fix network/URL or use Force Publish.");
                    return buildPublishResponse(1, lines, cfg.baseUrl);
                }
            }

            // Ensure project exists and read exact production_branch + subdomain
            String productionBranch = cfg.branch.isEmpty() ? "main" : cfg.branch;
            try {
                Object projObj = cfApiJson("GET", "/accounts/" + cfg.accountId + "/pages/projects/" + cfg.project, cfg.apiToken, null, 20000);
                if (projObj instanceof Map) {
                    Map<String, Object> pm = (Map<String, Object>) projObj;
                    String pb = MiniJson.getString(pm, "production_branch", "");
                    if (!pb.isEmpty()) productionBranch = pb;
                    String sub = MiniJson.getString(pm, "subdomain", "");
                    if (!sub.isEmpty()) {
                        String liveUrl = "https://" + sub.replaceAll("/+$", "") + "/";
                        if (!liveUrl.equalsIgnoreCase(cfg.baseUrl) && cfg.baseUrl.endsWith(".pages.dev/")) {
                            tee.log("[Auto-Fix] Updated Pages URL to exact subdomain: " + liveUrl);
                            cfg.baseUrl = liveUrl;
                        }
                    }
                    cfg.branch = productionBranch;
                    store.saveCloudConfig(cfg);
                }
            } catch (CfApiException e) {
                if (e.httpStatus == 404 || e.cfErrorCode == 8000007) {
                    tee.log("Project '" + cfg.project + "' does not exist yet \u2014 creating on Cloudflare Pages...");
                    Map<String, Object> createBody = new LinkedHashMap<>();
                    createBody.put("name", cfg.project);
                    createBody.put("production_branch", "main");
                    Map<String, Object> cfgs = new LinkedHashMap<>();
                    cfgs.put("production", new LinkedHashMap<String, Object>());
                    cfgs.put("preview", new LinkedHashMap<String, Object>());
                    createBody.put("deployment_configs", cfgs);
                    Object created = cfApiJson("POST", "/accounts/" + cfg.accountId + "/pages/projects", cfg.apiToken, createBody, 25000);
                    productionBranch = "main";
                    if (created instanceof Map) {
                        String sub = MiniJson.getString((Map<String, Object>) created, "subdomain", "");
                        if (!sub.isEmpty()) cfg.baseUrl = "https://" + sub.replaceAll("/+$", "") + "/";
                    }
                    cfg.branch = productionBranch;
                    store.saveCloudConfig(cfg);
                    tee.log("Created Pages project -> " + cfg.baseUrl);
                } else {
                    throw e;
                }
            }

            List<CatalogStore.CatalogSong> songs = store.readCatalogOrdered();
            if (songs.isEmpty()) {
                tee.log("Error: Catalog is empty \u2014 convert at least 1 MIDI song before publishing.");
                return buildPublishResponse(1, lines, cfg.baseUrl);
            }

            // Rebuild catalog.txt cleanly to guarantee exact byte/CRC consistency
            List<String> order = new ArrayList<>();
            for (CatalogStore.CatalogSong s : songs) order.add(s.file);
            songs = store.writeCatalogWithExactOrder(order);

            File catDir = store.getCatalogDir();
            byte[] catalogBytes = CatalogStore.readBytes(new File(catDir, "catalog.txt"));
            Map<String, Object> studioMeta = store.loadStudioMeta();
            Map<String, Object> songsMeta = (Map<String, Object>) studioMeta.get("songs");

            List<StagedAsset> assets = new ArrayList<>();
            assets.add(new StagedAsset("/catalog.txt", "catalog.txt", contentTypeFor("catalog.txt"), catalogBytes));

            List<Object> manifestSongs = new ArrayList<>();
            Map<String, byte[]> midiMap = new LinkedHashMap<>();
            Map<String, byte[]> ctMap = new LinkedHashMap<>();
            int midiCount = 0;

            for (int i = 0; i < songs.size(); i++) {
                CatalogStore.CatalogSong s = songs.get(i);
                byte[] ctBytes = CatalogStore.readBytes(new File(catDir, s.file));
                if (ctBytes.length > MAX_FILE_BYTES) {
                    throw new IOException(s.file + " exceeds Cloudflare's 25 MiB per-file limit.");
                }
                ctMap.put(s.file, ctBytes);
                assets.add(new StagedAsset("/" + s.file, s.file, contentTypeFor(s.file), ctBytes));

                Map<String, Object> sm = songsMeta.get(s.file) instanceof Map
                    ? (Map<String, Object>) songsMeta.get(s.file)
                    : Collections.emptyMap();

                Map<String, Object> ms = new LinkedHashMap<>();
                ms.put("slot", i + 1);
                ms.put("ctFile", s.file);
                ms.put("ctSize", ctBytes.length);
                ms.put("ctCrc", s.crcHex);
                ms.put("lengthMs", s.lengthMs);
                ms.put("title", s.title);

                String midName = s.file.replaceAll("\\.ct$", ".mid");
                File midFile = new File(catDir, midName);
                if (midFile.exists()) {
                    byte[] mBytes = CatalogStore.readBytes(midFile);
                    if (Crc32Util.isValidMidiBytes(mBytes) && mBytes.length <= MAX_FILE_BYTES) {
                        midiMap.put(midName, mBytes);
                        assets.add(new StagedAsset("/" + midName, midName, contentTypeFor(midName), mBytes));
                        midiCount++;
                        ms.put("midiFile", midName);
                        ms.put("midiSize", mBytes.length);
                        ms.put("midiCrc", Crc32Util.crc32Hex(mBytes));
                        String orig = MiniJson.getString(sm, "sourceMidi", midName);
                        ms.put("midiOriginalName", orig.isEmpty() ? midName : orig);
                    }
                }

                if (sm.get("profileId") != null) ms.put("profileId", sm.get("profileId"));
                if (sm.get("key") != null) ms.put("key", sm.get("key"));
                if (sm.get("leadLock") != null) ms.put("leadLock", sm.get("leadLock"));
                if (sm.get("bassLock") != null) ms.put("bassLock", sm.get("bassLock"));
                if (sm.get("melodyCov") != null) ms.put("melodyCov", sm.get("melodyCov"));
                if (sm.get("melodyNotes") != null) ms.put("melodyNotes", sm.get("melodyNotes"));
                if (sm.get("chordsPreview") != null) ms.put("chordsPreview", sm.get("chordsPreview"));
                manifestSongs.add(ms);
            }

            SimpleDateFormat isoFmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
            isoFmt.setTimeZone(TimeZone.getTimeZone("UTC"));
            Map<String, Object> manifestObj = new LinkedHashMap<>();
            manifestObj.put("version", 1);
            manifestObj.put("updatedAt", isoFmt.format(new Date()));
            manifestObj.put("songs", manifestSongs);
            List<Object> userProfiles = store.loadUserProfiles();
            if (!userProfiles.isEmpty()) {
                manifestObj.put("customProfiles", userProfiles);
            }
            byte[] manifestBytes = (MiniJson.stringifyPretty(manifestObj) + "\n").getBytes(StandardCharsets.UTF_8);
            assets.add(new StagedAsset("/studio.manifest", "studio.manifest", contentTypeFor("studio.manifest"), manifestBytes));

            String indexHtml = "<!doctype html><meta charset=\"utf-8\"><title>Chiptune songs</title>"
                + "<p>Chiptune song server: " + songs.size() + " song" + (songs.size() == 1 ? "" : "s")
                + " (" + midiCount + " MIDI source" + (midiCount == 1 ? "" : "s") + " synced).</p>\n";
            assets.add(new StagedAsset("/index.html", "index.html", contentTypeFor("index.html"), indexHtml.getBytes(StandardCharsets.UTF_8)));

            tee.log("Publishing " + songs.size() + " song(s) (+" + midiCount + " editable .mid file(s)) to " + cfg.baseUrl + " ...");

            // Step 1: Upload token
            String jwt = fetchUploadJwt(cfg.accountId, cfg.project, cfg.apiToken);

            // Step 2: Check missing hashes
            List<String> allHashes = new ArrayList<>();
            Set<String> seenHash = new LinkedHashSet<>();
            for (StagedAsset a : assets) {
                if (seenHash.add(a.hash)) allHashes.add(a.hash);
            }
            Map<String, Object> checkBody = new LinkedHashMap<>();
            checkBody.put("hashes", allHashes);
            Object missingRes = cfApiJson("POST", "/pages/assets/check-missing", jwt, checkBody, 30000);
            Set<String> missingSet = new LinkedHashSet<>();
            if (missingRes instanceof List) {
                for (Object h : (List<Object>) missingRes) {
                    if (h != null) missingSet.add(String.valueOf(h));
                }
            }

            // Step 3: Upload missing assets in <= 35 MiB buckets
            List<StagedAsset> toUpload = new ArrayList<>();
            Set<String> queuedHashes = new LinkedHashSet<>();
            for (StagedAsset a : assets) {
                if (missingSet.contains(a.hash) && queuedHashes.add(a.hash)) {
                    toUpload.add(a);
                }
            }
            Collections.sort(toUpload, new Comparator<StagedAsset>() {
                @Override
                public int compare(StagedAsset a, StagedAsset b) {
                    return Integer.compare(b.bytes.length, a.bytes.length);
                }
            });

            int skipped = allHashes.size() - toUpload.size();
            tee.log("Uploading " + toUpload.size() + " changed asset(s) (" + skipped + " cached on Cloudflare)...");

            int idx = 0;
            while (idx < toUpload.size()) {
                List<Object> bucketPayload = new ArrayList<>();
                int bucketBytes = 0;
                while (idx < toUpload.size() && bucketPayload.size() < MAX_BUCKET_FILES) {
                    StagedAsset a = toUpload.get(idx);
                    if (!bucketPayload.isEmpty() && bucketBytes + a.bytes.length > MAX_BUCKET_BYTES) {
                        break;
                    }
                    Map<String, Object> item = new LinkedHashMap<>();
                    item.put("key", a.hash);
                    item.put("value", Base64.getEncoder().encodeToString(a.bytes));
                    Map<String, Object> metaMap = new LinkedHashMap<>();
                    metaMap.put("contentType", a.contentType);
                    item.put("metadata", metaMap);
                    item.put("base64", true);
                    bucketPayload.add(item);
                    bucketBytes += a.bytes.length;
                    idx++;
                }
                try {
                    cfApiJson("POST", "/pages/assets/upload", jwt, bucketPayload, 60000);
                } catch (CfApiException upErr) {
                    if (upErr.httpStatus == 401 || upErr.httpStatus == 403) {
                        jwt = fetchUploadJwt(cfg.accountId, cfg.project, cfg.apiToken);
                        cfApiJson("POST", "/pages/assets/upload", jwt, bucketPayload, 60000);
                    } else {
                        throw upErr;
                    }
                }
            }

            // Step 4: Upsert all asset hashes
            try {
                cfApiJson("POST", "/pages/assets/upsert-hashes", jwt, checkBody, 30000);
            } catch (CfApiException upHashErr) {
                tee.log("Note: upsert-hashes warning (" + upHashErr.getMessage() + "), continuing deployment...");
            }

            // Step 5: Finalize multipart deployment with manifest + branch + _headers
            Map<String, Object> manifestMap = new LinkedHashMap<>();
            for (StagedAsset a : assets) {
                manifestMap.put(a.webPath, a.hash);
            }
            String headersFileText = "/catalog.txt\n  Cache-Control: no-store, max-age=0\n/studio.manifest\n  Cache-Control: no-store, max-age=0\n";
            String boundary = "----Chiptune32Boundary" + System.currentTimeMillis() + "x" + Math.abs(manifestMap.hashCode());
            ByteArrayOutputStream mpOut = new ByteArrayOutputStream();
            writeMultipartField(mpOut, boundary, "manifest", MiniJson.stringify(manifestMap));
            writeMultipartField(mpOut, boundary, "branch", productionBranch);
            writeMultipartField(mpOut, boundary, "commit_message", "chiptune-android-studio");
            writeMultipartField(mpOut, boundary, "commit_dirty", "true");
            writeMultipartFile(mpOut, boundary, "_headers", "_headers", "text/plain", headersFileText.getBytes(StandardCharsets.UTF_8));
            mpOut.write(("--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));

            Map<String, String> depHeaders = new LinkedHashMap<>();
            depHeaders.put("Authorization", "Bearer " + cfg.apiToken);
            depHeaders.put("Content-Type", "multipart/form-data; boundary=" + boundary);
            depHeaders.put("Accept", "application/json");
            tee.log("Finalizing Cloudflare Pages deployment on branch '" + productionBranch + "'...");
            HttpResult depRes = httpRequest(
                "POST",
                apiBaseUrl + "/accounts/" + cfg.accountId + "/pages/projects/" + cfg.project + "/deployments",
                depHeaders,
                mpOut.toByteArray(),
                60000
            );
            if (depRes.status == 0 || depRes.status >= 400) {
                throw new IOException("Deployment finalize failed (HTTP " + depRes.status + "): " + depRes.text());
            }

            // Check if deployment response includes aliases/url
            try {
                Map<String, Object> depJson = MiniJson.parseObject(depRes.text());
                if (!MiniJson.getBoolean(depJson, "success", true)) {
                    throw new IOException("Deployment rejected: " + depRes.text());
                }
            } catch (IllegalArgumentException ignored) {}

            // Step 6: Verify live edge CRC32 match
            if (verifyLive) {
                tee.log("Verifying live catalog, .ct songs, and .mid sources on " + cfg.baseUrl + " ...");
                String problem = verifyRemote(cfg.baseUrl, songs, catalogBytes, ctMap, midiMap, tee);
                if (problem != null) {
                    tee.log("Upload finished, but live verification reported: " + problem);
                    return buildPublishResponse(2, lines, cfg.baseUrl);
                }
            }

            // Mark synced in studio-meta.json
            Map<String, Object> freshMeta = store.loadStudioMeta();
            freshMeta.put("lastPublishedCatalogCrc", Crc32Util.crc32(catalogBytes));
            freshMeta.put("deletedSinceSync", new ArrayList<Object>());
            store.saveStudioMeta(freshMeta);

            tee.log("Done! All " + songs.size() + " song(s) and " + midiCount + " MIDI file(s) are live on " + cfg.baseUrl);
            return buildPublishResponse(0, lines, cfg.baseUrl);
        } catch (Exception e) {
            tee.log("Publish failed: " + e.getMessage());
            CatalogStore.CloudConfig cfg = store.loadCloudConfig();
            return buildPublishResponse(1, lines, cfg != null ? cfg.baseUrl : null);
        }
    }

    private static Map<String, Object> buildPublishResponse(int code, List<String> lines, String baseUrl) {
        Map<String, Object> r = new LinkedHashMap<>();
        r.put("code", code);
        r.put("logs", String.join("\n", lines));
        if (baseUrl != null) r.put("baseUrl", baseUrl);
        return r;
    }

    @SuppressWarnings("unchecked")
    private boolean hasExistingDeployments(CatalogStore.CloudConfig cfg) {
        if (cfg.apiToken.isEmpty() || cfg.accountId.isEmpty() || cfg.project.isEmpty()) return false;
        try {
            Object res = cfApiJson("GET", "/accounts/" + cfg.accountId + "/pages/projects/" + cfg.project + "/deployments?per_page=1", cfg.apiToken, null, 12000);
            return (res instanceof List) && !((List<Object>) res).isEmpty();
        } catch (Exception e) {
            return false;
        }
    }

    private static void writeMultipartField(ByteArrayOutputStream out, String boundary, String name, String value) throws IOException {
        String head = "--" + boundary + "\r\n"
            + "Content-Disposition: form-data; name=\"" + name + "\"\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.write(value.getBytes(StandardCharsets.UTF_8));
        out.write("\r\n".getBytes(StandardCharsets.UTF_8));
    }

    private static void writeMultipartFile(
        ByteArrayOutputStream out,
        String boundary,
        String fieldName,
        String fileName,
        String contentType,
        byte[] data
    ) throws IOException {
        String head = "--" + boundary + "\r\n"
            + "Content-Disposition: form-data; name=\"" + fieldName + "\"; filename=\"" + fileName + "\"\r\n"
            + "Content-Type: " + contentType + "\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.write(data);
        out.write("\r\n".getBytes(StandardCharsets.UTF_8));
    }

    private String verifyRemote(
        String baseUrl,
        List<CatalogStore.CatalogSong> songs,
        byte[] expectedCatalog,
        Map<String, byte[]> ctMap,
        Map<String, byte[]> midiMap,
        Logger log
    ) {
        String problem = "unknown problem";
        for (int attempt = 1; attempt <= verifyTries; attempt++) {
            problem = "";
            HttpResult cat = fetchBytesRobust(baseUrl + "catalog.txt", 1, 10000);
            if (cat.status == 0) {
                problem = "cannot reach " + baseUrl + " (" + cat.error + ")";
            } else if (cat.status != 200) {
                problem = "catalog.txt answered HTTP " + cat.status;
            } else if (!java.util.Arrays.equals(cat.body, expectedCatalog)) {
                problem = "online catalog.txt has not updated yet";
            } else {
                for (CatalogStore.CatalogSong s : songs) {
                    HttpResult cr = fetchBytesRobust(baseUrl + s.file + "?v=" + s.crcHex, 1, 10000);
                    if (cr.status != 200) {
                        problem = s.file + " is not online yet (HTTP " + cr.status + ")";
                        break;
                    }
                    if (cr.body.length != s.size || Crc32Util.crc32(cr.body) != s.crc) {
                        problem = s.file + " online CRC differs from local file";
                        break;
                    }
                    String midName = s.file.replaceAll("\\.ct$", ".mid");
                    byte[] expMid = midiMap.get(midName);
                    if (expMid != null) {
                        String mCrcHex = Crc32Util.crc32Hex(expMid);
                        HttpResult mr = fetchBytesRobust(baseUrl + midName + "?v=" + mCrcHex, 1, 12000);
                        if (mr.status != 200) {
                            problem = midName + " is not online yet (HTTP " + mr.status + ")";
                            break;
                        }
                        if (mr.body.length != expMid.length || !Crc32Util.crc32Hex(mr.body).equals(mCrcHex)) {
                            problem = midName + " online CRC differs from local MIDI file";
                            break;
                        }
                    }
                }
            }
            if (problem.isEmpty()) return null;
            if (attempt < verifyTries) {
                log.log("  waiting for Cloudflare edge (" + attempt + "/" + verifyTries + "): " + problem);
                try {
                    Thread.sleep(verifyDelayMs);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
        return problem;
    }

    /**
     * Downloads and merges (or mirrors) catalog.txt + *.ct + *.mid + studio.manifest from Cloudflare Pages,
     * with multi-stage automatic troubleshooting for URL typos, missing subdomain suffixes, and stale caches.
     */
    @SuppressWarnings("unchecked")
    public Map<String, Object> pullFromCloud(String modeRaw, final Logger log) {
        String mode = "mirror".equalsIgnoreCase(modeRaw) ? "mirror" : "merge";
        final List<String> lines = new ArrayList<>();
        Logger tee = new Logger() {
            @Override
            public void log(String s) {
                lines.add(s);
                if (log != null) log.log(s);
            }
        };

        CatalogStore.CloudConfig cfg = store.loadCloudConfig();
        if (cfg == null || (cfg.baseUrl.isEmpty() && cfg.project.isEmpty())) {
            tee.log("Cloud Sync is not set up yet. Open the Cloud tab and enter your Pages project name or URL.");
            return buildPullResult(1, 0, 0, 0, 0, 0, null, lines);
        }
        String norm = CatalogStore.normalizeBaseUrl(cfg.baseUrl.isEmpty() ? cfg.project : cfg.baseUrl);
        if (norm != null && !norm.equals(cfg.baseUrl)) {
            cfg.baseUrl = norm;
            try { store.saveCloudConfig(cfg); } catch (IOException ignored) {}
        }

        tee.log("Checking online catalog at " + cfg.baseUrl + "catalog.txt ...");
        HttpResult catRes = fetchBytesRobust(cfg.baseUrl + "catalog.txt", 3, 15000);
        String repairedUrl = null;

        if (catRes.status != 200) {
            if (catRes.status == 404) {
                HttpResult rootRes = fetchBytesRobust(cfg.baseUrl, 1, 8000);
                if (rootRes.status == 200 && rootRes.text().contains("Chiptune song server")) {
                    tee.log("Site root is reachable \u2014 retrying catalog.txt with cache-bypass...");
                    catRes = fetchBytesRobust(cfg.baseUrl + "catalog.txt?force=" + System.currentTimeMillis(), 2, 12000);
                }
            }
            // If API token + accountId + project are configured, ask Cloudflare API for the exact live subdomain!
            if (catRes.status != 200 && !cfg.apiToken.isEmpty() && !cfg.project.isEmpty()) {
                try {
                    if (cfg.accountId.isEmpty()) {
                        Map<String, Object> disc = verifyAndDiscover(cfg.apiToken, "", null);
                        cfg.accountId = MiniJson.getString(disc, "accountId", "");
                    }
                    if (!cfg.accountId.isEmpty()) {
                        tee.log("[Troubleshooter] Querying Cloudflare Pages API for exact domain of '" + cfg.project + "'...");
                        Object projObj = cfApiJson("GET", "/accounts/" + cfg.accountId + "/pages/projects/" + cfg.project, cfg.apiToken, null, 15000);
                        if (projObj instanceof Map) {
                            String sub = MiniJson.getString((Map<String, Object>) projObj, "subdomain", "");
                            if (!sub.isEmpty()) {
                                String realUrl = "https://" + sub.replaceAll("/+$", "") + "/";
                                if (!realUrl.equalsIgnoreCase(cfg.baseUrl)) {
                                    tee.log("[Auto-Fix] Repaired BASE_URL from '" + cfg.baseUrl + "' -> '" + realUrl + "'");
                                    cfg.baseUrl = realUrl;
                                    repairedUrl = realUrl;
                                    store.saveCloudConfig(cfg);
                                    catRes = fetchBytesRobust(cfg.baseUrl + "catalog.txt", 2, 15000);
                                }
                            }
                        }
                    }
                } catch (Exception ignored) {}
            }

            if (catRes.status == 404) {
                tee.log("No catalog.txt published on " + cfg.baseUrl + " yet (empty project or wrong .pages.dev suffix).");
                return buildPullResult(2, 0, 0, 0, 0, 0, repairedUrl, lines);
            }
            if (catRes.status != 200) {
                tee.log("Could not reach " + cfg.baseUrl + "catalog.txt (" + (catRes.status != 0 ? "HTTP " + catRes.status : catRes.error) + ").");
                return buildPullResult(1, 0, 0, 0, 0, 0, repairedUrl, lines);
            }
        }

        String catText = Crc32Util.decodeUtf8NoBom(catRes.body);
        String[] catLines = catText.split("\\r?\\n");
        if (catLines.length == 0 || !"CATALOG 2".equals(catLines[0])) {
            tee.log("Error: Online catalog.txt does not start with 'CATALOG 2'.");
            return buildPullResult(1, 0, 0, 0, 0, 0, repairedUrl, lines);
        }

        List<CatalogStore.CatalogSong> remoteSongs = new ArrayList<>();
        for (int i = 1; i < catLines.length; i++) {
            String ln = catLines[i];
            if (ln.trim().isEmpty()) continue;
            String[] f = ln.split("\t", -1);
            if (f.length != 5 || !CatalogStore.SONG_FILE_RE.matcher(f[0]).matches()) continue;
            try {
                int sz = Integer.parseInt(f[1]);
                long crc = Long.parseLong(f[2], 16) & 0xFFFFFFFFL;
                long lenMs = Long.parseLong(f[3]);
                remoteSongs.add(new CatalogStore.CatalogSong(remoteSongs.size() + 1, f[0], sz, crc, f[2].toLowerCase(Locale.ROOT), lenMs, f[4]));
            } catch (NumberFormatException ignored) {}
        }

        // Fetch optional studio.manifest (with legacy studio-manifest.json fallback)
        Map<String, Object> manifest = null;
        Map<String, Map<String, Object>> manifestByCt = new LinkedHashMap<>();
        HttpResult manRes = fetchBytesRobust(cfg.baseUrl + "studio.manifest", 2, 10000);
        if (manRes.status != 200) {
            manRes = fetchBytesRobust(cfg.baseUrl + "studio-manifest.json", 1, 6000);
        }
        if (manRes.status == 200) {
            try {
                Map<String, Object> parsed = MiniJson.parseObject(manRes.text());
                if (parsed.get("songs") instanceof List) {
                    manifest = parsed;
                    for (Object o : (List<Object>) parsed.get("songs")) {
                        if (o instanceof Map) {
                            Map<String, Object> entry = (Map<String, Object>) o;
                            String ctF = MiniJson.getString(entry, "ctFile", "");
                            if (!ctF.isEmpty()) manifestByCt.put(ctF, entry);
                        }
                    }
                }
            } catch (Exception e) {
                tee.log("[Auto-Fallback] studio.manifest unreadable, syncing from catalog.txt directly.");
            }
        }

        File catDir = store.getCatalogDir();
        Map<String, Object> meta = store.loadStudioMeta();
        Map<String, Object> songsMeta = (Map<String, Object>) meta.get("songs");
        List<Object> deletedList = (List<Object>) meta.get("deletedSinceSync");
        Set<String> deletedSet = new LinkedHashSet<>();
        if ("merge".equals(mode)) {
            for (Object d : deletedList) if (d != null) deletedSet.add(String.valueOf(d));
        }

        List<String> localPrevOrder = new ArrayList<>();
        for (CatalogStore.CatalogSong ls : store.readCatalogOrdered()) localPrevOrder.add(ls.file);

        int downloadedCt = 0;
        int downloadedMidi = 0;
        int skippedCached = 0;
        int repairedFiles = 0;
        List<String> syncedRemoteOrder = new ArrayList<>();

        for (CatalogStore.CatalogSong rs : remoteSongs) {
            if ("merge".equals(mode) && deletedSet.contains(rs.file)) {
                tee.log("  skipping " + rs.file + " (deleted locally; use Mirror Cloud to restore)");
                continue;
            }
            File ctDest = new File(catDir, rs.file);
            boolean needCt = true;
            boolean wasCorrupt = false;
            if (ctDest.exists()) {
                try {
                    byte[] cur = CatalogStore.readBytes(ctDest);
                    if (cur.length == rs.size && Crc32Util.crc32(cur) == rs.crc && Crc32Util.isValidCt1Bytes(cur, rs.lengthMs)) {
                        needCt = false;
                    } else {
                        wasCorrupt = true;
                    }
                } catch (IOException ignored) {
                    wasCorrupt = true;
                }
            }

            if (needCt) {
                HttpResult dl = fetchBytesRobust(cfg.baseUrl + rs.file + "?v=" + rs.crcHex, 3, 20000);
                if (dl.status != 200) {
                    tee.log("  failed to download " + rs.file + " (HTTP " + dl.status + ")");
                    return buildPullResult(1, remoteSongs.size(), downloadedCt, downloadedMidi, skippedCached, repairedFiles, repairedUrl, lines);
                }
                if (dl.body.length != rs.size || Crc32Util.crc32(dl.body) != rs.crc || !Crc32Util.isValidCt1Bytes(dl.body, rs.lengthMs)) {
                    HttpResult dl2 = fetchBytesRobust(cfg.baseUrl + rs.file + "?nocache=" + System.currentTimeMillis(), 2, 20000);
                    if (dl2.status == 200 && dl2.body.length == rs.size && Crc32Util.crc32(dl2.body) == rs.crc) {
                        dl = dl2;
                    } else {
                        tee.log("  integrity mismatch on " + rs.file + " (expected CRC " + rs.crcHex + ")");
                        return buildPullResult(1, remoteSongs.size(), downloadedCt, downloadedMidi, skippedCached, repairedFiles, repairedUrl, lines);
                    }
                }
                try {
                    CatalogStore.writeBytesAtomic(ctDest, dl.body);
                } catch (IOException ioe) {
                    tee.log("  failed saving " + rs.file + ": " + ioe.getMessage());
                    return buildPullResult(1, remoteSongs.size(), downloadedCt, downloadedMidi, skippedCached, repairedFiles, repairedUrl, lines);
                }
                downloadedCt++;
                if (wasCorrupt) repairedFiles++;
            } else {
                skippedCached++;
            }
            syncedRemoteOrder.add(rs.file);

            // Download companion .mid file
            Map<String, Object> mEntry = manifestByCt.get(rs.file);
            String defaultMid = rs.file.replaceAll("\\.ct$", ".mid");
            String midSlug = mEntry != null ? MiniJson.getString(mEntry, "midiFile", defaultMid) : defaultMid;
            if (CatalogStore.MIDI_SLUG_RE.matcher(midSlug).matches()) {
                File midDest = new File(catDir, midSlug);
                int expMidSize = mEntry != null ? (int) MiniJson.getLong(mEntry, "midiSize", -1) : -1;
                String expMidCrc = mEntry != null ? MiniJson.getString(mEntry, "midiCrc", "").toLowerCase(Locale.ROOT) : "";
                boolean needMidi = true;
                boolean hadBrokenMid = false;
                if (midDest.exists()) {
                    try {
                        byte[] curM = CatalogStore.readBytes(midDest);
                        boolean validM = Crc32Util.isValidMidiBytes(curM);
                        boolean sizeOk = expMidSize <= 0 || curM.length == expMidSize;
                        boolean crcOk = expMidCrc.isEmpty() || Crc32Util.crc32Hex(curM).equals(expMidCrc);
                        if (validM && sizeOk && crcOk) needMidi = false;
                        else hadBrokenMid = true;
                    } catch (IOException ignored) {
                        hadBrokenMid = true;
                    }
                }
                boolean shouldFetchMid = needMidi && (mEntry == null || mEntry.get("midiFile") != null);
                if (shouldFetchMid) {
                    String q = !expMidCrc.isEmpty() ? ("?v=" + expMidCrc) : "";
                    HttpResult mr = fetchBytesRobust(cfg.baseUrl + midSlug + q, 2, 20000);
                    if (mr.status == 200 && Crc32Util.isValidMidiBytes(mr.body)) {
                        boolean crcMatch = expMidCrc.isEmpty() || Crc32Util.crc32Hex(mr.body).equals(expMidCrc);
                        if (crcMatch) {
                            try {
                                CatalogStore.writeBytesAtomic(midDest, mr.body);
                                downloadedMidi++;
                                if (hadBrokenMid) repairedFiles++;
                            } catch (IOException ignored) {}
                        }
                    }
                }
            }

            // Merge song metadata from studio.manifest
            if (mEntry != null) {
                Map<String, Object> curSm = songsMeta.get(rs.file) instanceof Map
                    ? new LinkedHashMap<>((Map<String, Object>) songsMeta.get(rs.file))
                    : new LinkedHashMap<>();
                if (mEntry.get("midiOriginalName") instanceof String) curSm.put("sourceMidi", mEntry.get("midiOriginalName"));
                if (mEntry.get("profileId") instanceof String) curSm.put("profileId", mEntry.get("profileId"));
                if (mEntry.get("key") instanceof String) curSm.put("key", mEntry.get("key"));
                if (mEntry.get("leadLock") instanceof Number) curSm.put("leadLock", mEntry.get("leadLock"));
                if (mEntry.get("bassLock") instanceof Number) curSm.put("bassLock", mEntry.get("bassLock"));
                if (mEntry.get("melodyCov") instanceof Number) curSm.put("melodyCov", mEntry.get("melodyCov"));
                if (mEntry.get("melodyNotes") instanceof Number) curSm.put("melodyNotes", mEntry.get("melodyNotes"));
                if (mEntry.get("chordsPreview") instanceof String) curSm.put("chordsPreview", mEntry.get("chordsPreview"));
                songsMeta.put(rs.file, curSm);
            }
        }

        // Import custom profiles from studio.manifest if present
        if (manifest != null && manifest.get("customProfiles") instanceof List) {
            List<Object> curProfs = store.loadUserProfiles();
            Set<String> existingIds = new LinkedHashSet<>();
            for (Object p : curProfs) {
                if (p instanceof Map) existingIds.add(MiniJson.getString((Map<String, Object>) p, "id", ""));
            }
            boolean changed = false;
            for (Object cp : (List<Object>) manifest.get("customProfiles")) {
                if (cp instanceof Map) {
                    String id = MiniJson.getString((Map<String, Object>) cp, "id", "");
                    if (!id.isEmpty() && !existingIds.contains(id)) {
                        curProfs.add(cp);
                        existingIds.add(id);
                        changed = true;
                    }
                }
            }
            if (changed) {
                try { store.saveUserProfiles(curProfs); } catch (IOException ignored) {}
            }
        }

        try {
            if ("mirror".equals(mode)) {
                Set<String> keepCt = new LinkedHashSet<>(syncedRemoteOrder);
                Set<String> keepMid = new LinkedHashSet<>();
                for (String ct : keepCt) keepMid.add(ct.replaceAll("\\.ct$", ".mid"));
                File[] existingFiles = catDir.listFiles();
                if (existingFiles != null) {
                    for (File f : existingFiles) {
                        String nm = f.getName();
                        if (nm.endsWith(".ct") && !keepCt.contains(nm)) f.delete();
                        else if (nm.endsWith(".mid") && !keepMid.contains(nm)) f.delete();
                    }
                }
                store.writeCatalogWithExactOrder(syncedRemoteOrder);
                meta.put("deletedSinceSync", new ArrayList<Object>());
            } else {
                List<String> mergedOrder = new ArrayList<>(syncedRemoteOrder);
                for (String lf : localPrevOrder) {
                    if (!mergedOrder.contains(lf) && !deletedSet.contains(lf) && new File(catDir, lf).exists()) {
                        mergedOrder.add(lf);
                    }
                }
                store.writeCatalogWithExactOrder(mergedOrder);
            }

            int localCount = store.readCatalogOrdered().size();
            if ("mirror".equals(mode) || (localCount == remoteSongs.size() && deletedSet.isEmpty())) {
                meta.put("lastPublishedCatalogCrc", store.getCatalogCrc());
            }
            store.saveStudioMeta(meta);
        } catch (IOException ioe) {
            tee.log("Failed updating local catalog: " + ioe.getMessage());
            return buildPullResult(1, remoteSongs.size(), downloadedCt, downloadedMidi, skippedCached, repairedFiles, repairedUrl, lines);
        }

        tee.log(
            "Cloud sync complete: " + remoteSongs.size() + " online song(s) \u2014 downloaded "
            + downloadedCt + " .ct, " + downloadedMidi + " .mid, " + skippedCached + " cached"
            + (repairedFiles > 0 ? (", " + repairedFiles + " repaired") : "") + "."
        );
        return buildPullResult(0, remoteSongs.size(), downloadedCt, downloadedMidi, skippedCached, repairedFiles, repairedUrl, lines);
    }

    private static Map<String, Object> buildPullResult(
        int code,
        int remoteSongsCount,
        int downloadedCt,
        int downloadedMidi,
        int skippedCached,
        int repairedFiles,
        String repairedBaseUrl,
        List<String> lines
    ) {
        Map<String, Object> r = new LinkedHashMap<>();
        r.put("code", code);
        r.put("remoteSongsCount", remoteSongsCount);
        r.put("downloadedCt", downloadedCt);
        r.put("downloadedMidi", downloadedMidi);
        r.put("skippedCached", skippedCached);
        r.put("repairedFiles", repairedFiles);
        if (repairedBaseUrl != null) r.put("repairedBaseUrl", repairedBaseUrl);
        r.put("logs", String.join("\n", lines));
        return r;
    }
}
