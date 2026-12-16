import { Buffer } from 'node:buffer';
import { expect, test } from '@playwright/test';
import { g_utils } from '../src/utils/bonProtocol.js';

test('single BIN can be imported twice in the same tab without adding a duplicate', async ({ page }) => {
  const site = 'http://127.0.0.1:3018';
  const credential = Buffer.from([1, 2, 3, 4]);
  let authentications = 0;
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === site || url.hostname === 'localhost' || url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname === 'xxz-xyzw.hortorgames.com' && url.pathname === '/login/authuser') {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      authentications++;
      const mockResponse = g_utils.encode({ code: 0, body: g_utils.bon.encode({ roleToken: 'simulated-game-token' }) });
      return route.fulfill({ headers, contentType: 'application/octet-stream', body: Buffer.from(mockResponse) });
    }
    return route.abort();
  });

  await page.goto('/tokens');
  const method = page.getByText('单角色', { exact: true });
  const submit = page.getByRole('button', { name: '添加Token', exact: true });
  const list = page.getByRole('heading', { name: /Token列表/ });
  async function importBin(statusText) {
    await method.click();
    await page.locator('input[type=file][accept*=".bin"]').setInputFiles({ name: '模拟账号.bin', mimeType: 'application/octet-stream', buffer: credential });
    await expect(page.getByRole('status')).toContainText(statusText);
    await submit.last().click();
    await expect(method).toBeHidden();
    await expect(list).toHaveText('Token列表 (1个)');
  }
  await importBin('已校验，等待提交');
  await submit.first().click();
  await importBin('已校验，提交后更新已有账号');
  expect(authentications).toBe(2);
});
