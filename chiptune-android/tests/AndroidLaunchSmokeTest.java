import com.chiptune32.studio.MainActivity;
import com.chiptune32.studio.MiniJson;
import com.chiptune32.studio.StudioBridge;

import android.content.Intent;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Map;

/**
 * Executes the real MainActivity + StudioBridge lifecycle against an Android 14 (API 34)
 * runtime harness that enforces PhoneWindow's strict DecorView / WindowInsetsController
 * ordering rule (throwing NPE if accessed before setContentView, just like AOSP PhoneWindow!).
 */
public final class AndroidLaunchSmokeTest {
    private static void assertTrue(boolean cond, String msg) {
        if (!cond) throw new AssertionError("Assertion failed: " + msg);
    }

    private static byte[] readAll(InputStream in) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int r;
        while ((r = in.read(buf)) >= 0) bos.write(buf, 0, r);
        return bos.toByteArray();
    }

    public static void main(String[] args) throws Exception {
        System.out.println("Running Android 14 (API 34) MainActivity Launch & Lifecycle Smoke Test...");

        MainActivity activity = new MainActivity();

        // 1. Trigger onCreate(null) — this crashed in v2.2.0 when Window.getInsetsController()
        //    was invoked before setContentView()!
        Method onCreate = MainActivity.class.getDeclaredMethod("onCreate", android.os.Bundle.class);
        onCreate.setAccessible(true);
        onCreate.invoke(activity, new Object[] { null });

        assertTrue(activity.__hasContentView(), "MainActivity must call setContentView() during onCreate()");

        Field wvField = MainActivity.class.getDeclaredField("webView");
        wvField.setAccessible(true);
        WebView wv = (WebView) wvField.get(activity);
        assertTrue(wv != null, "MainActivity must mount a live WebView (not the fallback error screen)");
        assertTrue(
            MainActivity.STUDIO_ENTRY_URL.equals(wv.__getLastLoadedUrl()),
            "WebView must load virtual HTTPS URL " + MainActivity.STUDIO_ENTRY_URL
        );

        // 2. Verify StudioBridge was registered as window.AndroidBridge and works end-to-end
        Object bridgeObj = wv.__getJsInterface("AndroidBridge");
        assertTrue(bridgeObj instanceof StudioBridge, "window.AndroidBridge must be registered");
        StudioBridge bridge = (StudioBridge) bridgeObj;

        Map<String, Object> devInfo = MiniJson.parseObject(bridge.getDeviceInfoJson());
        assertTrue("android".equals(devInfo.get("platform")), "Expected platform=android");
        assertTrue(((Number) devInfo.get("sdkInt")).intValue() == 34, "Expected sdkInt=34");

        Map<String, Object> initState = MiniJson.parseObject(bridge.getStateJson("[]"));
        assertTrue(Boolean.TRUE.equals(initState.get("ok")), "Bridge getStateJson must return ok=true");

        // 3. Verify shouldInterceptRequest serves index.html, studio_bundle.js, and app_icon.png offline
        WebViewClient client = wv.__getWebViewClient();
        assertTrue(client != null, "WebViewClient must be attached");

        for (String assetName : new String[] { "index.html", "studio_bundle.js", "app_icon.png" }) {
            final Uri uri = Uri.parse("https://appassets.androidplatform.net/assets/" + assetName);
            WebResourceResponse resp = client.shouldInterceptRequest(wv, new WebResourceRequest() {
                @Override public Uri getUrl() { return uri; }
            });
            assertTrue(resp != null, "shouldInterceptRequest must intercept " + assetName);
            assertTrue(resp.getStatusCode() == 200, "Expected HTTP 200 for " + assetName);
            byte[] data = readAll(resp.getData());
            assertTrue(data.length > 100, "Expected non-empty asset payload for " + assetName);
        }

        // Verify path traversal is blocked with 403
        final Uri badUri = Uri.parse("https://appassets.androidplatform.net/assets/../AndroidManifest.xml");
        WebResourceResponse badResp = client.shouldInterceptRequest(wv, new WebResourceRequest() {
            @Override public Uri getUrl() { return badUri; }
        });
        assertTrue(badResp != null && badResp.getStatusCode() == 403, "Path traversal must return 403");

        // 4. Verify shouldOverrideUrlLoading keeps appassets in WebView and opens external URLs via Intent
        boolean overrideLocal = client.shouldOverrideUrlLoading(wv, new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse(MainActivity.STUDIO_ENTRY_URL); }
        });
        assertTrue(!overrideLocal, "Virtual asset host must NOT trigger external browser Intent");

        boolean overrideExt = client.shouldOverrideUrlLoading(wv, new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse("https://dash.cloudflare.com/profile/api-tokens"); }
        });
        assertTrue(overrideExt, "External HTTPS URLs must open in external browser");
        Intent lastIntent = activity.__getLastStartedIntent();
        assertTrue(lastIntent != null && Intent.ACTION_VIEW.equals(lastIntent.getAction()), "Expected ACTION_VIEW Intent");

        // 5. Verify full lifecycle: onPageFinished -> onResume -> onBackPressed -> onRenderProcessGone -> onPause -> onDestroy
        client.onPageFinished(wv, MainActivity.STUDIO_ENTRY_URL);

        Method onResume = MainActivity.class.getDeclaredMethod("onResume");
        onResume.setAccessible(true);
        onResume.invoke(activity);

        activity.onBackPressed();

        boolean handledCrash = client.onRenderProcessGone(wv, null);
        assertTrue(handledCrash, "onRenderProcessGone must return true so OS never kills the app");

        Method onPause = MainActivity.class.getDeclaredMethod("onPause");
        onPause.setAccessible(true);
        onPause.invoke(activity);

        Method onDestroy = MainActivity.class.getDeclaredMethod("onDestroy");
        onDestroy.setAccessible(true);
        onDestroy.invoke(activity);

        System.out.println("  [OK] MainActivity.onCreate() + DecorView/Insets ordering + WebView HTTPS asset loader + lifecycle verified on API 34!");
    }
}
