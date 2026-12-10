import { expect, test, type Page } from "./fixtures";
import { installMockHost, settingsTab } from "./mockHost";
import { readerReturnFixture } from "../src/test/fixtures/reader";

// 后台驻留：关闭先拦下，按设置「关闭窗口时」询问 / 隐藏到托盘 / 退出；
// 短时唤回保留视口并出「有 N 篇新内容」，满一小时直接采用最新并回顶；隐藏后停曝光、清悬停，退出前写出信号。
type HostWindow = {
  closed: boolean;
  hidden: boolean;
  presence: string;
  exitReady: number;
  trayLabels: unknown;
  closeChoices: Array<{ choice: string; remember: boolean }>;
};
const hostWindow = (page: Page) => page.evaluate(() => (window as any).__mockHost.window as HostWindow);

test("closing asks once, remembers hiding to the tray, and restores by hidden duration", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 560 });
  const fixture = readerReturnFixture(24);
  await installMockHost(page, { focus: fixture.focus });
  await page.goto("/");
  await expect(page.getByRole("article").first()).toBeVisible();
  // 托盘菜单文字由前端交给宿主。
  await expect.poll(async () => (await hostWindow(page)).trayLabels).not.toBeNull();

  const closeKey = page.locator(".window-controls .window-close");
  const dialog = page.getByRole("alertdialog");
  await closeKey.click();
  await expect(dialog).toBeVisible();
  await expect.poll(() => page.evaluate(() => performance.getEntriesByName("rrss.close.click_to_paint").length)).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as any).__mockHost.args.log_client)).toMatchObject({
    level: "debug", scope: "window_close_latency",
  });
  await expect(dialog.locator("[data-close-tray]")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await hostWindow(page)).toMatchObject({ closed: false, hidden: false, closeChoices: [] });

  await closeKey.click();
  await dialog.getByRole("checkbox").check();
  await dialog.locator("[data-close-tray]").click();
  await expect(dialog).toHaveCount(0);
  expect(await hostWindow(page)).toMatchObject({ hidden: true, closeChoices: [{ choice: "tray", remember: true }] });

  // 记住之后不再询问；悬停关闭键点击收进托盘后，不残留悬停红底（data-hover 清空）。
  await page.evaluate(() => {
    const host = (window as any).__mockHost;
    host.window.hidden = false;
    host.window.presence = "shown";
    host.emit("window:presence", "shown");
  });
  await closeKey.hover();
  await expect(closeKey).toHaveAttribute("data-hover", "");
  await closeKey.click();
  await expect.poll(async () => (await hostWindow(page)).hidden).toBe(true);
  await expect(dialog).toHaveCount(0);
  await expect(closeKey).not.toHaveAttribute("data-hover", "");

  // 短时收托盘（< 1 小时）期间来了新文章：唤回保留滚动位置，顶部挂「有 N 篇新内容」。
  const scroll = page.getByTestId("focus-scroll");
  await scroll.evaluate((el) => { el.scrollTop = 1200; });
  await page.evaluate((row) => {
    const host = (window as any).__mockHost;
    host.window.hidden = false;
    host.window.presence = "shown";
    host.state.focus.articles.unshift(row);
    host.emit("window:presence", "shown");
    host.emit("window:restored", { dirty_feeds: true, dirty_status: false, hidden_ms: 10 * 60_000 });
  }, { ...fixture.focus.articles[0], id: 900, title: "Arrived during short hide" });
  await expect(page.getByTestId("focus-new-content")).toBeVisible();
  expect(await scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  // 长时间收托盘（≥ 1 小时）：唤回直接采用最新第一页并回到顶部，不留新内容提示。
  await page.evaluate((row) => {
    const host = (window as any).__mockHost;
    host.state.focus.articles.unshift(row);
    host.emit("window:restored", { dirty_feeds: true, dirty_status: false, hidden_ms: 60 * 60_000 });
  }, { ...fixture.focus.articles[0], id: 901, title: "Arrived while in the tray" });
  await expect(page.getByRole("article", { name: "Arrived while in the tray", exact: true })).toBeVisible();
  await expect(scroll).toHaveJSProperty("scrollTop", 0);
  await expect(page.getByTestId("focus-new-content")).toHaveCount(0);

  // 设置里显示记住的选择，可以改回「每次询问」。
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settingsTab(settings.getByRole("navigation", { name: "设置分类" }), "advanced").click();
  const choices = settings.getByRole("region", { name: "窗口" }).locator(".chip-btn");
  await expect(choices).toHaveCount(3);
  await expect(choices.nth(1)).toHaveAttribute("aria-pressed", "true");
  await choices.nth(0).click();
  await expect(choices.nth(0)).toHaveAttribute("aria-pressed", "true");
});

test("presence gates exposures while hidden and before-exit flushes the active reading session", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 560 });
  const fixture = readerReturnFixture(12);
  await installMockHost(page, { focus: fixture.focus, reader: fixture.readers[fixture.focus.articles[0].id] });
  await page.goto("/");
  await expect(page.getByRole("article").first()).toBeVisible();

  // 立即告知宿主窗口已最小化：即便文档仍为 visible，停留超过 1 秒也不得产生曝光。
  await page.evaluate(() => {
    const host = (window as any).__mockHost;
    host.window.presence = "minimized";
    host.emit("window:presence", "minimized");
  });
  await page.waitForTimeout(1300);
  await page.evaluate(() => {
    const host = (window as any).__mockHost;
    host.window.presence = "tray";
    host.emit("window:presence", "tray");
  });
  await page.waitForTimeout(200);
  const exposuresWhileHidden = await page.evaluate(() => ((window as any).__mockHost.signals?.exposures ?? []).length);
  expect(exposuresWhileHidden).toBe(0);

  // 恢复可见并打开第一篇，随后触发宿主退出前握手：应以 close 结束会话、写出信号并回执 window_exit_ready。
  await page.evaluate(() => {
    const host = (window as any).__mockHost;
    host.window.presence = "shown";
    host.emit("window:presence", "shown");
  });
  await page.getByRole("article").first().click();
  await expect(page.locator(".drawer.reader")).toBeVisible();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    (window as any).__mockHost.emit("app:before-exit", null);
  });
  await expect.poll(async () => (await hostWindow(page)).exitReady).toBe(1);
  const endedBy = await page.evaluate(() => {
    const sessions = (window as any).__mockHost.signals?.sessions ?? [];
    return sessions.at(-1)?.ended_by ?? null;
  });
  expect(endedBy).toBe("close");
});
