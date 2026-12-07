import { devices, expect, test } from "@playwright/test";

const fixture = "/repeat-click-audit";
const frameHtml = `
  <!doctype html>
  <style>body { margin: 0 } canvas { width: 100%; height: 100vh; touch-action: none }</style>
  <canvas id="GameCanvas" oncontextmenu="event.preventDefault()"></canvas>
  <script>
    window.taps = { trusted: 0, repeated: 0, cancelled: 0 };
    const canvas = document.getElementById("GameCanvas");
    canvas.addEventListener("touchend", (event) => {
      if (event.isTrusted) window.taps.trusted++;
      else window.taps.repeated++;
    });
    canvas.addEventListener("touchcancel", (event) => {
      if (!event.isTrusted) window.taps.cancelled++;
    });
    canvas.addEventListener("touchmove", (event) => {
      if (event.isTrusted) window.lastTouchMove = event.touches[0].clientX;
    });
    canvas.addEventListener("pointermove", (event) => {
      if (event.isTrusted && event.pointerType === "touch") window.lastTouchMove = event.clientX;
    });
  </script>
  <script src="/game/embedded-hud.js?v=long-press-1"></script>`;

test.use({
  userAgent: devices["Pixel 5"].userAgent,
  hasTouch: true,
  viewport: { width: 390, height: 844 },
});

test.beforeEach(async ({ browserName, page }) => {
  test.skip(browserName !== "chromium", "Trusted touch input is dispatched through Chromium CDP");
  const start = new Date("2026-12-07T00:00:00Z");
  await page.clock.install({ time: start });
  await page.route((url) => url.pathname === fixture, (route) => {
    const framed = new URL(route.request().url()).searchParams.has("frame");
    return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: framed ? frameHtml : `
        <!doctype html>
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <style>body { margin: 0; display: flex } iframe { border: 0; width: 50vw; height: 400px }</style>
        <iframe name="left" src="${fixture}?frame=left"></iframe>
        <iframe name="right" src="${fixture}?frame=right"></iframe>`,
    });
  });
  await page.goto(fixture);
  await expect(page.frameLocator('[name="left"]').getByRole("button", { name: "长按连点" })).toBeVisible();
  await expect(page.frameLocator('[name="right"]').getByRole("button", { name: "长按连点" })).toBeVisible();
  await page.clock.pauseAt(new Date(start.getTime() + 10000));
});

async function inputFixture(context, page) {
  const session = await context.newCDPSession(page);
  const touch = (type, points = []) =>
    session.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  const framePoint = async (name, id = 1) => {
    const rect = await page.frameLocator(`[name="${name}"]`).locator("#GameCanvas").boundingBox();
    return { x: rect.x + 40, y: rect.y + 40, id };
  };
  return {
    touch,
    framePoint,
    counts: (name) => page.frame({ name }).evaluate(() => window.taps),
    toggle: (name) => page.frameLocator(`[name="${name}"]`).getByRole("button", { name: "长按连点" }),
  };
}

test("long press sends discrete taps at the configured interval in the enabled window only", async ({ context, page }) => {
  const { touch, framePoint, counts, toggle } = await inputFixture(context, page);
  const left = await framePoint("left");
  await expect(toggle("left")).toHaveAttribute("aria-pressed", "false");
  await expect(toggle("right")).toHaveAttribute("aria-pressed", "false");
  await toggle("left").evaluate((button) => button.click());
  await expect(toggle("left")).toHaveAttribute("aria-pressed", "true");

  await touch("touchStart", [left]);
  await page.clock.runFor(150);
  await touch("touchEnd");
  await page.clock.runFor(500);
  expect(await counts("left")).toEqual({ trusted: 1, repeated: 0, cancelled: 0 });

  await touch("touchStart", [left]);
  await page.clock.runFor(449);
  expect((await counts("left")).repeated).toBe(0);
  await page.clock.runFor(1);
  expect(await counts("left")).toEqual({ trusted: 1, repeated: 1, cancelled: 1 });
  await page.clock.runFor(240);
  expect((await counts("left")).repeated).toBe(3);
  await touch("touchMove", [{ ...left, x: left.x + 12 }]);
  await expect.poll(() => page.frame({ name: "left" }).evaluate(() => window.lastTouchMove)).toBeGreaterThan(48);
  await page.clock.runFor(480);
  expect((await counts("left")).repeated).toBe(3);
  await touch("touchEnd");

  await touch("touchStart", [await framePoint("right")]);
  await page.clock.runFor(720);
  await touch("touchEnd");
  expect(await counts("right")).toEqual({ trusted: 1, repeated: 0, cancelled: 0 });
});

test("release, multiple fingers and leaving the page stop an active repeat", async ({ context, page }) => {
  const { touch, framePoint, counts, toggle } = await inputFixture(context, page);
  const left = await framePoint("left");
  await toggle("left").evaluate((button) => button.click());

  const release = () => touch("touchEnd");
  const interruptions = [
    release,
    () => touch("touchStart", [left, { ...left, id: 2, x: left.x + 20 }]),
    () => page.frame({ name: "left" }).evaluate(() => dispatchEvent(new Event("pagehide"))),
    () => page.frame({ name: "left" }).evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }),
  ];
  for (const interrupt of interruptions) {
    const before = (await counts("left")).repeated;
    await touch("touchStart", [left]);
    await page.clock.runFor(450);
    expect((await counts("left")).repeated).toBe(before + 1);
    await interrupt();
    await page.clock.runFor(480);
    expect((await counts("left")).repeated).toBe(before + 1);
    if (interrupt !== release) await touch("touchCancel");
  }
});
