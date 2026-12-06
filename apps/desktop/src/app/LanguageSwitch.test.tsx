import { act } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLanguage } from "../i18n";
import { api } from "../lib/api";
import { createSettingsSchema } from "../settings/registry";
import { createReactHarness } from "../test/react";
import { LanguageLine, LanguageSwitch } from "./LanguageSwitch";

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return { ...actual, api: { ...actual.api, settingsSchema: vi.fn(), setSetting: vi.fn(), uiLanguage: vi.fn() } };
});

const harness = createReactHarness();
let client: QueryClient;

describe("LanguageSwitch and LanguageLine", () => {
  beforeEach(async () => {
    client = new QueryClient();
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    notifyManager.setScheduler(queueMicrotask);
    vi.mocked(api.settingsSchema).mockResolvedValue(createSettingsSchema());
    vi.mocked(api.setSetting).mockImplementation(async (id, value) => ({ id, value }));
    vi.mocked(api.uiLanguage).mockResolvedValue({ setting: "en", language: "en" });
    await applyLanguage("zh-CN", "system");
  });
  afterEach(async () => {
    harness.cleanup();
    client.clear();
    notifyManager.setScheduler((callback) => setTimeout(callback, 0));
    await applyLanguage("zh-CN", "system");
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the selected language choice synchronized across LanguageLine and LanguageSwitch", async () => {
    const { host } = harness.mount(<QueryClientProvider client={client}>
      <LanguageLine />
      <LanguageSwitch />
    </QueryClientProvider>);
    await harness.flush();
    act(() => host.querySelector<HTMLButtonElement>(".focus-welcome-lang button")!.click());
    const lineItems = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitemradio"]')];
    expect(lineItems[0].getAttribute("aria-checked")).toBe("true");
    // 选第三个选项（English）。
    act(() => lineItems[2].click());
    await harness.flush();
    expect(api.setSetting).toHaveBeenCalledWith("ui_language", "en");

    // 设置导航的下拉菜单立刻同步到同一个选项。
    act(() => host.querySelector<HTMLButtonElement>(".settings-theme button")!.click());
    const switchItems = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitemradio"]')];
    expect(switchItems[2].getAttribute("aria-checked")).toBe("true");
    expect(switchItems[0].getAttribute("aria-checked")).toBe("false");
  });
});
