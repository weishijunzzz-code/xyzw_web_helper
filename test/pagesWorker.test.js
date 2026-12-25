import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../worker.js";

const origin = "https://preview.example";
const lsSite = "https://game.example";
const lsUpstream = "http://ls-upstream.example";
const lsEnv = { LS_RELAY_CONFIG: JSON.stringify({ origins: [lsSite], upstreamOrigin: lsUpstream }) };

test("Pages rejects a missing bundle served as cacheable SPA HTML", async () => {
  const previousResponse = new Response("<html>SPA</html>", {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
  const response = await worker.fetch(new Request(`${origin}/assets/index-old.js`), {
    ASSETS: { fetch: async () => previousResponse },
  });

  assert.equal(response.status, 404);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.match(response.headers.get("Content-Type"), /^text\/plain/);
  assert.equal(await response.text(), "Not Found");
});

test("Pages prevents caching asset 404s on HEAD requests", async () => {
  const response = await worker.fetch(new Request(`${origin}/assets/removed.css`, { method: "HEAD" }), {
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
  });

  assert.equal(response.status, 404);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.body, null);
});

test("Pages applies cache policy to existing assets and mobile documents", async () => {
  const bundle = new Response("export {};", {
    headers: { "Content-Type": "application/javascript", "Cache-Control": "public, immutable" },
  });
  const document = new Response("<html>SPA</html>", {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const env = {
    ASSETS: {
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/assets/index-current.js") return bundle;
        if (pathname === "/index.html") return document;
        return new Response(null, { status: 404 });
      },
    },
  };

  const assetResponse = await worker.fetch(new Request(`${origin}/assets/index-current.js`), env);
  assert.equal(assetResponse.status, 200);
  assert.equal(assetResponse.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  assert.equal(await assetResponse.text(), "export {};");

  const docResponse = await worker.fetch(new Request(`${origin}/mobile/tokens?source=restore`), env);
  assert.equal(docResponse.status, 200);
  assert.equal(docResponse.headers.get("Cache-Control"), "no-cache");
  assert.equal(await docResponse.text(), "<html>SPA</html>");
});

test("Pages preserves LS challenge headers without forwarding site credentials", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, `${lsUpstream}/api/device-auth/free/verify`);
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers.get("X-Cf-Challenge"), "fixture-proof");
    assert.equal(options.headers.get("X-Time"), "1800000000000");
    assert.equal(options.headers.get("X-Update-Time"), "1790000000000");
    assert.equal(options.headers.get("X-Forwarded-Cookie"), "_ga=fixture; __cf_bm=fixture");
    assert.equal(options.headers.get("Cookie"), null);
    assert.equal(options.headers.get("Authorization"), null);
    assert.equal(new TextDecoder().decode(options.body), '{"fixture":true}');
    return Response.json({ success: false, code: "FIXTURE_RESULT" }, { status: 400 });
  });
  const verify = (target, env, requestOrigin = target) =>
    worker.fetch(new Request(`${target}/api/ls/verify`, {
      method: "POST",
      headers: {
        Origin: requestOrigin,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
        "X-Cf-Challenge": "fixture-proof",
        "X-Time": "1800000000000",
        "X-Update-Time": "1790000000000",
        "X-Forwarded-Cookie": "_ga=fixture; session=unrelated; __cf_bm=fixture",
        Cookie: "session=unrelated",
        Authorization: "Bearer unrelated",
      },
      body: '{"fixture":true}',
    }), env);
  const result = await verify(lsSite, lsEnv);
  assert.equal(result.status, 400);
  assert.deepEqual(await result.json(), { success: false, code: "FIXTURE_RESULT" });
  assert.equal((await verify(lsSite, lsEnv, origin)).status, 403);
  assert.equal((await verify(origin, lsEnv)).status, 404);
  assert.equal((await verify(lsSite, {})).status, 404);
  assert.equal((await verify(lsSite, { LS_RELAY_CONFIG: "invalid" })).status, 404);
  assert.equal(upstream.mock.callCount(), 1);
});

test("Pages exposes only a boolean LS marker on the configured game's HTML", async (t) => {
  const original = globalThis.HTMLRewriter;
  t.after(() => {
    if (original === undefined) delete globalThis.HTMLRewriter;
    else globalThis.HTMLRewriter = original;
  });
  let marker;
  globalThis.HTMLRewriter = class {
    on(selector, handler) {
      assert.equal(selector, "html");
      handler.element({ setAttribute(name, value) { marker = `${name}="${value}"`; } });
      return this;
    }
    transform(response) {
      return new Response(`<html ${marker}></html>`, response);
    }
  };
  const gameHTML = () => new Response("<html></html>", {
    headers: { "Content-Type": "text/html", ETag: '"asset-revision"' },
  });
  const enabled = await worker.fetch(new Request(`${lsSite}/game/?bin_id=fixture`, {
    headers: { "If-None-Match": '"asset-revision"' },
  }), {
    ...lsEnv,
    ASSETS: { fetch(request) {
      assert.equal(request.headers.get("If-None-Match"), null);
      return gameHTML();
    } },
  });
  assert.equal(await enabled.text(), '<html data-ls-relay=""></html>');
  assert.equal(enabled.headers.get("Cache-Control"), "no-store");
  assert.equal(enabled.headers.get("ETag"), null);

  const unconfigured = await worker.fetch(new Request(`${origin}/game/`), {
    ...lsEnv,
    ASSETS: { fetch: gameHTML },
  });
  assert.equal(await unconfigured.text(), "<html></html>");
});
