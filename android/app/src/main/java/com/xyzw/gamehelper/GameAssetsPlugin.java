package com.xyzw.gamehelper;

import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Iterator;
import java.util.Locale;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "GameAssets")
public final class GameAssetsPlugin extends Plugin {
    private static final String GAME_SERVER = "https://xxz-xyzw.hortorgames.com";
    private static final String SWITCH_STATUS =
        "https://comb-platform.hortorgames.com/comb-custom-switch-server/api/v1/switch/multi/status";
    private static final String JSON = "application/json";
    private static final String BINARY = "application/octet-stream";
    private static final int MAX_REQUEST_BYTES = 256 * 1024;
    private static final int MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
    private static final Pattern PLATFORM = Pattern.compile("[a-zA-Z0-9_-]{1,32}");
    private static final Pattern VERSION = Pattern.compile("[a-zA-Z0-9._-]{1,48}");
    private static final Pattern SEQUENCE = Pattern.compile("[0-9]{1,12}");
    private final ThreadPoolExecutor requests = new ThreadPoolExecutor(
        2, 2, 0L, TimeUnit.SECONDS, new ArrayBlockingQueue<>(8));

    @PluginMethod
    public void status(PluginCall call) {
        JSObject result = new JSObject();
        result.put("available", IsolatedGameWebViewClient.available(getBridge()));
        result.put("origin", IsolatedGameWebViewClient.ORIGIN);
        call.resolve(result);
    }

    @PluginMethod
    public void request(PluginCall call) {
        if (!IsolatedGameWebViewClient.available(getBridge())) {
            call.reject("游戏隔离环境不可用", "GAME_UNAVAILABLE");
            return;
        }
        String endpoint = call.getString("endpoint", "");
        try {
            JSObject query = call.getObject("query");
            if (query == null && call.getData().has("query")) throw new IllegalArgumentException();
            URL url = new URL(endpointUrl(endpoint, query));
            String contentType = requestContentType(endpoint, call.getString("contentType"));
            String encoded = call.getString("bodyBase64", "");
            if (encoded.length() > ((MAX_REQUEST_BYTES + 2) / 3) * 4) throw new IllegalArgumentException();
            byte[] body = Base64.decode(encoded, Base64.NO_WRAP);
            if (body.length > MAX_REQUEST_BYTES) throw new IllegalArgumentException();
            requests.execute(() -> post(call, url, contentType, body));
        } catch (IllegalArgumentException | IOException exception) {
            call.reject("游戏请求参数不受支持", "GAME_REQUEST_INVALID");
        } catch (RejectedExecutionException exception) {
            call.reject("游戏请求过多，请稍后重试", "GAME_REQUEST_BUSY");
        }
    }

    static String endpointUrl(String endpoint, JSObject query) {
        String base;
        switch (endpoint) {
            case "manifest": base = GAME_SERVER + "/login/manifest"; break;
            case "authuser": base = GAME_SERVER + "/login/authuser"; break;
            case "switch-status": base = SWITCH_STATUS; break;
            default: throw new IllegalArgumentException();
        }
        if (query == null || query.length() == 0) return base;
        StringBuilder url = new StringBuilder(base);
        Iterator<String> items = query.keys();
        while (items.hasNext()) {
            String name = items.next();
            String value = query.getString(name, null);
            Pattern allowed;
            switch (name) {
                case "platform": allowed = "manifest".equals(endpoint) ? PLATFORM : null; break;
                case "version": allowed = "manifest".equals(endpoint) ? VERSION : null; break;
                case "_seq": allowed = "switch-status".equals(endpoint) ? null : SEQUENCE; break;
                default: allowed = null;
            }
            if (allowed == null || value == null || !allowed.matcher(value).matches()) throw new IllegalArgumentException();
            url.append(url.length() == base.length() ? '?' : '&').append(name).append('=').append(value);
        }
        return url.toString();
    }

    static String requestContentType(String endpoint, String contentType) {
        String value = contentType == null ? ("authuser".equals(endpoint) ? BINARY : JSON) : contentType;
        value = value.toLowerCase(Locale.ROOT).replace(" ", "");
        if (!"authuser".equals(endpoint) && (JSON.equals(value) || (JSON + ";charset=utf-8").equals(value))) {
            return JSON + ";charset=UTF-8";
        }
        if (!"switch-status".equals(endpoint) && BINARY.equals(value)) return BINARY;
        throw new IllegalArgumentException();
    }

    private static void post(PluginCall call, URL url, String contentType, byte[] body) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) url.openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(15000);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", contentType);
            connection.setRequestProperty("Accept", "application/json,text/plain,*/*");
            connection.setRequestProperty("Referer", url.getProtocol() + "://" + url.getHost() + "/");
            connection.setDoOutput(true);
            connection.setFixedLengthStreamingMode(body.length);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(body);
            }
            int status = connection.getResponseCode();
            if (status < 200 || status > 599 || (status >= 300 && status < 400)) {
                call.reject("游戏服务返回了不受支持的状态", "GAME_RESPONSE_INVALID");
                return;
            }
            byte[] data = readBounded(status >= 400 ? connection.getErrorStream() : connection.getInputStream());
            JSObject result = new JSObject();
            result.put("status", status);
            result.put("contentType", connection.getContentType() == null ? BINARY : connection.getContentType());
            result.put("dataBase64", Base64.encodeToString(data, Base64.NO_WRAP));
            call.resolve(result);
        } catch (IOException exception) {
            call.reject("游戏网络请求失败，请重试", "GAME_NETWORK_ERROR");
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static byte[] readBounded(InputStream input) throws IOException {
        if (input == null) return new byte[0];
        try (InputStream stream = input; ByteArrayOutputStream result = new ByteArrayOutputStream()) {
            byte[] chunk = new byte[8192];
            for (int count = stream.read(chunk); count != -1; count = stream.read(chunk)) {
                if (result.size() + count > MAX_RESPONSE_BYTES) throw new IOException();
                result.write(chunk, 0, count);
            }
            return result.toByteArray();
        }
    }

    @Override
    protected void handleOnDestroy() {
        requests.shutdownNow();
    }
}
