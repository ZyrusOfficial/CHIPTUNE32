package com.chiptune32.studio;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Base64;

/**
 * Pure Java implementation of the official BLAKE3 cryptographic hash function
 * (ported directly from BLAKE3-team/BLAKE3 reference_impl.rs) plus Cloudflare Pages
 * Direct Upload asset manifest hashing (BLAKE3(base64(bytes) + extWithoutDot).hex()[0..32]).
 */
public final class Blake3 {
    public static final int OUT_LEN = 32;
    public static final int KEY_LEN = 32;
    private static final int BLOCK_LEN = 64;
    private static final int CHUNK_LEN = 1024;

    private static final int CHUNK_START = 1 << 0;
    private static final int CHUNK_END = 1 << 1;
    private static final int PARENT = 1 << 2;
    private static final int ROOT = 1 << 3;
    private static final int KEYED_HASH = 1 << 4;
    private static final int DERIVE_KEY_CONTEXT = 1 << 5;
    private static final int DERIVE_KEY_MATERIAL = 1 << 6;

    private static final int[] IV = {
        0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
        0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19
    };

    private static final int[] MSG_PERMUTATION = {
        2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8
    };

    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private static void g(int[] state, int a, int b, int c, int d, int mx, int my) {
        state[a] = state[a] + state[b] + mx;
        state[d] = Integer.rotateRight(state[d] ^ state[a], 16);
        state[c] = state[c] + state[d];
        state[b] = Integer.rotateRight(state[b] ^ state[c], 12);
        state[a] = state[a] + state[b] + my;
        state[d] = Integer.rotateRight(state[d] ^ state[a], 8);
        state[c] = state[c] + state[d];
        state[b] = Integer.rotateRight(state[b] ^ state[c], 7);
    }

    private static void round(int[] state, int[] m) {
        // Mix columns
        g(state, 0, 4, 8, 12, m[0], m[1]);
        g(state, 1, 5, 9, 13, m[2], m[3]);
        g(state, 2, 6, 10, 14, m[4], m[5]);
        g(state, 3, 7, 11, 15, m[6], m[7]);
        // Mix diagonals
        g(state, 0, 5, 10, 15, m[8], m[9]);
        g(state, 1, 6, 11, 12, m[10], m[11]);
        g(state, 2, 7, 8, 13, m[12], m[13]);
        g(state, 3, 4, 9, 14, m[14], m[15]);
    }

    private static void permute(int[] m) {
        int[] permuted = new int[16];
        for (int i = 0; i < 16; i++) {
            permuted[i] = m[MSG_PERMUTATION[i]];
        }
        System.arraycopy(permuted, 0, m, 0, 16);
    }

    private static int[] compress(int[] chainingValue, int[] blockWords, long counter, int blockLen, int flags) {
        int counterLow = (int) counter;
        int counterHigh = (int) (counter >>> 32);
        int[] state = {
            chainingValue[0], chainingValue[1], chainingValue[2], chainingValue[3],
            chainingValue[4], chainingValue[5], chainingValue[6], chainingValue[7],
            IV[0],            IV[1],            IV[2],            IV[3],
            counterLow,       counterHigh,      blockLen,         flags
        };
        int[] block = Arrays.copyOf(blockWords, 16);

        round(state, block);
        permute(block);
        round(state, block);
        permute(block);
        round(state, block);
        permute(block);
        round(state, block);
        permute(block);
        round(state, block);
        permute(block);
        round(state, block);
        permute(block);
        round(state, block);

        for (int i = 0; i < 8; i++) {
            state[i] ^= state[i + 8];
            state[i + 8] ^= chainingValue[i];
        }
        return state;
    }

    private static int[] first8Words(int[] compressionOutput) {
        return Arrays.copyOf(compressionOutput, 8);
    }

    private static void wordsFromLittleEndianBytes(byte[] bytes, int[] words) {
        for (int i = 0; i < words.length; i++) {
            int off = i * 4;
            words[i] = (bytes[off] & 0xFF)
                | ((bytes[off + 1] & 0xFF) << 8)
                | ((bytes[off + 2] & 0xFF) << 16)
                | ((bytes[off + 3] & 0xFF) << 24);
        }
    }

    private static final class Output {
        final int[] inputChainingValue;
        final int[] blockWords;
        final long counter;
        final int blockLen;
        final int flags;

        Output(int[] inputChainingValue, int[] blockWords, long counter, int blockLen, int flags) {
            this.inputChainingValue = inputChainingValue;
            this.blockWords = blockWords;
            this.counter = counter;
            this.blockLen = blockLen;
            this.flags = flags;
        }

        int[] chainingValue() {
            return first8Words(compress(inputChainingValue, blockWords, counter, blockLen, flags));
        }

        void rootOutputBytes(byte[] outSlice) {
            long outputBlockCounter = 0;
            int pos = 0;
            while (pos < outSlice.length) {
                int[] words = compress(inputChainingValue, blockWords, outputBlockCounter, blockLen, flags | ROOT);
                for (int w = 0; w < 16 && pos < outSlice.length; w++) {
                    int word = words[w];
                    for (int b = 0; b < 4 && pos < outSlice.length; b++) {
                        outSlice[pos++] = (byte) (word >>> (8 * b));
                    }
                }
                outputBlockCounter++;
            }
        }
    }

    private static final class ChunkState {
        int[] chainingValue;
        final long chunkCounter;
        byte[] block = new byte[BLOCK_LEN];
        int blockLen = 0;
        int blocksCompressed = 0;
        final int flags;

        ChunkState(int[] keyWords, long chunkCounter, int flags) {
            this.chainingValue = Arrays.copyOf(keyWords, 8);
            this.chunkCounter = chunkCounter;
            this.flags = flags;
        }

        int len() {
            return BLOCK_LEN * blocksCompressed + blockLen;
        }

        int startFlag() {
            return blocksCompressed == 0 ? CHUNK_START : 0;
        }

        void update(byte[] input, int offset, int length) {
            int pos = offset;
            int rem = length;
            while (rem > 0) {
                if (blockLen == BLOCK_LEN) {
                    int[] blockWords = new int[16];
                    wordsFromLittleEndianBytes(block, blockWords);
                    chainingValue = first8Words(compress(
                        chainingValue,
                        blockWords,
                        chunkCounter,
                        BLOCK_LEN,
                        flags | startFlag()
                    ));
                    blocksCompressed++;
                    Arrays.fill(block, (byte) 0);
                    blockLen = 0;
                }
                int want = BLOCK_LEN - blockLen;
                int take = Math.min(want, rem);
                System.arraycopy(input, pos, block, blockLen, take);
                blockLen += take;
                pos += take;
                rem -= take;
            }
        }

        Output output() {
            int[] blockWords = new int[16];
            wordsFromLittleEndianBytes(block, blockWords);
            return new Output(
                Arrays.copyOf(chainingValue, 8),
                blockWords,
                chunkCounter,
                blockLen,
                flags | startFlag() | CHUNK_END
            );
        }
    }

    private static Output parentOutput(int[] leftChildCv, int[] rightChildCv, int[] keyWords, int flags) {
        int[] blockWords = new int[16];
        System.arraycopy(leftChildCv, 0, blockWords, 0, 8);
        System.arraycopy(rightChildCv, 0, blockWords, 8, 8);
        return new Output(Arrays.copyOf(keyWords, 8), blockWords, 0L, BLOCK_LEN, PARENT | flags);
    }

    private static int[] parentCv(int[] leftChildCv, int[] rightChildCv, int[] keyWords, int flags) {
        return parentOutput(leftChildCv, rightChildCv, keyWords, flags).chainingValue();
    }

    private ChunkState chunkState;
    private final int[] keyWords;
    private final int[][] cvStack = new int[54][8];
    private int cvStackLen = 0;
    private final int flags;

    private Blake3(int[] keyWords, int flags) {
        this.keyWords = Arrays.copyOf(keyWords, 8);
        this.flags = flags;
        this.chunkState = new ChunkState(this.keyWords, 0L, flags);
    }

    public static Blake3 newHasher() {
        return new Blake3(IV, 0);
    }

    public static Blake3 newKeyedHasher(byte[] key) {
        if (key.length != KEY_LEN) {
            throw new IllegalArgumentException("BLAKE3 key must be 32 bytes");
        }
        int[] kw = new int[8];
        wordsFromLittleEndianBytes(key, kw);
        return new Blake3(kw, KEYED_HASH);
    }

    public static Blake3 newDeriveKeyHasher(String context) {
        Blake3 ctxHasher = new Blake3(IV, DERIVE_KEY_CONTEXT);
        byte[] ctxBytes = context.getBytes(StandardCharsets.UTF_8);
        ctxHasher.update(ctxBytes, 0, ctxBytes.length);
        byte[] ctxKey = ctxHasher.finalizeBytes(KEY_LEN);
        int[] kw = new int[8];
        wordsFromLittleEndianBytes(ctxKey, kw);
        return new Blake3(kw, DERIVE_KEY_MATERIAL);
    }

    private void pushStack(int[] cv) {
        System.arraycopy(cv, 0, cvStack[cvStackLen], 0, 8);
        cvStackLen++;
    }

    private int[] popStack() {
        cvStackLen--;
        return Arrays.copyOf(cvStack[cvStackLen], 8);
    }

    private void addChunkChainingValue(int[] newCv, long totalChunks) {
        int[] cv = newCv;
        long tc = totalChunks;
        while ((tc & 1L) == 0L) {
            cv = parentCv(popStack(), cv, keyWords, flags);
            tc >>>= 1;
        }
        pushStack(cv);
    }

    public Blake3 update(byte[] input) {
        return update(input, 0, input.length);
    }

    public Blake3 update(byte[] input, int offset, int length) {
        int pos = offset;
        int rem = length;
        while (rem > 0) {
            if (chunkState.len() == CHUNK_LEN) {
                int[] chunkCv = chunkState.output().chainingValue();
                long totalChunks = chunkState.chunkCounter + 1L;
                addChunkChainingValue(chunkCv, totalChunks);
                chunkState = new ChunkState(keyWords, totalChunks, flags);
            }
            int want = CHUNK_LEN - chunkState.len();
            int take = Math.min(want, rem);
            chunkState.update(input, pos, take);
            pos += take;
            rem -= take;
        }
        return this;
    }

    public byte[] finalizeBytes(int outLength) {
        Output output = chunkState.output();
        int parentNodesRemaining = cvStackLen;
        while (parentNodesRemaining > 0) {
            parentNodesRemaining--;
            output = parentOutput(
                cvStack[parentNodesRemaining],
                output.chainingValue(),
                keyWords,
                flags
            );
        }
        byte[] out = new byte[outLength];
        output.rootOutputBytes(out);
        return out;
    }

    public String finalizeHex(int byteLength) {
        return toHex(finalizeBytes(byteLength));
    }

    public static String toHex(byte[] bytes) {
        char[] chars = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            chars[i * 2] = HEX[v >>> 4];
            chars[i * 2 + 1] = HEX[v & 0x0F];
        }
        return new String(chars);
    }

    public static byte[] hash(byte[] data) {
        return newHasher().update(data).finalizeBytes(OUT_LEN);
    }

    public static String hashHex(byte[] data) {
        return toHex(hash(data));
    }

    /**
     * Exact match to @cloudflare/workers-utils/asset-hash createFileHasher():
     *   hasher.init().update(base64Contents).update(extensionWithoutDot).digest("hex").slice(0, 32)
     */
    public static String cloudflarePagesAssetHash(byte[] fileBytes, String fileName) {
        String base64Contents = Base64.getEncoder().encodeToString(fileBytes);
        String ext = extractExtensionWithoutDot(fileName);
        byte[] b64Utf8 = base64Contents.getBytes(StandardCharsets.UTF_8);
        byte[] extUtf8 = ext.getBytes(StandardCharsets.UTF_8);
        // 32 hex chars == first 16 bytes of BLAKE3 digest!
        byte[] first16 = newHasher().update(b64Utf8).update(extUtf8).finalizeBytes(16);
        return toHex(first16);
    }

    public static String extractExtensionWithoutDot(String fileName) {
        if (fileName == null) return "";
        int slash = Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\'));
        String base = slash >= 0 ? fileName.substring(slash + 1) : fileName;
        int dot = base.lastIndexOf('.');
        // Node path.extname(".foo") === "" and path.extname("foo.") === "." -> substring(1) === ""
        if (dot <= 0 || dot == base.length() - 1) return "";
        return base.substring(dot + 1);
    }
}
