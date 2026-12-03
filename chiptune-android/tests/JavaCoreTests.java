import com.chiptune32.studio.Blake3;
import com.chiptune32.studio.CatalogStore;
import com.chiptune32.studio.CloudflareClient;
import com.chiptune32.studio.Crc32Util;
import com.chiptune32.studio.MiniJson;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public final class JavaCoreTests {
    private static void assertTrue(boolean cond, String msg) {
        if (!cond) throw new AssertionError("ASSERTION FAILED: " + msg);
    }

    private static void assertEquals(Object expected, Object actual, String msg) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError("ASSERTION FAILED (" + msg + "): expected <" + expected + "> but got <" + actual + ">");
        }
    }

    private static byte[] makeSampleMidi(int note) {
        // Minimal valid 1-track Standard MIDI File ("MThd" + "MTrk" with note on/off)
        return new byte[] {
            0x4D, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06,
            0x00, 0x00, 0x00, 0x01, 0x01, (byte) 0xE0,
            0x4D, 0x54, 0x72, 0x6B, 0x00, 0x00, 0x00, 0x0C,
            0x00, (byte) 0x90, (byte) note, 0x64,
            0x40, (byte) 0x80, (byte) note, 0x00,
            0x00, (byte) 0xFF, 0x2F, 0x00
        };
    }

    private static String makeSampleCt(String title, int note, int lenMs) {
        return "CT1 " + lenMs + " 3 " + title + "\n"
            + "A" + note + ".f~a\n"
            + (lenMs / 2) + "a\n"
            + (lenMs - (lenMs / 2)) + "E\n";
    }

    @SuppressWarnings("unchecked")
    private static void testBlake3Vectors() throws Exception {
        // Always check canonical empty + multi-chunk vectors
        assertEquals(
            "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262",
            Blake3.hashHex(new byte[0]),
            "BLAKE3 empty vector"
        );
        byte[] b2049 = new byte[2049];
        for (int i = 0; i < b2049.length; i++) b2049[i] = (byte) (i % 251);
        assertEquals(64, Blake3.hashHex(b2049).length(), "BLAKE3 2049-byte length");

        File tvFile = new File("chiptune-android/tests/blake3_test_vectors.json");
        if (!tvFile.exists()) tvFile = new File("tests/blake3_test_vectors.json");
        if (!tvFile.exists()) tvFile = new File("/tmp/blake3_test_vectors.json");
        if (tvFile.exists()) {
            String raw = Files.readString(tvFile.toPath(), StandardCharsets.UTF_8);
            Map<String, Object> doc = MiniJson.parseObject(raw);
            byte[] key = ((String) doc.get("key")).getBytes(StandardCharsets.UTF_8);
            String ctx = (String) doc.get("context_string");
            List<Object> cases = (List<Object>) doc.get("cases");
            for (Object item : cases) {
                Map<String, Object> c = (Map<String, Object>) item;
                int len = (int) MiniJson.getLong(c, "input_len", 0);
                String expHash = (String) c.get("hash");
                String expKeyed = (String) c.get("keyed_hash");
                String expDerive = (String) c.get("derive_key");
                byte[] input = new byte[len];
                for (int i = 0; i < len; i++) input[i] = (byte) (i % 251);
                int extBytes = expHash.length() / 2;
                assertEquals(expHash, Blake3.newHasher().update(input).finalizeHex(extBytes), "BLAKE3 hash len=" + len);
                assertEquals(expKeyed, Blake3.newKeyedHasher(key).update(input).finalizeHex(extBytes), "BLAKE3 keyed len=" + len);
                assertEquals(expDerive, Blake3.newDeriveKeyHasher(ctx).update(input).finalizeHex(extBytes), "BLAKE3 derive len=" + len);
            }
            System.out.println("  [OK] BLAKE3 verified against all " + cases.size() + " official test vectors.");
        }
    }

    private static void testCatalogStoreOperations() throws Exception {
        Path tmp = Files.createTempDirectory("chiptune-store-test-");
        CatalogStore store = new CatalogStore(tmp.toFile());

        // Account ID extraction from full dashboard URL
        assertEquals(
            "0123456789abcdef0123456789abcdef",
            CatalogStore.extractAccountId("https://dash.cloudflare.com/0123456789ABCDEF0123456789abcdef/pages/view/chiptune"),
            "extractAccountId from URL"
        );
        assertEquals(
            "https://chiptune-natividad-4821.pages.dev/",
            CatalogStore.normalizeBaseUrl("chiptune-natividad-4821"),
            "normalizeBaseUrl project shorthand"
        );

        // Save 2 songs (including CJK filename)
        Map<String, Object> m1 = new LinkedHashMap<>();
        m1.put("key", "C major");
        m1.put("profileId", "studio_4bz");
        m1.put("leadLock", 98);
        String f1 = store.saveConvertedSong(
            "Cruel Angel Thesis",
            "Cruel Angel Thesis",
            makeSampleCt("Cruel Angel Thesis", 72, 2000),
            makeSampleMidi(72),
            "Cruel Angel Thesis.mid",
            null,
            m1
        );
        assertEquals("cruel_angel_thesis.ct", f1, "ASCII slug");

        String f2 = store.saveConvertedSong(
            "\u591c\u306b\u99c6\u3051\u308b",
            "Yoru ni Kakeru",
            makeSampleCt("Yoru ni Kakeru", 76, 3000),
            makeSampleMidi(76),
            "\u591c\u306b\u99c6\u3051\u308b.mid",
            null,
            m1
        );
        assertTrue(f2.startsWith("song_") && f2.endsWith(".ct") && f2.length() <= 27, "CJK hash slug: " + f2);

        List<CatalogStore.CatalogSong> list = store.readCatalogOrdered();
        assertEquals(2, list.size(), "2 songs in catalog");
        assertEquals(f1, list.get(0).file, "slot 1");
        assertEquals(f2, list.get(1).file, "slot 2");

        // Reorder slots
        store.reorderSongs(Arrays.asList(f2, f1));
        list = store.readCatalogOrdered();
        assertEquals(f2, list.get(0).file, "reordered slot 1");
        assertEquals(f1, list.get(1).file, "reordered slot 2");

        // Rename song
        store.renameSong(f1, "Cruel Angel TV Size");
        assertEquals("Cruel Angel TV Size", store.readCatalogOrdered().get(1).title, "renamed title");

        // Replace slot 1 in-place
        String fRep = store.saveConvertedSong(
            "Idol Yoasobi",
            "Idol",
            makeSampleCt("Idol", 79, 2500),
            makeSampleMidi(79),
            "Idol.mid",
            f2,
            m1
        );
        list = store.readCatalogOrdered();
        assertEquals(2, list.size(), "still 2 songs after slot swap");
        assertEquals(fRep, list.get(0).file, "replaced slot 1 preserved position");
        assertTrue(!fRep.equals(f2), "cache-busting new filename on replace");

        // Delete slot 2
        store.deleteSongs(Arrays.asList(f1));
        assertEquals(1, store.readCatalogOrdered().size(), "1 song after delete");
        System.out.println("  [OK] CatalogStore add/CJK-slug/reorder/rename/swap/delete verified.");
    }

    @SuppressWarnings("unchecked")
    private static void testCloudflareDirectUploadAndPullE2E(int mockPort) throws Exception {
        String apiBase = "http://127.0.0.1:" + mockPort + "/client/v4";
        String liveSiteBase = "http://127.0.0.1:" + mockPort + "/site/chiptune-natividad-4821/";

        // Phone A: Create project, convert 2 songs + custom profile, Direct Upload to mock Cloudflare Pages!
        Path phoneADir = Files.createTempDirectory("chiptune-phone-a-");
        CatalogStore storeA = new CatalogStore(phoneADir.toFile());
        CloudflareClient cfA = new CloudflareClient(storeA);
        cfA.setApiBaseUrl(apiBase);
        cfA.setVerifyRetryPolicy(3, 50L);

        Map<String, Object> disc = cfA.verifyAndDiscover("cf_test_token_vivo_y18", "", null);
        assertEquals("0123456789abcdef0123456789abcdef", disc.get("accountId"), "auto-discovered accountId");

        // Save config (creates project on mock Cloudflare API, then point baseUrl at local mock CDN!)
        cfA.saveAndSetupProject(
            "chiptune-natividad",
            liveSiteBase,
            "",
            "cf_test_token_vivo_y18",
            false,
            null
        );
        // Ensure local HTTP baseUrl is used for mock test verification
        CatalogStore.CloudConfig cfgA = storeA.loadCloudConfig();
        cfgA.baseUrl = liveSiteBase;
        storeA.saveCloudConfig(cfgA);

        Map<String, Object> prof = new LinkedHashMap<>();
        prof.put("id", "user_vivo_custom");
        prof.put("name", "Vivo Warm Synth");
        prof.put("description", "Custom test profile");
        prof.put("custom", true);
        prof.put("options", new LinkedHashMap<String, Object>());
        storeA.saveUserProfiles(Arrays.asList(prof));

        Map<String, Object> meta1 = new LinkedHashMap<>();
        meta1.put("key", "G major");
        meta1.put("profileId", "studio_4bz");
        meta1.put("leadLock", 99);
        storeA.saveConvertedSong("Song Alpha", "Song Alpha", makeSampleCt("Song Alpha", 67, 1800), makeSampleMidi(67), "Song Alpha.mid", null, meta1);
        storeA.saveConvertedSong("Song Beta", "Song Beta", makeSampleCt("Song Beta", 71, 2200), makeSampleMidi(71), "Song Beta.mid", null, meta1);

        List<String> pubLogs = new ArrayList<>();
        Map<String, Object> pubRes = cfA.publishLibrary(false, true, pubLogs::add);
        assertEquals(0L, MiniJson.getLong(pubRes, "code", -1), "Phone A Direct Upload succeeded: " + pubRes.get("logs"));
        assertEquals("synced", storeA.buildStatePayload(null).get("syncState"), "Phone A syncState == synced");

        // Second publish with 1 new song should skip cached hashes on Cloudflare!
        storeA.saveConvertedSong("Song Gamma", "Song Gamma", makeSampleCt("Song Gamma", 74, 2400), makeSampleMidi(74), "Song Gamma.mid", null, meta1);
        Map<String, Object> pubRes2 = cfA.publishLibrary(false, true, null);
        assertEquals(0L, MiniJson.getLong(pubRes2, "code", -1), "Phone A incremental Direct Upload succeeded");
        assertTrue(((String) pubRes2.get("logs")).contains("cached on Cloudflare"), "Incremental hash deduplication verified");

        // Phone B (vivo Y18 with NO API token \u2014 pull-only!): Pull & Merge from Cloud!
        Path phoneBDir = Files.createTempDirectory("chiptune-phone-b-");
        CatalogStore storeB = new CatalogStore(phoneBDir.toFile());
        CloudflareClient cfB = new CloudflareClient(storeB);
        cfB.setApiBaseUrl(apiBase);
        cfB.setVerifyRetryPolicy(3, 50L);

        CatalogStore.CloudConfig cfgB = new CatalogStore.CloudConfig();
        cfgB.project = "chiptune-natividad";
        cfgB.baseUrl = liveSiteBase;
        storeB.saveCloudConfig(cfgB);

        // Add 1 local song on Phone B BEFORE pulling to verify Safe-Merge keeps local songs AND pulls all 3 cloud songs!
        storeB.saveConvertedSong("Local Vivo Song", "Local Vivo Song", makeSampleCt("Local Vivo Song", 81, 1600), makeSampleMidi(81), "Local.mid", null, meta1);

        Map<String, Object> pullRes = cfB.pullFromCloud("merge", null);
        assertEquals(0L, MiniJson.getLong(pullRes, "code", -1), "Phone B Cloud Pull merge succeeded: " + pullRes.get("logs"));
        assertEquals(3L, MiniJson.getLong(pullRes, "downloadedCt", -1), "Downloaded 3 .ct files");
        assertEquals(3L, MiniJson.getLong(pullRes, "downloadedMidi", -1), "Downloaded 3 .mid files");
        assertEquals(4, storeB.readCatalogOrdered().size(), "Merged 3 cloud + 1 local = 4 songs");
        assertEquals(1, storeB.loadUserProfiles().size(), "Synced custom profile from studio.manifest");

        // Corrupt a local .ct and .mid on Phone B, then pull again -> auto-repaired!
        Files.writeString(new File(storeB.getCatalogDir(), "song_alpha.ct").toPath(), "CORRUPTED", StandardCharsets.UTF_8);
        Files.writeString(new File(storeB.getCatalogDir(), "song_alpha.mid").toPath(), "NOT_MIDI", StandardCharsets.UTF_8);
        Map<String, Object> repairRes = cfB.pullFromCloud("merge", null);
        assertEquals(0L, MiniJson.getLong(repairRes, "code", -1), "Corrupt file repair pull succeeded");
        assertEquals(2L, MiniJson.getLong(repairRes, "repairedFiles", 0), "Repaired both corrupt .ct and .mid");

        // Mirror mode on Phone B removes un-uploaded local-only song so catalog matches Cloud 1:1
        Map<String, Object> mirrorRes = cfB.pullFromCloud("mirror", null);
        assertEquals(0L, MiniJson.getLong(mirrorRes, "code", -1), "Mirror pull succeeded");
        assertEquals(3, storeB.readCatalogOrdered().size(), "Mirror mode matched exact 3 online songs");
        assertEquals("synced", storeB.buildStatePayload(null).get("syncState"), "Mirror mode marked synced");

        System.out.println("  [OK] CloudflareClient Direct Upload + BLAKE3 Hash Deduplication + Pull Merge/Repair/Mirror E2E verified.");
    }

    public static void main(String[] args) throws Exception {
        System.out.println("Running CHIPTUNE32 Android Java Core Tests...");
        testBlake3Vectors();
        testCatalogStoreOperations();
        if (args.length >= 1) {
            int port = Integer.parseInt(args[0]);
            testCloudflareDirectUploadAndPullE2E(port);
        }
        System.out.println("ALL JAVA CORE TESTS PASSED!");
    }
}
