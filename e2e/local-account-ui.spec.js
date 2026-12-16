import { expect, test } from '@playwright/test';

const accountName = index => `模拟账号-${String(index).padStart(2, '0')}-用于验证移动端长名称显示`;

async function mockAccounts(page, options = {}) {
  await page.route('**/*', route => {
    const { hostname } = new URL(route.request().url());
    return hostname === '127.0.0.1' || hostname === 'localhost' ? route.continue() : route.abort();
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.addInitScript(({ names, card }) => {
    const accounts = names.map((name, index) => ({
      id: `fixture-account-${index}`,
      name,
      server: `${5600 + index}服`,
      token: '',
      importMethod: 'bin',
      createdAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
    }));
    localStorage.setItem('gameTokens', JSON.stringify(accounts));
    localStorage.setItem('selectedTokenId', accounts[0].id);
    localStorage.removeItem('tokenSortConfig');
    if (card) localStorage.setItem('tokenViewMode', 'card');
  }, { names: Array.from({ length: 20 }, (_, index) => accountName(index)), card: options.card });
}

async function mockConnectionActions(page, connectedId) {
  await page.evaluate(id => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('tokens');
    window.testAccountConnectionActions = [];
    if (id) store.wsConnections[id] = { tokenId: id, status: 'connected' };
    const selectOnly = store.selectTokenOnly;
    store.selectToken = tokenId => {
      window.testAccountConnectionActions.push(['connect', tokenId]);
      const token = selectOnly(tokenId);
      store.wsConnections[tokenId] = { tokenId, status: 'connected' };
      return token;
    };
    store.closeWebSocketConnection = tokenId => {
      window.testAccountConnectionActions.push(['disconnect', tokenId]);
      delete store.wsConnections[tokenId];
    };
  }, connectedId);
}

test('mobile account toolbar fits the first screen and filters by name and server', async ({ page }) => {
  await mockAccounts(page);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/mobile/tokens');
    const cards = page.locator('.account-list-card');
    const search = page.getByRole('textbox', { name: '搜索账号名称或区服' });
    const add = page.getByRole('button', { name: '添加账号', exact: true });
    const more = page.getByRole('button', { name: '排序与更多操作' });
    await expect(cards).toHaveCount(20);
    const firstCard = await cards.first().boundingBox();
    expect(firstCard.y).toBeLessThanOrEqual(300);
    expect(firstCard.x).toBeGreaterThanOrEqual(8);
    expect(firstCard.x + firstCard.width).toBeLessThanOrEqual(width - 8);
    expect((await search.boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect((await add.boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect((await more.boundingBox()).width).toBeGreaterThanOrEqual(44);
    expect((await cards.first().getByRole('button', { name: /^进入游戏/ }).boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    if (width === 390 && process.env.ACCOUNT_UI_ARTIFACT_DIR) {
      await page.screenshot({ path: `${process.env.ACCOUNT_UI_ARTIFACT_DIR}/mobile-account-list.png`, animations: 'disabled' });
    }

    await more.click();
    await page.getByText('名称', { exact: true }).click();
    await expect(cards.first().getByRole('button', { name: accountName(0), exact: true })).toBeVisible();
    await more.click();
    await page.getByText('名称 ↑', { exact: true }).click();
    await expect(cards.first().getByRole('button', { name: accountName(19), exact: true })).toBeVisible();

    await search.fill('5619服');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText(accountName(19));
    await search.fill('账号-03');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText(accountName(3));
    await expect(page.getByRole('button', { name: '批量进入游戏' })).toHaveCount(0);
    await cards.first().getByRole('checkbox').check();
    await expect(page.getByRole('button', { name: '批量进入游戏' })).toBeEnabled();
    await page.getByRole('button', { name: '清空', exact: true }).click();
    await expect(page.getByRole('button', { name: '批量进入游戏' })).toHaveCount(0);
    await search.fill('没有这样的账号');
    await expect(page.getByText('没有匹配的账号')).toBeVisible();
    await page.getByRole('button', { name: '清除搜索' }).click();
    await expect(cards).toHaveCount(20);
  }
});

for (const variant of ['mobile', 'desktop-list', 'desktop-card']) {
  test(`${variant} account selection has no connection side effects`, async ({ page }) => {
    const mobile = variant === 'mobile';
    await page.setViewportSize({ width: mobile ? 390 : 1440, height: 800 });
    await mockAccounts(page, { card: variant === 'desktop-card' });
    await page.goto(mobile ? '/mobile/tokens' : '/tokens');
    const active = page.getByRole('button', { name: accountName(0), exact: true });
    const next = page.getByRole('button', { name: accountName(1), exact: true });
    await expect(active).toHaveAttribute('aria-pressed', 'true');
    await mockConnectionActions(page, 'fixture-account-1');
    await next.click();
    await next.click();
    await expect(next).toHaveAttribute('aria-pressed', 'true');
    await expect(active).toHaveAttribute('aria-pressed', 'false');
    expect(await page.evaluate(() => window.testAccountConnectionActions)).toEqual([]);

    if (mobile) {
      const more = page.getByRole('button', { name: `更多操作：${accountName(1)}`, exact: true });
      const menu = page.locator('.n-dropdown-menu:visible');
      await more.click();
      await menu.getByText('断开连接', { exact: true }).click();
      await more.click();
      await menu.getByText('连接账号', { exact: true }).click();
      await more.click();
      await expect(menu.getByText('断开连接', { exact: true })).toBeVisible();
    } else {
      const disconnect = page.getByRole('button', { name: `断开连接：${accountName(1)}`, exact: true });
      const connect = page.getByRole('button', { name: `连接账号：${accountName(1)}`, exact: true });
      await disconnect.click();
      await expect(connect).toBeVisible();
      await connect.click();
      await expect(disconnect).toBeVisible();
    }
    expect(await page.evaluate(() => window.testAccountConnectionActions)).toEqual([
      ['disconnect', 'fixture-account-1'],
      ['connect', 'fixture-account-1'],
    ]);
  });
}

test('mobile account drawer keeps search visible and switching separate from connecting', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await mockAccounts(page);
  await page.goto('/mobile/tokens');
  const trigger = page.getByRole('button', { name: /^选择账号，当前为/ });
  await expect(trigger).toBeVisible();
  await mockConnectionActions(page, 'fixture-account-0');
  await trigger.click();
  const search = page.getByRole('searchbox', { name: '搜索账号或区服' });
  await expect(page.getByRole('heading', { name: '选择账号', exact: true })).toBeInViewport();
  await expect(search).toBeVisible();
  await expect(search).toBeInViewport();
  const choices = page.locator('.account-picker-option');
  await expect(choices).toHaveCount(20);
  const list = page.locator('.account-picker-list');
  await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(choices.last()).toBeInViewport();
  await expect(search).toBeInViewport();
  if (process.env.ACCOUNT_UI_ARTIFACT_DIR) {
    await list.evaluate(element => { element.scrollTop = 0; });
    await expect(choices.first()).toBeInViewport();
    await page.screenshot({ path: `${process.env.ACCOUNT_UI_ARTIFACT_DIR}/mobile-account-picker.png`, animations: 'disabled' });
  }
  await search.fill('5618服');
  await expect(choices).toHaveCount(1);
  await choices.first().click();
  await expect(search).toBeHidden();
  await expect(trigger).toHaveAccessibleName(new RegExp(accountName(18)));
  expect(await page.evaluate(() => window.testAccountConnectionActions)).toEqual([]);
  await trigger.click();
  await search.fill('5618服');
  await page.getByRole('button', { name: `连接 ${accountName(18)}`, exact: true }).click();
  expect(await page.evaluate(() => window.testAccountConnectionActions)).toEqual([['connect', 'fixture-account-18']]);
});
