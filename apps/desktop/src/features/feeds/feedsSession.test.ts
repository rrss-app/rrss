import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FeedsPage } from "../../lib/api";
import { articleState, createArticleState } from "../../lib/articleState";
import { createApiStub, type ApiStub } from "../../test/api";
import { deferred } from "../../test/deferred";
import { focusRow } from "../../test/fixtures/reader";
import { flushUpdates } from "../../test/react";
import { createFeedsSession, type FeedsSession } from "./feedsSession";

const box = vi.hoisted(() => ({ api: null as ApiStub | null }));
vi.mock("../../lib/api", async () => {
  const { createApiProxy } = await import("../../test/api");
  return { api: createApiProxy(() => box.api) };
});

const pageOf = (ids: number[], extra: Partial<FeedsPage> = {}): FeedsPage => ({
  articles: ids.map((id) => focusRow(id, `文章 ${id}`)),
  has_more: false, next_cursor: null, hidden_count: 0, scope: "all", ...extra,
});
const schema = (scope = "all", listScope = "all") => ({
  specs: [],
  values: [{ id: "feeds_scope", value: scope }, { id: "feeds_list_scope", value: listScope }],
});
const emptyCounts = { total: 0, feeds: [], folders: [] };

let session: FeedsSession;
beforeEach(() => { box.api = createApiStub(); session = createFeedsSession(vi.fn()); });
afterEach(() => { box.api?.assertNoUnexpectedCalls(); });

it("appends the next cursor page without repeating ids, and a second loadMore shares that request", async () => {
  const second = deferred<FeedsPage>();
  const feedsPage = vi.fn()
    .mockResolvedValueOnce(pageOf([3, 2], { has_more: true, next_cursor: { at: 2, id: 2 } }))
    .mockImplementationOnce(() => second.promise);
  box.api!.handle("settingsSchema", () => schema());
  box.api!.handle("feedsPage", (scope, listScope, cursor) => feedsPage(scope, listScope, cursor));
  box.api!.handle("feedCounts", () => emptyCounts);
  session.start();
  await flushUpdates();
  const pending = session.loadMore();
  expect(session.loadMore()).toBe(pending);
  await flushUpdates();
  expect(feedsPage).toHaveBeenCalledTimes(2);
  expect(feedsPage.mock.calls[1][2]).toEqual({ at: 2, id: 2 });
  second.resolve(pageOf([2, 1]));
  await pending;
  expect(session.getSnapshot().articles.map((row) => row.id)).toEqual([3, 2, 1]);
  expect(session.getSnapshot().loadingMore).toBe(false);
});

it("drops a late page from the scope that was just left", async () => {
  const stale = deferred<FeedsPage>();
  const feedsPage = vi.fn()
    .mockImplementationOnce(() => stale.promise)
    .mockResolvedValueOnce(pageOf([9], { scope: "feed:9" }));
  box.api!.handle("settingsSchema", () => schema());
  box.api!.handle("feedsPage", (scope, listScope, cursor) => feedsPage(scope, listScope, cursor));
  box.api!.handle("feedCounts", () => emptyCounts);
  box.api!.handle("setSetting", async (id, value) => ({ id, value }));
  session.start();
  await flushUpdates();
  const switched = session.setScope("feed:9");
  stale.resolve(pageOf([1], { scope: "all" }));
  await switched;
  await flushUpdates();
  expect(session.getSnapshot().scope).toBe("feed:9");
  expect(session.getSnapshot().articles.map((row) => row.id)).toEqual([9]);
  expect(feedsPage.mock.calls[1][0]).toBe("feed:9");
});

it("stores the scope the page resolved to when the requested folder is gone", async () => {
  const setSetting = vi.fn(async (id: string, value: string) => ({ id, value }));
  box.api!.handle("settingsSchema", () => schema("folder:7", "unread"));
  box.api!.handle("feedsPage", () => pageOf([1, 2], { scope: "all" }));
  box.api!.handle("feedCounts", () => emptyCounts);
  box.api!.handle("setSetting", setSetting);
  session.start();
  await flushUpdates();
  expect(session.getSnapshot().scope).toBe("all");
  expect(session.getSnapshot().listScope).toBe("unread");
  expect(session.getSnapshot().articles.map((row) => row.id)).toEqual([1, 2]);
  expect(setSetting).toHaveBeenCalledWith("feeds_scope", "all");
});

it("marks the rows markScopeRead returns and refreshes counts", async () => {
  let counts = { total: 2, feeds: [{ id: 1, unread: 2 }], folders: [] as { id: number; unread: number }[] };
  let markedScope = "";
  box.api!.handle("settingsSchema", () => schema("folder:1"));
  box.api!.handle("feedsPage", () => pageOf([1, 2, 3], { scope: "folder:1" }));
  box.api!.handle("feedCounts", () => counts);
  box.api!.handle("markScopeRead", (scope) => {
    markedScope = scope;
    counts = { total: 0, feeds: [], folders: [] };
    return [1, 2];
  });
  session.start();
  await flushUpdates();
  const reads = box.api!.callCount("feedCounts");
  await session.markScopeRead();
  expect(markedScope).toBe("folder:1");
  expect(session.getSnapshot().articles.map((row) => row.read)).toEqual([true, true, false]);
  expect(box.api!.callCount("feedCounts")).toBe(reads + 1);
  expect(session.getSnapshot().counts).toEqual({ total: 0, feeds: [], folders: [] });
});

it("loads all when the settings read fails", async () => {
  const notify = vi.fn();
  session = createFeedsSession(notify);
  box.api!.handle("settingsSchema", () => { throw new Error("offline"); });
  const feedsPage = vi.fn((scope: string, listScope: string) => pageOf([8], { scope }));
  box.api!.handle("feedsPage", feedsPage);
  box.api!.handle("feedCounts", () => emptyCounts);
  session.start();
  await flushUpdates();
  expect(feedsPage).toHaveBeenCalledWith("all", "all", null);
  expect(session.getSnapshot().articles.map((row) => row.id)).toEqual([8]);
  expect(session.getSnapshot().scope).toBe("all");
  expect(session.getSnapshot().listScope).toBe("all");
  expect(notify).toHaveBeenCalledTimes(1);
});

it("loads the saved scope, list and counts once, and ignores later start calls", async () => {
  box.api!.handle("settingsSchema", () => schema("feed:4", "starred"));
  box.api!.handle("feedsPage", (scope, listScope) => {
    expect(listScope).toBe("starred");
    return pageOf([4], { scope });
  });
  box.api!.handle("feedCounts", () => emptyCounts);
  session.start();
  session.start();
  await flushUpdates();
  expect(box.api!.callCount("settingsSchema")).toBe(1);
  expect(box.api!.callCount("feedsPage")).toBe(1);
  expect(box.api!.callCount("feedCounts")).toBe(1);
  expect(session.getSnapshot().scope).toBe("feed:4");
  expect(session.getSnapshot().listScope).toBe("starred");
  session.start();
  await flushUpdates();
  expect(box.api!.callCount("feedsPage")).toBe(1);
});

it("entering from a card source before the first start keeps that feed and still reads the saved list scope", async () => {
  box.api!.handle("settingsSchema", () => schema("folder:7", "unread"));
  const feedsPage = vi.fn((scope: string) => pageOf([5], { scope }));
  box.api!.handle("feedsPage", feedsPage);
  box.api!.handle("feedCounts", () => emptyCounts);
  box.api!.handle("setSetting", async (id, value) => ({ id, value }));
  await session.setScope("feed:5");
  session.start();
  await flushUpdates();
  expect(feedsPage).toHaveBeenCalledTimes(1);
  expect(feedsPage).toHaveBeenCalledWith("feed:5", "unread", null);
  expect(session.getSnapshot().scope).toBe("feed:5");
  expect(session.getSnapshot().listScope).toBe("unread");
});

it("returning to a viewed scope shows its cached rows and position at once, then keeps the loaded tail when the first page is unchanged", async () => {
  const back = deferred<FeedsPage>();
  const feedsPage = vi.fn()
    .mockResolvedValueOnce(pageOf([3, 2], { has_more: true, next_cursor: { at: 2, id: 2 } }))
    .mockResolvedValueOnce(pageOf([1], { has_more: false }))
    .mockResolvedValueOnce(pageOf([9], { scope: "feed:9" }))
    .mockImplementationOnce(() => back.promise);
  box.api!.handle("settingsSchema", () => schema());
  box.api!.handle("feedsPage", (scope, listScope, cursor) => feedsPage(scope, listScope, cursor));
  box.api!.handle("feedCounts", () => emptyCounts);
  box.api!.handle("setSetting", async (id, value) => ({ id, value }));
  session.start();
  await flushUpdates();
  await session.loadMore();
  session.noteScroll(420);
  await session.setScope("feed:9");
  expect(session.getSnapshot().restoreTop).toBe(0);
  void session.setScope("all");
  // 缓存先上屏：行、位置都在，核对请求还没回来。
  expect(session.getSnapshot()).toMatchObject({ loading: true, restoreTop: 420 });
  expect(session.getSnapshot().articles.map((row) => row.id)).toEqual([3, 2, 1]);
  back.resolve(pageOf([3, 2], { has_more: true, next_cursor: { at: 2, id: 2 } }));
  await flushUpdates();
  expect(session.getSnapshot().articles.map((row) => row.id)).toEqual([3, 2, 1]);
  expect(session.getSnapshot()).toMatchObject({ loading: false, hasMore: false, restoreTop: 420 });
});

it("a changed first page replaces the cached rows and returns to the top; read marks reach cached scopes", async () => {
  const feedsPage = vi.fn()
    .mockResolvedValueOnce(pageOf([3, 2]))
    .mockResolvedValueOnce(pageOf([9], { scope: "feed:9" }))
    .mockResolvedValueOnce(pageOf([4, 3, 2]));
  box.api!.handle("settingsSchema", () => schema());
  box.api!.handle("feedsPage", (scope, listScope, cursor) => feedsPage(scope, listScope, cursor));
  box.api!.handle("feedCounts", () => emptyCounts);
  box.api!.handle("setSetting", async (id, value) => ({ id, value }));
  session.start();
  await flushUpdates();
  session.noteScroll(300);
  await session.setScope("feed:9");
  articleState.set(2, { read: true });
  const switched = session.setScope("all");
  expect(session.getSnapshot().articles.find((row) => row.id === 2)?.read).toBe(true);
  const revision = session.getSnapshot().revision;
  await switched;
  expect(session.getSnapshot().articles.map((row) => row.id)).toEqual([4, 3, 2]);
  expect(session.getSnapshot().revision).toBe(revision + 1);
  expect(session.getSnapshot().restoreTop).toBe(0);
});

it("keeps the saved scope when an update arrives during initial settings loading", async () => {
  const settings = deferred<ReturnType<typeof schema>>();
  const feedsPage = vi.fn((scope: string) => pageOf([9], { scope }));
  box.api!.handle("settingsSchema", () => settings.promise);
  box.api!.handle("feedCounts", () => emptyCounts);
  box.api!.handle("feedsPage", feedsPage);
  session.start();
  const invalidated = session.invalidate();
  expect(feedsPage).not.toHaveBeenCalled();
  settings.resolve(schema("folder:7", "unread"));
  await invalidated;
  expect(session.getSnapshot().scope).toBe("folder:7");
  expect(session.getSnapshot().listScope).toBe("unread");
  expect(feedsPage.mock.calls.every(call => call[0] === "folder:7")).toBe(true);
});

it("defers feedsPage during background invalidate while inactive and refreshes once on reactivation", async () => {
  const feedsPage = vi.fn(() => pageOf([1, 2]));
  box.api!.handle("settingsSchema", () => schema());
  box.api!.handle("feedsPage", feedsPage);
  box.api!.handle("feedCounts", () => emptyCounts);
  session.start();
  await flushUpdates();
  expect(feedsPage).toHaveBeenCalledTimes(1);

  session.setActive(false);
  const countsBefore = box.api!.callCount("feedCounts");
  await session.invalidate();
  await session.invalidate();
  expect(feedsPage).toHaveBeenCalledTimes(1);
  // The sidebar unread counts still follow every invalidation while hidden.
  expect(box.api!.callCount("feedCounts")).toBe(countsBefore + 2);

  session.setActive(true);
  session.setActive(true);
  await flushUpdates();
  expect(feedsPage).toHaveBeenCalledTimes(2);
});

it("a hidden invalidation drops cached scopes, and entering a scope while hidden covers the catch-up", async () => {
  const feedsPage = vi.fn((scope: string) => scope === "feed:9" ? pageOf([9], { scope }) : pageOf([1, 2]));
  box.api!.handle("settingsSchema", () => schema());
  box.api!.handle("feedsPage", (scope) => feedsPage(scope));
  box.api!.handle("feedCounts", () => emptyCounts);
  box.api!.handle("setSetting", async (id, value) => ({ id, value }));
  session.start();
  await flushUpdates();
  await session.setScope("feed:9");
  session.setActive(false);
  await session.invalidate();
  // Entering from a card source while hidden: no stale cached rows, and this read replaces the catch-up.
  const entered = session.setScope("all");
  expect(session.getSnapshot().articles).toEqual([]);
  await entered;
  const reads = feedsPage.mock.calls.length;
  session.setActive(true);
  await flushUpdates();
  expect(feedsPage).toHaveBeenCalledTimes(reads);
  expect(session.getSnapshot().articles.map((row) => row.id)).toEqual([1, 2]);
});

it("waits for the saved scope before the reactivation catch-up", async () => {
  const settings = deferred<ReturnType<typeof schema>>();
  const feedsPage = vi.fn((scope: string) => pageOf([9], { scope }));
  box.api!.handle("settingsSchema", () => settings.promise);
  box.api!.handle("feedCounts", () => emptyCounts);
  box.api!.handle("feedsPage", feedsPage);
  session.start();
  session.setActive(false);
  await session.invalidate();
  session.setActive(true);
  settings.resolve(schema("folder:7", "unread"));
  await flushUpdates();
  expect(session.getSnapshot().scope).toBe("folder:7");
  expect(session.getSnapshot().listScope).toBe("unread");
  expect(feedsPage).toHaveBeenCalled();
  expect(feedsPage.mock.calls.every(call => call[0] === "folder:7")).toBe(true);
});

it("rows and cached scopes show the shared article state; single reads refresh counts while the list is observed", async () => {
  const store = createArticleState();
  session = createFeedsSession(vi.fn(), store);
  box.api!.handle("settingsSchema", () => schema());
  box.api!.handle("feedsPage", (scope) => scope === "feed:9" ? pageOf([9], { scope: "feed:9" }) : pageOf([1, 2, 3]));
  box.api!.handle("feedCounts", () => emptyCounts);
  box.api!.handle("setSetting", async (id, value) => ({ id, value }));
  session.start();
  await flushUpdates();
  const stop = session.subscribe(() => {});
  const counts = box.api!.callCount("feedCounts");
  const shown = (id: number) => session.getSnapshot().articles.find((row) => row.id === id);

  // Written by another list or the reader: rows follow; only a single read change refreshes counts.
  store.set(2, { read: true });
  store.set(3, { starred: true });
  store.setMany([1], { read: true });
  expect([shown(1)?.read, shown(2)?.read, shown(3)?.starred]).toEqual([true, true, true]);
  expect(box.api!.callCount("feedCounts")).toBe(counts + 1);

  // Changes while another scope shows reach the cached rows when switching back.
  await session.setScope("feed:9");
  store.set(2, { read: false });
  expect(box.api!.callCount("feedCounts")).toBe(counts + 2);
  const back = session.setScope("all");
  expect([shown(2)?.read, shown(3)?.starred]).toEqual([false, true]);
  await back;

  // Nobody watching: no count refresh, but the snapshot still reads the latest state.
  stop();
  store.set(1, { read: false });
  expect(box.api!.callCount("feedCounts")).toBe(counts + 2);
  expect(shown(1)?.read).toBe(false);
});
