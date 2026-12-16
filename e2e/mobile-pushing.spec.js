import { devices, expect, test } from '@playwright/test';

test.use({ userAgent: devices['Pixel 5'].userAgent, viewport: { width: 390, height: 844 } });

test('mobile pushing continues while visiting another feature and can be stopped on return', async ({ page }) => {
  test.setTimeout(60000);
  const account = { id: 'pushing-fixture', name: '推图测试账号', server: '5621服', token: '' };
  await page.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.addInitScript((token) => {
    localStorage.setItem('gameTokens', JSON.stringify([token]));
  }, account);
  await page.goto('/mobile/game-features', { waitUntil: 'domcontentloaded' });
  const pushingEntry = page.getByText('主线推关', { exact: true });
  await expect(pushingEntry).toBeVisible({ timeout: 30000 });
  await page.evaluate(async () => {
    const { $pinia } = document.querySelector('#app').__vue_app__.config.globalProperties;
    const store = $pinia._s.get('tokens');
    const fixture = { starts: 0, closes: 0, level: 43, settled: false };
    window.pushingFixture = fixture;
    store.getWebSocketStatus = () => 'connected';
    store.closeWebSocketConnection = () => { fixture.closes++; };
    store.sendMessageWithPromise = async (_tokenId, command) => {
      if (command === 'role_getroleinfo') return { levelId: fixture.level };
      if (command === 'fight_startlevel') {
        fixture.starts++;
        return { battleData: { version: 'fixture' } };
      }
      if (command === 'fight_calcleveltime') {
        if (fixture.settled) return { battleTime: 90, currLevel: fixture.level };
        return new Promise(resolve => {
          fixture.beginBattle = () => resolve({ battleTime: 1, currLevel: fixture.level });
        });
      }
      if (command === 'fight_level' && fixture.beginBattle) {
        fixture.settled = true;
        fixture.level++;
        return { success: true, currLevel: fixture.level };
      }
      return {};
    };
  });
  await pushingEntry.click();
  await page.locator('.token-cell').filter({ hasText: account.name }).getByRole('checkbox').click();
  await page.getByRole('button', { name: '开始推图', exact: true }).click();
  const row = page.locator('.running-card').filter({ hasText: account.name });
  await expect(row).toContainText('当前关卡：43关');
  await expect.poll(() => page.evaluate(() => typeof window.pushingFixture.beginBattle)).toBe('function');

  await page.getByRole('link', { name: '功能', exact: true }).click();
  await expect(page).toHaveURL(/\/mobile\/game-features$/);
  await expect(row).toHaveCount(0);
  await page.evaluate(() => window.pushingFixture.beginBattle());
  await expect.poll(() => page.evaluate(() => window.pushingFixture.level)).toBe(44);

  await page.goBack();
  await expect(page).toHaveURL(/\/mobile\/pushing-levels$/);
  await expect(row).toContainText('当前关卡：44关');
  expect(await page.evaluate(() => ({ starts: window.pushingFixture.starts, closes: window.pushingFixture.closes }))).toEqual({ starts: 1, closes: 0 });
  await row.getByRole('button', { name: '停止', exact: true }).click();
  await expect(row).toContainText('等待推图');
  expect(await page.evaluate(() => window.pushingFixture.closes)).toBe(1);
});
