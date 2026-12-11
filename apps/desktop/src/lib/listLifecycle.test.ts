import { describe, expect, it, vi } from "vitest";
import { deferred } from "../test/deferred";
import { byRank, createFirstRead, createGeneration, createHiddenSync } from "./listLifecycle";

const ticks = async (count = 4) => { for (let i = 0; i < count; i++) await Promise.resolve(); };

describe("generation", () => {
  it("a new generation retires earlier ones and is not loaded until its read lands", () => {
    const list = createGeneration();
    const first = list.next();
    list.markLoaded(first);
    expect([list.isCurrent(first), list.isLoaded(), list.isLoaded(first)]).toEqual([true, true, true]);
    const second = list.next();
    expect([list.isCurrent(first), list.isLoaded(first), list.isLoaded()]).toEqual([false, false, false]);
    // A late read of a retired generation cannot claim the list.
    list.markLoaded(first);
    expect(list.isLoaded()).toBe(false);
    list.markLoaded(second);
    expect([list.current(), list.isLoaded()]).toEqual([second, true]);
  });
});

describe("first read", () => {
  it("lets work through before a first read, then waits for it to settle either way", async () => {
    const gate = createFirstRead();
    const order: string[] = [];
    void gate.settled().then(() => order.push("open"));
    await ticks();
    expect(order).toEqual(["open"]);

    const read = deferred<string>();
    expect(gate.track(read.promise)).toBe(read.promise);
    void gate.settled().then(() => order.push("after"));
    await ticks();
    expect(order).toEqual(["open"]);
    read.reject(new Error("offline"));
    await read.promise.catch(() => undefined);
    await ticks();
    expect(order).toEqual(["open", "after"]);
  });
});

describe("hidden sync", () => {
  const setup = <M,>(merge?: (pending: M, next: M) => M) => {
    const ready = deferred<void>();
    const run = vi.fn<(mode: M) => void>();
    const sync = createHiddenSync<M>({ ready: () => ready.promise, run, merge });
    return { ready, run, sync };
  };

  it("syncs at once while visible and catches up once after the first read when shown again", async () => {
    const { ready, run, sync } = setup<string>();
    expect(sync.defer("a")).toBe(false);
    sync.setVisible(false);
    expect(sync.defer("a")).toBe(true);
    expect(sync.defer("b")).toBe(true);
    sync.setVisible(true);
    sync.setVisible(true);
    await ticks();
    expect(run).not.toHaveBeenCalled();
    ready.resolve();
    await ticks();
    expect(run.mock.calls).toEqual([["b"]]);
    sync.setVisible(true);
    await ticks();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps the mark when hidden again before the first read settles, and drops it once a full read covers it", async () => {
    const { ready, run, sync } = setup<string>();
    sync.setVisible(false);
    sync.defer("a");
    sync.setVisible(true);
    sync.setVisible(false);
    ready.resolve();
    await ticks();
    expect(run).not.toHaveBeenCalled();
    sync.defer("b");
    sync.setVisible(true);
    await ticks();
    expect(run.mock.calls).toEqual([["b"]]);

    sync.setVisible(false);
    sync.defer("c");
    sync.clear();
    sync.setVisible(true);
    await ticks();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a full read retires a catch-up still waiting on an older first read; the next one waits for the current read", async () => {
    const older = deferred<void>();
    const current = deferred<void>();
    let ready = older.promise;
    const run = vi.fn<(mode: string) => void>();
    const sync = createHiddenSync<string>({ ready: () => ready, run });
    sync.setVisible(false);
    sync.defer("a");
    sync.setVisible(true);
    // The session restarts (or switches scope) before that read settles: a new first read is in flight.
    sync.clear();
    ready = current.promise;
    sync.setVisible(false);
    sync.defer("b");
    sync.setVisible(true);
    older.resolve();
    await ticks();
    expect(run).not.toHaveBeenCalled();
    current.resolve();
    await ticks();
    expect(run.mock.calls).toEqual([["b"]]);
  });

  it("merges marks by rank: the higher one stays and a tie takes the later one", async () => {
    const rank = { low: 1, high: 2, other: 2 } as const;
    const { ready, run, sync } = setup<keyof typeof rank>(byRank(rank));
    ready.resolve();
    sync.setVisible(false);
    sync.defer("high");
    sync.defer("low");
    sync.setVisible(true);
    await ticks();
    sync.setVisible(false);
    sync.defer("high");
    sync.defer("other");
    sync.setVisible(true);
    await ticks();
    expect(run.mock.calls).toEqual([["high"], ["other"]]);
  });
});
