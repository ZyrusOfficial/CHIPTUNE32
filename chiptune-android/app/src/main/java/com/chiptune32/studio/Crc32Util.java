package com.chiptune32.studio;

import java.nio.charset.StandardCharsets;
import java.util.zip.CRC32;

/**
 * IEEE 802.3 CRC32 and binary format validators matching chiptune-converter/src/text.ts
 * and esp32-player/esp32_player/ct_format.h.
 */
public final class Crc32Util {
    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private Crc32Util() {}

    public static long crc32(byte[] data) {
        CRC32 c = new CRC32();
        c.update(data, 0, data.length);
        return c.getValue() & 0xFFFFFFFFL;
    }

    public static String crc32Hex(byte[] data) {
        return toHex8(crc32(data));
    }

    public static String toHex8(long val) {
        char[] out = new char[8];
        long v = val & 0xFFFFFFFFL;
        for (int i = 7; i >= 0; i--) {
            out[i] = HEX[(int) (v & 0xFL)];
            v >>>= 4;
        }
        return new String(out);
    }

    public static String stripUtf8Bom(String s) {
        if (s != null && !s.isEmpty() && s.charAt(0) == '\uFEFF') {
            return s.substring(1);
        }
        return s == null ? "" : s;
    }

    public static String decodeUtf8NoBom(byte[] bytes) {
        if (bytes == null || bytes.length == 0) return "";
        if (bytes.length >= 3
            && (bytes[0] & 0xFF) == 0xEF
            && (bytes[1] & 0xFF) == 0xBB
            && (bytes[2] & 0xFF) == 0xBF) {
            return new String(bytes, 3, bytes.length - 3, StandardCharsets.UTF_8);
        }
        return new String(bytes, StandardCharsets.UTF_8);
    }

    public static boolean isValidMidiBytes(byte[] buf) {
        return buf != null
            && buf.length >= 14
            && buf[0] == 0x4D // 'M'
            && buf[1] == 0x54 // 'T'
            && buf[2] == 0x68 // 'h'
            && buf[3] == 0x64; // 'd'
    }

    public static final class CtHeader {
        public final long lengthMs;
        public final long eventCount;
        public final String title;

        public CtHeader(long lengthMs, long eventCount, String title) {
            this.lengthMs = lengthMs;
            this.eventCount = eventCount;
            this.title = title;
        }
    }

    public static CtHeader parseCt1Header(String firstLine) {
        if (firstLine == null || !firstLine.startsWith("CT1 ")) return null;
        int sp1 = firstLine.indexOf(' ', 4);
        if (sp1 <= 4) return null;
        int sp2 = firstLine.indexOf(' ', sp1 + 1);
        if (sp2 <= sp1 + 1) return null;
        try {
            long lenMs = Long.parseLong(firstLine.substring(4, sp1));
            long evCount = Long.parseLong(firstLine.substring(sp1 + 1, sp2));
            String title = firstLine.substring(sp2 + 1);
            return new CtHeader(lenMs, evCount, title);
        } catch (NumberFormatException e) {
            return null;
        }
    }

    public static boolean isValidCt1Bytes(byte[] buf, Long expectedLengthMs) {
        if (buf == null || buf.length < 6) return false;
        String txt = decodeUtf8NoBom(buf);
        String[] rawLines = txt.split("\\r?\\n");
        int nonEmpty = 0;
        String first = null;
        String last = null;
        for (String ln : rawLines) {
            if (!ln.isEmpty()) {
                if (first == null) first = ln;
                last = ln;
                nonEmpty++;
            }
        }
        if (nonEmpty < 2 || first == null || last == null) return false;
        CtHeader hdr = parseCt1Header(first);
        if (hdr == null) return false;
        if (expectedLengthMs != null && hdr.lengthMs != expectedLengthMs) return false;
        if (nonEmpty - 1 != hdr.eventCount) return false;
        // Last line must be optional digits followed by 'E'
        if (!last.endsWith("E")) return false;
        for (int i = 0; i < last.length() - 1; i++) {
            char c = last.charAt(i);
            if (c < '0' || c > '9') return false;
        }
        return true;
    }
}
