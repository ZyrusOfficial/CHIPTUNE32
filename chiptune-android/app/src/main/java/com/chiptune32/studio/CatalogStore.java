package com.chiptune32.studio;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Thread-safe persistent storage manager for CHIPTUNE32 Android Studio.
 * Stores catalog.txt, *.ct, companion *.mid files, studio-meta.json, profiles.user.json,
 * response.json, and cloud.config.json inside the app's private internal directory.
 */
public final class CatalogStore {
    public static final Pattern SONG_FILE_RE = Pattern.compile("^[a-z0-9_]{1,24}\\.ct$");
    public static final Pattern MIDI_SLUG_RE = Pattern.compile("^[a-z0-9_]{1,24}\\.mid$");
    public static final Pattern PROJECT_NAME_RE = Pattern.compile("^(?:[a-z0-9]|[a-z0-9][a-z0-9-]{0,56}[a-z0-9])$");
    public static final int MAX_SONGS = 96;

    private final File baseDir;
    private final File catalogDir;
    private final File metaFile;
    private final File userProfilesFile;
    private final File responseFile;
    private final File cloudConfigFile;
    private final Random rng = new Random();

    public static final class CatalogSong {
        public final int slot;
        public final String file;
        public final int size;
        public final long crc;
        public final String crcHex;
        public final long lengthMs;
        public final String title;

        public CatalogSong(int slot, String file, int size, long crc, String crcHex, long lengthMs, String title) {
            this.slot = slot;
            this.file = file;
            this.size = size;
            this.crc = crc;
            this.crcHex = crcHex;
            this.lengthMs = lengthMs;
            this.title = title;
        }
    }

    public static final class CloudConfig {
        public String project = "";
        public String branch = "main";
        public String baseUrl = "";
        public String accountId = "";
        public String apiToken = "";
    }

    public CatalogStore(File baseDir) {
        this.baseDir = baseDir;
        this.catalogDir = new File(baseDir, "catalog");
        this.metaFile = new File(baseDir, "studio-meta.json");
        this.userProfilesFile = new File(baseDir, "profiles.user.json");
        this.responseFile = new File(baseDir, "response.json");
        this.cloudConfigFile = new File(baseDir, "cloud.config.json");
        if (!this.catalogDir.exists()) {
            this.catalogDir.mkdirs();
        }
    }

    public File getCatalogDir() {
        if (!catalogDir.exists()) catalogDir.mkdirs();
        return catalogDir;
    }

    public static byte[] readBytes(File f) throws IOException {
        long len = f.length();
        if (len > 64L * 1024L * 1024L) {
            throw new IOException("File too large: " + f.getName());
        }
        byte[] buf = new byte[(int) len];
        try (FileInputStream in = new FileInputStream(f)) {
            int off = 0;
            while (off < buf.length) {
                int r = in.read(buf, off, buf.length - off);
                if (r < 0) break;
                off += r;
            }
            if (off != buf.length) {
                byte[] exact = new byte[off];
                System.arraycopy(buf, 0, exact, 0, off);
                return exact;
            }
        }
        return buf;
    }

    public static void writeBytesAtomic(File target, byte[] data) throws IOException {
        File parent = target.getParentFile();
        if (parent != null && !parent.exists()) {
            parent.mkdirs();
        }
        File tmp = new File(parent, target.getName() + ".tmp." + Thread.currentThread().getId());
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(data);
            out.getFD().sync();
        }
        if (!tmp.renameTo(target)) {
            if (target.exists() && !target.delete()) {
                tmp.delete();
                throw new IOException("Could not replace " + target.getName());
            }
            if (!tmp.renameTo(target)) {
                try (FileOutputStream out = new FileOutputStream(target)) {
                    out.write(data);
                    out.getFD().sync();
                } finally {
                    tmp.delete();
                }
            }
        }
    }

    public static void writeUtf8Atomic(File target, String text) throws IOException {
        writeBytesAtomic(target, text.getBytes(StandardCharsets.UTF_8));
    }

    public static String normalizeBaseUrl(String raw) {
        if (raw == null) return null;
        String u = raw.trim().replaceAll("^[\"']+|[\"']+$", "");
        if (u.isEmpty()) return null;
        if (u.matches("^[a-zA-Z][a-zA-Z0-9+.-]*://.*")) {
            if (!u.matches("(?i)^https?://.*")) return null;
        } else if (PROJECT_NAME_RE.matcher(u.toLowerCase(Locale.ROOT)).matches()) {
            u = "https://" + u.toLowerCase(Locale.ROOT) + ".pages.dev/";
        } else if (u.matches("(?i)^[a-z0-9.-]+\\.[a-z]{2,}(?:/.*)?$")) {
            u = "https://" + u;
        } else {
            return null;
        }
        u = u.replaceAll("(?i)/(?:catalog\\.txt|studio\\.manifest|studio-manifest\\.json|index\\.html)(?:\\?.*)?$", "/");
        u = u.replaceAll("(?i)^http://([a-z0-9-]+\\.pages\\.dev)", "https://$1");
        if (!u.endsWith("/")) u += "/";
        return u;
    }

    public static String extractAccountId(String raw) {
        if (raw == null) return "";
        String t = raw.trim();
        java.util.regex.Matcher m = Pattern.compile("(?i)\\b([0-9a-f]{32})\\b").matcher(t);
        if (m.find()) {
            return m.group(1).toLowerCase(Locale.ROOT);
        }
        return t;
    }

    public synchronized CloudConfig loadCloudConfig() {
        if (!cloudConfigFile.exists()) return null;
        try {
            Map<String, Object> m = MiniJson.parseObject(Crc32Util.decodeUtf8NoBom(readBytes(cloudConfigFile)));
            CloudConfig c = new CloudConfig();
            c.project = MiniJson.getString(m, "project", "").trim();
            c.branch = MiniJson.getString(m, "branch", "main").trim();
            if (c.branch.isEmpty()) c.branch = "main";
            String norm = normalizeBaseUrl(MiniJson.getString(m, "baseUrl", ""));
            c.baseUrl = norm != null ? norm : MiniJson.getString(m, "baseUrl", "").trim();
            c.accountId = extractAccountId(MiniJson.getString(m, "accountId", ""));
            c.apiToken = MiniJson.getString(m, "apiToken", "").trim();
            if (c.project.isEmpty() && c.baseUrl.isEmpty() && c.apiToken.isEmpty()) {
                return null;
            }
            return c;
        } catch (Exception e) {
            return null;
        }
    }

    public synchronized void saveCloudConfig(CloudConfig c) throws IOException {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("project", c.project == null ? "" : c.project.trim());
        m.put("branch", (c.branch == null || c.branch.trim().isEmpty()) ? "main" : c.branch.trim());
        String norm = normalizeBaseUrl(c.baseUrl);
        m.put("baseUrl", norm != null ? norm : (c.baseUrl == null ? "" : c.baseUrl.trim()));
        m.put("accountId", extractAccountId(c.accountId));
        m.put("apiToken", c.apiToken == null ? "" : c.apiToken.trim());
        writeUtf8Atomic(cloudConfigFile, MiniJson.stringifyPretty(m) + "\n");
        cloudConfigFile.setReadable(false, false);
        cloudConfigFile.setReadable(true, true);
    }

    @SuppressWarnings("unchecked")
    public synchronized Map<String, Object> loadStudioMeta() {
        Map<String, Object> def = new LinkedHashMap<>();
        def.put("deletedSinceSync", new ArrayList<Object>());
        def.put("songs", new LinkedHashMap<String, Object>());
        if (!metaFile.exists()) return def;
        try {
            Map<String, Object> parsed = MiniJson.parseObject(Crc32Util.decodeUtf8NoBom(readBytes(metaFile)));
            if (parsed.get("lastPublishedCatalogCrc") instanceof Number) {
                def.put("lastPublishedCatalogCrc", ((Number) parsed.get("lastPublishedCatalogCrc")).longValue());
            }
            if (parsed.get("deletedSinceSync") instanceof List) {
                def.put("deletedSinceSync", new ArrayList<>((List<Object>) parsed.get("deletedSinceSync")));
            }
            if (parsed.get("songs") instanceof Map) {
                def.put("songs", new LinkedHashMap<>((Map<String, Object>) parsed.get("songs")));
            }
        } catch (Exception ignored) {}
        return def;
    }

    public synchronized void saveStudioMeta(Map<String, Object> meta) throws IOException {
        writeUtf8Atomic(metaFile, MiniJson.stringifyPretty(meta) + "\n");
    }

    public synchronized List<Object> loadUserProfiles() {
        if (!userProfilesFile.exists()) return new ArrayList<>();
        try {
            return MiniJson.parseArray(Crc32Util.decodeUtf8NoBom(readBytes(userProfilesFile)));
        } catch (Exception e) {
            return new ArrayList<>();
        }
    }

    public synchronized void saveUserProfiles(List<Object> profiles) throws IOException {
        writeUtf8Atomic(userProfilesFile, MiniJson.stringifyPretty(profiles) + "\n");
    }

    @SuppressWarnings("unchecked")
    public synchronized Map<String, Object> loadResponseCurve() {
        if (!responseFile.exists()) return null;
        try {
            Map<String, Object> j = MiniJson.parseObject(Crc32Util.decodeUtf8NoBom(readBytes(responseFile)));
            Object notes = j.get("notes");
            if (notes instanceof Map) return (Map<String, Object>) notes;
            return j;
        } catch (Exception e) {
            return null;
        }
    }

    public synchronized void saveResponseCurveJson(String jsonText) throws IOException {
        Map<String, Object> parsed = MiniJson.parseObject(jsonText);
        Object notes = parsed.get("notes") instanceof Map ? parsed.get("notes") : parsed;
        Map<String, Object> wrap = new LinkedHashMap<>();
        wrap.put("notes", notes);
        writeUtf8Atomic(responseFile, MiniJson.stringifyPretty(wrap) + "\n");
    }

    public synchronized void clearResponseCurve() {
        if (responseFile.exists()) responseFile.delete();
    }

    public synchronized List<CatalogSong> readCatalogOrdered() {
        File catFile = new File(getCatalogDir(), "catalog.txt");
        if (!catFile.exists()) return new ArrayList<>();
        try {
            String clean = Crc32Util.decodeUtf8NoBom(readBytes(catFile));
            String[] lines = clean.split("\\r?\\n");
            if (lines.length == 0 || !"CATALOG 2".equals(lines[0])) return new ArrayList<>();
            List<CatalogSong> res = new ArrayList<>();
            for (int i = 1; i < lines.length; i++) {
                String ln = lines[i];
                if (ln.trim().isEmpty()) continue;
                String[] f = ln.split("\t", -1);
                if (f.length != 5) continue;
                File songF = new File(getCatalogDir(), f[0]);
                if (!SONG_FILE_RE.matcher(f[0]).matches() || !songF.exists()) continue;
                int size = Integer.parseInt(f[1]);
                long crc = Long.parseLong(f[2], 16) & 0xFFFFFFFFL;
                long lengthMs = Long.parseLong(f[3]);
                res.add(new CatalogSong(res.size() + 1, f[0], size, crc, f[2].toLowerCase(Locale.ROOT), lengthMs, f[4]));
            }
            return res;
        } catch (Exception e) {
            return new ArrayList<>();
        }
    }

    public synchronized List<CatalogSong> writeCatalogWithExactOrder(List<String> orderedFiles) throws IOException {
        File dir = getCatalogDir();
        Map<String, CatalogSong> present = new LinkedHashMap<>();
        File[] list = dir.listFiles();
        List<String> names = new ArrayList<>();
        if (list != null) {
            for (File f : list) {
                if (f.isFile() && SONG_FILE_RE.matcher(f.getName()).matches()) {
                    names.add(f.getName());
                }
            }
        }
        Collections.sort(names);
        for (String fn : names) {
            File full = new File(dir, fn);
            byte[] data = readBytes(full);
            String headChunk = new String(data, 0, Math.min(data.length, 220), StandardCharsets.UTF_8);
            String firstLine = headChunk.split("\\r?\\n", 2)[0];
            Crc32Util.CtHeader hdr = Crc32Util.parseCt1Header(firstLine);
            if (hdr != null) {
                long crc = Crc32Util.crc32(data);
                present.put(fn, new CatalogSong(0, fn, data.length, crc, Crc32Util.toHex8(crc), hdr.lengthMs, hdr.title));
            }
        }

        Set<String> finalOrder = new LinkedHashSet<>();
        if (orderedFiles != null) {
            for (String f : orderedFiles) {
                if (present.containsKey(f)) finalOrder.add(f);
            }
        }
        for (String f : names) {
            if (present.containsKey(f)) finalOrder.add(f);
        }

        StringBuilder sb = new StringBuilder();
        sb.append("CATALOG 2\n");
        List<CatalogSong> out = new ArrayList<>();
        int slot = 1;
        for (String f : finalOrder) {
            CatalogSong e = present.get(f);
            CatalogSong slotted = new CatalogSong(slot++, e.file, e.size, e.crc, e.crcHex, e.lengthMs, e.title);
            out.add(slotted);
            sb.append(slotted.file).append('\t')
              .append(slotted.size).append('\t')
              .append(slotted.crcHex).append('\t')
              .append(slotted.lengthMs).append('\t')
              .append(slotted.title).append('\n');
        }
        writeUtf8Atomic(new File(dir, "catalog.txt"), sb.toString());
        return out;
    }

    public synchronized String chooseSongSlug(String rawBase, String songTitle) {
        String normBase = Normalizer.normalize(rawBase == null ? "" : rawBase, Normalizer.Form.NFKC).trim();
        String rawAscii = normBase.toLowerCase(Locale.ROOT)
            .replaceAll("[^a-z0-9]+", "_")
            .replaceAll("^_+|_+$", "");
        String hashHex = Crc32Util.crc32Hex(normBase.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.UTF_8));

        boolean hasNonAscii = false;
        for (int i = 0; i < normBase.length(); i++) {
            if (normBase.charAt(i) > 0x7F) {
                hasNonAscii = true;
                break;
            }
        }
        if (rawAscii.isEmpty()) {
            return hasNonAscii ? ("song_" + hashHex) : "song";
        }

        String primary = rawAscii.substring(0, Math.min(24, rawAscii.length())).replaceAll("_+$", "");
        if (primary.isEmpty()) primary = "song";
        boolean lossy = rawAscii.length() > 24 || hasNonAscii;
        if (!lossy) return primary;

        File existingPrimary = new File(getCatalogDir(), primary + ".ct");
        int titleBytes = songTitle.getBytes(StandardCharsets.UTF_8).length;
        if (!existingPrimary.exists() && titleBytes < 47) return primary;
        if (existingPrimary.exists()) {
            try {
                byte[] d = readBytes(existingPrimary);
                String firstLine = new String(d, 0, Math.min(d.length, 220), StandardCharsets.UTF_8).split("\\r?\\n", 2)[0];
                Crc32Util.CtHeader h = Crc32Util.parseCt1Header(firstLine);
                if (h == null || (h.title.equals(songTitle) && titleBytes < 47)) return primary;
            } catch (IOException ignored) {}
        }

        String prefix = primary.substring(0, Math.min(19, primary.length())).replaceAll("_+$", "");
        if (prefix.isEmpty()) prefix = "song";
        return prefix + "_" + hashHex.substring(0, 4);
    }

    public synchronized String freshReplacementSlug(String rawBase, String oldCtFile) {
        String norm = Normalizer.normalize(rawBase == null ? "" : rawBase, Normalizer.Form.NFKC)
            .toLowerCase(Locale.ROOT)
            .replaceAll("[^a-z0-9]+", "_")
            .replaceAll("^_+|_+$", "");
        if (norm.isEmpty()) norm = "song";
        String prefix = norm.substring(0, Math.min(18, norm.length())).replaceAll("_+$", "");
        if (prefix.isEmpty()) prefix = "song";
        int tagVal = (int) ((System.currentTimeMillis() ^ rng.nextInt(0x10000)) & 0xFFFF);
        String tag = String.format(Locale.ROOT, "%04x", tagVal);
        String cand = prefix + "_v" + tag;
        if ((cand + ".ct").equals(oldCtFile)) {
            cand = prefix + "_w" + tag;
        }
        return cand;
    }

    @SuppressWarnings("unchecked")
    public synchronized String saveConvertedSong(
        String rawBaseName,
        String songTitle,
        String ctText,
        byte[] midiBytes,
        String originalMidiName,
        String replaceFile,
        Map<String, Object> reportMeta
    ) throws IOException {
        File dir = getCatalogDir();
        List<String> prevOrder = new ArrayList<>();
        for (CatalogSong s : readCatalogOrdered()) prevOrder.add(s.file);

        boolean hasReplace = replaceFile != null && !replaceFile.trim().isEmpty();
        if (!hasReplace && prevOrder.size() >= MAX_SONGS) {
            String probeSlug = chooseSongSlug(rawBaseName, songTitle) + ".ct";
            if (!prevOrder.contains(probeSlug)) {
                throw new IOException("Catalog already has all 96 ESP32 song slots filled. Delete or replace a slot first.");
            }
        }

        String slug = hasReplace
            ? freshReplacementSlug(rawBaseName, replaceFile.trim())
            : chooseSongSlug(rawBaseName, songTitle);
        String ctName = slug + ".ct";

        writeUtf8Atomic(new File(dir, ctName), ctText);
        if (Crc32Util.isValidMidiBytes(midiBytes)) {
            writeBytesAtomic(new File(dir, slug + ".mid"), midiBytes);
        }

        Map<String, Object> meta = loadStudioMeta();
        Map<String, Object> songsMeta = (Map<String, Object>) meta.get("songs");
        List<Object> deleted = (List<Object>) meta.get("deletedSinceSync");

        if (hasReplace && !replaceFile.trim().equals(ctName)) {
            String old = replaceFile.trim();
            File oldCt = new File(dir, old);
            if (oldCt.exists()) oldCt.delete();
            File oldMid = new File(dir, old.replaceAll("\\.ct$", ".mid"));
            if (oldMid.exists()) oldMid.delete();
            songsMeta.remove(old);
            deleted.remove(old);
            deleted.add(old);
            int idx = prevOrder.indexOf(old);
            if (idx >= 0) prevOrder.set(idx, ctName);
            else prevOrder.add(ctName);
            writeCatalogWithExactOrder(prevOrder);
        } else {
            if (!prevOrder.contains(ctName)) prevOrder.add(ctName);
            writeCatalogWithExactOrder(prevOrder);
        }
        deleted.remove(ctName);

        Map<String, Object> entryMeta = new LinkedHashMap<>();
        if (originalMidiName != null && !originalMidiName.isEmpty()) {
            String safeOrig = originalMidiName.replaceAll("[<>:\"/\\\\|?*]+", "_");
            entryMeta.put("sourceMidi", safeOrig);
        }
        if (reportMeta != null) {
            for (Map.Entry<String, Object> e : reportMeta.entrySet()) {
                if (e.getValue() != null) entryMeta.put(e.getKey(), e.getValue());
            }
        }
        songsMeta.put(ctName, entryMeta);
        saveStudioMeta(meta);
        return ctName;
    }

    public synchronized void reorderSongs(List<String> orderedFiles) throws IOException {
        writeCatalogWithExactOrder(orderedFiles);
    }

    public synchronized String renameSong(String ctFile, String cleanedTitle) throws IOException {
        if (!SONG_FILE_RE.matcher(ctFile).matches()) {
            throw new IOException("Invalid song filename");
        }
        File fp = new File(getCatalogDir(), ctFile);
        if (!fp.exists()) throw new IOException("Song file not found");
        String raw = Crc32Util.decodeUtf8NoBom(readBytes(fp));
        String[] lines = raw.split("\\r?\\n", -1);
        Crc32Util.CtHeader hdr = Crc32Util.parseCt1Header(lines[0]);
        if (hdr == null) throw new IOException("Invalid CT1 header");
        lines[0] = "CT1 " + hdr.lengthMs + " " + hdr.eventCount + " " + cleanedTitle;
        writeUtf8Atomic(fp, String.join("\n", lines));

        List<String> order = new ArrayList<>();
        for (CatalogSong s : readCatalogOrdered()) order.add(s.file);
        writeCatalogWithExactOrder(order);
        return cleanedTitle;
    }

    @SuppressWarnings("unchecked")
    public synchronized void deleteSongs(List<String> filesToDelete) throws IOException {
        Set<String> delSet = new LinkedHashSet<>(filesToDelete);
        List<String> remaining = new ArrayList<>();
        for (CatalogSong s : readCatalogOrdered()) {
            if (!delSet.contains(s.file)) remaining.add(s.file);
        }
        Map<String, Object> meta = loadStudioMeta();
        Map<String, Object> songsMeta = (Map<String, Object>) meta.get("songs");
        List<Object> deleted = (List<Object>) meta.get("deletedSinceSync");

        for (String f : delSet) {
            if (!SONG_FILE_RE.matcher(f).matches()) continue;
            File ct = new File(getCatalogDir(), f);
            if (ct.exists()) ct.delete();
            File mid = new File(getCatalogDir(), f.replaceAll("\\.ct$", ".mid"));
            if (mid.exists()) mid.delete();
            songsMeta.remove(f);
            if (!deleted.contains(f)) deleted.add(f);
        }
        saveStudioMeta(meta);
        writeCatalogWithExactOrder(remaining);
    }

    public synchronized String readSongCt(String ctFile) throws IOException {
        if (!SONG_FILE_RE.matcher(ctFile).matches()) {
            throw new IOException("Invalid song filename");
        }
        File fp = new File(getCatalogDir(), ctFile);
        if (!fp.exists()) throw new IOException("Song file not found");
        return Crc32Util.decodeUtf8NoBom(readBytes(fp));
    }

    public synchronized byte[] readSongMidi(String ctFile) throws IOException {
        if (!SONG_FILE_RE.matcher(ctFile).matches()) {
            throw new IOException("Invalid song filename");
        }
        File mp = new File(getCatalogDir(), ctFile.replaceAll("\\.ct$", ".mid"));
        if (!mp.exists()) return null;
        return readBytes(mp);
    }

    @SuppressWarnings("unchecked")
    public synchronized Map<String, Object> getSongMeta(String ctFile) {
        Map<String, Object> meta = loadStudioMeta();
        Map<String, Object> songs = (Map<String, Object>) meta.get("songs");
        Object sm = songs.get(ctFile);
        if (sm instanceof Map) return new LinkedHashMap<>((Map<String, Object>) sm);
        return null;
    }

    public synchronized long getCatalogCrc() {
        File catFile = new File(getCatalogDir(), "catalog.txt");
        if (!catFile.exists()) return 0L;
        try {
            return Crc32Util.crc32(readBytes(catFile));
        } catch (IOException e) {
            return 0L;
        }
    }

    @SuppressWarnings("unchecked")
    public synchronized Map<String, Object> buildStatePayload(List<Object> builtinProfiles) {
        Map<String, Object> meta = loadStudioMeta();
        Map<String, Object> songsMeta = (Map<String, Object>) meta.get("songs");
        List<CatalogSong> rawSongs = readCatalogOrdered();
        long catCrc = getCatalogCrc();
        CloudConfig cfg = loadCloudConfig();

        String syncState = "unconfigured";
        if (cfg != null && (!cfg.baseUrl.isEmpty() || !cfg.project.isEmpty())) {
            Object lastPub = meta.get("lastPublishedCatalogCrc");
            boolean matches = (lastPub instanceof Number)
                && (((Number) lastPub).longValue() == catCrc)
                && !rawSongs.isEmpty();
            syncState = matches ? "synced" : "dirty";
        }

        List<Object> songsList = new ArrayList<>();
        for (CatalogSong s : rawSongs) {
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("slot", s.slot);
            item.put("file", s.file);
            item.put("size", s.size);
            item.put("crcHex", s.crcHex);
            item.put("lengthMs", s.lengthMs);
            item.put("title", s.title);
            Map<String, Object> sm = songsMeta.get(s.file) instanceof Map
                ? (Map<String, Object>) songsMeta.get(s.file)
                : Collections.emptyMap();
            if (sm.get("key") != null) item.put("key", sm.get("key"));
            if (sm.get("profileId") != null) item.put("profileId", sm.get("profileId"));
            if (sm.get("sourceMidi") != null) item.put("sourceMidi", sm.get("sourceMidi"));
            File midFile = new File(getCatalogDir(), s.file.replaceAll("\\.ct$", ".mid"));
            item.put("hasMidi", midFile.exists() && midFile.length() >= 14);
            songsList.add(item);
        }

        List<Object> allProfiles = new ArrayList<>();
        if (builtinProfiles != null) allProfiles.addAll(builtinProfiles);
        allProfiles.addAll(loadUserProfiles());

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("songs", songsList);
        out.put("profiles", allProfiles);
        if (cfg != null) {
            Map<String, Object> pubMap = new LinkedHashMap<>();
            pubMap.put("project", cfg.project);
            pubMap.put("branch", cfg.branch);
            pubMap.put("baseUrl", cfg.baseUrl);
            pubMap.put("accountId", cfg.accountId);
            pubMap.put("hasApiToken", !cfg.apiToken.isEmpty());
            if (!cfg.apiToken.isEmpty()) {
                int len = cfg.apiToken.length();
                String masked = len <= 8
                    ? "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022"
                    : cfg.apiToken.substring(0, 4) + "\u2022\u2022\u2022\u2022" + cfg.apiToken.substring(len - 4);
                pubMap.put("maskedToken", masked);
            } else {
                pubMap.put("maskedToken", "");
            }
            out.put("publishConfig", pubMap);
        } else {
            out.put("publishConfig", null);
        }
        out.put("syncState", syncState);
        Map<String, Object> resp = loadResponseCurve();
        out.put("hasResponseCurve", resp != null);
        out.put("responseCurve", resp);
        return out;
    }
}
