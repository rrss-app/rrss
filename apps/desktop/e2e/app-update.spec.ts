import { expect, test, type Page } from "@playwright/test";
import { installMockHost } from "./mockHost";

// 应用新版本：「关于」里手动检查、跳过、重查与前往发布页；自动检查推送后提示一次并清掉旧失败态。

const hostArgs = (page: Page, command: string) =>
  page.evaluate((name) => (window as any).__mockHost.args[name] ?? null, command);

test("manual check in About supports skipping, re-checking a newer release, and opening its page", async ({ page }) => {
  await installMockHost(page);
  await page.goto("/");
  await page.evaluate(() => { (window as any).__mockHost.appUpdate.remote = "0.6.0"; });
  const dot = page.locator(".sidebar-foot .sidebar-update-dot");

  await page.locator(".sidebar .brand").click();
  const row = page.getByRole("dialog").locator(".about-version");
  await expect(row).toContainText("0.5.3");
  await expect(row).not.toHaveAttribute("data-available");

  await row.locator(".about-version-action").click();
  await expect(row).toHaveAttribute("data-available", "");
  await expect(row.getByRole("status")).toContainText("0.6.0");
  await expect(dot).toHaveCount(1);

  await row.locator(".about-version-skip").click();
  await expect(row.locator(".about-version-skip")).toHaveCount(0);
  await expect(dot).toHaveCount(0);
  expect(await hostArgs(page, "skip_app_update")).toMatchObject({ version: "0.6.0" });

  await page.evaluate(() => { (window as any).__mockHost.appUpdate.remote = "0.6.1"; });
  await row.locator(".about-version-check").click();
  await expect(row.getByRole("status")).toContainText("0.6.1");
  await expect(dot).toHaveCount(1);

  await row.locator(".about-version-action").click();
  await expect.poll(() => hostArgs(page, "plugin:opener|open_url"))
    .toMatchObject({ url: "https://code.example/rrss/releases/tag/v0.6.1" });
});

test("a scheduled discovery shows a notice and the sidebar dot until the version is skipped", async ({ page }) => {
  await installMockHost(page);
  await page.goto("/");
  const dot = page.locator(".sidebar-foot .sidebar-update-dot");
  await expect(page.locator(".sidebar-foot")).toBeVisible();
  await expect(dot).toHaveCount(0);

  await page.evaluate(() => {
    const host = (window as any).__mockHost;
    host.appUpdate.view = {
      ...host.appUpdate.view, latest: "0.6.0", available: true, checked_at: Date.now(),
      url: "https://code.example/rrss/releases/tag/v0.6.0",
    };
    host.emit("app:update", host.appUpdate.view);
  });
  const toast = page.locator(".toast");
  await expect(toast).toContainText("0.6.0");
  await expect(dot).toBeVisible();

  await toast.locator(".toast-secondary").click();
  await expect(dot).toHaveCount(0);
  expect(await hostArgs(page, "skip_app_update")).toMatchObject({ version: "0.6.0" });
});

test("a scheduled discovery clears a previous manual check failure in About", async ({ page }) => {
  await installMockHost(page);
  await page.goto("/");
  await page.evaluate(() => {
    (window as any).__mockHost.appUpdate.error = { code: "network_http", params: { status: 503, message: "http" }, detail: "" };
  });

  await page.locator(".sidebar .brand").click();
  const row = page.getByRole("dialog").locator(".about-version");
  await row.locator(".about-version-action").click();
  await expect(row).not.toHaveAttribute("data-available");
  await expect(row.getByRole("status")).toContainText("503");

  await page.evaluate(() => {
    const host = (window as any).__mockHost;
    host.appUpdate.error = null;
    host.appUpdate.view = {
      ...host.appUpdate.view, latest: "0.6.0", available: true, skipped: false, checked_at: Date.now(),
      url: "https://code.example/rrss/releases/tag/v0.6.0",
    };
    host.emit("app:update", host.appUpdate.view);
  });
  await expect(row).toHaveAttribute("data-available", "");
  await expect(row.getByRole("status")).toContainText("0.6.0");
  await row.locator(".about-version-action").click();
  await expect.poll(() => hostArgs(page, "plugin:opener|open_url"))
    .toMatchObject({ url: "https://code.example/rrss/releases/tag/v0.6.0" });
});

test("a withdrawn release clears the notice, dot and download action", async ({ page }) => {
  await installMockHost(page);
  await page.goto("/");
  await page.locator(".sidebar .brand").click();
  const row = page.getByRole("dialog").locator(".about-version");
  const dot = page.locator(".sidebar-foot .sidebar-update-dot");
  await expect(row).toBeVisible();
  await page.evaluate(() => {
    const host = (window as any).__mockHost;
    host.appUpdate.view = {
      ...host.appUpdate.view, available: true, latest: "0.6.0", checked_at: Date.now(),
      url: "https://code.example/rrss/releases/tag/0.6.0",
    };
    host.emit("app:update", host.appUpdate.view);
  });
  await expect(row).toHaveAttribute("data-available", "");
  await expect(page.locator(".toast-secondary")).toBeVisible();
  await expect(dot).toHaveCount(1);

  await page.evaluate(() => {
    const host = (window as any).__mockHost;
    host.appUpdate.view = {
      ...host.appUpdate.view, available: false, latest: null, checked_at: Date.now(),
      url: "https://code.example/rrss/releases/latest",
    };
    host.emit("app:update", host.appUpdate.view);
  });
  await expect(row).not.toHaveAttribute("data-available");
  await expect(row.locator(".about-version-skip")).toHaveCount(0);
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect(dot).toHaveCount(0);
});

test("a failed skip is visible and can be retried from About", async ({ page }) => {
  await installMockHost(page);
  await page.goto("/");
  const dot = page.locator(".sidebar-foot .sidebar-update-dot");
  await expect(page.locator(".sidebar-foot")).toBeVisible();
  await page.evaluate(() => {
    const host = (window as any).__mockHost;
    host.appUpdate.skipError = { code: "database_busy", params: {}, detail: "" };
    host.appUpdate.view = {
      ...host.appUpdate.view, available: true, latest: "0.6.0", checked_at: Date.now(),
      url: "https://code.example/rrss/releases/tag/v0.6.0",
    };
    host.emit("app:update", host.appUpdate.view);
  });
  await page.locator(".toast-secondary").click();
  const failure = page.locator(".toast:not([data-leaving])").filter({ hasNot: page.locator(".toast-secondary") });
  await expect(failure).toBeVisible();
  await expect(dot).toHaveCount(1);
  await failure.locator(".toast-dismiss").click();
  await expect(page.locator(".toast")).toHaveCount(0);
  await page.locator(".sidebar .brand").click();
  const skip = page.locator(".about-version-skip");
  await skip.click();
  await expect(failure).toBeVisible();
  await expect(skip).toBeEnabled();

  await page.evaluate(() => { (window as any).__mockHost.appUpdate.skipError = null; });
  await skip.click();
  await expect(skip).toHaveCount(0);
  await expect(dot).toHaveCount(0);
  await expect(failure).toHaveCount(0);
});
