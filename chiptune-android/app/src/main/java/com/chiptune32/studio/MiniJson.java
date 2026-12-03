package com.chiptune32.studio;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Self-contained RFC 8259 JSON parser and serializer with zero external or Android-stub
 * dependencies, enabling identical execution on both Android ART (API 24..34) and JVM 17 tests.
 */
public final class MiniJson {
    private final String s;
    private int pos;

    private MiniJson(String s) {
        this.s = Crc32Util.stripUtf8Bom(s);
        this.pos = 0;
    }

    public static Object parse(String json) {
        if (json == null) throw new IllegalArgumentException("JSON input is null");
        MiniJson p = new MiniJson(json);
        p.skipWs();
        Object val = p.readValue();
        p.skipWs();
        if (p.pos != p.s.length()) {
            throw new IllegalArgumentException("Unexpected trailing JSON at index " + p.pos);
        }
        return val;
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> parseObject(String json) {
        Object v = parse(json);
        if (!(v instanceof Map)) {
            throw new IllegalArgumentException("Expected JSON object");
        }
        return (Map<String, Object>) v;
    }

    @SuppressWarnings("unchecked")
    public static List<Object> parseArray(String json) {
        Object v = parse(json);
        if (!(v instanceof List)) {
            throw new IllegalArgumentException("Expected JSON array");
        }
        return (List<Object>) v;
    }

    private void skipWs() {
        while (pos < s.length()) {
            char c = s.charAt(pos);
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
                pos++;
            } else {
                break;
            }
        }
    }

    private Object readValue() {
        skipWs();
        if (pos >= s.length()) {
            throw new IllegalArgumentException("Unexpected end of JSON");
        }
        char c = s.charAt(pos);
        if (c == '{') return readObject();
        if (c == '[') return readArray();
        if (c == '"') return readString();
        if (c == 't') {
            expectLiteral("true");
            return Boolean.TRUE;
        }
        if (c == 'f') {
            expectLiteral("false");
            return Boolean.FALSE;
        }
        if (c == 'n') {
            expectLiteral("null");
            return null;
        }
        if (c == '-' || (c >= '0' && c <= '9')) {
            return readNumber();
        }
        throw new IllegalArgumentException("Unexpected character '" + c + "' at index " + pos);
    }

    private void expectLiteral(String lit) {
        if (!s.startsWith(lit, pos)) {
            throw new IllegalArgumentException("Expected '" + lit + "' at index " + pos);
        }
        pos += lit.length();
    }

    private Map<String, Object> readObject() {
        pos++; // '{'
        Map<String, Object> map = new LinkedHashMap<>();
        skipWs();
        if (pos < s.length() && s.charAt(pos) == '}') {
            pos++;
            return map;
        }
        while (true) {
            skipWs();
            if (pos >= s.length() || s.charAt(pos) != '"') {
                throw new IllegalArgumentException("Expected string key at index " + pos);
            }
            String key = readString();
            skipWs();
            if (pos >= s.length() || s.charAt(pos) != ':') {
                throw new IllegalArgumentException("Expected ':' at index " + pos);
            }
            pos++;
            Object val = readValue();
            map.put(key, val);
            skipWs();
            if (pos >= s.length()) {
                throw new IllegalArgumentException("Unterminated JSON object");
            }
            char c = s.charAt(pos);
            if (c == '}') {
                pos++;
                return map;
            }
            if (c != ',') {
                throw new IllegalArgumentException("Expected ',' or '}' at index " + pos);
            }
            pos++;
        }
    }

    private List<Object> readArray() {
        pos++; // '['
        List<Object> list = new ArrayList<>();
        skipWs();
        if (pos < s.length() && s.charAt(pos) == ']') {
            pos++;
            return list;
        }
        while (true) {
            list.add(readValue());
            skipWs();
            if (pos >= s.length()) {
                throw new IllegalArgumentException("Unterminated JSON array");
            }
            char c = s.charAt(pos);
            if (c == ']') {
                pos++;
                return list;
            }
            if (c != ',') {
                throw new IllegalArgumentException("Expected ',' or ']' at index " + pos);
            }
            pos++;
        }
    }

    private String readString() {
        pos++; // '"'
        StringBuilder sb = new StringBuilder();
        while (pos < s.length()) {
            char c = s.charAt(pos++);
            if (c == '"') {
                return sb.toString();
            }
            if (c == '\\') {
                if (pos >= s.length()) throw new IllegalArgumentException("Unterminated escape");
                char e = s.charAt(pos++);
                switch (e) {
                    case '"': sb.append('"'); break;
                    case '\\': sb.append('\\'); break;
                    case '/': sb.append('/'); break;
                    case 'b': sb.append('\b'); break;
                    case 'f': sb.append('\f'); break;
                    case 'n': sb.append('\n'); break;
                    case 'r': sb.append('\r'); break;
                    case 't': sb.append('\t'); break;
                    case 'u':
                        if (pos + 4 > s.length()) {
                            throw new IllegalArgumentException("Incomplete \\u escape");
                        }
                        int code = Integer.parseInt(s.substring(pos, pos + 4), 16);
                        pos += 4;
                        sb.append((char) code);
                        break;
                    default:
                        throw new IllegalArgumentException("Invalid escape '\\" + e + "'");
                }
            } else {
                sb.append(c);
            }
        }
        throw new IllegalArgumentException("Unterminated string");
    }

    private Number readNumber() {
        int start = pos;
        boolean isFloat = false;
        if (s.charAt(pos) == '-') pos++;
        while (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') pos++;
        if (pos < s.length() && s.charAt(pos) == '.') {
            isFloat = true;
            pos++;
            while (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') pos++;
        }
        if (pos < s.length() && (s.charAt(pos) == 'e' || s.charAt(pos) == 'E')) {
            isFloat = true;
            pos++;
            if (pos < s.length() && (s.charAt(pos) == '+' || s.charAt(pos) == '-')) pos++;
            while (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') pos++;
        }
        String raw = s.substring(start, pos);
        if (isFloat) {
            return Double.parseDouble(raw);
        }
        try {
            return Long.parseLong(raw);
        } catch (NumberFormatException e) {
            return Double.parseDouble(raw);
        }
    }

    public static String stringify(Object value) {
        StringBuilder sb = new StringBuilder();
        writeJson(sb, value, -1, 0);
        return sb.toString();
    }

    public static String stringifyPretty(Object value) {
        StringBuilder sb = new StringBuilder();
        writeJson(sb, value, 2, 0);
        return sb.toString();
    }

    @SuppressWarnings("unchecked")
    private static void writeJson(StringBuilder sb, Object val, int indent, int depth) {
        if (val == null) {
            sb.append("null");
        } else if (val instanceof Boolean) {
            sb.append(((Boolean) val) ? "true" : "false");
        } else if (val instanceof Number) {
            double d = ((Number) val).doubleValue();
            if (Double.isNaN(d) || Double.isInfinite(d)) {
                sb.append("null");
            } else if (val instanceof Integer || val instanceof Long || val instanceof Short || val instanceof Byte) {
                sb.append(val.toString());
            } else if (d == Math.rint(d) && Math.abs(d) < 9007199254740991.0) {
                sb.append((long) d);
            } else {
                sb.append(val.toString());
            }
        } else if (val instanceof String) {
            writeString(sb, (String) val);
        } else if (val instanceof Map) {
            Map<String, Object> m = (Map<String, Object>) val;
            if (m.isEmpty()) {
                sb.append("{}");
                return;
            }
            sb.append('{');
            boolean first = true;
            for (Map.Entry<String, Object> e : m.entrySet()) {
                if (!first) sb.append(',');
                first = false;
                if (indent > 0) {
                    sb.append('\n');
                    appendSpaces(sb, (depth + 1) * indent);
                }
                writeString(sb, String.valueOf(e.getKey()));
                sb.append(indent > 0 ? ": " : ":");
                writeJson(sb, e.getValue(), indent, depth + 1);
            }
            if (indent > 0) {
                sb.append('\n');
                appendSpaces(sb, depth * indent);
            }
            sb.append('}');
        } else if (val instanceof Iterable) {
            List<Object> items = new ArrayList<>();
            for (Object it : (Iterable<Object>) val) items.add(it);
            if (items.isEmpty()) {
                sb.append("[]");
                return;
            }
            sb.append('[');
            for (int i = 0; i < items.size(); i++) {
                if (i > 0) sb.append(',');
                if (indent > 0) {
                    sb.append('\n');
                    appendSpaces(sb, (depth + 1) * indent);
                }
                writeJson(sb, items.get(i), indent, depth + 1);
            }
            if (indent > 0) {
                sb.append('\n');
                appendSpaces(sb, depth * indent);
            }
            sb.append(']');
        } else {
            writeString(sb, String.valueOf(val));
        }
    }

    private static void appendSpaces(StringBuilder sb, int count) {
        for (int i = 0; i < count; i++) sb.append(' ');
    }

    private static void writeString(StringBuilder sb, String s) {
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\b': sb.append("\\b"); break;
                case '\f': sb.append("\\f"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20 || c == '\u2028' || c == '\u2029') {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        sb.append('"');
    }

    public static String getString(Map<String, Object> m, String key, String def) {
        if (m == null) return def;
        Object v = m.get(key);
        return v instanceof String ? (String) v : def;
    }

    public static long getLong(Map<String, Object> m, String key, long def) {
        if (m == null) return def;
        Object v = m.get(key);
        if (v instanceof Number) return ((Number) v).longValue();
        if (v instanceof String) {
            try { return Long.parseLong((String) v); } catch (NumberFormatException ignored) {}
        }
        return def;
    }

    public static double getDouble(Map<String, Object> m, String key, double def) {
        if (m == null) return def;
        Object v = m.get(key);
        if (v instanceof Number) return ((Number) v).doubleValue();
        return def;
    }

    public static boolean getBoolean(Map<String, Object> m, String key, boolean def) {
        if (m == null) return def;
        Object v = m.get(key);
        if (v instanceof Boolean) return (Boolean) v;
        return def;
    }
}
