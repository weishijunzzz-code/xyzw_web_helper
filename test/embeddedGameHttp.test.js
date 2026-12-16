import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const origin = 'https://localhost';
const gameUrl = 'https://xxz-xyzw.hortorgames.com/login/manifest';
const script = await readFile(new URL('../public/game/embedded-game-http.js', import.meta.url), 'utf8');

function fakeCapacitor(name, platform = 'android') {
  return {
    calls: [],
    getPlatform() { return platform; },
    async nativePromise(plugin, method, options) {
      this.calls.push({ plugin, method, options });
      return name;
    },
  };
}

function startGameFrame({ topLevel = false, foreignOrigin = false, platform = 'android', inaccessibleParent = false, xhrGlobals } = {}) {
  const parentCapacitor = fakeCapacitor('parent', platform);
  const gameCapacitor = fakeCapacitor('child', platform);
  const host = { location: { origin: foreignOrigin ? 'https://other.invalid' : origin }, Capacitor: parentCapacitor };
  if (inaccessibleParent) Object.defineProperty(host, 'location', { get() { throw new Error('Cross-origin access denied'); } });
  const game = { location: { origin }, Capacitor: gameCapacitor, ...xhrGlobals };
  game.parent = topLevel ? game : host;
  vm.runInNewContext(script, { window: game, URL });
  return { game, gameCapacitor, parentCapacitor };
}

function fakeXhr() {
  const calls = [];
  const arrayBuffer = Uint8Array.of(4, 34, 77, 24, 199, 255).buffer;
  class BrowserXhr extends EventTarget {
    get readyState() { return this.browserState || 0; }
    get status() { return this.browserState === 4 ? 200 : 0; }
    get response() { return this.browserResponse; }
    get responseText() { return ''; }
    get responseURL() { return this.browserUrl; }
    open(method, url, async) {
      calls.push(['browser', 'open', method, url, async]);
      this.browserUrl = url;
      this.browserState = 1;
    }
    send(body) {
      calls.push(['browser', 'send', body]);
      this.browserResponse = arrayBuffer;
      this.browserState = 4;
      this.dispatchEvent(new Event('load'));
    }
    abort() { calls.push(['browser', 'abort']); this.browserState = 0; }
    setRequestHeader(...args) { calls.push(['browser', 'header', ...args]); }
    getAllResponseHeaders() { return 'content-type: application/octet-stream'; }
    getResponseHeader() { return 'application/octet-stream'; }
  }
  const methods = ['open', 'send', 'abort', 'setRequestHeader', 'getAllResponseHeaders', 'getResponseHeader'];
  function PatchedXhr() {
    const xhr = new BrowserXhr();
    xhr.open = function (method, url, ...options) {
      calls.push(['patched', 'open', method, url, ...options]);
      if (method.toUpperCase() === 'POST') {
        Object.defineProperty(this, 'readyState', { value: 1, writable: true });
      } else {
        BrowserXhr.prototype.open.call(this, method, url, ...options);
      }
    };
    xhr.send = function (body) {
      calls.push(['patched', 'send', body]);
      Object.defineProperties(this, {
        status: { value: 200, writable: true },
        response: { value: 'marshalled-response', writable: true },
        responseText: { value: 'marshalled-response', writable: true },
        responseURL: { value: 'https://other.invalid', writable: true },
      });
    };
    return xhr;
  }
  return {
    calls,
    arrayBuffer,
    globals: {
      XMLHttpRequest: PatchedXhr,
      CapacitorWebXMLHttpRequest: {
        ...Object.fromEntries(methods.map(name => [name, BrowserXhr.prototype[name]])),
        fullObject: BrowserXhr,
        prototype: BrowserXhr.prototype,
      },
    },
  };
}

test('embedded Android game sends official HTTP calls through the main frame with the original options', async () => {
  const { gameCapacitor, parentCapacitor } = startGameFrame();
  const options = [
    { method: 'POST', url: gameUrl, data: '', headers: { 'Content-Type': 'application/json' } },
    { method: 'POST', url: 'https://xxz-xyzw.hortorgames.com/login/authuser', data: 'AQIDBA==', dataType: 'binary' },
    { method: 'GET', url: 'https://xxz-xyzw-res.hortorgames.com/remote/mock.json' },
  ];
  for (const request of options) {
    assert.equal(await gameCapacitor.nativePromise('CapacitorHttp', 'request', request), 'parent');
  }
  assert.deepEqual(gameCapacitor.calls, []);
  assert.deepEqual(parentCapacitor.calls.map(call => call.options), options);
  assert.equal(parentCapacitor.calls[1].options, options[1]);
});

test('embedded Android game leaves other native plugins, methods, and origins on the original bridge', async () => {
  const { gameCapacitor, parentCapacitor } = startGameFrame();
  for (const url of [
    'http://xxz-xyzw.hortorgames.com/login/manifest',
    'https://xxz-xyzw.hortorgames.com:444/login/manifest',
    'https://xxz-xyzw.hortorgames.com.other.invalid/login/manifest',
    'https://login:pass@xxz-xyzw.hortorgames.com/login/manifest',
    'blob:https://xxz-xyzw.hortorgames.com/mock',
    '/relative/request',
  ]) {
    assert.equal(await gameCapacitor.nativePromise('CapacitorHttp', 'request', { url }), 'child');
  }
  assert.equal(await gameCapacitor.nativePromise('CapacitorHttp', 'post', { url: gameUrl }), 'child');
  assert.equal(await gameCapacitor.nativePromise('OtherPlugin', 'request', { url: gameUrl }), 'child');
  assert.deepEqual(parentCapacitor.calls, []);
});

test('embedded Android game forwards only the exact switch status POST outside the game origins', async () => {
  const { gameCapacitor, parentCapacitor } = startGameFrame();
  const url = 'https://comb-platform.hortorgames.com/comb-custom-switch-server/api/v1/switch/multi/status';
  const request = { url, method: 'POST', data: { fixture: true } };
  assert.equal(await gameCapacitor.nativePromise('CapacitorHttp', 'request', request), 'parent');

  for (const otherRequest of [
    { url, method: 'GET' },
    { url, method: 'PUT' },
    { url: `${url}/`, method: 'POST' },
    { url: url.replace(/status$/, 'other'), method: 'POST' },
    { url: url.replace('https:', 'http:'), method: 'POST' },
    { url: url.replace('.com/', '.com.other.invalid/'), method: 'POST' },
  ]) {
    assert.equal(await gameCapacitor.nativePromise('CapacitorHttp', 'request', otherRequest), 'child');
  }
  assert.deepEqual(parentCapacitor.calls, [{ plugin: 'CapacitorHttp', method: 'request', options: request }]);
});

test('standalone, iOS, and cross-origin game documents keep the original HTTP transport', async () => {
  for (const options of [{ topLevel: true }, { platform: 'ios' }, { foreignOrigin: true }, { inaccessibleParent: true }]) {
    const { gameCapacitor, parentCapacitor } = startGameFrame(options);
    assert.equal(await gameCapacitor.nativePromise('CapacitorHttp', 'request', { url: gameUrl }), 'child');
    assert.deepEqual(parentCapacitor.calls, []);
  }
});

test('Android game API POST keeps raw bytes and the same XHR event target', () => {
  const fixture = fakeXhr();
  const { game } = startGameFrame({ xhrGlobals: fixture.globals });
  const xhr = new game.XMLHttpRequest();
  const binary = Uint8Array.of(112, 108, 199, 255).buffer;
  let loaded;
  xhr.addEventListener('load', event => { loaded = event.target; });
  xhr.open('post', gameUrl, true);
  xhr.responseType = 'arraybuffer';
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.send(binary);
  assert.equal(loaded, xhr);
  assert.equal(xhr.response, fixture.arrayBuffer);
  assert.equal(xhr.status, 200);
  assert.equal(xhr.getResponseHeader('Content-Type'), 'application/octet-stream');
  assert.deepEqual(fixture.calls, [
    ['browser', 'open', 'post', gameUrl, true],
    ['browser', 'header', 'Content-Type', 'application/octet-stream'],
    ['browser', 'send', binary],
  ]);
});

test('embedded XHR can reuse the same object across patched and browser requests', () => {
  const fixture = fakeXhr();
  const { game } = startGameFrame({ xhrGlobals: fixture.globals });
  const xhr = new game.XMLHttpRequest();
  xhr.open('POST', 'https://other.invalid');
  xhr.send('ordinary');
  assert.equal(xhr.response, 'marshalled-response');
  xhr.open('POST', gameUrl);
  assert.equal(xhr.readyState, 1);
  xhr.send(fixture.arrayBuffer);
  assert.equal(xhr.response, fixture.arrayBuffer);
  xhr.open('GET', gameUrl);
  xhr.open('GET', '/local/resource');
  xhr.open('POST', 'http://xxz-xyzw.hortorgames.com/login/manifest');
  xhr.open('POST', 'https://xxz-xyzw-res.hortorgames.com/remote/resource');
  assert.deepEqual(fixture.calls.filter(call => call[0] === 'patched' && call[1] === 'open').map(call => call.slice(2)), [
    ['POST', 'https://other.invalid'],
    ['GET', gameUrl],
    ['GET', '/local/resource'],
    ['POST', 'http://xxz-xyzw.hortorgames.com/login/manifest'],
    ['POST', 'https://xxz-xyzw-res.hortorgames.com/remote/resource'],
  ]);
});

test('single-game document installs the main-frame HTTP delegation before the runtime', async () => {
  const html = await readFile(new URL('../public/game/index.html', import.meta.url), 'utf8');
  assert.match(html, /<script src="embedded-game-http\.js"><\/script>[\s\S]*<script src="main\.2a00e\.js"/);
});
