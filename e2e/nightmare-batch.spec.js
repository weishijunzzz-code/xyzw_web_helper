import { expect, test } from '@playwright/test';

test('batch daily exposes team configuration and runs the ten-hall lottery for the selected account', async ({ page }) => {
  const account = { id: 'nightmare-fixture', name: '十殿测试账号', server: '测试服', token: '' };
  await page.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.addInitScript(token => localStorage.setItem('gameTokens', JSON.stringify([token])), account);
  await page.goto('/admin/batch-daily-tasks');
  await page.getByText('副本', { exact: true }).click();
  await page.getByRole('button', { name: '十殿配置', exact: true }).click();
  await expect(page.getByText('十殿自动挑战配置', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('十殿自动挑战配置', { exact: true })).toBeHidden();

  await page.evaluate(() => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('tokens');
    let remaining = 1;
    window.nightmareRequests = [];
    store.getWebSocketStatus = () => 'connected';
    store.sendMessageWithPromise = async (id, command) => {
      window.nightmareRequests.push([id, command]);
      if (command === 'nightmare_clickturntable') remaining--;
      return { weekAward: { turntableLeftCnt: remaining } };
    };
  });
  const draw = page.getByRole('button', { name: '十殿抽奖', exact: true });
  await expect(draw).toBeDisabled();
  await page.getByRole('checkbox', { name: account.name }).click();
  await draw.click();
  await expect(page.getByText('十殿抽奖已完成', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.nightmareRequests.filter(([, command]) => command === 'nightmare_clickturntable')))
    .toEqual([[account.id, 'nightmare_clickturntable']]);

  await page.getByRole('button', { name: '新增定时任务', exact: true }).click();
  await page.getByText('十殿', { exact: true }).click();
  await page.getByText('抢十殿符咒', { exact: true }).click();
  await expect(page.getByText('符咒层级与目标持有数量', { exact: true })).toBeVisible();
});
