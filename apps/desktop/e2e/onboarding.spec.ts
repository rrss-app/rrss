import { test, expect } from "./fixtures";
import { installMockHost, MOCK_FOCUS } from "./mockHost";
import { shot } from "./shots";

// 初次使用：没有订阅时焦点页本身就是加订阅的地方。主路径是粘贴网址 → 候选 → 订阅 → 首次抓取 → 文章出现，
// 清单收成横幅；全部退订后回到空库版面。按角色、测试 id 与结构断言，不断言文案。

const EMPTY_FOCUS = { ...MOCK_FOCUS, articles: [], digest_banner: "", digest_lede: "" };
const SITE = "https://estuary.example";
const FEED = "https://estuary.example/rss";

test("an empty library subscribes from the focus page and fills in after the first fetch", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await installMockHost(page, {
    feeds: { folders: [], uncategorized: [], folder_combo: [] },
    focus: EMPTY_FOCUS,
    // 还没连模型：订阅后清单还剩一项，收成横幅。
    ai: { providers: [] },
    discover: { [SITE]: { kind: "candidates", candidates: [
      { url: FEED, title: "Estuary Field Notes", feed_type: "rss", updated_at: Date.now() - 86_400_000, entry_count: 30, sample_titles: ["Measuring the same bridge twice"], subscribed: false },
      { url: "https://estuary.example/comments.xml", title: "Estuary Field Notes · Comments", feed_type: "atom", updated_at: null, entry_count: 50, sample_titles: [], subscribed: false },
    ] } },
  });
  await page.goto("/");
  const welcome = page.getByTestId("focus-welcome");
  await expect(welcome).toBeVisible();
  // 空库时顶栏的筛选与操作按钮不显示。
  await expect(page.locator(".focus > .toolbar button")).toHaveCount(0);
  await expect(welcome.getByTestId("setup-checklist")).toBeVisible();

  await welcome.locator(".add-feed-field input").fill(SITE);
  await welcome.locator(".add-feed-finder").getByRole("button").click();
  const candidates = welcome.locator(".add-feed-cand");
  await expect(candidates).toHaveCount(2);
  await expect(candidates.nth(0).getByRole("checkbox")).toBeChecked();
  await expect(candidates.nth(1).getByRole("checkbox")).not.toBeChecked();
  for (const width of [1280, 560]) {
    await page.setViewportSize({ width, height: 860 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      expect(await page.getByTestId("focus-scroll").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await shot(page, `../../test-results/onboarding/empty-${width}-${theme}.png`);
    }
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });

  await welcome.getByTestId("add-feed-subscribe").click();
  await expect(welcome).toHaveCount(0);
  await expect(page.getByTestId("focus-first-fetch")).toBeVisible();
  await expect(page.getByTestId("setup-checklist-banner")).toBeVisible();
  await expect(page.locator(".focus > .toolbar button").first()).toBeVisible();
  expect(await page.evaluate(() => (window as any).__mockHost.args.add_feed)).toMatchObject({ url: "https://estuary.example/rss" });
  await shot(page, "../../test-results/onboarding/first-fetch-1280-light.png");

  // 首次抓取完成：文章排进来，进度横幅消失，第一次的提示出现。
  const article = { ...MOCK_FOCUS.articles.find(row => row.row_kind === 0)!, id: 9101, title: "Measuring the same bridge twice", feed_id: 1, feed_title: "Estuary Field Notes", read: false };
  await page.evaluate(article => {
    const host = (window as any).__mockHost;
    const [feed] = host.state.feeds.uncategorized;
    feed.title = "Estuary Field Notes"; feed.last_fetched_at = Date.now(); feed.empty = false;
    host.state.focus = { ...host.state.focus, articles: [article] };
    host.emit("feed:updated", { run_id: "first", feed_id: feed.id, generation: null, status: "completed", inserted: 1, error: null, derived_degraded: false });
  }, article);
  await expect(page.getByText("Measuring the same bridge twice", { exact: true }).first()).toBeVisible();
  await expect(page.getByTestId("focus-first-fetch")).toHaveCount(0);
  await expect(page.getByTestId("focus-first-tip")).toBeVisible();
  await shot(page, "../../test-results/onboarding/filled-1280-light.png");

  // 全部退订后回到空库版面：在「设置 → 订阅」退订最后一个源（退订连同文章一起删掉，由模拟宿主的数据代替）。
  await page.evaluate(() => {
    const host = (window as any).__mockHost;
    host.state.feeds = { folders: [], uncategorized: [], folder_combo: [] };
    host.state.focus = { ...host.state.focus, articles: [] };
  });
  await page.locator(".sidebar-foot button").first().click();
  await page.locator(".subscribe-pane .feed-row .btn.danger").first().click();
  await page.locator("[data-confirm-ok]").click();
  await expect(page.locator(".subscribe-pane .feed-row")).toHaveCount(0);
  await page.locator("[data-settings-back]").click();
  await expect(page.getByTestId("focus-welcome")).toBeVisible();
});

test("the sidebar entry opens the same panel as a dialog and explains a page without feeds", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await installMockHost(page, { discover: { "https://closed.example": { error: { kind: "no_feed" } } } });
  await page.goto("/");
  // 订阅栏「新建 → 添加订阅…」：主导航第二项进订阅视图，新建菜单的第二项。
  await page.locator(".sidebar .nav-item:not(.nav-column)").nth(1).click();
  await page.locator(".feeds-add").click();
  await page.getByRole("menu").getByRole("menuitem").nth(1).click();
  const dialog = page.locator(".add-feed-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".add-feed-field input")).toBeFocused();
  await dialog.locator(".add-feed-field input").fill("closed.example");
  await dialog.locator(".add-feed-field input").press("Enter");
  await expect(dialog.locator('[data-outcome="no_feed"]')).toBeVisible();
  await page.setViewportSize({ width: 560, height: 800 });
  await shot(page, "../../test-results/onboarding/dialog-no-feed-560.png");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // 点击遮罩也能关闭弹层，且文件夹菜单在弹层焦点陷阱里可用。
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.locator(".feeds-add").click();
  await page.getByRole("menu").getByRole("menuitem").nth(1).click();
  await expect(dialog).toBeVisible();
  await dialog.locator(".add-feed-field input").fill("https://estuary.example");
  await dialog.locator(".add-feed-field input").press("Enter");
  await expect(dialog.locator(".add-feed-cand")).toHaveCount(1);
  await dialog.locator(".add-feed-folder button").click();
  const menu = page.locator('[data-floating-menu]');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitemradio").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await page.locator(".settings-dialog-scrim").click({ position: { x: 8, y: 8 } });
  await expect(dialog).toHaveCount(0);
});
