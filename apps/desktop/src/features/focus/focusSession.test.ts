import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../lib/api";
import * as apiModule from "../../lib/api";
import * as preview from "../../lib/preview";
import type { SchedulerSnapshot } from "../../bindings";
import { deferred } from "../../test/deferred";
import { flushUpdates } from "../../test/react";
import { focusRow, TWO_ARTICLE_PAGE } from "../../test/fixtures/reader";
import { ruleFixture, rulesPageFixture } from "../../test/fixtures/settings";
import { articleState, createArticleState, type ArticleState } from "../../lib/articleState";
import { createFocusSession, type FocusSession, type FocusSessionOptions } from "./focusSession";

let session: FocusSession;
beforeEach(() => {
  session = createFocusSession(vi.fn());
  vi.spyOn(api, "feeds").mockResolvedValue({ folders: [], uncategorized: [], folder_combo: [] });
});
afterEach(() => { session.stop(); vi.restoreAllMocks(); });

it("retains spot explanations across pagination, locks writes and retains undo after a failed undo", async () => {
  const changed = vi.fn(async () => {});
  session = createFocusSession(vi.fn(), api.feeds, changed);
  const spot = { ...focusRow(1, "抽查"), spot_check: true, score: -10,
    hide_reasons: [{ rule_id: 2, dimension: "title_kw", snippet: "招聘", code: "rule_title_kw" as const, params: { pattern: "招聘" }, weight: -10 }] };
  vi.spyOn(api, "focus").mockResolvedValue({ ...TWO_ARTICLE_PAGE, articles: [spot], has_more: true });
  vi.spyOn(api, "rules").mockResolvedValue(rulesPageFixture({ rules: [ruleFixture({ id: 2, polarity: "dislike", pattern: "招聘" })] }));
  const pending = deferred<void>();
  const write = vi.spyOn(api, "setRuleAction").mockImplementationOnce(() => pending.promise).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  session.start(); await flushUpdates();
  session.revealSpotCheck(1, true);
  await session.loadMore();
  expect(session.getSnapshot().spotReviews[1].article.score).toBe(-10);
  const action = session.decideSpotCheck(1, "disable");
  await flushUpdates();
  await session.decideSpotCheck(1, "disable");
  expect(write).toHaveBeenCalledTimes(1);
  pending.resolve(); await action;
  expect(session.getSnapshot().spotReviews[1].undo).toBeDefined();
  await session.decideSpotCheck(1, "undo");
  expect(session.getSnapshot().spotBusy).toBe(false);
  expect(session.getSnapshot().spotReviews[1].undo).toBeDefined();
  await session.decideSpotCheck(1, "undo");
  expect(write).toHaveBeenLastCalledWith(2, 1);
  expect(session.getSnapshot().spotReviews[1].undo).toBeUndefined();
  expect(changed).toHaveBeenCalledTimes(2);
});

it("keeps the new range locked when an old page settles, and retries with real exclusions", async () => {
  const initial = { ...TWO_ARTICLE_PAGE, articles: [focusRow(1, "旧范围")], has_more: true };
  const next = { ...initial, articles: [{ ...focusRow(2, "新范围"), cluster_id: 9 }] };
  const oldMore = deferred<typeof initial>();
  const newMore = deferred<typeof next>();
  const focus = vi.spyOn(api, "focus").mockResolvedValueOnce(initial).mockImplementationOnce(() => oldMore.promise)
    .mockResolvedValueOnce(next).mockImplementationOnce(() => newMore.promise)
    .mockResolvedValueOnce({ ...next, articles: [focusRow(3, "续页")], has_more: false });
  session.start(); await flushUpdates();
  const oldRequest = session.loadMore();
  await session.reload();
  const newRequest = session.loadMore();
  oldMore.resolve({ ...initial, articles: [focusRow(4, "旧续页")] }); await oldRequest;
  expect(session.getSnapshot().loadingMore).toBe(true);
  expect(session.loadMore()).toBe(newRequest);
  expect(focus).toHaveBeenCalledTimes(4);
  newMore.reject(new Error("offline")); await newRequest;
  expect(session.getSnapshot().moreError).toContain("offline");
  expect(session.getSnapshot().page?.articles.map((row) => row.id)).toEqual([2]);
  await session.loadMore();
  expect(focus).toHaveBeenLastCalledWith(null, { excludeIds: [2], excludeClusterIds: [9], more: true });
  expect(session.getSnapshot().page?.articles.map((row) => row.id)).toEqual([2, 3]);
  expect(session.getSnapshot().moreError).toBe("");
});

it("ranking switches use existing stored keys and regroup only after a successful write", async () => {
  vi.spyOn(api, "focus").mockResolvedValue(TWO_ARTICLE_PAGE);
  vi.spyOn(api, "focusClusterMembers").mockResolvedValue([]);
  const write = vi.spyOn(api, "setSetting").mockImplementation(async (id, value) => ({ id, value }));
  session.start(); await flushUpdates();
  await session.setExpanded(9);
  for (const key of ["interest_boost", "rerank", "hide_noisy", "cluster_group"] as const) await session.setRanking(key, false);
  expect(write.mock.calls).toEqual([
    ["interest_boost_enabled", "0"], ["focus_rerank_enabled", "0"],
    ["focus_hide_noisy", "0"], ["cluster_group_enabled", "0"],
  ]);
  expect(session.getSnapshot().expandedCluster).toBeNull();
});

it("toggles recommendation details in place without rereading or resetting the list, and reverts on failure", async () => {
  let stored = false;
  const read = vi.spyOn(api, "focus").mockImplementation(async () => ({ ...TWO_ARTICLE_PAGE, ranking: { ...TWO_ARTICLE_PAGE.ranking, show_details: stored } }));
  const saved = deferred<void>();
  const write = vi.spyOn(api, "setSetting").mockImplementationOnce(async (id, value) => { await saved.promise; stored = value === "1"; return { id, value }; });
  session.start(); await flushUpdates();
  const { reset } = session.getNavigation();
  const toggled = session.setRanking("show_details", true);
  expect(session.getRanking().show_details).toBe(true);
  saved.resolve(); await toggled;
  expect(write.mock.calls).toEqual([["focus_show_details", "1"]]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(session.getNavigation().reset).toBe(reset);
  await session.reload();
  expect(session.getRanking().show_details).toBe(true);

  write.mockRejectedValueOnce(new Error("offline"));
  await session.setRanking("show_details", false);
  expect(session.getRanking().show_details).toBe(true);
});

it("serializes host filters and queries only the final effective setting", async () => {
  let filter = "all";
  const first = deferred<void>();
  const second = deferred<void>();
  const write = vi.spyOn(api, "setSetting").mockImplementation(async (id, value) => {
    expect(id).toBe("focus_filter");
    await (value === "focus" ? first : second).promise;
    filter = value;
    return { id, value };
  });
  const read = vi.spyOn(api, "focus").mockImplementation(async () => ({ ...TWO_ARTICLE_PAGE, filter }));
  session.start(); await flushUpdates();
  const a = session.setFilter("focus");
  const b = session.setFilter("hide_faded");
  await flushUpdates();
  expect(write.mock.calls).toEqual([["focus_filter", "focus"]]);
  first.resolve(); await flushUpdates();
  expect(write.mock.calls).toEqual([["focus_filter", "focus"], ["focus_filter", "hide_faded"]]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(session.getSnapshot().loading).toBe(true);
  second.resolve(); await Promise.all([a, b]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(session.getSnapshot().page?.filter).toBe("hide_faded");
  expect(session.getSnapshot().loading).toBe(false);

  read.mockRejectedValueOnce(new Error("offline"));
  await session.reload();
  const callsAfterFailure = read.mock.calls.length;
  await session.loadMore();
  expect(read).toHaveBeenCalledTimes(callsAfterFailure);
  expect(session.getSnapshot().expandedCluster).toBeNull();
});

it("waits for the unread reload and chooses the surviving next row by identity", async () => {
  const initial = { ...TWO_ARTICLE_PAGE, list_scope: "unread", articles: [1, 2, 3, 4].map(id => focusRow(id, `文章 ${id}`)) };
  const reload = deferred<typeof initial>();
  vi.spyOn(api, "focus").mockResolvedValueOnce(initial).mockImplementationOnce(() => reload.promise);
  session.start(); await flushUpdates();
  articleState.set(1, { read: true });
  articleState.set(2, { read: true });
  const closed = session.readerClosed(2);
  expect(session.getSnapshot().readerReturn).toBeNull();
  reload.resolve({ ...initial, articles: initial.articles.slice(2) });
  await closed;
  expect(session.getSnapshot().readerReturn?.id).toBe(3);
});

it("a new scope or reader cancels a pending return without changing the new selection", async () => {
  const initial = { ...TWO_ARTICLE_PAGE, list_scope: "unread" };
  const old = deferred<typeof initial>();
  vi.spyOn(api, "focus").mockResolvedValueOnce(initial).mockImplementationOnce(() => old.promise).mockResolvedValue(TWO_ARTICLE_PAGE);
  session.start(); await flushUpdates();
  const closed = session.readerClosed(1);
  await flushUpdates();
  const superseded = session.reload();
  old.resolve(initial); await closed; await superseded;
  expect(session.getSnapshot().readerReturn).toBeNull();
  expect(session.getSnapshot().expandedCluster).toBeNull();
  const secondClose = session.readerClosed(2);
  session.readerOpened();
  await secondClose;
  expect(session.getSnapshot().readerReturn).toBeNull();
});

it("return pagination failure stops without retrying or inventing a target", async () => {
  const initial = { ...TWO_ARTICLE_PAGE, list_scope: "unread", has_more: true };
  const read = vi.spyOn(api, "focus").mockResolvedValueOnce(initial)
    .mockResolvedValueOnce({ ...initial, articles: [] }).mockRejectedValueOnce(new Error("offline"));
  session.start(); await flushUpdates();
  articleState.set(1, { read: true });
  await session.readerClosed(1);
  expect(read).toHaveBeenCalledTimes(3);
  expect(session.getSnapshot().readerReturn).toBeNull();
  expect(session.getSnapshot().moreError).toContain("offline");
});

it("prefers an unread successor not yet loaded over an earlier surviving row", async () => {
  const initial = { ...TWO_ARTICLE_PAGE, list_scope: "unread", has_more: true };
  vi.spyOn(api, "focus").mockResolvedValueOnce(initial)
    .mockResolvedValueOnce({ ...initial, articles: [focusRow(1, "甲文")] })
    .mockResolvedValueOnce({ ...initial, articles: [focusRow(3, "未加载的下一篇")], has_more: false });
  session.start(); await flushUpdates();
  articleState.set(2, { read: true });
  await session.readerClosed(2);
  expect(session.getSnapshot().readerReturn?.id).toBe(3);
});

it("keeps the article being read in place when a reload drops it, then rereads on close", async () => {
  const rows = [1, 2, 3].map(id => focusRow(id, `文章 ${id}`));
  const initial = { ...TWO_ARTICLE_PAGE, list_scope: "unread", articles: rows };
  const read = vi.spyOn(api, "focus").mockResolvedValueOnce(initial)
    .mockResolvedValueOnce({ ...initial, articles: [rows[0], rows[2]] })
    .mockResolvedValueOnce({ ...initial, articles: [rows[0], rows[2]] });
  session.start(); await flushUpdates();
  session.readerAt(2);
  articleState.set(2, { read: true });
  await session.reload();
  expect(session.getSnapshot().page?.articles.map(row => row.id)).toEqual([1, 2, 3]);
  await session.readerClosed(2);
  expect(read).toHaveBeenCalledTimes(3);
  expect(session.getSnapshot().page?.articles.map(row => row.id)).toEqual([1, 3]);
  expect(session.getSnapshot().readerReturn?.id).toBe(3);
});

it("hides rows disliked in the reader even when the reader was not opened from the list", async () => {
  const rows = [1, 2, 3].map(id => focusRow(id, `文章 ${id}`));
  vi.spyOn(api, "focus").mockResolvedValue({ ...TWO_ARTICLE_PAGE, articles: rows });
  session.start(); await flushUpdates();
  await session.readerClosed(null, [2]);
  expect(session.getSnapshot().page?.articles.map(row => row.id)).toEqual([1, 3]);
});

it("keeps the open page when cluster members fail or arrive late", async () => {
  const header = { ...focusRow(7, "簇"), row_kind: 1, cluster_id: 7 };
  const rep = { ...focusRow(5, "代表"), cluster_id: 7 };
  const page = { ...TWO_ARTICLE_PAGE, articles: [header, rep], has_more: true };
  vi.spyOn(api, "focus").mockResolvedValue(page);
  const notify = vi.fn();
  session = createFocusSession(notify);
  vi.spyOn(api, "focusClusterMembers").mockRejectedValueOnce(new Error("offline"));
  session.start(); await flushUpdates();
  const revision = session.getSnapshot().revision;
  await session.setExpanded(7);
  expect(notify.mock.calls[0][0].message).toContain("offline");
  expect(session.getSnapshot().expandedCluster).toBeNull();
  expect(session.getSnapshot().revision).toBe(revision);
  expect(session.getSnapshot().page?.articles.map((row) => row.id)).toEqual([7, 5]);

  const late = deferred<ReturnType<typeof focusRow>[]>();
  vi.mocked(api.focusClusterMembers).mockImplementationOnce(() => late.promise);
  const pending = session.setExpanded(7);
  await session.setExpanded(null);
  late.resolve([{ ...focusRow(9, "迟到"), cluster_id: 7 }]);
  await pending;
  expect(session.getSnapshot().page?.articles.map((row) => row.id)).toEqual([7, 5]);
  expect(session.getSnapshot().expandedCluster).toBeNull();

  const duringReload = deferred<ReturnType<typeof focusRow>[]>();
  vi.mocked(api.focusClusterMembers).mockImplementationOnce(() => duringReload.promise);
  const expanding = session.setExpanded(7);
  await session.reload();
  duringReload.resolve([{ ...focusRow(9, "迟到"), cluster_id: 7 }]);
  await expanding;
  expect(session.getSnapshot().expandedCluster).toBeNull();
  expect(session.getSnapshot().page?.articles.map((row) => row.id)).toEqual([7, 5]);
});

it("expands only one cluster locally and excludes its members from the next page", async () => {
  const header = { ...focusRow(1, "簇一"), row_kind: 1, cluster_id: 1 };
  const first = { ...focusRow(11, "甲"), cluster_id: 1 };
  const other = { ...focusRow(2, "簇二"), row_kind: 1, cluster_id: 2 };
  const second = { ...focusRow(22, "乙"), cluster_id: 2 };
  const later = focusRow(8, "续页");
  const focus = vi.spyOn(api, "focus")
    .mockResolvedValueOnce({ ...TWO_ARTICLE_PAGE, articles: [header, first, other, second], has_more: true })
    .mockResolvedValueOnce({ ...TWO_ARTICLE_PAGE, articles: [later], has_more: true })
    .mockResolvedValue({ ...TWO_ARTICLE_PAGE, articles: [focusRow(30, "再续")], has_more: false });
  vi.spyOn(api, "focusClusterMembers").mockImplementation(async (id) => id === 1
    ? [first, { ...focusRow(12, "甲二"), cluster_id: 1 }]
    : [second, { ...focusRow(23, "乙二"), cluster_id: 2 }]);
  session.start(); await flushUpdates();
  const revision = session.getSnapshot().revision;
  await session.loadMore();
  await session.setExpanded(1);
  await session.setExpanded(2);
  expect(session.getSnapshot().revision).toBe(revision);
  expect(session.getSnapshot().expandedCluster).toBe(2);
  expect(session.getSnapshot().page?.has_more).toBe(true);
  expect(session.getSnapshot().page?.articles.map((row) => row.title)).toEqual(["簇一", "甲", "簇二", "乙", "乙二", "续页"]);
  await session.loadMore();
  expect(focus).toHaveBeenCalledTimes(3);
  expect(focus).toHaveBeenLastCalledWith(2, { excludeIds: [11, 22, 23, 8], excludeClusterIds: [1, 2], more: true });
});

it("pins the representative first, lists the rest newest first, and keeps that order after a reload", async () => {
  const header = { ...focusRow(1, "簇"), row_kind: 1, cluster_id: 1 };
  const rep = { ...focusRow(11, "代表"), cluster_id: 1, published_at: 200 };
  const old = { ...focusRow(12, "最早"), cluster_id: 1, published_at: 100 };
  const fresh = { ...focusRow(13, "最新"), cluster_id: 1, published_at: 300 };
  // 宿主按发布时间正序给成员，展开后的重读也一样。
  vi.spyOn(api, "focus").mockImplementation(async (expanded) => ({ ...TWO_ARTICLE_PAGE, articles: expanded === 1 ? [header, old, rep, fresh] : [header, rep] }));
  vi.spyOn(api, "focusClusterMembers").mockResolvedValue([old, rep, fresh]);
  session.start(); await flushUpdates();
  await session.setExpanded(1);
  expect(session.getSnapshot().page?.articles.map((row) => row.title)).toEqual(["簇", "代表", "最新", "最早"]);
  await session.reload();
  expect(session.getSnapshot().page?.articles.map((row) => row.title)).toEqual(["簇", "代表", "最新", "最早"]);
  await session.setExpanded(null);
  expect(session.getSnapshot().page?.articles.map((row) => row.title)).toEqual(["簇", "代表"]);
});

it("marks a group read in one write and updates only the rows the host changed, without undo", async () => {
  const notify = vi.fn();
  session = createFocusSession(notify);
  const header = { ...focusRow(1, "簇"), row_kind: 1, cluster_id: 1 };
  const members = [{ ...focusRow(11, "甲"), cluster_id: 1 }, { ...focusRow(12, "乙"), cluster_id: 1, read: true }, { ...focusRow(13, "丙"), cluster_id: 1 }];
  const outside = focusRow(2, "组外");
  vi.spyOn(api, "focus").mockResolvedValue({ ...TWO_ARTICLE_PAGE, articles: [header, ...members, outside] });
  const mark = vi.spyOn(api, "markClusterRead").mockResolvedValue([11, 13]);
  session.start(); await flushUpdates();
  await session.markGroupRead(1);
  expect(mark).toHaveBeenCalledExactlyOnceWith(1);
  const rows = session.getSnapshot().page!.articles;
  expect(rows.filter((row) => row.cluster_id === 1 && row.row_kind === 0).every((row) => row.read)).toBe(true);
  expect(rows.find((row) => row.id === 2)?.read).toBe(false);
  expect(notify).toHaveBeenLastCalledWith({ message: "已把这组 2 篇标为已读" });
});

it("returns next to the last article when it was disliked right before closing", async () => {
  const rows = [1, 2, 3].map(id => focusRow(id, `文章 ${id}`));
  vi.spyOn(api, "focus").mockResolvedValue({ ...TWO_ARTICLE_PAGE, articles: rows });
  session.start(); await flushUpdates();
  await session.readerClosed(3, [3]);
  expect(session.getSnapshot().page?.articles.map(row => row.id)).toEqual([1, 2]);
  expect(session.getSnapshot().readerReturn?.id).toBe(2);
});

it("background updates refresh shown rows in place and only count articles ingested after the list was read", async () => {
  const rows = [1, 2, 3].map(id => focusRow(id, `文章 ${id}`));
  // 库里还有 4–8 这几篇旧文章没显示。
  const focus = vi.spyOn(api, "focus").mockResolvedValue({ ...TWO_ARTICLE_PAGE, articles: rows, ingested_through: 8 });
  session.start(); await flushUpdates();
  session.readerOpened();
  articleState.set(2, { read: true });
  session.setVisibleEnd(2);
  const revision = session.getSnapshot().revision;
  // 排序变了、第 1 篇有了摘要、来了一篇新文章、一篇旧文章排上来；后台的旧已读状态不覆盖本地。
  focus.mockResolvedValueOnce({ ...TWO_ARTICLE_PAGE, ingested_through: 9,
    articles: [focusRow(9, "新文章"), focusRow(5, "旧文章"), focusRow(3, "文章 3"), { ...rows[0], summary: "刚写好的摘要" }, rows[1]] });
  await session.backgroundChanged();
  const snapshot = session.getSnapshot();
  expect(snapshot.revision).toBe(revision);
  expect(snapshot.page?.articles.map(row => row.id)).toEqual([1, 2, 3]);
  expect(snapshot.page?.articles[0].summary).toBe("刚写好的摘要");
  expect(snapshot.page?.articles[1].read).toBe(true);
  expect(snapshot.pendingNew).toBe(1);
  focus.mockResolvedValueOnce({ ...TWO_ARTICLE_PAGE, ingested_through: 10,
    articles: [rows[2], focusRow(9, "First"), focusRow(6, "旧文章"), focusRow(10, "Second"), ...rows.slice(0, 2)] });
  await session.backgroundChanged();
  expect(session.getSnapshot().pendingNew).toBe(2);
  session.showNew();
  expect(session.getSnapshot().revision).toBe(revision + 1);
  expect(session.getSnapshot().pendingNew).toBe(0);
  // 新文章在前，其余保持原来的先后；排序上升的旧文章不跟着上来。
  expect(session.getSnapshot().page?.articles.map(row => row.id)).toEqual([9, 10, 1, 2, 3]);
  expect(session.findArticle(2)?.read).toBe(true);
});

it("adopts a re-ranked first page only when something new arrived before browsing", async () => {
  const rows = [1, 2, 3].map(id => focusRow(id, `文章 ${id}`));
  const focus = vi.spyOn(api, "focus").mockResolvedValue({ ...TWO_ARTICLE_PAGE, articles: rows, ingested_through: 8 });
  session.start(); await flushUpdates();
  focus.mockResolvedValueOnce({ ...TWO_ARTICLE_PAGE, ingested_through: 8, articles: [focusRow(5, "旧文章"), rows[2], rows[0], rows[1]] });
  await session.backgroundChanged();
  expect(session.getSnapshot().page?.articles.map(row => row.id)).toEqual([1, 2, 3]);
  expect(session.getSnapshot().pendingNew).toBe(0);
  focus.mockResolvedValueOnce({ ...TWO_ARTICLE_PAGE, ingested_through: 9, articles: [focusRow(9, "新文章"), focusRow(5, "旧文章"), rows[2], rows[0]] });
  await session.backgroundChanged();
  expect(session.getSnapshot().page?.articles.map(row => row.id)).toEqual([9, 5, 3, 1]);
  // 采用后水位跟着前移：同一篇不会再被当成新文章。
  session.startBrowsing();
  focus.mockResolvedValueOnce({ ...TWO_ARTICLE_PAGE, ingested_through: 9, articles: [focusRow(7, "旧文章"), focusRow(9, "新文章"), rows[2], rows[0]] });
  await session.backgroundChanged();
  expect(session.getSnapshot().pendingNew).toBe(0);
});

it("merges lower arrivals below the furthest article read in the reader, not just the list viewport", async () => {
  const rows = [1, 2, 3, 4, 5, 6].map(id => focusRow(id, `文章 ${id}`));
  const focus = vi.spyOn(api, "focus").mockResolvedValue({ ...TWO_ARTICLE_PAGE, articles: rows, ingested_through: 10 });
  session.start(); await flushUpdates();
  session.setVisibleEnd(1);
  session.readerOpened();
  // 阅读器里从第 2 篇翻到第 4 篇，列表不跟着滚。
  session.readerAt(2); session.readerAt(3); session.readerAt(4);
  focus.mockResolvedValueOnce({ ...TWO_ARTICLE_PAGE, ingested_through: 12,
    articles: [rows[0], rows[1], focusRow(11, "排在读过的位置之上"), rows[2], rows[3], focusRow(12, "排在读到的位置之下"), focusRow(9, "旧文章"), rows[4], rows[5]] });
  await session.backgroundChanged();
  expect(session.getSnapshot().page?.articles.map(row => row.id)).toEqual([1, 2, 3, 4, 12, 5, 6]);
  expect(session.getSnapshot().pendingNew).toBe(1);
});

it("finishes a successful manual refresh silently when none of the inserted articles are in this list", async () => {
  const notify = vi.fn();
  session = createFocusSession(notify);
  vi.spyOn(apiModule, "onSchedulerUpdated").mockResolvedValue(() => {});
  vi.spyOn(api, "refresh").mockResolvedValue({ run_id: "run", operation_id: 1 });
  vi.spyOn(api, "schedulerStatus").mockResolvedValue({
    run_id: "run", version: 1, stopped: false, background: [], background_requested: 0, background_completed: 0, feed_pause: null,
    operations: [{ id: 1, target: 1, completed: 1, inserted: 12, failed: 0, failed_feeds: [], deleted: 0, skipped: 0, done: true, error: null }],
  });
  vi.spyOn(api, "focus").mockResolvedValue(TWO_ARTICLE_PAGE);
  session.start(); await flushUpdates();
  session.startBrowsing();
  const before = session.getSnapshot();
  await session.refresh();
  expect(session.getSnapshot()).toMatchObject({ refreshing: false, pendingNew: 0, revision: before.revision });
  expect(session.getSnapshot().page).toBe(before.page);
  expect(notify).not.toHaveBeenCalled();
});

it("keeps a browsed list and counts new articles when the resumed startup refresh completes", async () => {
  vi.spyOn(preview, "isTauri").mockReturnValue(true);
  vi.spyOn(apiModule, "onSchedulerUpdated").mockResolvedValue(() => {});
  const running: SchedulerSnapshot = {
    run_id: "run", version: 1, stopped: false, background: [], background_requested: 0, background_completed: 0, feed_pause: null,
    operations: [{ id: 1, target: 1, completed: 0, inserted: 0, failed: 0, failed_feeds: [], deleted: 0, skipped: 0, done: false, error: null }],
  };
  const finished = deferred<SchedulerSnapshot>();
  vi.spyOn(api, "schedulerStatus").mockResolvedValueOnce(running).mockReturnValue(finished.promise);
  const focus = vi.spyOn(api, "focus").mockResolvedValue(TWO_ARTICLE_PAGE);
  session.start(); await flushUpdates();
  expect(session.getSnapshot().refreshing).toBe(true);
  expect(session.getSnapshot().loading).toBe(false);
  session.startBrowsing();
  const revision = session.getSnapshot().revision;
  session.setVisibleEnd(1);
  focus.mockResolvedValue({ ...TWO_ARTICLE_PAGE, articles: [focusRow(3, "New article 3"), focusRow(4, "New article 4"), ...TWO_ARTICLE_PAGE.articles] });
  finished.resolve({ ...running, version: 2, operations: [{ ...running.operations[0], done: true, completed: 1, inserted: 2 }] });
  await flushUpdates();
  const snapshot = session.getSnapshot();
  expect(snapshot.refreshing).toBe(false);
  expect(snapshot.loading).toBe(false);
  expect(snapshot.revision).toBe(revision);
  expect(snapshot.pendingNew).toBe(2);
  expect(snapshot.page?.articles.map(row => row.id)).toEqual(TWO_ARTICLE_PAGE.articles.map(row => row.id));
});

it("a card dislike veils in place, can be undone, pauses while held, then swaps in the next candidate", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const page = { ...TWO_ARTICLE_PAGE, articles: [focusRow(1, "甲"), focusRow(2, "乙"), focusRow(3, "丙")], has_more: true };
    const focus = vi.spyOn(api, "focus").mockResolvedValueOnce(page)
      .mockResolvedValue({ ...page, articles: [focusRow(4, "补位"), focusRow(5, "其后")] });
    const token = { up: false, previous: 1, previous_at: 7, suggested_rule_id: null };
    const rate = vi.spyOn(api, "rate").mockResolvedValue(token);
    const undo = vi.spyOn(api, "undoRating").mockResolvedValue(undefined);
    const store = createArticleState();
    session = createFocusSession(vi.fn(), api.feeds, async () => {}, { articles: store });
    const ids = () => session.getSnapshot().page?.articles.map((row) => row.id);
    session.start(); await flushUpdates();

    // 评分经文章状态写入：卡片与别处显示的同一篇都标成踩，撤销后回到之前的评分。
    await session.dislike(page.articles[0]);
    expect(rate).toHaveBeenCalledWith(1, false);
    expect(store.get(1).feedback).toBe(-1);
    expect(session.findArticle(1)?.feedback).toBe(-1);
    expect(session.getSnapshot().dislikes[1]).toBeDefined();
    await session.dislikeAction(1, { kind: "undo" });
    expect(undo).toHaveBeenCalledWith(1, token);
    expect(store.get(1).feedback).toBe(1);
    expect(session.getSnapshot().dislikes[1]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ids()).toEqual([1, 2, 3]);

    await session.dislike(page.articles[1]);
    await session.dislikeAction(2, { kind: "hold", held: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ids()).toEqual([1, 2, 3]);
    await session.dislikeAction(2, { kind: "hold", held: false });
    await vi.advanceTimersByTimeAsync(5_500);
    expect(ids()).toEqual([1, 4, 3]);
    expect(focus.mock.calls.at(-1)?.[1]).toMatchObject({ excludeIds: [1, 2, 3], more: true });
    expect(session.getSnapshot().dislikes).toEqual({});

    // 窗口没结束就重读：直接生效，这篇不再显示。
    focus.mockResolvedValue({ ...page, articles: [focusRow(1, "甲"), focusRow(3, "丙"), focusRow(4, "补位")] });
    await session.dislike(focusRow(3, "丙"));
    await session.reload();
    expect(session.getSnapshot().dislikes).toEqual({});
    expect(ids()).toEqual([1, 4]);
  } finally { vi.useRealTimers(); }
});

it("defers background sync while hidden without keeping a feed tree of its own", async () => {
  const focus = vi.spyOn(api, "focus").mockResolvedValue(TWO_ARTICLE_PAGE);
  const readFeeds = vi.fn().mockResolvedValue({ folders: [], uncategorized: [], folder_combo: [] });
  session = createFocusSession(vi.fn(), readFeeds);
  session.start();
  await flushUpdates();
  expect(readFeeds).not.toHaveBeenCalled();
  const listener = vi.fn();
  const stop = session.subscribe(listener);

  // Hidden: background and restore signals only mark the list dirty; the highest-priority mode wins.
  session.setVisible(false);
  const callsWhileHidden = focus.mock.calls.length;
  await session.backgroundChanged();
  await session.adoptLatest();
  await session.backgroundChanged({ autoAdopt: false });
  expect(focus.mock.calls.length).toBe(callsWhileHidden);
  expect(listener).not.toHaveBeenCalled();

  // Returning to visible executes the single deferred adoptLatest once.
  focus.mockResolvedValueOnce({ ...TWO_ARTICLE_PAGE, articles: [focusRow(9, "Fresh Top")] });
  session.setVisible(true);
  await flushUpdates();
  expect(focus.mock.calls.length).toBe(callsWhileHidden + 1);
  expect(session.getSnapshot().page?.articles[0].id).toBe(9);
  // A tray restore while visible rereads the list only; source names come from the shared tree.
  await session.adoptLatest();
  expect(focus.mock.calls.length).toBe(callsWhileHidden + 2);
  expect(readFeeds).not.toHaveBeenCalled();
  stop();
});

it("merges hidden signals by priority in either order and catches up once on return", async () => {
  const rows = [1, 2, 3].map(id => focusRow(id, `Row ${id}`));
  const first = { ...TWO_ARTICLE_PAGE, articles: rows, ingested_through: 8 };
  const arrival = { ...TWO_ARTICLE_PAGE, ingested_through: 9, articles: [focusRow(9, "Arrival"), ...rows] };
  const focus = vi.spyOn(api, "focus");
  const ids = () => session.getSnapshot().page?.articles.map(row => row.id);
  const catchUp = async (signals: ({ autoAdopt: boolean } | undefined)[]) => {
    session.stop();
    session = createFocusSession(vi.fn(), api.feeds, async () => {}, { scope: "folder:1" });
    focus.mockResolvedValue(first);
    session.start(); await flushUpdates();
    session.setVisible(false);
    for (const signal of signals) await session.backgroundChanged(signal);
    const reads = focus.mock.calls.length;
    focus.mockResolvedValue(arrival);
    session.setVisible(true);
    session.setVisible(true);
    await flushUpdates();
    expect(focus.mock.calls.length).toBe(reads + 1);
  };
  // Background signals alone adopt the arrival before browsing starts.
  await catchUp([undefined, undefined]);
  expect(ids()).toEqual([9, 1, 2, 3]);
  // A short tray restore asks for the banner; it outranks background signals in either order.
  for (const signals of [[{ autoAdopt: false }, undefined], [undefined, { autoAdopt: false }]]) {
    await catchUp(signals);
    expect(ids()).toEqual([1, 2, 3]);
    expect(session.getSnapshot().pendingNew).toBe(1);
  }
});

it("a hidden catch-up waits for the first read, runs once after it, and a later full read covers it", async () => {
  const firstRead = deferred<typeof TWO_ARTICLE_PAGE>();
  const focus = vi.spyOn(api, "focus").mockImplementationOnce(() => firstRead.promise).mockResolvedValue(TWO_ARTICLE_PAGE);
  session = createFocusSession(vi.fn(), api.feeds, async () => {}, { scope: "folder:1" });
  session.start();
  session.setVisible(false);
  await session.backgroundChanged();
  session.setVisible(true);
  await flushUpdates();
  expect(focus).toHaveBeenCalledTimes(1);
  firstRead.resolve(TWO_ARTICLE_PAGE);
  await flushUpdates();
  expect(focus).toHaveBeenCalledTimes(2);
  expect(session.getSnapshot().loading).toBe(false);

  session.setVisible(false);
  await session.adoptLatest();
  await session.reload();
  session.setVisible(true);
  await flushUpdates();
  expect(focus).toHaveBeenCalledTimes(3);
});

it("drops a background read that settles after a newer one or after a reload", async () => {
  const rows = [1, 2].map(id => focusRow(id, `Row ${id}`));
  const base = { ...TWO_ARTICLE_PAGE, articles: rows, ingested_through: 8 };
  const older = deferred<typeof base>();
  const newer = deferred<typeof base>();
  const focus = vi.spyOn(api, "focus").mockResolvedValueOnce(base)
    .mockImplementationOnce(() => older.promise).mockImplementationOnce(() => newer.promise);
  session.start(); await flushUpdates();
  session.startBrowsing();
  session.setVisibleEnd(1);
  const first = session.backgroundChanged();
  const second = session.backgroundChanged();
  newer.resolve({ ...base, ingested_through: 10, articles: [focusRow(10, "Second"), focusRow(9, "First"), ...rows] });
  await second;
  expect(session.getSnapshot().pendingNew).toBe(2);
  older.resolve({ ...base, ingested_through: 9, articles: [focusRow(9, "First"), ...rows] });
  await first;
  expect(session.getSnapshot().pendingNew).toBe(2);

  // A reload that lands first owns the list; the background read issued before it is dropped.
  const late = deferred<typeof base>();
  focus.mockImplementationOnce(() => late.promise).mockResolvedValueOnce({ ...base, articles: [focusRow(3, "Reloaded")] });
  const background = session.backgroundChanged();
  await session.reload();
  late.resolve({ ...base, ingested_through: 11, articles: [focusRow(11, "Late"), ...rows] });
  await background;
  expect(session.getSnapshot().page?.articles.map(row => row.id)).toEqual([3]);
  expect(session.getSnapshot().pendingNew).toBe(0);
});

it("names failed sources of a manual refresh from the shared feed tree", async () => {
  const notify = vi.fn();
  const feed = { id: 5, title: "Alpha Source", icon_href: "", url: "https://a.example/rss", error: null, noisy: false, folder_id: 0,
    retention_days: null, interval_minutes: null, last_fetched_at: null, next_fetch_at: null, limited_until: null, health: null, position: 0, empty: false };
  const readFeeds = vi.fn().mockResolvedValue({ folders: [], uncategorized: [feed], folder_combo: [] });
  session = createFocusSession(notify, readFeeds);
  vi.spyOn(apiModule, "onSchedulerUpdated").mockResolvedValue(() => {});
  vi.spyOn(api, "refresh").mockResolvedValue({ run_id: "run", operation_id: 1 });
  vi.spyOn(api, "schedulerStatus").mockResolvedValue({
    run_id: "run", version: 1, stopped: false, background: [], background_requested: 0, background_completed: 0, feed_pause: null,
    operations: [{ id: 1, target: 1, completed: 1, inserted: 0, failed: 1, failed_feeds: [5], deleted: 0, skipped: 0, done: true, error: null }],
  });
  vi.spyOn(api, "focus").mockResolvedValue(TWO_ARTICLE_PAGE);
  session.start(); await flushUpdates();
  await session.refresh();
  expect(readFeeds).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls.at(-1)?.[0].message).toContain("Alpha Source");
});

describe("shared article state", () => {
  let store: ArticleState;
  let other: FocusSession;
  const make = (options?: FocusSessionOptions) => createFocusSession(vi.fn(), api.feeds, async () => {}, { ...options, articles: store });
  beforeEach(() => { store = createArticleState(); session = make(); other = make({ scope: "folder:1" }); });
  afterEach(() => { other.stop(); });

  it("shows another list's read, star and rating writes, keeps them through background updates and lets a later full read correct them", async () => {
    const focus = vi.spyOn(api, "focus").mockResolvedValue(TWO_ARTICLE_PAGE);
    const star = vi.spyOn(api, "starArticle").mockResolvedValue(undefined);
    session.start(); other.start(); await flushUpdates();
    const row = (list: FocusSession, id: number) => list.findArticle(id);

    store.set(1, { read: true });
    store.set(2, { feedback: -1 });
    expect(await other.toggleStar(2, false)).toBe(true);
    expect(star).toHaveBeenCalledWith(2, true);
    expect(row(session, 1)?.read).toBe(true);
    expect(row(session, 2)).toMatchObject({ starred: true, feedback: -1 });

    // A background update from before the writes does not roll them back.
    await session.backgroundChanged();
    expect(row(session, 1)?.read).toBe(true);
    expect(row(session, 2)?.starred).toBe(true);

    // A full read issued after the writes is newer than them; it also corrects the other list.
    focus.mockResolvedValueOnce({ ...TWO_ARTICLE_PAGE, articles: [{ ...focusRow(1, "A"), read: false }, focusRow(2, "B")] });
    await session.reload();
    expect(row(session, 1)?.read).toBe(false);
    expect(row(other, 1)?.read).toBe(false);
    expect(row(other, 2)).toMatchObject({ starred: false, feedback: undefined });

    // A write that lands while a read is in flight wins over that read.
    const slow = deferred<typeof TWO_ARTICLE_PAGE>();
    focus.mockImplementationOnce(() => slow.promise);
    const reading = session.reload();
    await flushUpdates();
    store.set(2, { read: true });
    slow.resolve(TWO_ARTICLE_PAGE);
    await reading;
    expect(row(session, 2)?.read).toBe(true);
  });

  it("keeps view side effects in each list: single reads reveal spot checks, bulk marks do not, and a starred list reloads on star changes", async () => {
    const spot = { ...focusRow(3, "Spot"), spot_check: true };
    const starred = new Set([1, 2]);
    const focus = vi.spyOn(api, "focus").mockImplementation(async (_cluster, opts) => opts?.scope
      ? { ...TWO_ARTICLE_PAGE, list_scope: "starred", articles: [...starred].map((id) => ({ ...focusRow(id, `Starred ${id}`), starred: true })) }
      : { ...TWO_ARTICLE_PAGE, articles: [...TWO_ARTICLE_PAGE.articles, spot] });
    vi.spyOn(api, "starArticle").mockImplementation(async (id, on) => { if (on) starred.add(id); else starred.delete(id); });
    vi.spyOn(api, "markClusterRead").mockResolvedValue([3]);
    session.start(); other.start(); await flushUpdates();

    await session.markGroupRead(7);
    expect(session.findArticle(3)?.read).toBe(true);
    expect(session.getSnapshot().spotReviews[3]).toBeUndefined();
    store.set(3, { read: false });
    store.set(3, { read: true });
    expect(session.getSnapshot().spotReviews[3]).toMatchObject({ up: true });

    // Unstarring in the main list drops the row from the starred column at once and rereads that column.
    const reads = focus.mock.calls.length;
    expect(await session.toggleStar(1, true)).toBe(true);
    expect(other.getSnapshot().page?.articles.map((item) => item.id)).toEqual([2]);
    await flushUpdates();
    expect(focus.mock.calls.length).toBe(reads + 1);
    expect(focus.mock.calls.at(-1)?.[1]).toMatchObject({ scope: "folder:1" });
  });

  it("rereads only the list the reader is open on when an article outside it is starred; a hidden column waits", async () => {
    const focus = vi.spyOn(api, "focus").mockResolvedValue(TWO_ARTICLE_PAGE);
    session.start(); other.start(); await flushUpdates();
    const reads = (scope?: string) => focus.mock.calls.filter((call) => (call[1]?.scope) === scope).length;
    const [main, column] = [reads(), reads("folder:1")];

    // 卡片与别的列表的收藏：本列表里没有这篇也不重读。
    store.set(9, { starred: true });
    await flushUpdates();
    expect([reads(), reads("folder:1")]).toEqual([main, column]);

    // 阅读器开在栏目上（从搜索打开了列表外的一篇）：只重读栏目；隐藏时等切回再补一次后台更新。
    other.readerOpened();
    other.setVisible(false);
    store.set(8, { starred: true });
    await flushUpdates();
    expect([reads(), reads("folder:1")]).toEqual([main, column]);
    other.setVisible(true);
    await flushUpdates();
    expect([reads(), reads("folder:1")]).toEqual([main, column + 1]);
    store.set(7, { starred: true });
    await flushUpdates();
    expect([reads(), reads("folder:1")]).toEqual([main, column + 2]);

    // 交还返回定位后不再算开在它上面；取消收藏不重读。
    await other.readerClosed(null);
    store.set(6, { starred: true });
    store.set(7, { starred: false });
    await flushUpdates();
    expect([reads(), reads("folder:1")]).toEqual([main, column + 2]);
  });
});
