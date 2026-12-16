import { Buffer } from 'node:buffer';
import { expect, test } from '@playwright/test';

const accountId = 'pc-script-fixture';
const scope = 'mg-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const runtimeStubs = new Map([
  ['patch.decrypted_readable.js', ''],
  ['settings.da7ef.js', ''],
  ['game-defines.a175e.js', ''],
  ['cocos2d-js-min.a5841.js', ''],
  ['main.2a00e.js', 'window.boot = async ({ onReady } = {}) => onReady?.();'],
  ['sh1.js', 'for (const id of ["binTool", "binToast"]) { const tool = document.createElement("div"); tool.id = id; tool.textContent = id; document.body.appendChild(tool); }'],
  ['diagnose_require.js', ''],
]);

test.use({
  hasTouch: false,
  isMobile: false,
  serviceWorkers: 'block',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  viewport: { width: 1280, height: 820 },
});

test('PC single game shows script import and keeps account tools hidden', async ({ baseURL, page }) => {
  test.setTimeout(90000);
  const appOrigin = new URL(baseURL).origin;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== appOrigin) return route.abort();
    const file = url.pathname.split('/').at(-1);
    if (url.pathname.startsWith('/game/') && runtimeStubs.has(file)) {
      return route.fulfill({ contentType: 'application/javascript', body: runtimeStubs.get(file) });
    }
    return route.continue();
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.addInitScript(({ id, multiScope }) => {
    if (window !== window.top) return;
    localStorage.setItem('gameTokens', JSON.stringify([{ id, name: 'PC 脚本测试账号', token: '', importMethod: 'bin' }]));
    localStorage.setItem('selectedTokenId', id);
    localStorage.setItem('current_bin_id', id);
    localStorage.setItem(`bin_data_${id}`, '01020304');
    localStorage.setItem(`multi-game:${multiScope}:current_bin_id`, id);
    localStorage.setItem(`multi-game:${multiScope}:bin_data_${id}`, '01020304');
  }, { id: accountId, multiScope: scope });

  await page.goto(`/game?bin_id=${accountId}`);
  const gameFrame = page.getByTitle('游戏窗口');
  await expect(gameFrame).toHaveAttribute('src', /\/game\/index\.html\?.*showScriptTools=1/, { timeout: 25000 });
  const game = page.frameLocator('iframe[title="游戏窗口"]');
  const snowflake = game.getByRole('button', { name: '本地脚本', exact: true });
  const scriptRan = () => game.locator('html').evaluate(html => html.ownerDocument.defaultView.pcScriptFixtureRan);
  await expect(snowflake).toBeVisible();
  await expect(game.locator('#binTool')).toHaveCount(1);
  await expect(game.locator('#binTool')).toBeHidden();
  await expect(game.locator('#binToast')).toBeHidden();
  await snowflake.click();

  const importButton = game.getByRole('button', { name: /选择脚本文件/ });
  await expect(importButton).toBeVisible();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }),
    importButton.click(),
  ]);
  await chooser.setFiles({
    name: 'pc-browser-fixture.user.js',
    mimeType: 'text/javascript',
    buffer: Buffer.from('// ==UserScript==\n// @name PC 脚本验证\n// @description <b>普通说明文字</b>\n// ==/UserScript==\nwindow.pcScriptFixtureRan = true;'),
  });
  const script = game.locator('.script-item').filter({ hasText: 'PC 脚本验证' });
  const enabled = script.locator('.script-toggle');
  await expect(enabled).toHaveText('已停止');
  await expect(script.locator('.script-description')).toHaveText('<b>普通说明文字</b>');
  expect(await scriptRan()).toBeUndefined();
  await enabled.click();
  const confirmation = game.locator('#script-confirm');
  await expect(confirmation).toContainText('信任');
  await confirmation.getByRole('button', { name: '确定', exact: true }).click();
  await expect(enabled).toHaveText('运行中');
  expect(await scriptRan()).toBe(true);

  await page.reload();
  await snowflake.click();
  await expect(script).toBeVisible();

  await page.evaluate(({ account, multiScope }) => {
    for (const [name, url] of [
      ['native-fallback', `/game/index.html?bin_id=${account}&android_no_scripts=1&showScriptTools=1`],
      ['multi', `/game/multi-game.html?scope=${multiScope}&bin_id=${account}&showScriptTools=1`],
    ]) {
      const frame = document.createElement('iframe');
      frame.name = name;
      frame.src = url;
      document.body.appendChild(frame);
    }
  }, { account: accountId, multiScope: scope });
  for (const name of ['native-fallback', 'multi']) {
    const hiddenSnowflake = page.frameLocator(`iframe[name="${name}"]`).locator('#script-tool-toggle');
    await expect(hiddenSnowflake).toHaveCount(1);
    await expect(hiddenSnowflake).toBeHidden();
  }
});
