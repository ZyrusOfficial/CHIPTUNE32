#!/usr/bin/env node
/**
 * Compiles & executes MainActivity.java + StudioBridge.java against an AOSP-faithful
 * Android 14 (API 34, vivo Y18) runtime shim on the JVM.
 *
 * Crucially, Window.getInsetsController() and Window.getDecorView() throw
 * NullPointerException if called BEFORE Activity.setContentView() — reproducing
 * the exact AOSP PhoneWindow.java behavior on Android 11–15!
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ANDROID_ROOT = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ANDROID_ROOT, 'app', 'src', 'main', 'assets');
const JAVA_HOME = process.env.JAVA_HOME || '/tmp/android-sdk/jdk/jdk-17.0.20.1+1';
const JAVAC = path.join(JAVA_HOME, 'bin', 'javac');
const JAVA = path.join(JAVA_HOME, 'bin', 'java');

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct32-launch-smoke-'));
const shimSrc = path.join(workDir, 'src');
const outClasses = path.join(workDir, 'classes');
fs.mkdirSync(outClasses, { recursive: true });

function writeJava(relPath, code) {
  const full = path.join(shimSrc, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, code, 'utf8');
  return full;
}

const filesDir = path.join(workDir, 'app_files');
fs.mkdirSync(filesDir, { recursive: true });

const shimFiles = [
  writeJava('android/os/Build.java', `
package android.os;
public class Build {
  public static final String MANUFACTURER = "vivo";
  public static final String MODEL = "V2333A"; // vivo Y18
  public static class VERSION {
    public static int SDK_INT = 34;
    public static String RELEASE = "14";
  }
  public static class VERSION_CODES {
    public static final int R = 30;
    public static final int TIRAMISU = 33;
  }
}`),
  writeJava('android/os/Bundle.java', `package android.os; public class Bundle {}`),
  writeJava('android/os/Parcelable.java', `package android.os; public interface Parcelable {}`),
  writeJava('android/graphics/Color.java', `
package android.graphics;
public class Color {
  public static final int WHITE = 0xFFFFFFFF;
  public static int parseColor(String s) { return 0xFF0D0F12; }
}`),
  writeJava('android/graphics/Insets.java', `
package android.graphics;
public class Insets {
  public final int left = 0, top = 64, right = 0, bottom = 48;
}`),
  writeJava('android/net/Uri.java', `
package android.net;
import java.net.URI;
import android.os.Parcelable;
public class Uri implements Parcelable {
  private final String raw;
  private final URI u;
  private Uri(String s) { this.raw = s; this.u = URI.create(s); }
  public static Uri parse(String s) { return new Uri(s); }
  public String getScheme() { return u.getScheme(); }
  public String getHost() { return u.getHost(); }
  public String getPath() { return u.getPath(); }
  public String getLastPathSegment() {
    String p = u.getPath();
    if (p == null) return null;
    int idx = p.lastIndexOf('/');
    return idx >= 0 ? p.substring(idx + 1) : p;
  }
  public String toString() { return raw; }
}`),
  writeJava('android/provider/OpenableColumns.java', `
package android.provider;
public interface OpenableColumns { String DISPLAY_NAME = "_display_name"; }`),
  writeJava('android/database/Cursor.java', `
package android.database;
public interface Cursor {
  boolean moveToFirst();
  int getColumnIndex(String n);
  String getString(int i);
  void close();
}`),
  writeJava('android/util/DisplayMetrics.java', `
package android.util;
public class DisplayMetrics { public float density = 2.0f; }`),
  writeJava('android/content/res/AssetManager.java', `
package android.content.res;
import java.io.*;
public class AssetManager {
  private final File root;
  public AssetManager(File r) { this.root = r; }
  public InputStream open(String rel) throws IOException {
    File f = new File(root, rel);
    if (!f.isFile()) throw new FileNotFoundException(rel);
    return new FileInputStream(f);
  }
}`),
  writeJava('android/content/res/Resources.java', `
package android.content.res;
import android.util.DisplayMetrics;
public class Resources {
  private final DisplayMetrics dm = new DisplayMetrics();
  public DisplayMetrics getDisplayMetrics() { return dm; }
}`),
  writeJava('android/content/ClipData.java', `
package android.content;
import android.net.Uri;
public class ClipData {
  public static class Item { public Uri getUri() { return null; } }
  public int getItemCount() { return 0; }
  public Item getItemAt(int i) { return new Item(); }
  public static ClipData newPlainText(CharSequence l, CharSequence t) { return new ClipData(); }
}`),
  writeJava('android/content/ClipboardManager.java', `
package android.content;
public class ClipboardManager { public void setPrimaryClip(ClipData c) {} }`),
  writeJava('android/content/ContentResolver.java', `
package android.content;
import android.database.Cursor;
import android.net.Uri;
import java.io.*;
public class ContentResolver {
  public InputStream openInputStream(Uri u) throws IOException { return null; }
  public OutputStream openOutputStream(Uri u, String mode) throws IOException { return null; }
  public Cursor query(Uri u, String[] p, String s, String[] a, String o) { return null; }
}`),
  writeJava('android/content/DialogInterface.java', `
package android.content;
public interface DialogInterface {
  interface OnClickListener { void onClick(DialogInterface d, int w); }
  interface OnCancelListener { void onCancel(DialogInterface d); }
}`),
  writeJava('android/content/Intent.java', `
package android.content;
import android.net.Uri;
import android.os.Parcelable;
import java.util.ArrayList;
public class Intent {
  public static final String ACTION_VIEW = "android.intent.action.VIEW";
  public static final String ACTION_SEND = "android.intent.action.SEND";
  public static final String ACTION_SEND_MULTIPLE = "android.intent.action.SEND_MULTIPLE";
  public static final String ACTION_OPEN_DOCUMENT = "android.intent.action.OPEN_DOCUMENT";
  public static final String ACTION_CREATE_DOCUMENT = "android.intent.action.CREATE_DOCUMENT";
  public static final String CATEGORY_OPENABLE = "android.intent.category.OPENABLE";
  public static final String EXTRA_ALLOW_MULTIPLE = "android.intent.extra.ALLOW_MULTIPLE";
  public static final String EXTRA_TITLE = "android.intent.extra.TITLE";
  public static final String EXTRA_STREAM = "android.intent.extra.STREAM";
  private final String action;
  private final Uri data;
  public Intent(String action) { this.action = action; this.data = null; }
  public Intent(String action, Uri data) { this.action = action; this.data = data; }
  public String getAction() { return action; }
  public Uri getData() { return data; }
  public ClipData getClipData() { return null; }
  public Intent addCategory(String c) { return this; }
  public Intent setType(String t) { return this; }
  public Intent putExtra(String k, boolean v) { return this; }
  public Intent putExtra(String k, String v) { return this; }
  public <T extends Parcelable> T getParcelableExtra(String k) { return null; }
  public <T> T getParcelableExtra(String k, Class<T> cls) { return null; }
  public <T extends Parcelable> ArrayList<T> getParcelableArrayListExtra(String k) { return null; }
  public <T> ArrayList<T> getParcelableArrayListExtra(String k, Class<T> cls) { return null; }
}`),
  writeJava('android/content/Context.java', `
package android.content;
import android.content.res.*;
import java.io.File;
public class Context {
  public static final String CLIPBOARD_SERVICE = "clipboard";
  private final Resources res = new Resources();
  private final AssetManager assets = new AssetManager(new File(${JSON.stringify(ASSETS_DIR)}));
  private final ContentResolver cr = new ContentResolver();
  private final ClipboardManager cm = new ClipboardManager();
  public File getFilesDir() { return new File(${JSON.stringify(filesDir)}); }
  public Resources getResources() { return res; }
  public AssetManager getAssets() { return assets; }
  public ContentResolver getContentResolver() { return cr; }
  public Object getSystemService(String n) { return CLIPBOARD_SERVICE.equals(n) ? cm : null; }
}`),
  writeJava('android/view/Gravity.java', `package android.view; public class Gravity { public static final int START = 0x00800003; }`),
  writeJava('android/view/WindowManager.java', `
package android.view;
public class WindowManager {
  public static class LayoutParams {
    public static final int FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS = 0x80000000;
    public static final int FLAG_TRANSLUCENT_STATUS = 0x04000000;
    public static final int FLAG_TRANSLUCENT_NAVIGATION = 0x08000000;
    public static final int SOFT_INPUT_ADJUST_RESIZE = 0x10;
  }
}`),
  writeJava('android/view/WindowInsets.java', `
package android.view;
import android.graphics.Insets;
public class WindowInsets {
  public static final WindowInsets CONSUMED = new WindowInsets();
  public static class Type {
    public static int systemBars() { return 1; }
    public static int displayCutout() { return 2; }
    public static int ime() { return 8; }
  }
  public Insets getInsets(int mask) { return new Insets(); }
}`),
  writeJava('android/view/WindowInsetsController.java', `
package android.view;
public interface WindowInsetsController {
  int APPEARANCE_LIGHT_STATUS_BARS = 0x08;
  int APPEARANCE_LIGHT_NAVIGATION_BARS = 0x10;
  void setSystemBarsAppearance(int appearance, int mask);
}`),
  writeJava('android/view/View.java', `
package android.view;
import android.content.Context;
public class View {
  public interface OnApplyWindowInsetsListener { WindowInsets onApplyWindowInsets(View v, WindowInsets i); }
  public interface OnClickListener { void onClick(View v); }
  public View(Context c) {}
  public void setBackgroundColor(int c) {}
  public void setPadding(int l, int t, int r, int b) {}
  public void setOnApplyWindowInsetsListener(OnApplyWindowInsetsListener l) {}
  public void setOnClickListener(OnClickListener l) {}
  public WindowInsetsController getWindowInsetsController() {
    return new WindowInsetsController() {
      @Override public void setSystemBarsAppearance(int a, int m) {}
    };
  }
}`),
  writeJava('android/view/ViewGroup.java', `
package android.view;
import android.content.Context;
import java.util.*;
public class ViewGroup extends View {
  public static class LayoutParams {
    public static final int MATCH_PARENT = -1;
    public static final int WRAP_CONTENT = -2;
    public LayoutParams(int w, int h) {}
  }
  protected final List<View> children = new ArrayList<>();
  public ViewGroup(Context c) { super(c); }
  public void addView(View v) { children.add(v); }
  public void addView(View v, LayoutParams lp) { children.add(v); }
  public void removeView(View v) { children.remove(v); }
  public void removeAllViews() { children.clear(); }
}`),
  writeJava('android/view/Window.java', `
package android.view;
public class Window {
  private View decorView = null;
  public void __installDecor(View v) { this.decorView = v; }
  public void addFlags(int f) {}
  public void clearFlags(int f) {}
  public void setStatusBarColor(int c) {}
  public void setNavigationBarColor(int c) {}
  public void setSoftInputMode(int m) {}
  public void setDecorFitsSystemWindows(boolean f) {}
  // Exact AOSP PhoneWindow behavior on Android 11-15: mDecor is null before setContentView()!
  public WindowInsetsController getInsetsController() {
    if (decorView == null) {
      throw new NullPointerException("PhoneWindow.mDecor is null before setContentView()!");
    }
    return decorView.getWindowInsetsController();
  }
  public View getDecorView() {
    if (decorView == null) {
      throw new NullPointerException("DecorView accessed before setContentView()!");
    }
    return decorView;
  }
}`),
  writeJava('android/app/Activity.java', `
package android.app;
import android.content.*;
import android.os.Bundle;
import android.view.*;
public class Activity extends Context {
  public static final int RESULT_OK = -1;
  private final Window window = new Window();
  private Intent intent = new Intent("android.intent.action.MAIN");
  private Intent lastStarted = null;
  private boolean hasContent = false;
  private boolean finishing = false;
  protected void onCreate(Bundle b) {}
  protected void onNewIntent(Intent i) {}
  protected void onResume() {}
  protected void onPause() {}
  protected void onDestroy() { finishing = true; }
  protected void onActivityResult(int req, int res, Intent data) {}
  public void onBackPressed() {}
  public Window getWindow() { return window; }
  public Intent getIntent() { return intent; }
  public void setIntent(Intent i) { this.intent = i; }
  public void setContentView(View v) {
    this.hasContent = true;
    window.__installDecor(v);
  }
  public boolean __hasContentView() { return hasContent; }
  public Intent __getLastStartedIntent() { return lastStarted; }
  public boolean isFinishing() { return finishing; }
  public void startActivity(Intent i) { this.lastStarted = i; }
  public void startActivityForResult(Intent i, int code) { this.lastStarted = i; }
  public void runOnUiThread(Runnable r) { r.run(); }
}`),
  writeJava('android/app/AlertDialog.java', `
package android.app;
import android.content.*;
import android.view.View;
public class AlertDialog {
  public static class Builder {
    public Builder(Context c) {}
    public Builder setTitle(CharSequence t) { return this; }
    public Builder setMessage(CharSequence m) { return this; }
    public Builder setView(View v) { return this; }
    public Builder setPositiveButton(CharSequence t, DialogInterface.OnClickListener l) { return this; }
    public Builder setNegativeButton(CharSequence t, DialogInterface.OnClickListener l) { return this; }
    public Builder setOnCancelListener(DialogInterface.OnCancelListener l) { return this; }
    public AlertDialog show() { return new AlertDialog(); }
  }
}`),
  writeJava('android/widget/FrameLayout.java', `
package android.widget;
import android.content.Context;
import android.view.ViewGroup;
public class FrameLayout extends ViewGroup {
  public static class LayoutParams extends ViewGroup.LayoutParams {
    public LayoutParams(int w, int h) { super(w, h); }
  }
  public FrameLayout(Context c) { super(c); }
}`),
  writeJava('android/widget/LinearLayout.java', `
package android.widget;
import android.content.Context;
import android.view.ViewGroup;
public class LinearLayout extends ViewGroup {
  public static final int VERTICAL = 1;
  public static class LayoutParams extends ViewGroup.LayoutParams {
    public int topMargin = 0;
    public int gravity = 0;
    public LayoutParams(int w, int h) { super(w, h); }
  }
  public LinearLayout(Context c) { super(c); }
  public void setOrientation(int o) {}
}`),
  writeJava('android/widget/ScrollView.java', `
package android.widget;
import android.content.Context;
public class ScrollView extends FrameLayout { public ScrollView(Context c) { super(c); } }`),
  writeJava('android/widget/TextView.java', `
package android.widget;
import android.content.Context;
import android.view.View;
public class TextView extends View {
  public TextView(Context c) { super(c); }
  public void setText(CharSequence s) {}
  public void setTextColor(int c) {}
  public void setTextSize(float s) {}
}`),
  writeJava('android/widget/Button.java', `
package android.widget;
import android.content.Context;
public class Button extends TextView { public Button(Context c) { super(c); } }`),
  writeJava('android/widget/EditText.java', `
package android.widget;
import android.content.Context;
public class EditText extends TextView {
  private CharSequence txt = "";
  public EditText(Context c) { super(c); }
  public void setSingleLine(boolean b) {}
  @Override public void setText(CharSequence s) { this.txt = s; }
  public void setSelection(int i) {}
  public CharSequence getText() { return txt; }
}`),
  writeJava('android/webkit/JavascriptInterface.java', `
package android.webkit;
import java.lang.annotation.*;
@Retention(RetentionPolicy.RUNTIME)
public @interface JavascriptInterface {}`),
  writeJava('android/webkit/ValueCallback.java', `
package android.webkit;
public interface ValueCallback<T> { void onReceiveValue(T value); }`),
  writeJava('android/webkit/JsResult.java', `
package android.webkit;
public class JsResult { public void confirm() {} public void cancel() {} }`),
  writeJava('android/webkit/JsPromptResult.java', `
package android.webkit;
public class JsPromptResult extends JsResult { public void confirm(String r) {} }`),
  writeJava('android/webkit/RenderProcessGoneDetail.java', `
package android.webkit;
public abstract class RenderProcessGoneDetail {}`),
  writeJava('android/webkit/WebResourceRequest.java', `
package android.webkit;
import android.net.Uri;
public interface WebResourceRequest { Uri getUrl(); }`),
  writeJava('android/webkit/WebResourceResponse.java', `
package android.webkit;
import java.io.InputStream;
import java.util.Map;
public class WebResourceResponse {
  private final String mime;
  private final String enc;
  private final int code;
  private final InputStream data;
  public WebResourceResponse(String m, String e, int c, String reason, Map<String, String> h, InputStream d) {
    this.mime = m; this.enc = e; this.code = c; this.data = d;
  }
  public int getStatusCode() { return code; }
  public InputStream getData() { return data; }
  public String getMimeType() { return mime; }
}`),
  writeJava('android/webkit/WebSettings.java', `
package android.webkit;
public class WebSettings {
  public static final int LOAD_NO_CACHE = 2;
  public void setJavaScriptEnabled(boolean b) {}
  public void setDomStorageEnabled(boolean b) {}
  public void setDatabaseEnabled(boolean b) {}
  public void setMediaPlaybackRequiresUserGesture(boolean b) {}
  public void setAllowFileAccess(boolean b) {}
  public void setAllowContentAccess(boolean b) {}
  public void setAllowFileAccessFromFileURLs(boolean b) {}
  public void setAllowUniversalAccessFromFileURLs(boolean b) {}
  public void setSupportZoom(boolean b) {}
  public void setBuiltInZoomControls(boolean b) {}
  public void setDisplayZoomControls(boolean b) {}
  public void setTextZoom(int z) {}
  public void setCacheMode(int m) {}
}`),
  writeJava('android/webkit/WebViewClient.java', `
package android.webkit;
public class WebViewClient {
  public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) { return null; }
  public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { return false; }
  public void onPageFinished(WebView v, String url) {}
  public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail d) { return false; }
}`),
  writeJava('android/webkit/WebChromeClient.java', `
package android.webkit;
public class WebChromeClient {
  public boolean onJsAlert(WebView v, String u, String m, JsResult r) { return false; }
  public boolean onJsConfirm(WebView v, String u, String m, JsResult r) { return false; }
  public boolean onJsPrompt(WebView v, String u, String m, String d, JsPromptResult r) { return false; }
}`),
  writeJava('android/webkit/WebView.java', `
package android.webkit;
import android.content.Context;
import android.view.ViewGroup;
import java.util.*;
public class WebView extends ViewGroup {
  private final WebSettings settings = new WebSettings();
  private final Map<String, Object> interfaces = new HashMap<>();
  private WebViewClient client;
  private WebChromeClient chrome;
  private String lastUrl;
  public WebView(Context c) { super(c); }
  public WebSettings getSettings() { return settings; }
  public void addJavascriptInterface(Object o, String n) { interfaces.put(n, o); }
  public void removeJavascriptInterface(String n) { interfaces.remove(n); }
  public void setWebViewClient(WebViewClient c) { this.client = c; }
  public void setWebChromeClient(WebChromeClient c) { this.chrome = c; }
  public void loadUrl(String u) { this.lastUrl = u; }
  public void evaluateJavascript(String s, ValueCallback<String> cb) { if (cb != null) cb.onReceiveValue("false"); }
  public void onPause() {}
  public void onResume() {}
  public void stopLoading() {}
  public void destroy() {}
  public String __getLastLoadedUrl() { return lastUrl; }
  public Object __getJsInterface(String n) { return interfaces.get(n); }
  public WebViewClient __getWebViewClient() { return client; }
}`)
];

const appJavaDir = path.join(ANDROID_ROOT, 'app', 'src', 'main', 'java', 'com', 'chiptune32', 'studio');
const appJavaFiles = fs.readdirSync(appJavaDir)
  .filter((f) => f.endsWith('.java'))
  .map((f) => path.join(appJavaDir, f));
const smokeTestJava = path.join(ANDROID_ROOT, 'tests', 'AndroidLaunchSmokeTest.java');

try {
  execFileSync(
    JAVAC,
    ['-encoding', 'UTF-8', '--release', '11', '-d', outClasses, ...shimFiles, ...appJavaFiles, smokeTestJava],
    { stdio: 'inherit' }
  );
  execFileSync(
    JAVA,
    ['-cp', outClasses, 'AndroidLaunchSmokeTest'],
    { stdio: 'inherit' }
  );
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
