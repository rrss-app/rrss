import { act, useState } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type AiPage, type FeedTree, type PresetView, type RulesPage } from "../../lib/api";
import { i18n } from "../../i18n";
import { createSettingsSchema } from "../../settings/registry";
import { aiPageFixture, providerFixture, rulesPageFixture } from "../../test/fixtures/settings";
import { deferred } from "../../test/deferred";
import { createReactHarness } from "../../test/react";
import { FocusLedes, SetupChecklistReopen, useOnboardingSettings } from "./FocusOnboarding";

vi.mock("../../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api")>();
  return { ...actual, api: { ...actual.api, feeds: vi.fn(), settingsSchema: vi.fn(), setSetting: vi.fn(), rules: vi.fn(), ai: vi.fn(), applyPreset: vi.fn(), removePreset: vi.fn() } };
});

const harness = createReactHarness();
let client: QueryClient;
const TREE_WITH_FEED: FeedTree = {
  folders: [],
  uncategorized: [{
    id: 1, title: "Field Notes", url: "https://field.example/rss", icon_href: "", error: null, noisy: false, folder_id: 0,
    retention_days: null, interval_minutes: null, last_fetched_at: 1, next_fetch_at: null, limited_until: null, health: null, position: 0, empty: false,
  }],
  folder_combo: [],
};
const preset = (id: string, polarity: PresetView["polarity"], installed = false): PresetView =>
  ({ id, name: id, description: "", rule_count: 2, enabled_count: installed ? 2 : 0, installed, polarity });

function Ledes({ notify = () => {}, onConnectModel = () => {}, onManageModels = () => {}, reopenRevision = 0 }: {
  notify?: () => void; onConnectModel?: () => void; onManageModels?: () => void; reopenRevision?: number;
}) {
  const checklist = useOnboardingSettings(notify);
  return <FocusLedes checklist={checklist} firstFetch={null} feeds={2} articles notify={notify}
    reopenRevision={reopenRevision} onConnectModel={onConnectModel} onManageModels={onManageModels} onRulesChanged={() => {}} />;
}
const mount = (props?: Parameters<typeof Ledes>[0]) => harness.mount(<QueryClientProvider client={client}><Ledes {...props} /></QueryClientProvider>);
const done = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>(".setup-item")].map((item) => item.hasAttribute("data-done"));
const byTestId = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("setup checklist", () => {
  let settings = createSettingsSchema();
  beforeEach(() => {
    client = new QueryClient();
    settings = createSettingsSchema();
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    notifyManager.setScheduler(queueMicrotask);
    vi.mocked(api.feeds).mockResolvedValue(structuredClone(TREE_WITH_FEED));
    vi.mocked(api.settingsSchema).mockImplementation(async () => structuredClone(settings));
    vi.mocked(api.setSetting).mockImplementation(async (id, value) => {
      settings = { ...settings, values: settings.values.map((item) => item.id === id ? { id, value } : item) };
      return { id, value };
    });
    vi.mocked(api.rules).mockResolvedValue(rulesPageFixture({ presets: [preset("ads", "dislike"), preset("dev", "like")] }));
    vi.mocked(api.ai).mockResolvedValue(aiPageFixture());
  });
  afterEach(() => {
    harness.cleanup();
    client.clear();
    notifyManager.setScheduler((callback) => setTimeout(callback, 0));
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  it("derives each item from data and follows preset switches", async () => {
    const { host } = mount();
    await harness.flush();
    act(() => byTestId(host, "setup-checklist-banner")!.querySelector<HTMLButtonElement>(".focus-lede-cta")!.click());
    expect(done(host)).toEqual([true, false, false]);
    act(() => host.querySelector<HTMLButtonElement>('.setup-item[data-item="presets"] .setup-item-action button')!.click());
    const switches = [...host.querySelectorAll<HTMLButtonElement>('.setup-presets [role="switch"]')];
    expect(switches.map((item) => item.getAttribute("aria-label"))).toEqual(["ads", "dev"]);
    vi.mocked(api.applyPreset).mockResolvedValue(undefined);
    vi.mocked(api.rules).mockResolvedValue(rulesPageFixture({ presets: [preset("ads", "dislike", true), preset("dev", "like")] }));
    act(() => switches[0].click());
    await harness.flush();
    expect(api.applyPreset).toHaveBeenCalledWith("ads");
    expect(done(host)).toEqual([true, true, false]);
  });

  it("waits for rules and ai snapshots before showing the banner, avoiding a startup flash", async () => {
    const pendingRules = deferred<RulesPage>();
    const pendingAi = deferred<AiPage>();
    vi.mocked(api.rules).mockReturnValueOnce(pendingRules.promise);
    vi.mocked(api.ai).mockReturnValueOnce(pendingAi.promise);
    const { host } = mount();
    await harness.flush();
    expect(byTestId(host, "setup-checklist-banner")).toBeNull();
    pendingRules.resolve(rulesPageFixture({ presets: [preset("ads", "dislike", true)] }));
    pendingAi.resolve(aiPageFixture({ providers: [providerFixture()] }));
    await harness.flush();
    expect(byTestId(host, "setup-checklist-banner")).toBeNull();
    expect(byTestId(host, "setup-checklist")).toBeNull();
  });

  it("uses onConnectModel before a model is configured and onManageModels afterward", async () => {
    const onConnectModel = vi.fn();
    const onManageModels = vi.fn();
    const { host } = mount({ onConnectModel, onManageModels });
    await harness.flush();
    act(() => byTestId(host, "setup-checklist-banner")!.querySelector<HTMLButtonElement>(".focus-lede-cta")!.click());
    act(() => host.querySelector<HTMLButtonElement>('.setup-item[data-item="model"] .setup-item-action button')!.click());
    expect(onConnectModel).toHaveBeenCalledTimes(1);
    expect(onManageModels).not.toHaveBeenCalled();

    harness.cleanup();
    client.clear();
    vi.mocked(api.ai).mockResolvedValue(aiPageFixture({ providers: [providerFixture()] }));
    const next = mount({ onConnectModel, onManageModels });
    await harness.flush();
    act(() => byTestId(next.host, "setup-checklist-banner")!.querySelector<HTMLButtonElement>(".focus-lede-cta")!.click());
    act(() => next.host.querySelector<HTMLButtonElement>('.setup-item[data-item="model"] .setup-item-action button')!.click());
    expect(onManageModels).toHaveBeenCalledTimes(1);
    expect(onConnectModel).toHaveBeenCalledTimes(1);
  });

  it("hides with × and expands immediately when reopened from About", async () => {
    function Pair() {
      const [rev, setRev] = useState(0);
      return <>
        <Ledes reopenRevision={rev} />
        <SetupChecklistReopen onShown={() => setRev((n) => n + 1)} />
      </>;
    }
    const { host } = harness.mount(<QueryClientProvider client={client}><Pair /></QueryClientProvider>);
    await harness.flush();
    act(() => byTestId(host, "setup-checklist-banner")!.querySelector<HTMLButtonElement>(".focus-lede-close")!.click());
    await harness.flush();
    expect(api.setSetting).toHaveBeenCalledWith("setup_checklist_hidden", "1");
    expect(byTestId(host, "setup-checklist-banner")).toBeNull();
    const reopen = host.querySelector<HTMLButtonElement>(".about-checklist button")!;
    expect(reopen.disabled).toBe(false);
    act(() => reopen.click());
    await harness.flush();
    expect(api.setSetting).toHaveBeenLastCalledWith("setup_checklist_hidden", "0");
    expect(byTestId(host, "setup-checklist")).not.toBeNull();
    expect(reopen.disabled).toBe(true);
  });

  it("disables SetupChecklistReopen and reports allDone when every setup item is complete", async () => {
    settings = { ...settings, values: settings.values.map((item) => item.id === "setup_checklist_hidden" ? { id: item.id, value: "1" } : item) };
    vi.mocked(api.rules).mockResolvedValue(rulesPageFixture({ presets: [preset("ads", "dislike", true)] }));
    vi.mocked(api.ai).mockResolvedValue(aiPageFixture({ providers: [providerFixture()] }));
    const { host } = harness.mount(<QueryClientProvider client={client}><SetupChecklistReopen /></QueryClientProvider>);
    await harness.flush();
    expect(host.querySelector<HTMLButtonElement>(".about-checklist button")!.disabled).toBe(true);
    expect(host.querySelector(".about-checklist small")?.textContent).toBe(i18n.t("onboarding.about.allDone", { ns: "focus" }));
  });

  it("shows the first-article tip until it is dismissed", async () => {
    const { host } = mount();
    await harness.flush();
    const tip = byTestId(host, "focus-first-tip")!;
    act(() => tip.querySelector<HTMLButtonElement>("button")!.click());
    await harness.flush();
    expect(api.setSetting).toHaveBeenCalledWith("focus_first_tip", "0");
    expect(byTestId(host, "focus-first-tip")).toBeNull();
  });
});
