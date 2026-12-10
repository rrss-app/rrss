import { expect, test } from "./fixtures";
import { installMockHost, MOCK_FOCUS } from "./mockHost";
import { shot } from "./shots";
import type { RankReasonView } from "../src/bindings";

const lastArgs = (page: import("@playwright/test").Page, command: string) =>
  page.evaluate((name) => (window as any).__mockHost.args[name], command);

test("toolbar dropdowns use the shared menu, and the keyboard-selected row has no outline box", async ({ page }) => {
  await installMockHost(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByRole("article").first()).toBeVisible();
  const toolbar = page.locator(".toolbar");

  // 显示：多选菜单，点一项不关，写进注册表。
  await toolbar.getByRole("button", { name: "显示", exact: true }).click();
  const display = page.getByRole("menu", { name: "显示" });
  const cluster = display.getByRole("menuitemcheckbox", { name: "相近文章折叠" });
  const before = await cluster.getAttribute("aria-checked");
  await cluster.click();
  await expect(cluster).toHaveAttribute("aria-checked", before === "true" ? "false" : "true");
  expect(await lastArgs(page, "set_setting")).toMatchObject({ id: "cluster_group_enabled" });
  await page.keyboard.press("Escape");
  await expect(display).toHaveCount(0);

  // 选中行：没有描边框，版心外侧一条竖线。从阅读器返回后，当前篇成为选中行。
  const row = page.getByRole("article").first();
  await row.click();
  await expect(page.locator(".drawer.reader")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(row).toHaveClass(/focused/);
  await expect(row).toHaveCSS("outline-style", "none");
  expect(await row.evaluate((el) => getComputedStyle(el, "::before").width)).toBe("3px");
});

test("recommendation details default off, reveal ordinary reasons and keep spot checks blind", async ({ page }) => {
  const [first, second] = MOCK_FOCUS.articles;
  const reasons: RankReasonView[] = [
    { code: "rank_freshness", params: {}, points: -1 },
    { code: "rank_source", params: { habit: "read" }, points: 1 },
    { code: "rank_coverage", params: { count: 3 }, points: 2 },
    { code: "rank_affinity", params: { pattern: "Rust async" }, points: 2 },
  ];
  await installMockHost(page, { focus: { ...MOCK_FOCUS, articles: [
    { ...first, starred: true, noisy: true, rank_reasons: reasons },
    { ...second, spot_check: true, score: -10, noisy: true, interest_reason: first.interest_reason, rank_reasons: reasons },
  ] } });
  await page.goto("/");
  const ordinary = page.getByRole("article", { name: first.title, exact: true });
  const spot = page.getByRole("article", { name: second.title, exact: true });
  const tag = ordinary.locator(".meta-tag.learned");
  await expect(ordinary).toBeVisible();
  await expect(spot).toBeVisible();
  await expect(ordinary.locator(".score, .meta-tag.learned, .meta-tag.interest")).toHaveCount(0);
  await expect(ordinary.getByText("噪声源", { exact: true })).toHaveCount(0);
  await expect(ordinary.getByText("已收藏", { exact: true })).toBeVisible();
  await expect(spot.getByText("抽查", { exact: true })).toHaveCount(0);
  await expect(spot.locator(".score, .meta-tag.learned, .meta-tag.interest")).toHaveCount(0);
  await shot(page, "e2e/screenshots/r1-details-off.png");

  await page.locator(".toolbar").getByRole("button", { name: "显示", exact: true }).click();
  const display = page.getByRole("menu", { name: "显示" });
  const details = display.getByRole("menuitemcheckbox", { name: "推荐详情", exact: true });
  await expect(details).toHaveAttribute("aria-checked", "false");
  await expect(display.getByRole("menuitemcheckbox").last()).toHaveText("推荐详情");
  await details.click();
  await expect(details).toHaveAttribute("aria-checked", "true");
  expect(await lastArgs(page, "set_setting")).toMatchObject({ id: "focus_show_details", value: "1" });
  await expect(ordinary.locator(".score")).toHaveText("+12");
  await expect(ordinary.locator(".meta-tag.interest")).toHaveText("本地优先");
  await expect(ordinary.getByText("噪声源", { exact: true })).toBeVisible();
  await expect(tag).toHaveText("3 个来源同时报道");
  await expect(tag).toHaveAttribute("title", /你常看这个来源的文章/);
  await expect(tag).toHaveAttribute("title", /和你常读的『Rust async』相似/);
  await expect(spot.getByText("抽查", { exact: true })).toHaveAttribute("title", "随机抽回的一篇已隐藏文章，方便核对规则是否误拦");
  await expect(spot.locator(".score, .meta-tag.learned, .meta-tag.interest")).toHaveCount(0);
  await expect(spot.getByText("噪声源", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await shot(page, "e2e/screenshots/r1-details-on.png");

  await page.locator(".toolbar").getByRole("button", { name: "显示", exact: true }).click();
  const source = page.getByRole("menu", { name: "显示" }).getByRole("menuitemcheckbox", { name: "常读的源" });
  await expect(source).toHaveAttribute("aria-checked", "true");
  await source.click();
  await expect(source).toHaveAttribute("aria-checked", "false");
  expect(await lastArgs(page, "set_setting")).toMatchObject({ id: "rank_source_enabled", value: "0" });
  const affinity = page.getByRole("menu", { name: "显示" }).getByRole("menuitemcheckbox", { name: "和常读文章相似" });
  await expect(affinity).toHaveAttribute("aria-checked", "true");
  await affinity.click();
  await expect(affinity).toHaveAttribute("aria-checked", "false");
  expect(await lastArgs(page, "set_setting")).toMatchObject({ id: "rank_affinity_enabled", value: "0" });
  await details.click();
  await expect(details).toHaveAttribute("aria-checked", "false");
  expect(await lastArgs(page, "set_setting")).toMatchObject({ id: "focus_show_details", value: "0" });
  await expect(ordinary.locator(".score, .meta-tag.learned, .meta-tag.interest")).toHaveCount(0);
  await expect(spot.getByText("抽查", { exact: true })).toHaveCount(0);
  await expect(ordinary.getByText("已收藏", { exact: true })).toBeVisible();
});

test("fitted model defaults off, persists both toggles and reloads the focus list", async ({ page }) => {
  const [first, second] = MOCK_FOCUS.articles;
  await installMockHost(page, { systemLanguage: "en", focus: { ...MOCK_FOCUS, articles: [first, second] } });
  await page.goto("/");
  const rows = page.getByRole("article");
  await expect(rows.first()).toHaveAttribute("aria-label", first.title);
  await page.locator(".toolbar").getByRole("button", { name: "View", exact: true }).click();
  const fitted = page.getByRole("menu", { name: "View" })
    .getByRole("menuitemcheckbox", { name: "Personalized ranking model (experimental)", exact: true });
  await expect(fitted).toHaveAttribute("aria-checked", "false");
  for (const [enabled, title] of [[true, second.title], [false, first.title]] as const) {
    // Only a fresh focus_stream response can reveal this changed order.
    await page.evaluate(() => (window as any).__mockHost.state.focus.articles.reverse());
    await fitted.click();
    await expect(fitted).toHaveAttribute("aria-checked", String(enabled));
    expect(await lastArgs(page, "set_setting")).toEqual({ id: "rank_fitted_enabled", value: enabled ? "1" : "0" });
    const saved = await page.evaluate(() => (window as any).__mockHost.state.settings.values
      .find((setting: { id: string }) => setting.id === "rank_fitted_enabled").value);
    expect(saved).toBe(enabled ? "1" : "0");
    await expect(rows.first()).toHaveAttribute("aria-label", title);
  }
});

test("tool labels collapse to icons only while the toolbar would otherwise wrap, and come back when it widens", async ({ page }) => {
  // 英文在默认窗口宽度下放不下标签；按实测宽度收起，不按固定断点。
  await installMockHost(page, { systemLanguage: "en" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByRole("article").first()).toBeVisible();
  const toolbar = page.locator(".focus > .toolbar");
  const labels = toolbar.locator(".tool-label");
  // 竖向区间与上一项重叠就算同一行。
  const rows = () => toolbar.evaluate((bar) => [...bar.children].map((el) => el.getBoundingClientRect()).filter((box) => box.height)
    .reduce((acc, box) => box.top >= acc.bottom - 1 ? { rows: acc.rows + 1, bottom: box.bottom } : { ...acc, bottom: Math.max(acc.bottom, box.bottom) }, { rows: 0, bottom: -Infinity }).rows);

  await expect(labels.first()).toBeHidden();
  expect(await rows()).toBe(1);
  await page.setViewportSize({ width: 1800, height: 800 });
  await expect(labels.first()).toBeVisible();
  expect(await rows()).toBe(1);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(labels.first()).toBeHidden();
  expect(await rows()).toBe(1);
});
