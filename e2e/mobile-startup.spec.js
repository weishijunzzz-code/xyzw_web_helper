import { devices, expect, test } from "@playwright/test";

const mobileTokens = "/mobile/tokens?source=restore#import";
const startupEntry = (url) =>
  url.pathname === "/src/main.js" || /^\/assets\/index-[^/]+\.js$/.test(url.pathname);

test.use({ userAgent: devices["Pixel 5"].userAgent, viewport: { width: 390, height: 844 } });

test.beforeEach(async ({ context }) => {
  await context.route("**/*", (route) => (
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname)
      ? route.continue()
      : route.abort()
  ));
  await context.routeWebSocket(/.*/, (socket) => socket.close());
});

test("the mobile browser can reopen a previous route and visit the cloud login without a local account", async ({ context, page }) => {
  await page.goto("/tokens?source=restore#import");
  await expect(page).toHaveURL(/\/mobile\/tokens\?source=restore#import$/);
  await expect(page.locator(".mobile-layout")).toBeVisible();
  const savedUrl = page.url();
  await page.close();

  const reopened = await context.newPage();
  await reopened.goto(savedUrl);
  await expect(reopened).toHaveURL(savedUrl);
  await expect(reopened.locator(".mobile-layout")).toBeVisible();
  await reopened.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(reopened.locator("#app-startup")).toHaveCount(0);

  await reopened.goto("/mobile/cloud-tasks?source=restore#plans");
  await expect(reopened).toHaveURL(/\/mobile\/task-scheduler\?source=restore&tab=cloud#plans$/);
  await expect(reopened.getByText("云端任务登录", { exact: true })).toBeVisible();
});

test("mobile account redirects forward account import parameters to the import form", async ({ page }) => {
  const token = Buffer.from(JSON.stringify({ token: "isolated-startup-import-fixture" })).toString("base64");
  const name = "移动端导入回归账号";
  const server = "测试服";
  const wsUrl = "wss://fixture.invalid/socket";
  await page.goto(`/tokens?${new URLSearchParams({ token, name, server, wsUrl })}`);

  await expect(page).toHaveURL(/\/mobile\/tokens/);
  await expect.poll(() => page.evaluate((accountName) => {
    const account = JSON.parse(localStorage.getItem("gameTokens") || "[]")
      .find((entry) => entry.name === accountName);
    return account && { server: account.server, wsUrl: account.wsUrl };
  }, name)).toEqual({ server, wsUrl });
});

test("a missing entry script can be retried in place and preserves account data", async ({ context, page }) => {
  const accounts = [{ id: "restore-test", name: "保留的账号", token: "", server: "测试服" }];
  await page.goto(mobileTokens);
  await expect(page.locator(".mobile-layout")).toBeVisible();
  await page.evaluate((data) => localStorage.setItem("gameTokens", JSON.stringify(data)), accounts);
  const savedUrl = page.url();

  let interrupt = true;
  await context.route(startupEntry, (route) => (
    interrupt ? route.abort("failed") : route.continue()
  ));
  await page.reload({ waitUntil: "commit" });

  const startup = page.locator("#app-startup");
  await expect(startup).toContainText("应用加载失败");
  await expect(startup.locator(".loading-spinner")).toBeHidden();
  interrupt = false;
  await startup.getByRole("button", { name: "重新加载" }).click();

  // 重试按钮带 cache-busting 参数 _r，允许其出现在 URL 中
  const expected = new URL(savedUrl);
  const expectedPattern = new RegExp(
    `^${expected.origin.replace(/\./g, "\\.")}${expected.pathname}${expected.search.replace(/[.?]/g, "\\$&")}(&_r=\\d+)?${expected.hash}$`,
  );
  await expect(page).toHaveURL(expectedPattern);
  await expect(page.locator(".mobile-layout")).toBeVisible();
  await expect(page.getByText("保留的账号", { exact: true }).first()).toBeVisible();
});

for (const resume of [false, true]) {
  test(`a pending entry shows retry after the startup deadline ${resume ? "when the window resumes" : "while visible"}`, async ({ context, page }) => {
    const start = new Date("2026-12-07T02:00:00Z");
    await page.clock.install({ time: start });
    let continueEntry;
    const blockedEntry = new Promise((resolve) => { continueEntry = resolve; });
    await context.route(startupEntry, async (route) => {
      await blockedEntry;
      await route.continue();
    });

    try {
      await page.goto(mobileTokens, { waitUntil: "commit" });
      const retry = page.getByRole("button", { name: "重新加载" });
      await expect(page.getByText("正在加载应用...", { exact: true })).toBeVisible();
      await expect(retry).toBeHidden();
      if (resume) {
        await page.clock.setSystemTime(new Date(start.getTime() + 32000));
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      } else {
        await page.clock.fastForward(32000);
      }
      await expect(retry).toBeVisible();
      await expect(page.getByText("应用加载时间过长，可以重新加载", { exact: true })).toBeVisible();

      continueEntry();
      await expect(page.locator(".mobile-layout")).toBeVisible();
      await expect(retry).toHaveCount(0);
    } finally {
      continueEntry();
    }
  });
}
