package com.xyzw.gamehelper;

import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URLConnection;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/** Serve the packaged game without injecting the Capacitor bridge at its origin. */
final class IsolatedGameWebViewClient extends BridgeWebViewClient {
    static final String ORIGIN = "https://appassets.androidplatform.net";
    private static final String HOST = "appassets.androidplatform.net";
    private static final String PATH_PREFIX = "/xyzw-game/";
    private static final String APP_ORIGIN = "https://localhost";
    private static final Pattern ASSET_PATH = Pattern.compile("[A-Za-z0-9._/-]{1,512}");
    private static final String CSP =
        "default-src 'self'; " +
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https://*.hortorgames.com; " +
        "style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: blob: https:; " +
        "media-src 'self' data: blob: https://*.hortorgames.com; " +
        "font-src 'self' data: https://*.hortorgames.com; " +
        "connect-src 'self' https://*.hortorgames.com wss://*.hortorgames.com; " +
        "worker-src blob:; frame-src https://*.hortorgames.com; " +
        "form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors " + APP_ORIGIN;

    private final Bridge bridge;
    private final AssetManager assets;

    IsolatedGameWebViewClient(Bridge bridge, AssetManager assets) {
        super(bridge);
        this.bridge = bridge;
        this.assets = assets;
    }

    static boolean available(Bridge bridge) {
        if (!(bridge.getWebViewClient() instanceof IsolatedGameWebViewClient)
            || bridge.getConfig().isUsingLegacyBridge()
            || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            return false;
        }
        String appOrigin = bridge.getLocalUrl();
        if (!APP_ORIGIN.equals(appOrigin) && !(APP_ORIGIN + "/").equals(appOrigin)) return false;
        for (String rule : bridge.getAllowedOriginRules()) {
            if (rule.contains("*") || rule.toLowerCase(Locale.ROOT).startsWith(ORIGIN)) return false;
        }
        return true;
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        if (HOST.equalsIgnoreCase(request.getUrl().getHost())) return request.isForMainFrame();
        return super.shouldOverrideUrlLoading(view, request);
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (!HOST.equalsIgnoreCase(uri.getHost())) return super.shouldInterceptRequest(view, request);

        String path = uri.getPath();
        if (!available(bridge) || request.isForMainFrame() || !"GET".equals(request.getMethod())
            || !"https".equals(uri.getScheme()) || uri.getUserInfo() != null
            || (uri.getPort() != -1 && uri.getPort() != 443)
            || path == null || !path.equals(uri.getEncodedPath()) || !path.startsWith(PATH_PREFIX)) {
            return notFound();
        }
        String relative = path.substring(PATH_PREFIX.length());
        if (!isPackagedAssetPath(relative)) return notFound();
        try {
            InputStream input = assets.open("public/game/" + relative, AssetManager.ACCESS_STREAMING);
            String mime = assetMime(relative);
            Map<String, String> headers = responseHeaders();
            if ("text/html".equals(mime)) headers.put("Content-Security-Policy", CSP);
            String encoding = mime.startsWith("text/") || "application/json".equals(mime) ? "UTF-8" : null;
            return new WebResourceResponse(mime, encoding, 200, "OK", headers, input);
        } catch (IOException exception) {
            return notFound();
        }
    }

    static boolean isPackagedAssetPath(String relative) {
        if (!ASSET_PATH.matcher(relative).matches()) return false;
        for (String part : relative.split("/", -1)) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) return false;
        }
        return true;
    }

    private static Map<String, String> responseHeaders() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        headers.put("Referrer-Policy", "no-referrer");
        return headers;
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", responseHeaders(),
            new ByteArrayInputStream(new byte[0]));
    }

    private static String assetMime(String asset) {
        if (asset.endsWith(".js")) return "text/javascript";
        if (asset.endsWith(".json")) return "application/json";
        if (asset.endsWith(".wasm")) return "application/wasm";
        String mime = URLConnection.guessContentTypeFromName(asset);
        return mime == null ? "application/octet-stream" : mime;
    }
}
