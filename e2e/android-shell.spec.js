import { Buffer } from 'node:buffer';
import { expect, test } from '@playwright/test';

test.use({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36' });

const tabLabels = ['首页', '功能', '账号', '定时', '批量'];

const fullscreenProbe = `
  <button id="game-tap" style="position:fixed;top:50%;left:50%;transform:translate(-50%,-50%)">Tap game</button>
  <output id="fullscreen-result"></output>
  <script>
    document.getElementById('game-tap').addEventListener('click', async event => {
      const result = document.getElementById('fullscreen-result');
      if (!event.isTrusted) { result.value = 'synthetic'; return; }
      try {
        await document.documentElement.requestFullscreen();
        result.value = 'entered';
      } catch {
        result.value = 'blocked';
      }
    });
  </script>`;

async function mockAndroidApp(page, accountCount = 0, { isolatedGame = false, switchingAccounts = false, ios = false } = {}) {
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) return route.abort();
    if (url.pathname === '/game/index.html') return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><title>Mock game</title>${fullscreenProbe}<script>parent.postMessage({channel:"single-game",version:1,type:"ready"},location.origin)</script>`,
    });
    return route.continue();
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.addInitScript(({ count, isolated, switching, ios }) => {
    if (window !== window.top) return;
    const accounts = Array.from({ length: count }, (_, index) => ({
      id: `apk-account-${index}`,
      name: switching ? '同名角色' : `模拟账号 ${index + 1} · 用于验证 APK 移动端长名称显示`,
      importMethod: 'bin',
      token: '',
      server: `${5500 + index}服`,
      ...(switching ? { serverId: 5527 + index, roleId: 701001 + index } : {}),
      createdAt: new Date().toISOString(),
    }));
    localStorage.setItem('gameTokens', JSON.stringify(accounts));
    if (switching) {
      localStorage.setItem('tokenGroups', JSON.stringify([{ id: 'switch-fixture-group', name: '测试分组', tokenIds: [accounts[1].id] }]));
    }
    localStorage.setItem('selectedTokenId', accounts[0]?.id || '');
    localStorage.removeItem('auth_token');
    localStorage.removeItem('auth_user');

    const methodNames = {
      App: ['minimizeApp', 'getInfo'],
      SystemBars: ['setStyle', 'show', 'hide'],
      AndroidUi: ['setWindowSurface'],
      StatusBar: ['setStyle', 'setBackgroundColor', 'setOverlaysWebView'],
      Keyboard: ['hide', 'setResizeMode', 'setResizeModeForFullscreen', 'getResizeMode'],
      Network: ['getStatus'],
      CapacitorUpdater: ['download', 'set', 'notifyAppReady'],
      SplashScreen: ['hide'],
      Clipboard: ['write'],
      ...(isolated ? { GameAssets: ['status', 'request'] } : {}),
      ...(ios ? {
        IOSGame: ['status', 'open', 'present', 'close'],
        BinFilePicker: ['pick'],
        ScriptFilePicker: ['pick', 'readChunk', 'finish'],
        Filesystem: ['writeFile'],
        Share: ['share'],
      } : {}),
    };
    const events = new Map();
    const calls = [];
    if (ios) window.webkit = { messageHandlers: { bridge: { postMessage() {} } } };
    else window.androidBridge = { postMessage() {} };
    window.apkFixture = {
      calls,
      emit(plugin, eventName, payload) {
        for (const listener of events.values()) {
          if (listener.plugin === plugin && listener.eventName === eventName) listener.callback(payload);
        }
      },
      hasListener(plugin, eventName) {
        return [...events.values()].some(listener => listener.plugin === plugin && listener.eventName === eventName);
      },
    };
    let nextEventId = 0;
    window.Capacitor = {
      PluginHeaders: Object.entries(methodNames).map(([name, methods]) => ({
        name,
        methods: [
          { name: 'addListener', rtype: 'callback' },
          { name: 'removeListener', rtype: 'promise' },
          ...methods.map(method => ({ name: method, rtype: 'promise' })),
        ],
      })),
      async nativePromise(plugin, method, options) {
        calls.push({ plugin, method, options });
        if (method === 'removeListener') events.delete(options.callbackId);
        if (plugin === 'Network' && method === 'getStatus') return { connected: true, connectionType: 'wifi' };
        if (ios && plugin === 'IOSGame' && method === 'status') return { available: true };
        if (ios && plugin === 'ScriptFilePicker' && method === 'pick') return { files: [{ id: 'ios-file', name: 'iPhone 模拟脚本.js' }] };
        if (ios && plugin === 'ScriptFilePicker' && method === 'readChunk') return { data: 'dm9pZCAwOw==', done: true };
        if (ios && plugin === 'BinFilePicker' && method === 'pick') return { files: [] };
        if (ios && plugin === 'Filesystem' && method === 'writeFile') return { uri: 'file:///fixture/xyzw_full_backup.json' };
        if (plugin === 'GameAssets' && method === 'status') {
          await window.apkFixture.gameAssetsGate;
          return { available: true, origin: 'https://appassets.androidplatform.net' };
        }
        return undefined;
      },
      async nativeCallback(plugin, method, options, callback) {
        if (method !== 'addListener') return undefined;
        const id = String(++nextEventId);
        events.set(id, { plugin, eventName: options.eventName, callback });
        return id;
      },
    };
  }, { count: accountCount, isolated: isolatedGame, switching: switchingAccounts, ios });
}

function primaryNavigation(page) {
  return page.locator('.mobile-bottom-nav');
}

function navigateInApp(page, path) {
  return page.evaluate(nextPath => document.querySelector('#app').__vue_app__.config.globalProperties.$router.push(nextPath), path);
}

async function waitForNativeEvent(page, plugin, eventName) {
  await expect.poll(() => page.evaluate(event => window.apkFixture.hasListener(event.plugin, event.eventName), { plugin, eventName })).toBe(true);
}

function nativeEvent(page, plugin, eventName, payload = {}) {
  return page.evaluate(event => window.apkFixture.emit(event.plugin, event.eventName, event.payload), { plugin, eventName, payload });
}

function nativeCalls(page, plugin, method) {
  return page.evaluate(call => window.apkFixture.calls.filter(entry => entry.plugin === call.plugin && entry.method === call.method), { plugin, method });
}

async function storeFixtureBin(page, accountId = 'apk-account-0', data = [1, 2, 3, 4]) {
  await page.evaluate(({ id, bytes }) => new Promise((resolve, reject) => {
    const request = indexedDB.open('xyzw', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction('tokens', 'readwrite');
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = () => { db.close(); reject(transaction.error); };
      transaction.objectStore('tokens').put({
        id, data: Uint8Array.from(bytes).buffer, createdAt: new Date(), updatedAt: new Date(),
      });
    };
  }), { id: accountId, bytes: data });
}

async function expectAppNavigationSurvivesGameTap(page) {
  const game = page.frameLocator('iframe[title="游戏窗口"]');
  const tap = game.getByRole('button', { name: 'Tap game' });
  await tap.click();
  await expect(game.locator('#fullscreen-result')).toHaveText('blocked');
  expect(await tap.evaluate(element => ({
    enabled: Boolean(element.ownerDocument.fullscreenEnabled || element.ownerDocument.webkitFullscreenEnabled),
    active: Boolean(element.ownerDocument.fullscreenElement || element.ownerDocument.webkitFullscreenElement),
  }))).toEqual({ enabled: false, active: false });
  await expect(gameGear(page)).toBeInViewport();
}

function gameGear(page) {
  return page.getByRole('button', { name: '游戏操作', exact: true });
}

function gameMenu(page) {
  return page.getByRole('dialog', { name: '游戏操作', exact: true });
}

async function chooseGameAction(page, name) {
  await gameGear(page).click();
  await gameMenu(page).getByRole('button', { name, exact: true }).click();
  await expect(gameMenu(page)).toBeHidden();
}

async function startGameSwitchFixture(page) {
  await mockAndroidApp(page, 2, { isolatedGame: true, switchingAccounts: true });
  await page.setViewportSize({ width: 320, height: 740 });
  const gameOrigin = 'https://appassets.androidplatform.net';
  const launches = [];
  await page.route(`${gameOrigin}/xyzw-game/android-single.html?**`, route => {
    launches.push(route.request().url());
    const appOrigin = JSON.stringify(new URL(page.url()).origin);
    return route.fulfill({
      contentType: 'text/html',
        body: `<!doctype html><meta charset="utf-8"><button style="position:fixed;top:8px;right:8px" onclick="this.textContent='脚本已触发'">脚本模拟按钮</button><p id="fixture-game">等待初始化</p><script>
        const base = { channel: 'xyzw-android-game', version: 1, session: new URLSearchParams(location.search).get('session') };
        const appOrigin = ${appOrigin};
        const report = (type, details) => parent.postMessage({ ...base, type, ...details }, appOrigin);
        window.reportFixtureGame = (type, details) => report(type, { code: 'resource-load-failed', ...details });
        window.fixtureCopyReplies = [];
        window.addEventListener('message', ({ data, origin, source }) => {
          if (source !== parent || origin !== appOrigin || data.session !== base.session) return;
          if (data.type === 'initialize') document.getElementById('fixture-game').textContent = [data.binId, data.binHex, ...data.scripts.map(script => script.name)].join(' ');
          if (data.type === 'team-copy-response') window.fixtureCopyReplies.push([data.requestId, data.ok]);
        });
        report('hello');
      </script>`,
    });
  });

  await page.goto('/mobile/tokens');
  await expect(primaryNavigation(page)).toBeVisible();
  await storeFixtureBin(page);
  await navigateInApp(page, '/game?bin_id=apk-account-0');
  const frame = page.getByTitle('游戏窗口');
  const game = page.frameLocator('iframe[title="游戏窗口"]').locator('#fixture-game');
  const report = (type, details) => game.evaluate((element, event) => {
    element.ownerDocument.defaultView.reportFixtureGame(event.type, event.details);
  }, { type, details });
  const gear = gameGear(page);
  const openSwitch = () => chooseGameAction(page, '换号');
  const drawer = page.getByRole('dialog', { name: '切换游戏账号' });
  const search = drawer.getByRole('searchbox', { name: '搜索名称、区服或角色 ID' });
  await expect(game).toHaveText('apk-account-0 01020304');
  await report('ready');
  await expect(gear).toBeEnabled();
  return { frame, game, report, gear, openSwitch, drawer, search, launches };
}

function targetSwitchButton(drawer, roleId = '701002') {
  return drawer.getByRole('button', { name: new RegExp(`^更换.*${roleId}`) });
}

function expectSelectedAccount(page, accountId) {
  return expect.poll(() => page.evaluate(() => localStorage.getItem('selectedTokenId'))).toBe(accountId);
}

test('Android copies a numeric room ID through the active isolated frame only', async ({ page }) => {
  const { report, game } = await startGameSwitchFixture(page);
  const replies = () => game.evaluate(element => element.ownerDocument.defaultView.fixtureCopyReplies);
  await report('team-copy-request', { requestId: '1', roomId: '00123456' });
  await expect.poll(replies).toEqual([['1', true]]);
  expect((await nativeCalls(page, 'Clipboard', 'write')).map(entry => entry.options)).toEqual([{ string: '00123456' }]);
  await report('team-copy-request', { requestId: '2', roomId: 'abc123' });
  await expect.poll(replies).toEqual([['1', true], ['2', false]]);
  await gameGear(page).click();
  await expect(gameMenu(page)).toBeVisible();
  await report('team-copy-request', { requestId: '3', roomId: '12345678' });
  await expect.poll(replies).toEqual([['1', true], ['2', false], ['3', false]]);
  expect(await nativeCalls(page, 'Clipboard', 'write')).toHaveLength(1);
});

test('Android single game fills the portrait safe area and keeps landscape portrait fit', async ({ page }) => {
  const { frame } = await startGameSwitchFixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--mobile-safe-top', '26px');
    document.documentElement.style.setProperty('--mobile-safe-bottom', '18px');
  });
  await expect.poll(async () => {
    const { x, y, width, height } = await frame.boundingBox();
    return [x, y, width, height];
  }).toEqual([0, 26, 390, 800]);
  const scriptButton = page.frameLocator('iframe[title="游戏窗口"]').getByRole('button', { name: /脚本模拟按钮|脚本已触发/ });
  await scriptButton.click();
  await expect(scriptButton).toHaveText('脚本已触发');
  await page.setViewportSize({ width: 844, height: 390 });
  await expect.poll(async () => {
    const { width, height } = await frame.boundingBox();
    return [Math.round(width), Math.round(height)];
  }).toEqual([219, 390]);
});

test('iOS game actions import a local script and apply it on the next native launch', async ({ page }) => {
  await mockAndroidApp(page, 1, { ios: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/mobile/tokens');
  await expect(primaryNavigation(page)).toBeVisible();
  await storeFixtureBin(page);
  await navigateInApp(page, '/game?bin_id=apk-account-0');

  const opens = () => nativeCalls(page, 'IOSGame', 'open');
  await expect.poll(async () => (await opens()).length).toBe(1);
  const [first] = await opens();
  expect(first.options.scripts).toEqual([]);
  await expect(page.getByTitle('游戏窗口')).toHaveCount(0);
  await nativeEvent(page, 'IOSGame', 'gameEvent', { session: first.options.session, type: 'ready' });
  await expect(gameGear(page)).toBeVisible();

  await chooseGameAction(page, '本地脚本');
  const library = page.locator('.n-drawer').filter({ hasText: '本地脚本总开关' });
  await library.getByRole('button', { name: '导入脚本', exact: true }).click();
  await library.getByRole('switch', { name: '启用 iPhone 模拟脚本' }).click();
  await page.getByRole('button', { name: '启用', exact: true }).click();
  await expect(library.getByRole('switch', { name: '启用 iPhone 模拟脚本' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(library).toBeHidden();
  expect(await opens()).toHaveLength(1);

  await chooseGameAction(page, '重载并应用脚本');
  await page.getByRole('dialog').getByRole('button', { name: '重新加载', exact: true }).click();
  await expect.poll(async () => (await opens()).length).toBe(2);
  const [, reloaded] = await opens();
  expect(reloaded.options.session).not.toBe(first.options.session);
  expect(reloaded.options.binId).toBe(first.options.binId);
  expect(reloaded.options.scripts.map(script => script.name)).toEqual(['iPhone 模拟脚本']);
});

test('iOS app uses the retained native session, installs scripts and switches roles without an Android frame', async ({ page }) => {
  await mockAndroidApp(page, 2, { ios: true, switchingAccounts: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-platform', 'ios');
  await expect(page).toHaveURL(/\/mobile\/dashboard$/);
  await storeFixtureBin(page);
  await storeFixtureBin(page, 'apk-account-1', [5, 6, 7, 8]);
  await navigateInApp(page, '/mobile/backup');
  await page.getByRole('button', { name: '备份', exact: true }).click();
  await expect.poll(async () => (await nativeCalls(page, 'Share', 'share')).at(-1)?.options.files).toEqual(['file:///fixture/xyzw_full_backup.json']);
  const opens = () => nativeCalls(page, 'IOSGame', 'open');
  const report = (session, type, fields = {}) => nativeEvent(page, 'IOSGame', 'gameEvent', { session, type, ...fields });
  await navigateInApp(page, '/game?bin_id=apk-account-0');
  await expect.poll(async () => (await opens()).length).toBe(1);
  const [original] = await opens();
  await expect(page.getByTitle('游戏窗口')).toHaveCount(0);
  await report('stale-session', 'ready');
  await expect(gameGear(page)).toHaveCount(0);
  await report(original.options.session, 'ready');
  await expect(gameGear(page)).toBeVisible();
  await expect.poll(async () => (await nativeCalls(page, 'IOSGame', 'present')).at(-1).options.region?.width).toBe(48);

  await chooseGameAction(page, '本地脚本');
  await page.getByRole('button', { name: '导入脚本', exact: true }).click();
  await expect(page.getByText('iPhone 模拟脚本', { exact: true })).toBeVisible();
  await page.getByRole('switch', { name: /启用 iPhone 模拟脚本/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '启用', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('switch', { name: '本地脚本总开关' })).toBeHidden();

  await chooseGameAction(page, '返回账号列表');
  await expect(primaryNavigation(page)).toBeVisible();
  await page.getByRole('button', { name: '继续游戏', exact: true }).click();
  await expect(gameGear(page)).toBeVisible();
  expect(await opens()).toHaveLength(1);
  await chooseGameAction(page, '换号');
  await targetSwitchButton(page.getByRole('dialog', { name: '切换游戏账号' })).click();
  await expect.poll(async () => (await opens()).length).toBe(2);
  const target = (await opens())[1].options;
  expect(target.binId).toBe('apk-account-1');
  expect(target.binHex).toBe('05060708');
  expect(target.scripts.map(script => script.name)).toContain('iPhone 模拟脚本');
  await report(original.options.session, 'failed');
  await report(target.session, 'ready');
  await expectSelectedAccount(page, 'apk-account-1');
  await expect(gameGear(page)).toBeVisible();
  await report(target.session, 'failed', { code: 'game-window-reclaimed' });
  await expect(page.getByRole('alert')).toContainText('iOS 已回收游戏窗口');
  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await expect.poll(async () => (await opens()).length).toBe(3);
  const resumed = (await opens())[2].options.session;
  await report(resumed, 'ready');
  await chooseGameAction(page, '换号');
  await targetSwitchButton(page.getByRole('dialog', { name: '切换游戏账号' }), '701001').click();
  await expect.poll(async () => (await opens()).length).toBe(4);
  await report((await opens())[3].options.session, 'ready');
  await expectSelectedAccount(page, 'apk-account-0');
});

test('iOS game distinguishes login, role-server connection and startup errors', async ({ page }) => {
  await mockAndroidApp(page, 1, { ios: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page).toHaveURL(/\/mobile\/dashboard$/);
  await storeFixtureBin(page);
  await navigateInApp(page, '/game?bin_id=apk-account-0');
  const opens = () => nativeCalls(page, 'IOSGame', 'open');
  await expect.poll(async () => (await opens()).length).toBe(1);
  const session = (await opens())[0].options.session;
  const report = (type, fields) => nativeEvent(page, 'IOSGame', 'gameEvent', { session, type, ...fields });
  const startup = page.locator('.game-startup');
  await report('progress', { phase: 'login', durationMs: 0 });
  await expect(startup.getByRole('status')).toHaveText('登录角色…');
  await report('progress', { phase: 'auth-response', durationMs: 42 });
  await expect(startup.getByRole('status')).toHaveText('等待游戏发起角色连接…');
  await report('progress', { phase: 'game-socket', durationMs: 0 });
  await expect(startup.getByRole('status')).toHaveText('连接角色服务器…');
  await report('progress', { phase: 'launcher', durationMs: 80 });
  await expect(page.locator('html')).toHaveAttribute('data-ios-game-surface', '');
  await expect(startup).toBeHidden();
  await expect(page.locator('.game-preview-status')).toBeVisible();
  await expect.poll(async () => (await nativeCalls(page, 'IOSGame', 'present')).at(-1)?.options.visible).toBe(true);
  await report('failed', { code: 'game-socket-failed', status: 1006 });
  await expect(page.locator('html')).not.toHaveAttribute('data-ios-game-surface', '');
  await expect(startup.getByRole('alert')).toHaveText(/角色服务器连接未能建立.*WebSocket 1006/);
  await expect(startup.getByRole('button', { name: '无脚本重试' })).toBeVisible();
});

test('Android cold start with no local accounts opens the account shell and keeps cloud scheduling reachable', async ({ page }) => {
  await mockAndroidApp(page);
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-platform', 'android');
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
  await expect(primaryNavigation(page).getByRole('link')).toHaveText(tabLabels);
  await page.goto('/admin/cloud-tasks?source=fixture#plans');
  await expect(page).toHaveURL(/\/mobile\/task-scheduler\?source=fixture&tab=cloud#plans$/);
  await expect(page.locator('.cloud-tasks')).toBeVisible();
  await expect(primaryNavigation(page).locator('.nav-item.active')).toHaveText('定时');
});

test('Android account import links preserve query, hash and forwarded form properties', async ({ page }) => {
  await mockAndroidApp(page);
  const fields = { name: '导入链接模拟账号', server: '5599服', wsUrl: 'wss://fixture.invalid/socket', auto: 'true' };
  await page.goto(`/tokens?${new URLSearchParams(fields)}#import`);
  await expect(page).toHaveURL(/\/mobile\/tokens\?.+#import$/);
  const expected = { ...fields, auto: true };
  const importPage = page.locator('.token-import-page');
  await expect(importPage).toBeAttached();
  const props = await importPage.evaluate(element => {
    const { name, server, wsUrl, auto } = element.__vueParentComponent.props;
    return { name, server, wsUrl, auto };
  });
  expect(props).toEqual(expected);
});

test('Android with local accounts keeps five tabs and groups legacy team and backup links beneath them', async ({ page }) => {
  await mockAndroidApp(page, 20);
  await page.setViewportSize({ width: 900, height: 430 });
  await page.goto('/');
  await expect(page).toHaveURL(/\/mobile\/dashboard$/);
  await expect(primaryNavigation(page).getByRole('link')).toHaveText(tabLabels);

  await navigateInApp(page, '/admin/nightmare-team?source=fixture#team');
  await expect(page).toHaveURL(/\/mobile\/nightmare-team\?source=fixture#team$/);
  await expect(primaryNavigation(page).locator('.nav-item.active')).toHaveText('功能');
  await navigateInApp(page, '/admin/backup?source=fixture#backup');
  await expect(page).toHaveURL(/\/mobile\/backup\?source=fixture#backup$/);
  await expect(primaryNavigation(page).locator('.nav-item.active')).toHaveText('账号');
  await page.goBack();
  await expect(page).toHaveURL(/\/mobile\/nightmare-team\?source=fixture#team$/);
});

test('Android game taps preserve app navigation and returning restores the application shell', async ({ page }) => {
  await mockAndroidApp(page, 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/mobile/tokens');
  await expect(primaryNavigation(page)).toBeVisible();
  await storeFixtureBin(page);
  await page.getByRole('button', { name: /^进入游戏：模拟账号 1 / }).click();
  const gameFrame = page.getByTitle('游戏窗口');
  await expect(gameFrame).toBeVisible();
  await expect(gameFrame).toHaveAttribute('src', /\/game\/index\.html\?bin_id=apk-account-0&android_no_scripts=1$/);
  await expect(page.getByText('正在加载游戏…')).toHaveCount(0);
  const viewport = await gameFrame.boundingBox();
  expect(viewport.width).toBeCloseTo(390, 0);
  expect(viewport.height).toBeCloseTo(390 * 16 / 9, 0);
  await gameFrame.evaluate((iframe) => { window.singleGameFrameForTest = iframe.contentWindow; });
  await expect(primaryNavigation(page)).toHaveCount(0);
  await expectAppNavigationSurvivesGameTap(page);
  await chooseGameAction(page, '返回账号列表');
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
  await expect(primaryNavigation(page)).toBeVisible();
  await expect(gameFrame).toBeHidden();
  await expect(gameFrame).toHaveCount(1);
  await page.getByRole('button', { name: '继续游戏', exact: true }).click();
  await expect(gameFrame).toBeVisible();
  expect(await gameFrame.evaluate((iframe) => iframe.contentWindow === window.singleGameFrameForTest)).toBe(true);
  await waitForNativeEvent(page, 'App', 'backButton');
  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
  await expect(primaryNavigation(page)).toBeVisible();
  await expect(gameFrame).toHaveCount(1);
  await expect(gameFrame).toBeHidden();
  await page.getByRole('button', { name: '关闭游戏', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '关闭游戏', exact: true }).click();
  await expect(gameFrame).toHaveCount(0);

  await navigateInApp(page, '/multi-game');
  await expect(page.locator('.multi-game-page')).toBeVisible();
  await expect(primaryNavigation(page)).toHaveCount(0);
  await page.getByRole('button', { name: '返回账号', exact: true }).click();
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
  await expect(primaryNavigation(page)).toBeVisible();
});

for (const ios of [false, true]) {
  test(`${ios ? 'iOS' : 'Android'} native batch game keeps return tappable and retains its windows`, async ({ page }) => {
    await mockAndroidApp(page, 2, { ios });
    let loads = 0;
    await page.route('**/game/multi-game.html?**', route => {
      loads++;
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html>${fullscreenProbe}<script>
        const scope = new URLSearchParams(location.search).get('scope');
        parent.postMessage({channel:'multi-game',version:1,type:'ready',scope},location.origin);
      </script>` });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/mobile/tokens');
    await expect(primaryNavigation(page)).toBeVisible();
    await storeFixtureBin(page);
    await storeFixtureBin(page, 'apk-account-1');
    await page.getByRole('checkbox', { name: /选择 模拟账号 \d.*批量进入游戏/ }).first().click();
    await page.getByRole('checkbox', { name: /选择 模拟账号 \d.*批量进入游戏/ }).last().click();
    await page.getByRole('button', { name: '批量进入游戏', exact: true }).click();
    const windows = page.locator('.game-frame');
    const back = page.getByRole('button', { name: '返回账号', exact: true });
    const game = page.locator('iframe.game-frame').first().contentFrame();
    await expect(windows).toHaveCount(2);
    await expect(windows.first()).toHaveAttribute('src', /[?&]auto_fullscreen=0$/);
    await expect(windows.first()).toHaveAttribute('allow', "autoplay; fullscreen 'none'");
    await game.getByRole('button', { name: 'Tap game' }).click();
    await expect(game.locator('#fullscreen-result')).toHaveText('blocked');
    expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();

    await page.setViewportSize({ width: 844, height: 390 });
    await page.locator('.multi-game-toolbar').evaluate(element => { element.scrollLeft = element.scrollWidth; });
    await expect(back).toBeInViewport();
    if (!ios) {
      await page.getByRole('button', { name: '重新加载', exact: true }).first().click();
      await expect(page.getByRole('button', { name: '确认重新加载' })).toBeVisible();
      await nativeEvent(page, 'App', 'backButton', { canGoBack: false });
      await expect(page.getByRole('button', { name: '确认重新加载' })).toBeHidden();
      await expect(page).toHaveURL(/\/multi-game$/);
    }
    await back.click();
    await expect(page).toHaveURL(/\/mobile\/tokens$/);
    await expect(windows.first()).toBeHidden();
    await expect(windows).toHaveCount(2);
    await page.getByRole('button', { name: '继续批量游戏' }).click();
    await expect(windows.first()).toBeVisible();
    expect(loads).toBe(2);
    await expect(game.locator('#fullscreen-result')).toHaveText('blocked');
    if (!ios) {
      await nativeEvent(page, 'App', 'backButton', { canGoBack: false });
      await expect(page).toHaveURL(/\/mobile\/tokens$/);
    }
  });
}

test('native batch game still offers return while its only game is loading or has failed', async ({ page }) => {
  await mockAndroidApp(page, 1);
  await page.route('**/game/multi-game.html?**', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Waiting fixture</title>',
  }));
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/mobile/tokens');
  await expect(primaryNavigation(page)).toBeVisible();
  await storeFixtureBin(page);
  await page.getByRole('checkbox', { name: /批量进入游戏/ }).click();
  await page.getByRole('button', { name: '批量进入游戏', exact: true }).click();
  const frame = page.locator('iframe.game-frame');
  const back = page.getByRole('button', { name: '返回账号', exact: true });
  await expect(frame).toBeVisible();
  await expect(back).toBeInViewport();
  await expect(page.locator('.frame-status')).toHaveClass(/is-loading/);
  await frame.contentFrame().locator('body').evaluate(() => {
    const scope = new URLSearchParams(location.search).get('scope');
    parent.postMessage({ channel: 'multi-game', version: 1, type: 'fatal', scope }, location.origin);
  });
  await expect(page.getByText('该账号加载失败')).toBeVisible();
  await back.click();
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
  await expect(primaryNavigation(page)).toBeVisible();
});

test('Android game actions import a local script and apply it on the next isolated launch', async ({ page }) => {
  await mockAndroidApp(page, 1, { isolatedGame: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const gameOrigin = 'https://appassets.androidplatform.net';
  const sessionUrls = [];
  await page.route(`${gameOrigin}/xyzw-game/android-single.html?**`, route => {
    sessionUrls.push(route.request().url());
    const appOrigin = JSON.stringify(new URL(page.url()).origin);
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><output id="script-snapshot"></output><script>
      const envelope = { channel: 'xyzw-android-game', version: 1, session: new URLSearchParams(location.search).get('session') };
      window.addEventListener('message', ({ data, origin, source }) => {
        if (source !== parent || origin !== ${appOrigin} || data.type !== 'initialize' || data.session !== envelope.session) return;
        document.querySelector('#script-snapshot').textContent = JSON.stringify(data.scripts.map(script => script.name));
        parent.postMessage({ ...envelope, type: 'ready' }, origin);
      });
      parent.postMessage({ ...envelope, type: 'hello' }, ${appOrigin});
    </script>` });
  });
  await page.goto('/mobile/tokens');
  await expect(primaryNavigation(page)).toBeVisible();
  await storeFixtureBin(page);
  await navigateInApp(page, '/game?bin_id=apk-account-0');
  const snapshot = page.frameLocator('iframe[title="游戏窗口"]').locator('#script-snapshot');
  await expect(snapshot).toHaveText('[]');
  await chooseGameAction(page, '本地脚本');

  const library = page.locator('.n-drawer').filter({ hasText: '本地脚本总开关' });
  await expect(library.getByRole('button', { name: '导入脚本' })).toBeEnabled();
  await library.locator('input[type=file]').setInputFiles({
    name: 'fixture.user.js', mimeType: 'text/javascript',
    buffer: Buffer.from('// ==UserScript==\n// @name 会话验证脚本\n// ==/UserScript==\nvoid 0;'),
  });
  const toggle = library.getByRole('switch', { name: '启用 会话验证脚本' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await page.getByRole('button', { name: '启用', exact: true }).click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(library).toBeHidden();
  await expect(snapshot).toHaveText('[]');

  await chooseGameAction(page, '重载并应用脚本');
  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await expect(snapshot).toHaveText('["会话验证脚本"]');
  expect(new Set(sessionUrls).size).toBe(2);
});

test('Android isolated game receives only its own BIN and continues without another initialization', async ({ page }) => {
  await mockAndroidApp(page, 2, { isolatedGame: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const gameOrigin = 'https://appassets.androidplatform.net';
  let frameLoads = 0;
  let connections = 0;
  let closed = 0;
  await page.routeWebSocket('wss://game-fixture.invalid/session', socket => {
    connections++;
    socket.onClose(() => { closed++; });
  });
  await page.route(`${gameOrigin}/xyzw-game/android-single.html?**`, route => {
    frameLoads++;
    const appOrigin = new URL(page.url()).origin;
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><p id="result">等待初始化</p>${fullscreenProbe}<script>
        const event = { channel: 'xyzw-android-game', version: 1, session: new URLSearchParams(location.search).get('session') };
        let count = 0;
        window.addEventListener('message', ({ data, origin, source }) => {
          if (source !== parent || origin !== ${JSON.stringify(appOrigin)} || data.type !== 'initialize' || data.session !== event.session) return;
          let isolated;
          try { void parent.localStorage; isolated = false; } catch { isolated = true; }
          window.fixtureSocket = new WebSocket('wss://game-fixture.invalid/session');
          fixtureSocket.addEventListener('open', () => {
            document.getElementById('result').textContent = [++count, data.binId, data.binHex, data.scripts.length, isolated].join(' ');
            parent.postMessage({ ...event, type: 'ready' }, origin);
          });
        });
        parent.postMessage({ ...event, type: 'hello' }, ${JSON.stringify(appOrigin)});
      </script>`,
    });
  });

  await page.goto('/mobile/tokens');
  await expect(primaryNavigation(page)).toBeVisible();
  await storeFixtureBin(page);
  await page.getByRole('button', { name: /^进入游戏：模拟账号 1 / }).click();
  const gameFrame = page.getByTitle('游戏窗口');
  await expect(gameFrame).toHaveAttribute('src', /^https:\/\/appassets\.androidplatform\.net\/xyzw-game\/android-single\.html\?session=[a-f0-9]{32}$/);
  const gameState = page.frameLocator('iframe[title="游戏窗口"]').locator('#result');
  await expect(gameState).toHaveText('1 apk-account-0 01020304 0 true');
  await expectAppNavigationSurvivesGameTap(page);
  await gameState.evaluate(element => element.ownerDocument.defaultView.history.pushState(null, '', '#game-view'));
  await waitForNativeEvent(page, 'App', 'backButton');
  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
  await expect(primaryNavigation(page)).toBeVisible();
  await expect(gameFrame).toBeAttached();
  await expect(gameFrame).toBeHidden();
  await page.getByRole('button', { name: '继续游戏', exact: true }).click();
  await expect(gameState).toHaveText('1 apk-account-0 01020304 0 true');
  expect(await gameState.evaluate(element => element.ownerDocument.location.hash)).toBe('#game-view');
  await chooseGameAction(page, '返回账号列表');
  const secondAccount = page.getByRole('button', { name: /^进入游戏：模拟账号 2 / });
  await secondAccount.click();
  await expect(page.getByText('未找到该账号的 BIN 数据，请先导入对应的 BIN 文件')).toBeVisible();
  await expect(gameFrame).toHaveCount(1);
  await storeFixtureBin(page, 'apk-account-1');
  await secondAccount.click();
  const switchDialog = page.getByRole('dialog').filter({ hasText: '切换游戏账号' });
  await expect(switchDialog).toBeVisible();
  await switchDialog.getByRole('button', { name: '取消' }).click();
  await page.getByRole('button', { name: '继续游戏', exact: true }).click();
  await expect(gameState).toHaveText('1 apk-account-0 01020304 0 true');
  expect(frameLoads).toBe(1);
  expect(connections).toBe(1);
  expect(closed).toBe(0);
  await chooseGameAction(page, '返回账号列表');
  await page.getByRole('button', { name: '关闭游戏', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '关闭游戏', exact: true }).click();
  await expect.poll(() => closed).toBe(1);
});

test('Android single game preserves the requested account and can retry a failed child bootstrap', async ({ page }) => {
  await mockAndroidApp(page, 1);
  await page.goto('/mobile/tokens');
  await expect(primaryNavigation(page)).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem('current_bin_id', 'another-account');
    localStorage.setItem('bin_data_another-account', '05060708');
    localStorage.setItem('bin_data_apk-account-0', '01020304');
  });
  let frameLoads = 0;
  await page.route('**/game/index.html?**', route => {
    frameLoads++;
    const type = frameLoads === 1 ? 'failed' : 'ready';
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><script>parent.postMessage({channel:"single-game",version:1,type:"${type}"},location.origin)</script>` });
  });

  await navigateInApp(page, '/game?bin_id=missing');
  const alert = page.locator('.game-startup').getByRole('alert');
  await expect(alert).toContainText('未找到该账号的 BIN 数据');
  await expect(page.getByTitle('游戏窗口')).toHaveCount(0);
  expect(frameLoads).toBe(0);
  await page.getByRole('button', { name: '返回账号列表' }).click();
  await expect(primaryNavigation(page)).toBeVisible();

  await navigateInApp(page, '/game?bin_id=apk-account-0');
  await expect(alert).toContainText('游戏资源加载失败');
  await page.getByRole('button', { name: '重新加载' }).click();
  await expect(page.getByText('正在加载游戏…')).toHaveCount(0);
  await expect(alert).toHaveCount(0);
  await expect(page.getByTitle('游戏窗口')).toHaveAttribute('src', /bin_id=apk-account-0&android_no_scripts=1$/);
  expect(frameLoads).toBe(2);
});

test('Android gear leaves game controls clickable and snaps, persists and opens its actions', async ({ page }) => {
  const { frame, game, gear, report } = await startGameSwitchFixture(page);
  const menu = gameMenu(page);
  const scriptControl = page.frameLocator('iframe[title="游戏窗口"]').getByRole('button', { name: '脚本模拟按钮' });
  await scriptControl.click();
  await expect(page.frameLocator('iframe[title="游戏窗口"]').getByRole('button', { name: '脚本已触发' })).toBeVisible();
  await expect(page.getByRole('button', { name: '← 返回', exact: true })).toHaveCount(0);

  const start = await gear.boundingBox();
  expect(start.width).toBe(48);
  await page.mouse.move(start.x + 24, start.y + 24);
  await page.mouse.down();
  await page.mouse.move(40, 176, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => (await gear.boundingBox()).x).toBeCloseTo(8, 0);
  await expect(menu).toBeHidden();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('android-game-gear-position-v1')));
  expect(saved.side).toBe('left');
  expect(saved.heightRatio).toBeGreaterThan(0);

  const parked = await gear.boundingBox();
  await page.mouse.move(parked.x + 24, parked.y + 24);
  await page.mouse.down();
  await page.mouse.move(270, 360, { steps: 10 });
  await gear.dispatchEvent('pointercancel', { pointerId: 1 });
  await page.mouse.up();
  await expect.poll(async () => (await gear.boundingBox()).x).toBeCloseTo(8, 0);
  await expect(page.locator('.gear-drag-shield')).toHaveCount(0);
  await expect(menu).toBeHidden();

  await page.setViewportSize({ width: 740, height: 320 });
  await expect(gear).toBeInViewport();
  await expect.poll(async () => (await gear.boundingBox()).x).toBeCloseTo(8, 0);
  await gear.focus();
  await gear.press('Enter');
  await expect(menu.getByRole('button', { name: '本地脚本', exact: true })).toBeInViewport();
  expect((await menu.boundingBox()).width).toBeCloseTo(740, 0);
  await waitForNativeEvent(page, 'App', 'backButton');
  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect(menu).toBeHidden();
  await expect(gear).toBeFocused();
  await expect(page).toHaveURL(/\/game\?/);

  await chooseGameAction(page, '本地脚本');
  const scripts = page.getByRole('switch', { name: '本地脚本总开关' });
  await expect(scripts).toBeVisible();
  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect(scripts).toBeHidden();
  await chooseGameAction(page, '重启游戏');
  const restartDialog = page.getByRole('dialog').filter({ hasText: '重载游戏' });
  await restartDialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(restartDialog).toBeHidden();
  await expect(frame).toHaveCount(1);

  await page.reload();
  await expect(game).toHaveText('apk-account-0 01020304');
  await report('ready');
  await expect.poll(async () => (await gear.boundingBox()).x).toBeCloseTo(8, 0);
  const left = await gear.boundingBox();
  await page.mouse.move(left.x + 24, left.y + 24);
  await page.mouse.down();
  await page.mouse.move(690, 249, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => (await gear.boundingBox()).x).toBeCloseTo(684, 0);
  await expect(menu).toBeHidden();
  await chooseGameAction(page, '关闭游戏');
  const closeDialog = page.getByRole('dialog').filter({ hasText: '关闭后将结束当前游戏连接' });
  await closeDialog.getByRole('button', { name: '关闭游戏', exact: true }).click();
  await expect(frame).toHaveCount(0);
  await expect(primaryNavigation(page)).toBeVisible();
});

test('Android game switches same-name accounts in place, ignores the old window, and retains the new game on Back', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  const { drawer, frame, game, gear, launches, openSwitch, report, search } = await startGameSwitchFixture(page);
  await storeFixtureBin(page, 'apk-account-1', [5, 6, 7, 8]);
  await page.evaluate(async () => {
    const { createLocalGameScriptStore } = await import('/src/utils/localGameScriptStore.js');
    const store = createLocalGameScriptStore();
    await store.importFile(new File(['void 0;'], '换号脚本.js'));
    const { scripts } = await store.list();
    await store.updateScript(scripts[0].id, script => ({ ...script, enabled: true }));
  });
  await frame.evaluate(iframe => {
    window.previousSwitchFrame = iframe.contentWindow;
    window.previousSwitchSession = new URL(iframe.src).searchParams.get('session');
  });
  await openSwitch();
  await expect(drawer).toBeVisible();
  expect((await drawer.boundingBox()).width).toBeCloseTo(320, 0);
  await expect(drawer.getByText('已选', { exact: true })).toBeVisible();
  const group = drawer.getByRole('button', { name: /^测试分组/ });
  await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  const switchTarget = targetSwitchButton(drawer);
  await expect(switchTarget).toBeHidden();
  await search.fill('701002');
  await expect(switchTarget).toBeVisible();
  await expect(drawer.getByRole('button', { name: /^更换/ })).toHaveCount(1);
  await page.setViewportSize({ width: 740, height: 320 });
  await expect(search).toBeInViewport();
  await expect(drawer.getByRole('button', { name: '取消', exact: true })).toBeInViewport();
  await page.setViewportSize({ width: 320, height: 740 });
  const readDrawerSurface = () => drawer.evaluate(element => getComputedStyle(element).backgroundColor);
  const lightSurface = await readDrawerSurface();
  await page.evaluate(async () => {
    const { setThemeMode } = await import('/src/composables/useTheme.js');
    setThemeMode('dark');
  });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(readDrawerSurface).not.toBe(lightSurface);
  await waitForNativeEvent(page, 'Keyboard', 'keyboardWillShow');
  await nativeEvent(page, 'Keyboard', 'keyboardWillShow', { keyboardHeight: 280 });
  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect.poll(async () => (await nativeCalls(page, 'Keyboard', 'hide')).length).toBe(1);
  await expect(drawer).toBeVisible();
  await nativeEvent(page, 'Keyboard', 'keyboardDidHide');
  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect(drawer).toBeHidden();
  await expect(gear).toBeFocused();
  await expect(page).toHaveURL(/\/game\?bin_id=apk-account-0$/);

  await openSwitch();
  await search.fill('5501服');
  await expect(switchTarget).toBeVisible();
  await switchTarget.evaluate(button => { button.click(); button.click(); });
  await expect(drawer).toBeHidden();
  await expect(game).toHaveText('apk-account-1 05060708 换号脚本');
  await expect(frame).toHaveCount(1);
  await expect(page).toHaveURL(/\/game\?/);
  expect(launches).toHaveLength(2);
  await expectSelectedAccount(page, 'apk-account-0');
  await frame.evaluate(iframe => {
    const base = { channel: 'xyzw-android-game', version: 1, session: new URL(iframe.src).searchParams.get('session') };
    for (const [source, session] of [
      [window.previousSwitchFrame, base.session],
      [iframe.contentWindow, window.previousSwitchSession],
    ]) {
      for (const type of ['ready', 'failed']) window.dispatchEvent(new MessageEvent('message', {
        origin: new URL(iframe.src).origin, source, data: { ...base, session, type },
      }));
    }
  });
  await expectSelectedAccount(page, 'apk-account-0');
  const switchPanel = page.getByRole('region', { name: '正在切换账号' });
  const switchStage = switchPanel.getByRole('status');
  await expect(switchPanel.getByText('同名角色', { exact: true })).toBeVisible();
  await expect(switchStage).toHaveText('加载游戏资源…');
  await expect(switchPanel).toBeInViewport();
  await page.setViewportSize({ width: 740, height: 320 });
  await expect(switchPanel).toBeInViewport();
  await expect(page.getByRole('button', { name: '← 返回', exact: true })).toBeInViewport();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => switchPanel.locator('.game-switch-track').evaluate(track =>
    getComputedStyle(track, '::before').animationName,
  )).toBe('none');
  await report('progress', { phase: 'launcher', durationMs: 400 });
  await expect(switchStage).toHaveText('等待游戏画面就绪…');
  await report('progress', { phase: 'decode', durationMs: 100 });
  await expect(switchStage).toHaveText('等待游戏画面就绪…');
  await report('ready');
  await expect(switchPanel).toBeHidden();
  await page.setViewportSize({ width: 320, height: 740 });
  await expectSelectedAccount(page, 'apk-account-1');
  await expect(page).toHaveURL(/\/game\?bin_id=apk-account-1$/);
  await expect(gear).toBeEnabled();
  await frame.evaluate(iframe => { window.currentSwitchFrame = iframe.contentWindow; });

  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
  await expect(frame).toBeHidden();
  await page.getByRole('button', { name: '继续游戏', exact: true }).click();
  await expect(game).toHaveText('apk-account-1 05060708 换号脚本');
  expect(await frame.evaluate(iframe => iframe.contentWindow === window.currentSwitchFrame)).toBe(true);
  expect(launches).toHaveLength(2);

  await openSwitch();
  await targetSwitchButton(drawer, '701001').click();
  await expect(game).toHaveText('apk-account-0 01020304 换号脚本');
  await report('ready');
  await expectSelectedAccount(page, 'apk-account-0');
  await expect(page).toHaveURL(/\/game\?bin_id=apk-account-0$/);
  expect(launches).toHaveLength(3);
  const timings = await page.evaluate(() => JSON.parse(localStorage.getItem('android-game-startup-timings-v1')));
  expect(timings.filter(entry => entry.kind === 'switch')).toEqual([
    expect.objectContaining({ status: 'ready', timings: expect.objectContaining({ interactive: expect.any(Number) }) }),
    expect.objectContaining({ status: 'ready', timings: expect.objectContaining({ interactive: expect.any(Number) }) }),
  ]);
});

test('Android game keeps the current window after preparation errors and cancellation', async ({ page }) => {
  const { drawer, frame, game, launches, openSwitch } = await startGameSwitchFixture(page);
  await frame.evaluate(iframe => { window.originalSwitchFrame = iframe.contentWindow; });
  const switchTarget = targetSwitchButton(drawer);
  await openSwitch();
  await switchTarget.click();
  await expect(drawer.getByRole('alert')).toContainText('BIN');
  await storeFixtureBin(page, 'apk-account-1', [5, 6, 7, 8]);
  await page.evaluate(async () => {
    const { acquireGameAccount } = await import('/src/utils/gameAccountLease.js');
    window.releaseFixtureAccount = await acquireGameAccount('apk-account-1');
  });
  await switchTarget.click();
  await expect(drawer.getByRole('alert')).toContainText('其他游戏窗口');
  await page.evaluate(() => window.releaseFixtureAccount());
  await page.evaluate(() => {
    window.apkFixture.gameAssetsGate = new Promise(resolve => { window.releaseGameAssetsFixture = resolve; });
  });
  const statusChecks = (await nativeCalls(page, 'GameAssets', 'status')).length;
  await switchTarget.click();
  await expect.poll(async () => (await nativeCalls(page, 'GameAssets', 'status')).length).toBe(statusChecks + 1);
  await drawer.getByRole('button', { name: '取消', exact: true }).click();
  await expect(drawer).toBeHidden();
  await page.evaluate(() => window.releaseGameAssetsFixture());
  await openSwitch();
  await expect(switchTarget).toBeEnabled();
  await drawer.getByRole('button', { name: '取消', exact: true }).click();
  await expect(game).toHaveText('apk-account-0 01020304');
  expect(await frame.evaluate(iframe => iframe.contentWindow === window.originalSwitchFrame)).toBe(true);
  expect(launches).toHaveLength(1);
  await expectSelectedAccount(page, 'apk-account-0');
});

test('Android Back leaves the account page active when a pending switched game becomes ready', async ({ page }) => {
  const { drawer, frame, game, launches, openSwitch, report } = await startGameSwitchFixture(page);
  await storeFixtureBin(page, 'apk-account-1', [5, 6, 7, 8]);
  await openSwitch();
  await targetSwitchButton(drawer).click();
  await expect(drawer).toBeHidden();
  await expect(game).toHaveText('apk-account-1 05060708');
  await expect(page.getByRole('heading', { name: '正在切换账号' })).toBeVisible();
  await frame.evaluate(iframe => { window.pendingSwitchFrame = iframe.contentWindow; });

  await waitForNativeEvent(page, 'App', 'backButton');
  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
  await expect(frame).toBeAttached();
  await expect(frame).toBeHidden();
  await expectSelectedAccount(page, 'apk-account-0');
  await report('ready');
  await expectSelectedAccount(page, 'apk-account-1');
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
  await expect(primaryNavigation(page)).toBeVisible();
  await expect(frame).toBeHidden();

  await page.getByRole('button', { name: '继续游戏', exact: true }).click();
  await expect(page).toHaveURL(/\/game\?bin_id=apk-account-1$/);
  await expect(game).toBeVisible();
  expect(await frame.evaluate(iframe => iframe.contentWindow === window.pendingSwitchFrame)).toBe(true);
  expect(launches).toHaveLength(2);
});

test('Android game cleans up a failed target and can retry or reopen the original account', async ({ page }) => {
  const { drawer, frame, game, gear, launches, openSwitch, report } = await startGameSwitchFixture(page);
  await storeFixtureBin(page, 'apk-account-1', [5, 6, 7, 8]);
  await openSwitch();
  await targetSwitchButton(drawer).click();
  await expect(game).toHaveText('apk-account-1 05060708');
  await report('failed');
  const retry = page.getByRole('button', { name: '重试目标账号', exact: true });
  const reopen = page.getByRole('button', { name: '重新打开原账号', exact: true });
  await expect(retry).toBeVisible();
  await expect(frame).toHaveCount(0);
  await expectSelectedAccount(page, 'apk-account-0');

  await page.clock.install();
  await retry.click();
  await expect(game).toHaveText('apk-account-1 05060708');
  await page.clock.fastForward(91_000);
  await expect(reopen).toBeVisible();
  await expect(frame).toHaveCount(0);
  await reopen.click();
  await expect(game).toHaveText('apk-account-0 01020304');
  await report('ready');
  await expect(page).toHaveURL(/\/game\?bin_id=apk-account-0$/);
  await expect(gear).toBeEnabled();
  await expect(reopen).toBeHidden();
  expect(launches).toHaveLength(4);
});

test('Android Back dismisses an overlay, then follows app history, then minimizes at its root', async ({ page }) => {
  await mockAndroidApp(page, 20);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await waitForNativeEvent(page, 'App', 'backButton');
  await primaryNavigation(page).getByRole('link', { name: '账号', exact: true }).click();
  await page.getByRole('button', { name: '主题设置', exact: true }).click();
  await expect(page.locator('.theme-panel')).toBeVisible();
  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect(page.locator('.theme-panel')).toBeHidden();
  await expect(page).toHaveURL(/\/mobile\/tokens$/);

  await page.getByRole('button', { name: /^选择账号，当前/ }).click();
  const drawerSearch = page.getByRole('searchbox', { name: '搜索账号或区服' });
  await expect(drawerSearch).toBeVisible();

  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect(drawerSearch).toBeHidden();
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
  expect(await nativeCalls(page, 'App', 'minimizeApp')).toHaveLength(0);

  await nativeEvent(page, 'App', 'backButton', { canGoBack: true });
  await expect(page).toHaveURL(/\/mobile\/dashboard$/);

  await nativeEvent(page, 'App', 'backButton', { canGoBack: false });
  await expect.poll(async () => (await nativeCalls(page, 'App', 'minimizeApp')).length).toBe(1);
  await expect(page).toHaveURL(/\/mobile\/dashboard$/);
});

test('Android keyboard events hide and restore primary navigation, and Back hides the keyboard first', async ({ page }) => {
  await mockAndroidApp(page, 20);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/mobile/tokens');
  await waitForNativeEvent(page, 'Keyboard', 'keyboardWillShow');
  await waitForNativeEvent(page, 'Keyboard', 'keyboardDidHide');
  await page.getByRole('textbox', { name: '搜索账号名称或区服' }).focus();
  await nativeEvent(page, 'Keyboard', 'keyboardWillShow', { keyboardHeight: 310 });
  await expect(primaryNavigation(page)).toBeHidden();
  await expect(page.getByRole('textbox', { name: '搜索账号名称或区服' })).toBeInViewport();
  await nativeEvent(page, 'App', 'backButton', { canGoBack: false });
  await expect.poll(async () => (await nativeCalls(page, 'Keyboard', 'hide')).length).toBe(1);
  await nativeEvent(page, 'Keyboard', 'keyboardDidHide');
  await expect(primaryNavigation(page)).toBeVisible();
  await expect(page).toHaveURL(/\/mobile\/tokens$/);
});

test('Android SystemBars use matching icon contrast in light and dark themes', async ({ page }) => {
  await mockAndroidApp(page, 1);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/mobile/dashboard');
  await expect(primaryNavigation(page)).toBeVisible({ timeout: 15000 });

  async function expectStyle(expected) {
    await expect.poll(async () => (await nativeCalls(page, 'SystemBars', 'setStyle')).at(-1)?.options.style).toBe(expected);
    const surface = await page.locator('html').evaluate(root => getComputedStyle(root).getPropertyValue('--bg-primary').trim());
    expect(surface).toMatch(/^#[\da-f]{6}$/i);
    await expect.poll(async () => (await nativeCalls(page, 'AndroidUi', 'setWindowSurface')).at(-1)?.options.color).toBe(surface);
  }

  await expectStyle('LIGHT');
  for (const [mode, style] of [['dark', 'DARK'], ['light', 'LIGHT']]) {
    await page.evaluate(async mode => {
      const { setThemeMode } = await import('/src/composables/useTheme.js');
      setThemeMode(mode);
    }, mode);
    await expectStyle(style);
  }
  expect(await nativeCalls(page, 'StatusBar', 'setBackgroundColor')).toHaveLength(0);
});

test('Android keeps a long Arco import panel scrollable and its actions reachable', async ({ page }) => {
  await mockAndroidApp(page, 1);
  await page.setViewportSize({ width: 320, height: 470 });
  await page.goto('/mobile/tokens');
  await page.getByRole('button', { name: '添加账号', exact: true }).click();
  const panel = page.locator('.arco-modal:visible');
  const body = panel.locator('.arco-modal-body');
  await expect(panel).toHaveCount(1);
  await expect(panel).toBeInViewport({ ratio: 1 });
  const scroll = await body.evaluate(element => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  expect(scroll).toBeGreaterThan(0);
  await expect(panel.getByRole('button', { name: '添加Token', exact: true })).toBeInViewport();
  await expect(panel.getByRole('button', { name: '取消', exact: true })).toBeInViewport();
});

test('Android keeps top controls reachable when the app goes offline', async ({ page }) => {
  await mockAndroidApp(page, 1);
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/mobile/tokens');
  const theme = page.getByRole('button', { name: '主题设置', exact: true });
  await expect(theme).toBeVisible();
  await page.context().setOffline(true);
  const notice = page.locator('.mobile-network-status');
  await expect(notice).toContainText('网络已断开');
  await expect(page.locator('#offline-indicator')).toBeHidden();
  expect((await notice.boundingBox()).y).toBeGreaterThanOrEqual((await page.locator('.mobile-header').boundingBox()).height);
  await theme.click();
  await expect(page.locator('.theme-panel')).toBeVisible();
  await page.context().setOffline(false);
  await expect(notice).toBeHidden();
});

test('Android scrolls the document and clears the bottom navigation with the last account', async ({ page }) => {
  await mockAndroidApp(page, 20);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/mobile/tokens');
  const cards = page.locator('.account-list-card');
  await expect(cards).toHaveCount(20);
  await page.evaluate(() => window.scrollTo({ top: document.scrollingElement.scrollHeight, behavior: 'instant' }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  const last = await cards.last().boundingBox();
  expect(last.y + last.height).toBeLessThanOrEqual((await primaryNavigation(page).boundingBox()).y);
});
