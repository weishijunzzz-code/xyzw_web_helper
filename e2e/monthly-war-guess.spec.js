import { expect, test } from '@playwright/test';

test.use({ timezoneId: 'America/Los_Angeles' });

test('the open cheering dialog rejects a submission at the Beijing cutoff', async ({ page }) => {
  const account = { id: 'war-guess-fixture', name: '助威测试账号', server: '测试服', token: '' };
  await page.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.addInitScript((token) => {
    localStorage.setItem('gameTokens', JSON.stringify([token]));
  }, account);
  await page.clock.setFixedTime(new Date('2026-11-22T19:00:00+08:00'));
  await page.goto('/admin/batch-daily-tasks');
  await page.getByRole('checkbox', { name: account.name }).click();
  await page.getByText('月度', { exact: true }).click();
  const openDialog = page.getByRole('button', { name: '月赛助威', exact: true });
  await expect(openDialog).toBeDisabled();
  await expect(page.getByText('助威将于 2026年11月29日 00:00 开放，19:55 截止（北京时间）')).toBeVisible();

  await page.evaluate(() => {
    const { $pinia } = document.querySelector('#app').__vue_app__.config.globalProperties;
    const store = $pinia._s.get('tokens');
    window.warGuessCommands = [];
    store.getWebSocketStatus = () => 'connected';
    store.sendMessageWithPromise = async (_tokenId, command) => {
      window.warGuessCommands.push(command);
      return { list: [{ id: 1, name: '测试俱乐部', guessNum: 0, totalNum: 1 }] };
    };
  });
  await page.clock.setFixedTime(new Date('2026-11-29T19:54:59+08:00'));
  await openDialog.click();
  await page.getByRole('cell', { name: '测试俱乐部', exact: true }).click();
  const submit = page.getByRole('button', { name: '助威', exact: true });
  await expect(submit).toBeEnabled();

  // Move the clock and submit together, before the next countdown update.
  await submit.evaluate((button, cutoff) => {
    Date.now = () => cutoff;
    button.click();
  }, Date.parse('2026-11-29T19:55:00+08:00'));
  await expect(submit).toBeDisabled();
  await expect(page.locator('.n-alert').getByText('本场助威已于 19:55 截止（北京时间）')).toBeVisible();
  expect(await page.evaluate(() => window.warGuessCommands)).toEqual(['warguess_getrank']);
});
