import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { expect, test } from '@playwright/test';

const accountId = 'pc-script-fixture';
const scope = 'mg-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const runtimeStubs = new Map([
  ['patch.decrypted_readable.js', ''],
  ['settings.da7ef.js', ''],
  ['game-defines.a175e.js', ''],
  ['cocos2d-js-min.a5841.js', ''],
  ['main.2a00e.js', `window.boot = async ({ onReady } = {}) => {
    if (sessionStorage.getItem('pauseGameBoot') === '1') {
      await new Promise(resolve => { window.finishMockBoot = resolve; });
    }
    window.__require = name => ({ name });
    return onReady?.();
  };`],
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
  const accountHex = process.env.PC_SCRIPT_ACCOUNT_BIN
    ? (await readFile(process.env.PC_SCRIPT_ACCOUNT_BIN)).toString('hex')
    : '01020304';
  await page.addInitScript(({ id, multiScope, binHex }) => {
    if (window !== window.top) return;
    localStorage.setItem('gameTokens', JSON.stringify([{ id, name: 'PC 脚本测试账号', token: '', importMethod: 'bin' }]));
    localStorage.setItem('selectedTokenId', id);
    localStorage.setItem('current_bin_id', id);
    localStorage.setItem(`bin_data_${id}`, binHex);
    localStorage.setItem(`multi-game:${multiScope}:current_bin_id`, id);
    localStorage.setItem(`multi-game:${multiScope}:bin_data_${id}`, binHex);
    localStorage.setItem('userScripts', JSON.stringify([
      { id: 'legacy', name: '旧版分块脚本', code: '__CHUNKED__legacy', enabled: false },
    ]));
    localStorage.setItem('userScript_code_legacy', 'window.legacyFixture = true;');
  }, { id: accountId, multiScope: scope, binHex: accountHex });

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
    buffer: Buffer.from(`// ==UserScript==
// @name PC 脚本验证
// @description <b>普通说明文字</b>
// ==/UserScript==
window.pcScriptFixtureRan = window.__require('FixtureGame').name === 'FixtureGame';
document.body.appendChild(Object.assign(document.createElement('button'), { id: 'pc-script-fixture-icon' }));`),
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
  await expect(enabled).toHaveText('已启动');
  expect(await scriptRan()).toBe(true);
  await expect(game.locator('#pc-script-fixture-icon')).toBeVisible();

  const [invalidChooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }),
    importButton.click(),
  ]);
  await invalidChooser.setFiles({ name: 'broken.js', mimeType: 'text/javascript', buffer: Buffer.from('const broken = ;') });
  const brokenRow = game.locator('.script-item').filter({ hasText: 'broken' });
  await brokenRow.locator('.script-toggle').click();
  await confirmation.getByRole('button', { name: '确定', exact: true }).click();
  await expect(brokenRow.locator('.script-toggle')).toHaveText('启动失败');
  await expect(brokenRow.locator('.script-description')).toContainText('Unexpected token');
  await brokenRow.locator('.script-toggle').click();

  const paths = [process.env.PC_SCRIPT_FILE_ONE, process.env.PC_SCRIPT_FILE_TWO].filter(Boolean);
  const files = paths.length ? await Promise.all(paths.map(async path => ({
    name: basename(path), mimeType: 'text/javascript', buffer: await readFile(path),
  }))) : [
    { name: 'large-no-header.js', mimeType: 'text/javascript', buffer: Buffer.from(`(()=>{ const x = 1; })(); /*${'x'.repeat(3_600_000)}*/`) },
    { name: 'large-with-header.js', mimeType: 'text/javascript', buffer: Buffer.from(`// ==UserScript==\n// @name 大文件测试\n// ==/UserScript==\n/*${'x'.repeat(5_100_000)}*/`) },
  ];
  const [largeChooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }),
    importButton.click(),
  ]);
  await largeChooser.setFiles(files);
  await expect(game.locator('#script-message')).toContainText(`已保存 ${files.length}/${files.length} 个脚本`);

  await page.evaluate(() => sessionStorage.setItem('pauseGameBoot', '1'));
  await page.reload();
  const html = game.locator('html');
  await expect.poll(() => html.evaluate(el => typeof el.ownerDocument.defaultView.finishMockBoot)).toBe('function');
  await expect.poll(() => html.evaluate(el => el.ownerDocument.defaultView.scriptManager?.scripts.some(script => script.enabled))).toBe(true);
  await expect(game.locator('#pc-script-fixture-icon')).toHaveCount(0);
  expect(await scriptRan()).toBeUndefined();
  await html.evaluate(el => {
    const win = el.ownerDocument.defaultView;
    win.sessionStorage.removeItem('pauseGameBoot');
    win.finishMockBoot();
  });
  await expect(game.locator('#pc-script-fixture-icon')).toHaveCount(1);
  await snowflake.click();
  await expect(script).toBeVisible();
  await expect(game.getByText('旧版分块脚本')).toBeVisible();
  const stored = await game.locator('html').evaluate(async (html, filenames) => {
    const rows = html.ownerDocument.defaultView.scriptManager.scripts;
    return Promise.all(filenames.map(async fileName => {
      const script = rows.find(item => item.fileName === fileName);
      if (!script) return null;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script.code));
      return { enabled: script.enabled, hash: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('') };
    }));
  }, files.map(file => file.name));
  expect(stored).toEqual(files.map(file => ({
    enabled: false, hash: createHash('sha256').update(file.buffer).digest('hex'),
  })));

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
