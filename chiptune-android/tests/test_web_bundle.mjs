#!/usr/bin/env node
/**
 * Automated verification suite for CHIPTUNE32 Android WebView Engine & UI:
 *  1. Runs app/src/main/assets/studio_bundle.js in a pure browser-only VM context
 *     (no Node Buffer/fs/process) and asserts 100% byte-for-byte .ct conversion
 *     parity with the real PC CLI (`chiptune-converter/dist/cli.js`) across all
 *     4 built-in Studio profiles.
 *  2. Parses and validates app/src/main/assets/index.html inline script syntax,
 *     verifies every getElementById(...) target exists in the DOM markup,
 *     verifies every Native.* call maps to a @JavascriptInterface method
 *     in StudioBridge.java, and enforces strict scope (zero ESP32 flashing / secrets.h UI).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ANDROID_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(ANDROID_ROOT, '..');
const CLI_JS = path.join(REPO_ROOT, 'chiptune-converter', 'dist', 'cli.js');

function loadBrowserEngine() {
  const bundleCode = fs.readFileSync(
    path.join(ANDROID_ROOT, 'app', 'src', 'main', 'assets', 'studio_bundle.js'),
    'utf8'
  );
  const win = {
    Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array,
    Float32Array, Float64Array, DataView, ArrayBuffer,
    TextEncoder, TextDecoder, Math, Object, Array, String, Number, Boolean,
    RegExp, Map, Set, Error, TypeError, RangeError, JSON, Date, console,
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    btoa: (bin) => Buffer.from(bin, 'binary').toString('base64')
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;
  vm.runInNewContext(bundleCode, win, { filename: 'studio_bundle.js' });
  assert.ok(win.ChiptuneEngine, 'window.ChiptuneEngine must be defined');
  return win.ChiptuneEngine;
}

function convertWithPcCli(midiPath, title, profileOpts) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct32-parity-'));
  try {
    const args = [
      CLI_JS,
      midiPath,
      tmpDir,
      '--quiet',
      '--name', title,
      '--buzzers', String(profileOpts.buzzers ?? 4),
      '--lead-range', (profileOpts.leadRange ?? [60, 96]).join('-'),
      '--bass-range', (profileOpts.bassRange ?? [45, 64]).join('-'),
      '--arp-pattern', String(profileOpts.arpPattern ?? 'updown'),
      '--arp-step-ms', String(profileOpts.arpStepMs ?? 33),
      '--arp-notes', String(profileOpts.arpMaxNotes ?? 3),
      '--mix', (profileOpts.mix ?? [15, 13, 10, 8]).join(',')
    ];
    if (profileOpts.shapes) args.push('--shapes');
    if (profileOpts.vibrato) args.push('--vibrato');
    if (profileOpts.drums === false) args.push('--no-drums');
    if (profileOpts.arp === false) args.push('--no-arp');
    if (profileOpts.bassBusy != null) args.push('--bass-busy', String(profileOpts.bassBusy));
    if (profileOpts.quantize) args.push('--quantize', String(profileOpts.quantize));

    execFileSync(process.execPath, args, { stdio: 'pipe' });
    const ctFile = fs.readdirSync(tmpDir).find((f) => f.endsWith('.ct'));
    assert.ok(ctFile, 'Expected PC CLI to emit a .ct file');
    return fs.readFileSync(path.join(tmpDir, ctFile), 'utf8');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('=== CHIPTUNE32 Android WebView Bundle & UI Verification ===');

// 1. Byte-for-byte Engine 4 parity across real MIDI files and all 4 built-in profiles
const Engine = loadBrowserEngine();
assert.equal(Engine.BUILTIN_PROFILES.length, 6, 'Expected 6 built-in arrangement profiles');

const midiDir = path.join(REPO_ROOT, 'MIDI');
const midiFiles = fs.existsSync(midiDir)
  ? fs.readdirSync(midiDir).filter((f) => /\.midi?$/i.test(f)).slice(0, 3)
  : [];
assert.ok(midiFiles.length >= 2, 'Expected sample MIDI files in MIDI/ directory');

let parityChecks = 0;
for (const mf of midiFiles) {
  const fullPath = path.join(midiDir, mf);
  const rawBytes = new Uint8Array(fs.readFileSync(fullPath));
  const b64 = Buffer.from(rawBytes).toString('base64');

  const inspected = Engine.inspectMidiBase64(b64, mf);
  assert.ok(inspected.suggestedTitle.length > 0, 'Expected non-empty suggestedTitle');
  assert.ok(Array.isArray(inspected.tracks) && inspected.tracks.length > 0, 'Expected track metadata');

  for (const prof of Engine.BUILTIN_PROFILES) {
    const androidOut = Engine.convertMidiBytes(rawBytes, mf, inspected.suggestedTitle, prof.options, null);
    const pcOutText = convertWithPcCli(fullPath, inspected.suggestedTitle, prof.options);
    assert.equal(
      androidOut.ctText,
      pcOutText,
      `Byte-for-byte .ct mismatch on "${mf}" with profile "${prof.id}"`
    );
    const parsedCt = Engine.parseCt1(androidOut.ctText);
    assert.equal(parsedCt.title, androidOut.title);
    assert.equal(parsedCt.lengthMs, androidOut.lengthMs);
    assert.equal(parsedCt.eventCount, androidOut.eventCount);
    parityChecks++;
  }
}
console.log(`  [OK] 100% byte-for-byte .ct parity verified across ${parityChecks} (MIDI x Profile) runs against PC CLI.`);

// 2. Static & Syntax Audit of index.html + StudioBridge.java contract
const htmlPath = path.join(ANDROID_ROOT, 'app', 'src', 'main', 'assets', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');

// Scope check: strictly NO ESP32 flashing / secrets.h / Wi-Fi SSID UI!
for (const forbidden of ['secrets.h', 'WIFI_SSID', 'WIFI_PASSWORD', 'esp32_player.ino', 'Flash ESP32']) {
  assert.ok(
    !html.includes(forbidden),
    `Forbidden ESP32 flashing string "${forbidden}" found in Android index.html`
  );
}
console.log('  [OK] Scope verified: zero ESP32 flashing / secrets.h / Wi-Fi credentials UI in Android app.');

// Extract inline <script> and syntax-check it
const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
assert.equal(scriptMatches.length, 1, 'Expected 1 inline application <script> block in index.html');
const inlineJs = scriptMatches[0][1];
new vm.Script(inlineJs, { filename: 'index.html<inline>' });
console.log('  [OK] Inline JavaScript in index.html parsed cleanly with zero syntax errors.');

// Verify every static getElementById("...") in inline JS exists in HTML markup!
const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const jsIdLookups = [...inlineJs.matchAll(/getElementById\("([^"]+)"\)/g)].map((m) => m[1]);
assert.ok(jsIdLookups.length >= 30, 'Expected >= 30 DOM ID lookups in index.html');
for (const id of jsIdLookups) {
  assert.ok(htmlIds.has(id), `Missing id="${id}" in index.html referenced by getElementById("${id}")`);
}
console.log(`  [OK] All ${new Set(jsIdLookups).size} DOM element IDs referenced in JS exist in index.html.`);

// Verify every Native.<method>(...) call in index.html matches a @JavascriptInterface method in StudioBridge.java
const bridgeJava = fs.readFileSync(
  path.join(ANDROID_ROOT, 'app', 'src', 'main', 'java', 'com', 'chiptune32', 'studio', 'StudioBridge.java'),
  'utf8'
);
const javaBridgeMethods = new Set(
  [...bridgeJava.matchAll(/@JavascriptInterface(?:\s+@\w+\([^)]*\))*\s+public\s+\S+\s+(\w+)\s*\(/g)].map((m) => m[1])
);
const jsBridgeCalls = new Set(
  [...inlineJs.matchAll(/\bNative\.(\w+)\s*\(/g)].map((m) => m[1])
);
assert.ok(jsBridgeCalls.size >= 12, 'Expected >= 12 AndroidBridge method calls in index.html');
for (const fn of jsBridgeCalls) {
  assert.ok(
    javaBridgeMethods.has(fn),
    `Native.${fn}() called in index.html has no matching @JavascriptInterface method in StudioBridge.java`
  );
}
console.log(`  [OK] All ${jsBridgeCalls.size} Native.* bridge calls match @JavascriptInterface methods in StudioBridge.java.`);
console.log('=== ALL WEB BUNDLE & UI CHECKS PASSED ===');
