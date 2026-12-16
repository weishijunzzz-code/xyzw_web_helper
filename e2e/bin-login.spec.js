import { Buffer } from 'node:buffer';
import { expect, test } from '@playwright/test';
import { g_utils } from '../src/utils/bonProtocol.js';

const accountName = '模拟登录账号';
const fakeBin = Buffer.from([7, 19, 31, 42]);

function bonPacket(fields, body) {
  return Buffer.from(g_utils.encode({ ...fields, body: g_utils.bon.encode(body) })).toString('base64');
}

async function mockMobileBinLogin(page, { platform = 'android', cancelFirst = false, multiRole = false, roleListCode = 0, nativeSocket = false } = {}) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => {
    if (['localhost', '127.0.0.1'].includes(new URL(socket.url()).hostname)) socket.connectToServer();
    else socket.close();
  });
  await page.addInitScript(({ responses, binFile, platform, cancelFirst, nativeSocket }) => {
    const transports = [];
    const authentications = [];
    const socketListeners = new Map();
    const NativeWebSocket = window.WebSocket;
    class FixtureWebSocket extends NativeWebSocket {
      constructor(url, protocols) {
        const target = new URL(url, window.location.href);
        if (target.hostname !== 'xxz-xyzw.hortorgames.com' || target.pathname !== '/agent') return new NativeWebSocket(url, protocols);
        const transport = {
          url: String(url),
          readyState: NativeWebSocket.CONNECTING,
          sent: [],
          open() {
            if (this.readyState !== NativeWebSocket.CONNECTING) return;
            this.readyState = NativeWebSocket.OPEN;
            this.onopen?.(new Event('open'));
          },
          receive(base64) {
            const data = Uint8Array.from(atob(base64), character => character.charCodeAt(0)).buffer;
            this.onmessage?.(new MessageEvent('message', { data }));
          },
          send(data) {
            if (this.readyState !== NativeWebSocket.OPEN) throw new DOMException('Fixture socket is not open', 'InvalidStateError');
            this.sent.push(Array.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data));
          },
          close(code = 1000) {
            if (this.readyState === NativeWebSocket.CLOSED) return;
            this.readyState = NativeWebSocket.CLOSED;
            queueMicrotask(() => this.onclose?.(new CloseEvent('close', { code, wasClean: code === 1000 })));
          },
        };
        transports.push(transport);
        return transport;
      }
    }
    window.WebSocket = FixtureWebSocket;
    window.binLoginFixture = { authentications, transports };

    const pluginMethods = {
      AndroidUi: ['setWindowSurface'],
      App: ['getInfo', 'minimizeApp'],
      BinaryHttp: ['post'],
      BinFilePicker: ['pick'],
      CapacitorUpdater: ['download', 'notifyAppReady'],
      Keyboard: ['hide'],
      Network: ['getStatus'],
      SplashScreen: ['hide'],
      SystemBars: ['setStyle'],
      ...(nativeSocket ? { IOSAccountSocket: ['open', 'send', 'close'] } : {}),
    };
    if (platform === 'ios') window.webkit = { messageHandlers: { bridge: { postMessage() {} } } };
    else window.androidBridge = { postMessage() {} };
    let picks = 0;
    window.Capacitor = {
      PluginHeaders: Object.entries(pluginMethods).map(([name, methods]) => ({ name, methods: [
        { name: 'addListener', rtype: 'callback' },
        { name: 'removeListener', rtype: 'promise' },
        ...methods.map(method => ({ name: method, rtype: 'promise' })),
      ] })),
      async nativePromise(plugin, method, options) {
        if (plugin === 'BinFilePicker' && method === 'pick') {
          return { files: cancelFirst && picks++ === 0 ? [] : [binFile] };
        }
        if (plugin === 'BinaryHttp' && method === 'post') {
          const index = authentications.push({ payload: options.data, path: new URL(options.url).pathname }) - 1;
          if (index < responses.length) return { status: 200, data: responses[index] };
          return { status: 429, data: '' };
        }
        if (plugin === 'IOSAccountSocket') {
          const { id } = options;
          const emit = (event) => socketListeners.forEach(listener => listener({ id, ...event }));
          if (method === 'open') {
            transports.push({
              id, url: options.url, native: true, readyState: 0, sent: [],
              open() { this.readyState = 1; emit({ type: 'open' }); },
              receive(data) { emit({ type: 'message', data }); },
              close() { this.readyState = 3; emit({ type: 'close', code: 1000 }); },
            });
            return;
          }
          if (method === 'removeListener') { socketListeners.delete(options.callbackId); return; }
          const socket = transports.find(item => item.id === id);
          if (method === 'send') socket.sent.push(Array.from(atob(options.data), char => char.charCodeAt(0)));
          if (method === 'close') socket?.close();
          return;
        }
        if (plugin === 'Network' && method === 'getStatus') return { connected: true, connectionType: 'wifi' };
        return undefined;
      },
      async nativeCallback(plugin, method, options, callback) {
        if (plugin === 'IOSAccountSocket' && method === 'addListener') {
          const id = String(socketListeners.size + 1);
          socketListeners.set(id, callback);
          return id;
        }
        return 'fixture-listener';
      },
    };
  }, {
    responses: [
      ...(multiRole ? [bonPacket({ code: roleListCode }, roleListCode ? {} : {
        roles: [{ name: '模拟多角色', serverId: 5651, roleId: 1234567, power: 100 }],
      })] : []),
      ...['initial', 'renewed'].map(value => bonPacket({ code: 0 }, { roleToken: `${value}-fixture-credential` })),
    ],
    binFile: { name: `${accountName}.bin`, data: multiRole ? multiRoleFixture : fakeBin.toString('base64') },
    platform,
    cancelFirst,
    nativeSocket,
  });

  await page.goto('/mobile/tokens');
  await expect(page.locator('html')).toHaveAttribute('data-platform', platform);
  await page.locator('.mobile-method-select').click();
  await page.getByText(multiRole ? '多角色BIN' : '单角色BIN', { exact: true }).click();
  if (multiRole) return;
  const picker = page.getByRole('button', { name: '选择 BIN 文件', exact: true });
  if (cancelFirst) {
    await picker.click();
    await expect(picker).toBeEnabled();
    expect(await authRequests(page)).toHaveLength(0);
  }
  await picker.click();
  await expect(page.getByRole('status')).toContainText('已校验，等待提交');
  await page.getByRole('button', { name: '添加Token', exact: true }).click();
  const card = page.locator('.account-list-card').filter({ hasText: accountName });
  await expect(card).toBeVisible();
  await expect(card.getByRole('button', { name: `进入游戏：${accountName}` })).toBeVisible();
  return card;
}

const multiRoleFixture = Buffer.from(g_utils.encode({ serverId: 0, fixture: 'encrypted' }, 'lx')).toString('base64');

function socketStates(page) {
  return page.evaluate(() => window.binLoginFixture.transports.map(socket => socket.readyState));
}

function authRequests(page) {
  return page.evaluate(() => window.binLoginFixture.authentications);
}

function expectedAuthRequests(count) {
  return Array.from({ length: count }, () => ({ payload: fakeBin.toString('base64'), path: '/login/authuser' }));
}

function openSocket(page, index = 0) {
  return page.evaluate(index => window.binLoginFixture.transports[index].open(), index);
}

async function roleRequests(page, index) {
  const sent = await page.evaluate(index => window.binLoginFixture.transports[index]?.sent ?? [], index);
  return sent.map(bytes => g_utils.parse(Uint8Array.from(bytes).buffer)).filter(packet => packet.cmd === 'role_getroleinfo');
}

async function waitForRoleRequest(page, index = 0) {
  await expect.poll(async () => (await roleRequests(page, index)).length).toBe(1);
  return (await roleRequests(page, index))[0];
}

function respondRole(page, index, request, options = {}) {
  const { code = 0, hint = undefined } = options;
  const frame = bonPacket({ cmd: 'role_getroleinforesp', code, hint, resp: request.seq, seq: 1 }, code ? {} : { role: { roleId: 1234567, name: accountName } });
  return page.evaluate(({ index, frame }) => window.binLoginFixture.transports[index].receive(frame), { index, frame });
}

async function openAccountMenu(page, card) {
  await card.getByRole('button', { name: `更多操作：${accountName}` }).click();
  return page.locator('.n-dropdown-menu:visible');
}

async function startLogin(page, card) {
  await (await openAccountMenu(page, card)).getByText('连接账号', { exact: true }).click();
  await expect.poll(() => socketStates(page)).toEqual([0]);
}

function loginState(page) {
  return page.evaluate(() => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('tokens');
    const { phase, deadlineAt } = store.getTokenLoginState(store.gameTokens[0].id);
    return { phase, deadlineAt, now: Date.now() };
  });
}

test('iOS Files picker can cancel and then import a BIN through the binary login bridge', async ({ page }) => {
  const card = await mockMobileBinLogin(page, { platform: 'ios', cancelFirst: true });
  await expect(card).toBeVisible();
  expect(await authRequests(page)).toEqual([{ payload: fakeBin.toString('base64'), path: '/login/authuser' }]);
});

test('iOS multi-role BIN import sends the original encrypted bytes and lists roles below the safe area', async ({ page }) => {
  await mockMobileBinLogin(page, { platform: 'ios', multiRole: true });
  await page.locator('html').evaluate(el => el.style.setProperty('--mobile-safe-top', '52px'));
  await page.getByRole('button', { name: '选择 BIN 文件', exact: true }).click();
  await expect(page.locator('.server-role-card')).toContainText('模拟多角色');
  expect(await authRequests(page)).toEqual([{ payload: multiRoleFixture, path: '/login/serverlist' }]);
  await expect(page.locator('.n-message-container--top')).toHaveCSS('top', '64px');
  await page.locator('.server-role-card').getByRole('button', { name: '添加', exact: true }).click();
  await expect(page.getByText('模拟多角色-0-1234567', { exact: false }).last()).toBeVisible();
  await page.getByRole('button', { name: '添加Token', exact: true }).click();
  await expect(page.locator('.account-list-card')).toContainText('模拟多角色-0-1234567');
});

test('iOS multi-role BIN rejection shows the server code beside the file control', async ({ page }) => {
  await mockMobileBinLogin(page, { platform: 'ios', multiRole: true, roleListCode: 400123 });
  const picker = page.getByRole('button', { name: '选择 BIN 文件', exact: true });
  await picker.click();
  await expect(page.locator('.n-form-item').filter({ has: picker }).getByRole('alert')).toContainText('错误码：400123');
  await expect(page.locator('.server-role-card')).toHaveCount(0);
  await expect(picker).toBeEnabled();
});

test('iOS default account connection uses native binary frames and verifies the role', async ({ page }) => {
  const card = await mockMobileBinLogin(page, { platform: 'ios', nativeSocket: true });
  await startLogin(page, card);
  expect(await page.evaluate(() => window.binLoginFixture.transports[0].native)).toBe(true);
  await openSocket(page);
  const request = await waitForRoleRequest(page);
  await expect(card.locator('.account-connection-status')).toHaveText('验证角色中');
  await respondRole(page, 0, request);
  await expect(card.locator('.account-connection-status')).toHaveText('已连接');
  await (await openAccountMenu(page, card)).getByText('断开连接', { exact: true }).click();
  await expect.poll(() => socketStates(page)).toEqual([3]);
});

test('iOS tools open while role data refreshes and render a bounded list of consumption plans', async ({ page }) => {
  test.setTimeout(60000);
  const account = await mockMobileBinLogin(page, { platform: 'ios', nativeSocket: true });
  await startLogin(page, account);
  await openSocket(page);
  await respondRole(page, 0, await waitForRoleRequest(page));
  await expect(account.locator('.account-connection-status')).toHaveText('已连接');
  await page.getByRole('link', { name: '功能', exact: true }).click();
  await expect(page).toHaveURL(/\/mobile\/game-features$/, { timeout: 20000 });
  const tabs = page.locator('.section-chips');
  await expect(tabs).toBeVisible({ timeout: 15000 });
  await page.evaluate(() => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('tokens');
    store.gameData.roleInfo = null;
  });
  await tabs.getByRole('tab', { name: '工具' }).click();
  await expect(page.getByRole('heading', { name: '武将升级' })).toBeVisible();
  const plans = page.getByRole('button', { name: '查看可行方案' });
  await expect(plans).toBeDisabled();
  await page.evaluate(() => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('tokens');
    store.gameData.roleInfo = { role: { items: { 5262: { quantity: 240 } }, heroes: {} } };
    store.gameData.commonActivityInfo = { commonActivityInfo: { fixture: { task: { 1: 0 } } } };
  });
  await plans.click();
  await expect(page.locator('.cp-modal-scroll').getByText(/^方案 \d+/)).toHaveCount(40);
  await page.locator('.arco-modal').getByRole('button', { name: 'Close', exact: true }).click();
  await tabs.getByRole('tab', { name: '日常' }).click();
  await expect(tabs.getByRole('tab', { name: '日常' })).toHaveAttribute('aria-selected', 'true');
});

test('APK BIN import and connection only report ready after a correlated role response', async ({ page }) => {
  const card = await mockMobileBinLogin(page);
  expect(await authRequests(page)).toEqual(expectedAuthRequests(1));
  await startLogin(page, card);
  expect(await roleRequests(page, 0)).toHaveLength(0);
  await expect(card.locator('.account-connection-status')).toHaveText('连接中');
  await openSocket(page);
  const request = await waitForRoleRequest(page);
  await expect(card.locator('.account-connection-status')).toHaveText('验证角色中');
  await respondRole(page, 0, { seq: request.seq + 1 });
  await expect(card.locator('.account-connection-status')).toHaveText('验证角色中');
  await respondRole(page, 0, request);
  await expect(card.locator('.account-connection-status')).toHaveText('已连接');
  await expect((await openAccountMenu(page, card)).getByText('断开连接', { exact: true })).toBeVisible();
  expect(await authRequests(page)).toEqual(expectedAuthRequests(1));
});

for (const openTransport of [false, true]) {
  test(`APK ${openTransport ? 'role verification' : 'handshake'} shares the 20s deadline and never renews on timeout`, async ({ page }) => {
    const card = await mockMobileBinLogin(page);
    await page.clock.install();
    await startLogin(page, card);
    if (openTransport) {
      await openSocket(page);
      await waitForRoleRequest(page);
    }
    const status = card.locator('.account-connection-status');
    const { now, deadlineAt } = await loginState(page);
    expect(deadlineAt - now).toBeGreaterThan(18000);
    expect(deadlineAt - now).toBeLessThanOrEqual(20000);
    await page.clock.fastForward(Math.max(0, deadlineAt - now - 600));
    await expect(status).toHaveText(openTransport ? '验证角色中' : '连接中');
    await page.clock.fastForward(1200);
    await expect(status).toHaveText('连接失败');
    await expect(card.locator('.account-connection-error')).toContainText('超时');
    await expect.poll(() => socketStates(page)).toEqual([3]);
    expect(await authRequests(page)).toEqual(expectedAuthRequests(1));
  });
}

for (const failsAgain of [false, true]) {
  test(`APK explicit expiry renews the BIN once${failsAgain ? ' and stops when the replacement also expires' : ' and reconnects on the mobile account route'}`, async ({ page }) => {
    const card = await mockMobileBinLogin(page);
    await startLogin(page, card);
    await openSocket(page);
    const firstRequest = await waitForRoleRequest(page);
    const expiry = { code: 49999, hint: 'token expired' };
    await respondRole(page, 0, firstRequest, expiry);
    await expect.poll(() => socketStates(page)).toEqual([3, 0]);
    await expect.poll(() => authRequests(page)).toEqual(expectedAuthRequests(2));
    const roleTokens = await page.evaluate(() => window.binLoginFixture.transports.map(socket => JSON.parse(new URL(socket.url).searchParams.get('p')).roleToken));
    expect(roleTokens).toEqual(['initial-fixture-credential', 'renewed-fixture-credential']);
    await openSocket(page, 1);
    await respondRole(page, 1, await waitForRoleRequest(page, 1), failsAgain ? expiry : undefined);
    await expect(card.locator('.account-connection-status')).toHaveText(failsAgain ? '连接失败' : '已连接');
    await expect.poll(() => socketStates(page)).toEqual([3, failsAgain ? 3 : 1]);
    await expect(page).toHaveURL(/\/mobile\/tokens$/);
    expect(await authRequests(page)).toEqual(expectedAuthRequests(2));
  });
}

test('APK repeated login attempts share a transport and cancellation discards late role responses', async ({ page }) => {
  const card = await mockMobileBinLogin(page);
  await startLogin(page, card);
  await page.evaluate(() => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('tokens');
    const id = store.gameTokens[0].id;
    store.startTokenLogin(id);
    store.startTokenLogin(id);
  });
  await openSocket(page);
  const request = await waitForRoleRequest(page);
  await expect(card.locator('.account-connection-status')).toHaveText('验证角色中');
  await card.getByRole('button', { name: `取消连接：${accountName}` }).click();
  await expect(card.locator('.account-connection-status')).toHaveText('已取消');
  await respondRole(page, 0, request);
  await expect(card.locator('.account-connection-status')).toHaveText('已取消');
  expect(await socketStates(page)).toEqual([3]);
  await (await openAccountMenu(page, card)).getByText('重试连接', { exact: true }).click();
  await expect.poll(() => socketStates(page)).toEqual([3, 0]);
  await openSocket(page, 1);
  await respondRole(page, 1, await waitForRoleRequest(page, 1));
  await expect(card.locator('.account-connection-status')).toHaveText('已连接');
  expect(await authRequests(page)).toEqual(expectedAuthRequests(1));
});
