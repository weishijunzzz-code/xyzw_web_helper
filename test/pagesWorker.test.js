import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../worker.js";

const origin = "https://preview.example";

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

test("Pages preserves the existing asset and mobile document responses", async () => {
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

  assert.equal(await worker.fetch(new Request(`${origin}/assets/index-current.js`), env), bundle);
  assert.equal(await worker.fetch(new Request(`${origin}/mobile/tokens?source=restore`), env), document);
});
