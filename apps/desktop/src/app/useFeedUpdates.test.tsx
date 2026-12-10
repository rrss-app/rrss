import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../App";
import type { FocusSession } from "../features/focus";
import type { FeedsSession } from "../features/feeds";
import type { SchedulerSnapshot } from "../bindings";
import { createApiStub, type ApiStub } from "../test/api";
import { createEventStub, type EventStub } from "../test/events";
import { click, clickText, handleShellReads } from "../test/fixtures/shell";
import { createReactHarness } from "../test/react";
import { LONG_TRAY_RESTORE_MS, useFeedUpdates } from "./useFeedUpdates";

const box = vi.hoisted(() => ({ stub: null as ApiStub | null, events: null as EventStub | null }));
vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  const api = await import("../test/api");
  const events = await import("../test/events");
  return { ...actual, api: api.createApiProxy(() => box.stub), ...events.eventListenerExports(() => box.events) };
});

const harness = createReactHarness();
const win = window as Window & { __TAURI_INTERNALS__?: unknown };
afterEach(() => {
  harness.cleanup();
  vi.restoreAllMocks();
  delete win.__TAURI_INTERNALS__;
  box.stub?.assertNoUnexpectedCalls();
});

it("reports paused refresh in the existing notice and retries after connectivity returns", async () => {
  win.__TAURI_INTERNALS__ = {};
  box.stub = createApiStub();
  box.events = createEventStub();
  handleShellReads(box.stub);
  let available = false;
  let operation = 0;
  let snapshot: SchedulerSnapshot = {
    run_id: "network-run", version: 1, stopped: false, operations: [],
    background: [], background_requested: 0, background_completed: 0,
    feed_pause: { code: "feed_network_unavailable", detail: "" },
  };
  box.stub.handle("schedulerStatus", () => snapshot);
  box.stub.handle("refresh", () => {
    const id = ++operation;
    snapshot = {
      ...snapshot, version: snapshot.version + 1, feed_pause: available ? null : snapshot.feed_pause,
      operations: [{ id, target: 3, completed: 3, inserted: available ? 1 : 0,
        failed: 0, failed_feeds: [], deleted: 0, skipped: available ? 0 : 3,
        done: true, error: available ? null : snapshot.feed_pause }],
    };
    return { run_id: snapshot.run_id, operation_id: id };
  });
  const { host } = harness.mount(<App />);
  await harness.flush();
  const refresh = host.querySelector<HTMLButtonElement>('button[aria-label="刷新"]')!;
  click(refresh);
  await harness.flush();
  await harness.flush();
  expect(refresh.disabled).toBe(false);
  expect(snapshot.operations[0].skipped).toBe(3);
  available = true;
  clickText(host, "重试");
  await harness.flush();
  await harness.flush();
  expect(refresh.disabled).toBe(false);
  expect(snapshot.operations[0].skipped).toBe(0);
  expect(snapshot.operations[0].inserted).toBe(1);
  expect(snapshot.feed_pause).toBeNull();
});

it("handles tray restore by hidden duration and dirty flags through a single sync path", async () => {
  win.__TAURI_INTERNALS__ = {};
  box.stub = createApiStub();
  box.events = createEventStub();
  box.stub.handle("feeds", () => ({ folders: [], uncategorized: [], folder_combo: [] }));
  let statusReads = 0;
  box.stub.handle("schedulerStatus", () => {
    statusReads += 1;
    return {
      run_id: "tray-run", version: statusReads, stopped: false, operations: [],
      background: [], background_requested: 0, background_completed: 0, feed_pause: null,
    };
  });

  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const focus = {
    backgroundChanged: vi.fn().mockResolvedValue(undefined),
    adoptLatest: vi.fn().mockResolvedValue(undefined),
  } as unknown as FocusSession;
  const column = {
    backgroundChanged: vi.fn().mockResolvedValue(undefined),
    adoptLatest: vi.fn().mockResolvedValue(undefined),
  } as unknown as FocusSession;
  const feeds = {
    invalidate: vi.fn().mockResolvedValue(undefined),
  } as unknown as FeedsSession;

  function Harness() {
    useFeedUpdates(queries, focus, column, feeds, false, vi.fn());
    return null;
  }

  harness.mount(<Harness />);
  await harness.flush();
  // Drain the initial onFeedUpdated bootstrap timer before checking tray restore transitions.
  await new Promise((resolve) => setTimeout(resolve, 130));
  await harness.flush();
  vi.mocked(focus.backgroundChanged).mockClear();
  vi.mocked(focus.adoptLatest).mockClear();
  vi.mocked(feeds.invalidate).mockClear();
  const statusAfterMount = statusReads;

  // Short clean restore (< 1h, !dirty_feeds, !dirty_status): zero list or status sync.
  box.events.emit("window:restored", { dirty_feeds: false, dirty_status: false, hidden_ms: 5 * 60_000 });
  await harness.flush();
  expect(focus.backgroundChanged).not.toHaveBeenCalled();
  expect(focus.adoptLatest).not.toHaveBeenCalled();
  expect(feeds.invalidate).not.toHaveBeenCalled();
  expect(statusReads).toBe(statusAfterMount);

  // Short dirty restore (< 1h, dirty_feeds, dirty_status): surface banner without auto-adopt, and refresh status.
  box.events.emit("window:restored", { dirty_feeds: true, dirty_status: true, hidden_ms: 15 * 60_000 });
  await harness.flush();
  await harness.flush();
  expect(focus.backgroundChanged).toHaveBeenCalledWith(expect.anything(), { autoAdopt: false });
  expect(focus.adoptLatest).not.toHaveBeenCalled();
  expect(feeds.invalidate).toHaveBeenCalledTimes(1);
  expect(statusReads).toBe(statusAfterMount + 1);

  // Long restore (>= 1h): adoptLatest directly (no banner).
  vi.mocked(focus.backgroundChanged).mockClear();
  box.events.emit("window:restored", { dirty_feeds: false, dirty_status: false, hidden_ms: LONG_TRAY_RESTORE_MS });
  await harness.flush();
  await harness.flush();
  expect(focus.adoptLatest).toHaveBeenCalledTimes(1);
  expect(focus.backgroundChanged).not.toHaveBeenCalled();
});
