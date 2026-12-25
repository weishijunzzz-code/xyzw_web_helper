const lsGameDocuments = new Set([
  "/game", "/game/", "/game/index.html", "/game/multi-game", "/game/multi-game.html",
]);
const lsMaxRequestBytes = 8 * 1024;
const lsVerificationHeaders = ["X-Cf-Challenge", "X-Time", "X-Update-Time"];
const lsVerificationCookies = new Set([
  "_ga",
  "_ga_YCSE2G3288",
  "__cf_bm",
  "Hm_lvt_fd3a1b3ad442bde8548894bb5babb351",
  "Hm_lpvt_fd3a1b3ad442bde8548894bb5babb351",
  "HMACCOUNT",
]);

function getLsRelayUpstream(setting, origin) {
  if (!setting) return null;
  try {
    const { origins, upstreamOrigin } = JSON.parse(setting);
    if (!Array.isArray(origins) || !origins.includes(origin)) return null;
    const upstream = new URL(upstreamOrigin);
    if (!["https:", "http:"].includes(upstream.protocol) || upstream.origin !== upstreamOrigin) return null;
    return new URL("/api/device-auth/free/verify", upstream).href;
  } catch {
    return null;
  }
}

async function relayLsVerification(request, origin, upstreamUrl) {
  const headers = {
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  };
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "POST" } });
  }
  if (request.headers.get("Origin") !== origin ||
      request.headers.get("Sec-Fetch-Site") !== "same-origin") {
    return new Response("Forbidden", { status: 403, headers });
  }

  const contentType = request.headers.get("Content-Type") || "";
  if (!/^(application\/json|text\/plain)(?:;|$)/i.test(contentType)) {
    return new Response("Unsupported content type", { status: 415, headers });
  }
  if (!request.body || request.headers.get("Content-Length") === "0") {
    return new Response("Missing verification request", { status: 400, headers });
  }
  const bytes = new Uint8Array(lsMaxRequestBytes);
  let size = 0;
  try {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) {
        await reader.cancel();
        return new Response("Verification request too large", { status: 413, headers });
      }
      bytes.set(value, size);
      size += value.length;
    }
  } catch {
    return new Response("Could not read verification request", { status: 400, headers });
  }
  if (!size) return new Response("Missing verification request", { status: 400, headers });

  const upstreamHeaders = new Headers({ "Content-Type": contentType, Accept: "application/json" });
  for (const name of lsVerificationHeaders) {
    const value = request.headers.get(name);
    if (value) upstreamHeaders.set(name, value);
  }
  // LS supplies this header separately from the browser's login cookies.
  const lsCookies = (request.headers.get("X-Forwarded-Cookie") || "").split(";")
    .filter(cookie => lsVerificationCookies.has(cookie.trim().split("=", 1)[0]))
    .join(";");
  if (lsCookies) upstreamHeaders.set("X-Forwarded-Cookie", lsCookies);

  try {
    const upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: upstreamHeaders,
      body: bytes.subarray(0, size),
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      return new Response("Unexpected LS verification redirect", { status: 502, headers });
    }
    const upstreamType = upstream.headers.get("Content-Type") || "";
    if (/^application\/json(?:;|$)/i.test(upstreamType)) {
      headers["Content-Type"] = upstreamType;
    }
    const body = upstream.body ? await upstream.arrayBuffer() : null;
    return new Response(body, { status: upstream.status, headers });
  } catch (error) {
    console.warn("LS verification upstream failed:", error?.name || "Error");
    return new Response("LS verification service unavailable", { status: 502, headers });
  }
}

// 缓存策略：advanced mode (_worker.js) 下 public/_headers 不生效，缓存头必须在这里设置。
// HTML 每次导航 revalidate（杜绝旧 HTML 引用已删除的旧 hash chunk）；
// /assets/ 指纹化产物长缓存；其余未指纹化文件保留平台默认。
// 注意：ASSETS.fetch() 返回的 Response headers 不可变，直接 set 会抛错导致 500，
// 必须像下面的 LS 分支一样重建 Response。
function withCachePolicy(response, pathname) {
  const contentType = response.headers.get("Content-Type") || "";
  let cacheControl = response.headers.get("Cache-Control") || "";
  if (/^text\/html\b/i.test(contentType)) {
    cacheControl = "no-cache";
  } else if (pathname.startsWith("/assets/")) {
    cacheControl = "public, max-age=31536000, immutable";
  }
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", cacheControl);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/ls/verify") {
      const upstream = getLsRelayUpstream(env.LS_RELAY_CONFIG, url.origin);
      if (!upstream) return new Response(null, { status: 404 });
      return relayLsVerification(request, url.origin, upstream);
    }

    // CORS headers
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-Requested-With",
    };

    // Handle OPTIONS request
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // Proxy configuration
    const proxies = [
      {
        prefix: "/api/hortor-ucenter",
        target: "https://comb-platform.hortorgames.com",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 12; ALN-AL80 Build/HUAWEIALN-AL80; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/114.0.5735.196 Mobile Safari/537.36",
          Accept: "application/json",
          Host: "ucenter-app-server.hortorgames.com",
          "Content-Type": "application/json; charset=utf-8",
        },
      },
      {
        prefix: "/api/weixin-long",
        target: "https://long.open.weixin.qq.com",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 7.0; Mi-4c Build/NRD90M; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/53.0.2785.49 Mobile MQQBrowser/6.2 TBS/043632 Safari/537.36 MicroMessenger/6.6.1.1220(0x26060135) NetType/WIFI Language/zh_CN",
          Accept: "*/*",
          Referer: "https://open.weixin.qq.com/",
        },
      },
      {
        prefix: "/api/weixin",
        target: "https://open.weixin.qq.com",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 7.0; Mi-4c Build/NRD90M; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/53.0.2785.49 Mobile MQQBrowser/6.2 TBS/043632 Safari/537.36 MicroMessenger/6.6.1.1220(0x26060135) NetType/WIFI Language/zh_CN",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
          Referer: "https://open.weixin.qq.com/",
        },
      },
      {
        prefix: "/api/hortor",
        target: "https://comb-platform.hortorgames.com",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 12; 23117RK66C Build/V417IR; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/95.0.4638.74 Mobile Safari/537.36",
          Accept: "*/*",
          Host: "comb-platform.hortorgames.com",
          Connection: "keep-alive",
          "Content-Type": "text/plain; charset=utf-8",
          Origin: "https://open.weixin.qq.com",
          Referer: "https://open.weixin.qq.com/",
        },
      },
    ].sort((a, b) => b.prefix.length - a.prefix.length); // Sort by length descending to match longest prefix first

    // Find matching proxy
    const proxy = proxies.find((p) => url.pathname.startsWith(p.prefix));

    if (proxy) {
      // Construct new URL
      const targetUrl = new URL(proxy.target);
      targetUrl.pathname = url.pathname.replace(proxy.prefix, "") || "/";
      targetUrl.search = url.search;

      // Prepare request headers
      const newHeaders = new Headers(request.headers);

      // Override headers based on proxy config
      Object.entries(proxy.headers).forEach(([key, value]) => {
        newHeaders.set(key, value);
      });

      // Special handling for Host header (Cloudflare might override it, but good to set intention)
      if (proxy.headers.Host) {
        newHeaders.set("Host", proxy.headers.Host);
      }

      // Create new request
      const newRequest = new Request(targetUrl.toString(), {
        method: request.method,
        headers: newHeaders,
        body: request.body,
        redirect: "follow",
      });

      try {
        const response = await fetch(newRequest);

        // Re-create response to add CORS headers
        const newResponse = new Response(response.body, response);
        Object.entries(corsHeaders).forEach(([key, value]) => {
          newResponse.headers.set(key, value);
        });

        return newResponse;
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // Serve static assets (Cloudflare Pages)
    // If env.ASSETS is available (e.g. in Cloudflare Pages Functions), use it to fetch static assets
    if (env.ASSETS) {
      const markLsGame = request.method === "GET" && lsGameDocuments.has(url.pathname) &&
        getLsRelayUpstream(env.LS_RELAY_CONFIG, url.origin);
      let assetRequest = request;
      if (markLsGame) {
        const headers = new Headers(request.headers);
        headers.delete("If-None-Match");
        headers.delete("If-Modified-Since");
        assetRequest = new Request(request, { headers });
      }
      const assetResponse = await env.ASSETS.fetch(assetRequest);
      const contentType = assetResponse.headers.get("Content-Type") ?? "";
      // Pages can serve the SPA HTML for a missing asset, including an old chunk URL.
      if (
        url.pathname.startsWith("/assets/") &&
        (assetResponse.status === 404 || /^text\/html\b/i.test(contentType))
      ) {
        return new Response(request.method === "HEAD" ? null : "Not Found", {
          status: 404,
          headers: {
            "Cache-Control": "no-store",
            "Content-Type": "text/plain; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      // SPA 回退：非静态资源路径未命中时返回 index.html。
      // 不用 _redirects 的 `/* /index.html 200`，它会与 Pages 的 clean-url 重定向
      // 形成无限循环而被忽略，导致深层路由（如 /mobile/game-features）404。
      if (assetResponse.status === 404 && !url.pathname.includes('.')) {
        const fallbackRequest = new Request(new URL('/index.html', url.origin), request);
        const fallbackResponse = await env.ASSETS.fetch(fallbackRequest);
        return withCachePolicy(fallbackResponse, url.pathname);
      }
      if (markLsGame && assetResponse.status === 200 && /^text\/html\b/i.test(contentType)) {
        const marked = new globalThis.HTMLRewriter().on("html", {
          element(element) {
            element.setAttribute("data-ls-relay", "");
          },
        }).transform(assetResponse);
        const response = new Response(marked.body, marked);
        response.headers.set("Cache-Control", "no-store");
        response.headers.delete("ETag");
        response.headers.delete("Last-Modified");
        response.headers.delete("Content-Length");
        return response;
      }
      return withCachePolicy(assetResponse, url.pathname);
    }

    // Default response for non-proxy paths
    return new Response("Not Found", { status: 404, headers: corsHeaders });
  },
};
