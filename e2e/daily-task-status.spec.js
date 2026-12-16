import { expect, test } from '@playwright/test';

test('daily status shows which tasks are pending, claimable and claimed', async ({ page }) => {
  const account = { id: 'daily-status-fixture', name: '日常状态测试账号', server: '测试服', token: '' };
  await page.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/data/version.json', route => route.fulfill({ json: { version: 'daily-status-fixture' } }));
  await page.route('**/data/daily-status-fixture/config.json', route => route.fulfill({ json: {
    DailyTaskConf: {
      1: { id: 1, completeCondition: 6, completeValue: 3 },
      8: { id: 8, completeCondition: 13, completeValue: 1 },
      9: { id: 9, completeCondition: 12, completeValue: 1 },
    },
    DayLimitConf: { 1: { id: 1, limit: 20 } },
    WeekLimitConf: { 1: { id: 1, limit: 100 } },
  } }));
  await page.addInitScript((token) => {
    localStorage.setItem('gameTokens', JSON.stringify([token]));
    localStorage.setItem('selectedTokenId', token.id);
  }, account);
  await page.goto('/admin/daily-tasks');
  await page.locator('.daily-task .status-badge').click();
  await page.evaluate(() => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('tokens');
    store.getWebSocketStatus = () => 'connected';
    store.sendGetRoleInfo = async () => ({ role: { dailyTask: { dailyTime: 1700000000, complete: { 6: 2, 13: 1, 12: -1 } } } });
  });
  await page.getByRole('button', { name: '刷新状态' }).click();
  await expect(page.locator('.task-item').filter({ hasText: '进行3次点金' })).toContainText('未完成');
  await expect(page.locator('.task-item').filter({ hasText: '进行1场竞技场战斗' })).toContainText('已完成·待领奖');
  await expect(page.locator('.task-item').filter({ hasText: '黑市购买1次物品' })).toContainText('已领奖');
});
