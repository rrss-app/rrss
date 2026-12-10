import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiStub, type ApiStub } from "../test/api";
import { createEventStub, type EventStub } from "../test/events";

const box = vi.hoisted(() => ({ stub: null as ApiStub | null, events: null as EventStub | null }));

vi.mock("./api", async () => {
  const actual = await vi.importActual<typeof import("./api")>("./api");
  const api = await import("../test/api");
  const events = await import("../test/events");
  return { ...actual, api: api.createApiProxy(() => box.stub), ...events.eventListenerExports(() => box.events) };
});

import type { ReadSessionRecord } from "./signals";
let signals: typeof import("./signals");
let presence: typeof import("./presence");
let beforeExit: typeof import("./beforeExit");

const session = (articleId: number): ReadSessionRecord => ({
  article_id: articleId, opened_at: 300, active_ms: 2, idle_ms: 0, read_chars: 3, skimmed_chars: 0, total_chars: 3,
  max_block: 1, reached_end: true, translated: false, ended_by: "back", via: "focus",
});

describe("signals", () => {
  let stub: ApiStub;
  beforeEach(async () => {
    vi.resetModules();
    signals = await import("./signals");
    presence = await import("./presence");
    beforeExit = await import("./beforeExit");
    presence.resetPresenceForTest();
    stub = createApiStub();
    box.stub = stub;
    box.events = createEventStub();
  });
  afterEach(() => {
    presence?.resetPresenceForTest();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("does not write before start", async () => {
    vi.useFakeTimers();
    signals.trackEvent(1, "open");
    await vi.advanceTimersByTimeAsync(60_000);
    stub.assertNoUnexpectedCalls();
    expect(stub.calls).toHaveLength(0);
  });

  it("writes exposures first and links events and sessions to their exposure", async () => {
    const order: string[] = [];
    stub.handle("recordExposures", (rows) => { order.push("exposures"); return rows.map((row) => row.article_id * 10); });
    let events: unknown[] = [];
    let sessions: unknown[] = [];
    stub.handle("recordArticleEvents", (rows) => { order.push("events"); events = rows; return rows.length; });
    stub.handle("recordReadSessions", (rows) => { order.push("sessions"); sessions = rows; return rows.length; });
    signals.trackExposure(1, "focus", 0, 100);
    signals.trackExposure(1, "focus", 5, 200);
    signals.trackEvent(1, "open", 300);
    signals.trackEvent(2, "star", 400);
    signals.trackReadSession(session(1));
    await signals.flushSignals();
    expect(order).toEqual(["exposures", "events", "sessions"]);
    expect(stub.callCount("recordExposures")).toBe(1);
    expect(events).toEqual([
      { article_id: 1, kind: "open", at: 300, exposure_id: 10 },
      { article_id: 2, kind: "star", at: 400, exposure_id: null },
    ]);
    expect(sessions).toEqual([{ ...session(1), exposure_id: 10 }]);
  });

  it("rotates UTC sessions across seven resident days and deduplicates across surfaces within each day", async () => {
    vi.useFakeTimers({ now: Date.UTC(2024, 0, 1) });
    const seen: Array<{ article_id: number; session_id: string; variant: string }> = [];
    stub.handle("recordExposures", (rows) => { seen.push(...rows); return rows.map(() => 1); });
    for (let day = 0; day < 7; day++) {
      const id = signals.currentExposureSession();
      signals.trackExposure(1, "focus", 0);
      signals.trackExposure(1, "search", 2);
      signals.trackExposure(day + 2, "focus", 1);
      expect(signals.currentExposureSession(Date.now() + 60_000)).toBe(id);
      await signals.flushSignals();
      await vi.advanceTimersByTimeAsync(86_400_000);
    }
    expect(seen.filter(row => row.article_id === 1)).toHaveLength(7);
    expect(seen).toHaveLength(14);
    expect(new Set(seen.map((row) => row.session_id)).size).toBe(7);
    expect(seen.every((row) => row.variant === "baseline")).toBe(true);
  });

  it("binds queued exposures to their session before a batch spanning midnight is written", async () => {
    vi.useFakeTimers({ now: Date.UTC(2024, 0, 1, 23, 59, 59) });
    let ids: string[] = [];
    stub.handle("recordExposures", rows => { ids = rows.map(row => row.session_id); return [11, 22]; });
    const first = signals.currentExposureSession();
    signals.trackExposure(1, "focus", 0);
    vi.setSystemTime(Date.now() + 1000);
    const second = signals.currentExposureSession();
    signals.trackExposure(1, "focus", 0);
    await signals.flushSignals();
    expect(first).not.toBe(second);
    expect(ids).toEqual([first, second]);
  });

  it("keeps late exposure responses and pending actions attached to their original session", async () => {
    vi.useFakeTimers({ now: Date.UTC(2024, 0, 1) });
    signals.currentExposureSession();
    const pending = stub.deferNext("recordExposures");
    const links: Array<number | null> = [];
    const readLinks: Array<number | null> = [];
    const openedAt = Date.now();
    stub.handle("recordExposures", () => [22]);
    stub.handle("recordArticleEvents", rows => { links.push(...rows.map(row => row.exposure_id)); return rows.length; });
    stub.handle("recordReadSessions", rows => { readLinks.push(...rows.map(row => row.exposure_id)); return rows.length; });
    signals.trackExposure(1, "focus", 0);
    signals.trackEvent(1, "open");
    signals.trackReadSession({ ...session(1), opened_at: openedAt });
    const oldFlush = signals.flushSignals();
    vi.setSystemTime(Date.now() + 86_400_000);
    signals.currentExposureSession();
    signals.trackExposure(1, "focus", 0);
    signals.trackEvent(1, "star");
    signals.trackReadSession({ ...session(1), opened_at: openedAt });
    signals.trackReadSession({ ...session(1), opened_at: Date.now() });
    pending.resolve([11]);
    await oldFlush;
    // The old response must not become today's link, even before today's exposure is written.
    signals.trackEvent(1, "up");
    await signals.flushSignals();
    expect(links).toEqual([11, 22, 22]);
    expect(readLinks).toEqual([11, 11, 22]);
  });

  it("links cross-day reading to the latest exposure before opening, including pending writes", async () => {
    vi.useFakeTimers({ now: Date.UTC(2024, 0, 1) });
    signals.currentExposureSession();
    let nextId = 10;
    const links: Array<number | null> = [];
    stub.handle("recordExposures", rows => rows.map(() => ++nextId));
    stub.handle("recordReadSessions", rows => { links.push(...rows.map(row => row.exposure_id)); return rows.length; });
    signals.trackExposure(1, "focus", 0);
    await signals.flushSignals();
    vi.setSystemTime(Date.now() + 86_400_000);
    signals.currentExposureSession();
    const openedAt = Date.now();
    signals.trackReadSession({ ...session(1), opened_at: openedAt });
    await signals.flushSignals();
    vi.setSystemTime(openedAt + 1000);
    signals.trackExposure(1, "focus", 0);
    signals.trackExposure(2, "focus", 1);
    // Finishing later still selects yesterday's exposure; an unseen article gets no future link.
    signals.trackReadSession({ ...session(1), opened_at: openedAt });
    signals.trackReadSession({ ...session(2), opened_at: openedAt });
    signals.trackReadSession({ ...session(1), opened_at: Date.now() });
    await signals.flushSignals();
    expect(links).toEqual([11, 11, null, 12]);
  });

  it("records exploration and spot checks separately and keeps the first exposure variant", async () => {
    const seen: Array<{ article_id: number; variant: string }> = [];
    stub.handle("recordExposures", (rows) => { seen.push(...rows); return rows.map(() => 1); });
    signals.trackExposure(1, "focus", 0, 100);
    signals.trackExposure(2, "focus", 1, 100, true);
    signals.trackExposure(2, "focus", 1, 200);
    signals.trackExposure(3, "focus", 4, 100, false, true);
    signals.trackExposure(3, "focus", 4, 200);
    await signals.flushSignals();
    expect(seen.map(({ article_id, variant }) => ({ article_id, variant }))).toEqual([
      { article_id: 1, variant: "baseline" },
      { article_id: 2, variant: "spot_check" },
      { article_id: 3, variant: "explore" },
    ]);
  });

  it("flushes on a timer after start and drops a failed batch without throwing", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stub.handle("recordArticleEvents", () => { throw new Error("offline"); });
    const stop = signals.startSignals();
    signals.trackEvent(1, "open");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stub.callCount("recordArticleEvents")).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    signals.trackEvent(2, "open");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stub.callCount("recordArticleEvents")).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    stop();
    warn.mockRestore();
  });

  it("drains items queued during an in-flight flush before resolving concurrent callers", async () => {
    const firstWrite = stub.deferNext("recordArticleEvents");
    const writtenEvents: number[] = [];
    const writtenSessions: number[] = [];
    stub.handle("recordArticleEvents", (rows) => {
      writtenEvents.push(...rows.map((r) => r.article_id));
      return rows.length;
    });
    stub.handle("recordReadSessions", (rows) => {
      writtenSessions.push(...rows.map((r) => r.article_id));
      return rows.length;
    });

    signals.trackEvent(1, "open", 100);
    const flushA = signals.flushSignals();

    // Queue a read session while batch 1 is still awaiting IPC, then trigger a concurrent flush.
    signals.trackReadSession(session(9));
    const flushB = signals.flushSignals();

    let bResolved = false;
    void flushB.then(() => { bResolved = true; });
    await Promise.resolve();
    expect(bResolved).toBe(false);

    firstWrite.resolve(1);
    await Promise.all([flushA, flushB]);
    expect(bResolved).toBe(true);
    expect(writtenSessions).toEqual([9]);
  });

  it("flushes immediately when host presence leaves shown", async () => {
    const written: number[] = [];
    stub.handle("recordArticleEvents", (rows) => {
      written.push(...rows.map((r) => r.article_id));
      return rows.length;
    });
    const stop = signals.startSignals();
    signals.trackEvent(42, "open", 100);
    expect(written).toEqual([]);
    presence.setWindowPresenceForTest("tray");
    await Promise.resolve();
    await Promise.resolve();
    expect(written).toEqual([42]);
    stop();
  });

  it("runs before-exit callbacks before draining signals and always acknowledges window_exit_ready", async () => {
    const order: string[] = [];
    const inFlight = stub.deferNext("recordArticleEvents");
    stub.handle("recordReadSessions", (rows) => {
      order.push(`sessions:${rows.map((r) => r.article_id).join(",")}`);
      return rows.length;
    });
    stub.handle("windowExitReady", () => {
      order.push("exit_ready");
    });

    // Start an in-flight batch first to prove before-exit waits for the drain loop too.
    signals.trackEvent(1, "open", 100);
    const activeFlush = signals.flushSignals();

    const unregisterGood = beforeExit.registerBeforeExit(() => {
      order.push("reader_finish");
      signals.trackReadSession(session(77));
    });
    const unregisterBad = beforeExit.registerBeforeExit(() => {
      order.push("throwing_cb");
      throw new Error("cleanup boom");
    });
    const stopExit = beforeExit.startBeforeExit();
    await Promise.resolve();

    box.events!.emit("app:before-exit", null);
    await Promise.resolve();
    // Callback already queued session 77, but exit_ready must wait for drain to finish.
    expect(order).toEqual(["reader_finish", "throwing_cb"]);

    inFlight.resolve(1);
    await activeFlush;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["reader_finish", "throwing_cb", "sessions:77", "exit_ready"]);

    unregisterGood();
    unregisterBad();
    stopExit();
  });
});
