import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const readGameScript = name => readFile(new URL(`../public/game/${name}`, import.meta.url), 'utf8');
const [bootstrap, main, singlePage] = await Promise.all(
  ['single-game-bootstrap.js', 'main.2a00e.js', 'index.html'].map(readGameScript),
);
const embeddedHud = await readGameScript('embedded-hud.js');
const bootSource = main.slice(main.indexOf('window.boot ='));
const origin = 'https://localhost';
const flush = () => new Promise(resolve => setImmediate(resolve));

function runGame({ errorAt, search = '', mobile = false, browserType = 'test-browser', nativeAndroid = false, autoStart = true } = {}) {
  const splash = { style: {} };
  const canvas = { style: { visibility: 'hidden' } };
  const messages = [];
  const executed = [];
  const fullscreen = [];
  const error = new Error('Mock external loading error');
  const document = {
    documentElement: { hasAttribute: () => false },
    getElementById(id) { return { splash, GameCanvas: canvas }[id]; },
  };
  const window = {
    parent: { postMessage: (payload, targetOrigin) => messages.push({ payload, targetOrigin }) },
    location: { origin, search },
    ...(nativeAndroid ? { Capacitor: { getPlatform: () => 'android' } } : {}),
    async ensureBundleVers() {
      executed.push('manifest');
      if (errorAt === 'manifest') throw error;
    },
    installRemoteAssetLoader() {},
    _CCSettings: { launchScene: 'mock-scene', jsList: [], bundleVers: {} },
  };
  const cc = {
    AssetManager: { BuiltinBundleName: { RESOURCES: 'resources', INTERNAL: 'internal', MAIN: 'main' } },
    assetManager: {
      downloader: {},
      bundles: errorAt === 'missing-scene' ? [] : [{
        getSceneInfo: () => true,
        loadScene(_name, _options, _progress, callback) {
          executed.push('scene');
          queueMicrotask(() => callback(errorAt === 'scene' ? error : null, {}));
        },
      }],
      init() {},
      loadScript(_scripts, callback) { queueMicrotask(() => callback(errorAt === 'scripts' ? error : null)); },
      loadBundle(name, callback) {
        executed.push(name);
        queueMicrotask(() => callback(errorAt === name ? error : null, { name }));
      },
    },
    view: { enableRetina() {}, resizeWithBrowserSize() {}, enableAutoFullScreen: value => fullscreen.push(value) },
    sys: { isBrowser: true, isMobile: mobile, os: 'test-platform', OS_ANDROID: 'android', browserType, BROWSER_TYPE_WECHAT: 'wechat' },
    debug: { DebugMode: { INFO: 1, ERROR: 2 } },
    game: { run(_options, callback) { callback(); } },
    director: { runSceneImmediate() {
      if (errorAt === 'activation') throw error;
      executed.push('scene-ready');
    } },
  };
  const sandbox = vm.createContext({ window, document, cc, URLSearchParams, console: { error() {}, log() {} } });
  vm.runInContext(bootSource, sandbox);
  if (autoStart) vm.runInContext(bootstrap, sandbox);
  return { canvas, executed, messages, splash, window, fullscreen };
}

test('the Android legacy game disables Cocos auto fullscreen while mobile web keeps it', async () => {
  const app = runGame({ search: '?bin_id=fixture&android_no_scripts=1', mobile: true });
  const androidShell = runGame({ mobile: true, nativeAndroid: true });
  const browser = runGame({ search: '?bin_id=fixture', mobile: true });
  const wechat = runGame({ mobile: true, browserType: 'wechat' });
  await flush();
  assert.deepEqual(app.fullscreen, [false]);
  assert.deepEqual(androidShell.fullscreen, [false]);
  assert.deepEqual(browser.fullscreen, [true]);
  assert.deepEqual(wechat.fullscreen, [false]);
});

test('the legacy single-game document installs the shared startup after the runtime and engine', () => {
  const scripts = [...singlePage.matchAll(/<script\s+src="([^"]+)"/g)].map(([, name]) => name);
  assert(scripts.indexOf('embedded-game-http.js') < scripts.indexOf('main.2a00e.js'));
  assert(scripts.indexOf('cocos2d-js-min.a5841.js') >= 0);
  assert.match(scripts.at(-1), /^single-game-bootstrap\.js\?v=/);
  assert.doesNotMatch(singlePage, /window\.boot\s*\(/);
});

test('the Pages runtime marker enables scripts in a directly opened game', () => {
  const fixtures = [
    [true, '?bin_id=fixture', true],
    [true, '?bin_id=fixture&android_no_scripts=1', false],
    [false, '?bin_id=fixture', false],
    [false, '?bin_id=fixture&showScriptTools=1', true],
  ];
  for (const [runtimeEnabled, search, expected] of fixtures) {
    const attributes = new Set(['data-single-game']);
    if (runtimeEnabled) attributes.add('data-ls-relay');
    const window = { location: { origin, search } };
    window.parent = window;
    const document = {
      readyState: 'loading',
      addEventListener() {},
      documentElement: {
        hasAttribute: name => attributes.has(name),
        setAttribute: name => attributes.add(name),
      },
    };
    vm.runInNewContext(embeddedHud, { window, document, URLSearchParams });
    assert.equal(attributes.has('data-pc-script-tools'), expected, search);
  }
});

test('shared boot runs the native login hook before the scene and resolves after scene activation', async () => {
  const { executed, window } = runGame({ autoStart: false });
  const boot = window.boot({
    onGameBundleLoaded: () => executed.push('login-hook'),
    onReady: () => executed.push('ready'),
  });
  assert.deepEqual(executed, ['manifest']);
  await boot;
  assert.deepEqual(executed, ['manifest', 'internal', 'main', 'login-hook', 'scene', 'scene-ready', 'ready']);
});

test('single game reports ready after the engine actually runs its launch scene', async () => {
  const { canvas, executed, messages, splash, window } = runGame();
  assert.equal(window.HtmlIsLoaded, true);
  assert.equal(splash.style.display, undefined);
  assert.deepEqual(messages, []);
  await flush();
  assert.deepEqual(executed, ['manifest', 'internal', 'main', 'scene', 'scene-ready']);
  assert.equal(canvas.style.visibility, '');
  assert.equal(splash.style.display, 'none');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].payload.type, 'ready');
  assert.equal(messages[0].targetOrigin, origin);
});

for (const errorAt of ['manifest', 'scripts', 'internal', 'main', 'missing-scene', 'scene', 'activation']) {
  test(`single game reveals a ${errorAt} failure before sending a safe frame event`, async () => {
    const { executed, messages, splash } = runGame({ errorAt });
    await flush();
    assert.ok(!executed.includes('scene-ready'));
    assert.match(splash.textContent, /游戏资源加载失败/);
    assert.equal(messages.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(messages[0])), {
      payload: { channel: 'single-game', version: 1, type: 'failed', code: 'resource-load-failed' },
      targetOrigin: origin,
    });
  });
}
