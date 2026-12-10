import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import * as windowControlsModule from "../app/WindowControls";
import type { FeedTree, FeedUpdated, FeedsPage } from "../bindings";
import { createApiStub, type ApiStub } from "./api";
import { createEventStub, type EventStub } from "./events";
import { click, handleShellReads } from "./fixtures/shell";
import { TWO_ARTICLE_PAGE, focusRow } from "./fixtures/reader";
import { createReactHarness } from "./react";

const box = vi.hoisted(() => ({ stub: null as ApiStub | null, events: null as EventStub | null }));

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  const api = await import("./api");
  const events = await import("./events");
  return { ...actual, api: api.createApiProxy(() => box.stub), ...events.eventListenerExports(() => box.events) };
});

const FEED_EVENT: FeedUpdated = {
  run_id: "r1", generation: 1, status: "done", derived_degraded: false, feed_id: 1, inserted: 1, error: null,
};

function feedTree(fetchedAt: number): FeedTree {
  return {
    folders: [],
    uncategorized: [{
      id: 1, title: "Example Feed", icon_href: "", url: "https://feed.example/rss",
      error: null, noisy: false, folder_id: 0, retention_days: null, interval_minutes: null,
      last_fetched_at: fetchedAt, next_fetch_at: null, limited_until: null, health: null, position: 0, empty: false,
    }],
    folder_combo: [],
  };
}

describe("P1-A shell scheduling and render isolation guards", () => {
  const harness = createReactHarness();
  const win = window as Window & { __TAURI_INTERNALS__?: unknown };

  afterEach(() => {
    harness.cleanup();
    vi.restoreAllMocks();
    delete win.__TAURI_INTERNALS__;
    box.stub?.assertNoUnexpectedCalls();
  });

  function installBase(onFeeds?: () => FeedTree, onFeedsPage?: () => FeedsPage) {
    win.__TAURI_INTERNALS__ = {};
    const stub = createApiStub();
    const events = createEventStub();
    handleShellReads(stub, TWO_ARTICLE_PAGE);
    if (onFeeds) stub.handle("feeds", onFeeds);
    if (onFeedsPage) stub.handle("feedsPage", onFeedsPage);
    box.stub = stub;
    box.events = events;
    return { stub, events };
  }

  it("does not re-render DesktopShell or prefetch settings pages on startup and background feed updates", async () => {
    let fetchTick = 1000;
    const { stub, events } = installBase(() => feedTree(fetchTick++));
    const shellChild = vi.spyOn(windowControlsModule, "WindowControls");
    const clock = harness.useClock();

    harness.mount(<App />);
    // Let initial boot + useFeedUpdates bootstrap flush finish, and cross the old 800ms prefetch window.
    await clock.advance(1_500);
    await harness.flush();

    // Unopened settings tabs must not be prefetched on startup.
    for (const method of ["memory", "translatePage", "pi", "diagnostics", "siteRulesPage", "retentionPage", "backupPage"] as const) {
      expect(stub.callCount(method), method).toBe(0);
    }

    // Multiple background feed updates with fresh last_fetched_at must cause zero DesktopShell re-renders.
    shellChild.mockClear();
    for (let i = 0; i < 3; i += 1) {
      act(() => { events.emit("feed:updated", { ...FEED_EVENT, generation: i + 2 }); });
      await clock.advance(200);
      await harness.flush();
    }
    expect(shellChild).not.toHaveBeenCalled();
  });

  it("defers background feedsPage IPC for inactive FeedsScreen and catches up once when reactivated", async () => {
    let fetchTick = 2000;
    const { stub, events } = installBase(
      () => feedTree(fetchTick++),
      () => ({ articles: [focusRow(1, "Item 1")], has_more: false, next_cursor: null, hidden_count: 0, scope: "all" }),
    );
    const clock = harness.useClock();
    const { host } = harness.mount(<App />);
    await clock.advance(300);
    await harness.flush();

    // Direct child nav buttons (excluding column add button) are [focus, feeds, digest, chat].
    const feedsNav = host.querySelectorAll<HTMLButtonElement>("nav > button.nav-item:not(.nav-column)")[1]!;
    click(feedsNav);
    await clock.advance(200);
    await harness.flush();
    expect(stub.callCount("feedsPage")).toBeGreaterThan(0);

    // While Feeds is active, background feed updates refresh feedsPage.
    const feedsWhileInFeeds = stub.callCount("feedsPage");
    act(() => { events.emit("feed:updated", { ...FEED_EVENT, generation: 10 }); });
    await clock.advance(200);
    await harness.flush();
    expect(stub.callCount("feedsPage")).toBeGreaterThan(feedsWhileInFeeds);

    // Return to Focus: Feeds becomes inactive.
    const backBtn = host.querySelector<HTMLButtonElement>(".sidebar .feeds-back")!;
    click(backBtn);
    await clock.advance(200);
    await harness.flush();

    // While Focus is active and Feeds is hidden, background feed updates must not call feedsPage.
    const feedsBeforeBg = stub.callCount("feedsPage");
    const countsBeforeBg = stub.callCount("feedCounts");
    act(() => { events.emit("feed:updated", { ...FEED_EVENT, generation: 11 }); });
    await clock.advance(200);
    await harness.flush();
    expect(stub.callCount("feedsPage")).toBe(feedsBeforeBg);
    expect(stub.callCount("feedCounts")).toBeGreaterThan(countsBeforeBg);

    // Switch back to Feeds: catches up once.
    const feedsBtnAgain = host.querySelectorAll<HTMLButtonElement>("nav > button.nav-item:not(.nav-column)")[1]!;
    click(feedsBtnAgain);
    await clock.advance(200);
    await harness.flush();
    expect(stub.callCount("feedsPage")).toBe(feedsBeforeBg + 1);
  });
});
