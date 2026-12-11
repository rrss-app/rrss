import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFeedsSession } from "../features/feeds";
import { createFocusSession, FocusTraining, type FocusTrainingHandle } from "../features/focus";
import type { ReaderHostHandle } from "../features/reader";
import { CommandPalette } from "../features/search";
import { i18n } from "../i18n";
import type { RatingUndoView, SearchHitView } from "../lib/api";
import { createApiStub, type ApiStub } from "../test/api";
import { createEventStub, type EventStub } from "../test/events";
import { ARTICLE_A, ARTICLE_B, TWO_ARTICLE_PAGE, focusRow, readerView } from "../test/fixtures/reader";
import { handleReaderReads, pressKey, typeInto } from "../test/fixtures/shell";
import { createReactHarness } from "../test/react";
import { FocusReader } from "./FocusAdapters";

const box = vi.hoisted(() => ({ stub: null as ApiStub | null, events: null as EventStub | null }));

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  const api = await import("../test/api");
  const events = await import("../test/events");
  return { ...actual, api: api.createApiProxy(() => box.stub), ...events.eventListenerExports(() => box.events) };
});

const harness = createReactHarness();
const win = window as Window & { __TAURI_INTERNALS__?: unknown };
beforeEach(() => {
  win.__TAURI_INTERNALS__ = {};
  box.stub = createApiStub();
  handleReaderReads(box.stub);
  box.events = createEventStub();
  // 搜索浮层按宽度决定是否并排预览；虚拟列表按高度决定渲染几行。
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1024);
});
afterEach(() => {
  harness.cleanup();
  vi.restoreAllMocks();
  delete win.__TAURI_INTERNALS__;
  box.stub?.assertNoUnexpectedCalls();
});

const hit = (id: number): SearchHitView => ({
  id, title: id === ARTICLE_A ? "甲文" : "乙文", feed_title: "示例信源", feed_icon_href: "", published_at: null, score: 1, snippet: "",
  read: false, starred: false, title_match: true, body_match: false,
});

/**
 * 与根壳相同的接线：焦点、栏目与订阅会话、阅读器、训练条与搜索浮层都用应用内唯一的文章状态，
 * 阅读器开在焦点列表上。阅读器里的已读、收藏与评分之后，各处的同一篇一致。
 */
it("reader reads, stars and ratings reach the focus list, the column, the feeds list and search results alike", async () => {
  const clock = harness.useClock();
  const undo: RatingUndoView = { up: true, previous: 0, previous_at: 0, suggested_rule_id: null };
  box.stub!.handle("focus", (_cluster, opts) => opts?.scope ? { ...TWO_ARTICLE_PAGE, articles: [focusRow(ARTICLE_A, "甲文")] } : TWO_ARTICLE_PAGE);
  box.stub!.handle("feedsPage", () => ({ articles: TWO_ARTICLE_PAGE.articles, has_more: false, next_cursor: null, hidden_count: 0, scope: "all" }));
  box.stub!.handle("openArticle", (id) => readerView(id));
  box.stub!.handle("markRead", () => {});
  box.stub!.handle("starArticle", () => {});
  box.stub!.handle("rate", (_id, up) => ({ ...undo, up }));
  box.stub!.handle("undoRating", () => {});

  const notify = vi.fn();
  const focus = createFocusSession(notify);
  const column = createFocusSession(notify, undefined, undefined, { scope: "folder:1" });
  const feeds = createFeedsSession(notify);
  const reader = createRef<ReaderHostHandle>();
  const training = createRef<FocusTrainingHandle>();
  let rerender = () => {};
  let open = false;
  function Shell() {
    const [, tick] = useState(0);
    rerender = () => tick((n) => n + 1);
    return <>
      <FocusReader ref={reader} focus={focus} column={column} feeds={feeds} list="focus" columnName="" open={open} dismissible={open} shortcuts={open} inert={false}
        onRequestOpen={() => { open = true; rerender(); }} onClose={() => { open = false; rerender(); }}
        onRate={(row, up) => void training.current?.rate(row, up)} onCite={() => {}} notify={notify} onAsk={() => {}} />
      <FocusTraining ref={training} session={focus} open={false} style={{}} onOpen={() => {}} onClose={() => {}} notify={notify} />
      <CommandPalette open onClose={() => {}} onSearch={async () => [hit(ARTICLE_A), hit(ARTICLE_B)]} onOpen={() => {}} />
    </>;
  }
  const { host } = harness.mount(<QueryClientProvider client={new QueryClient()}><Shell /></QueryClientProvider>);
  const stopFeeds = feeds.subscribe(() => {});
  focus.start(); column.start(); feeds.start();
  typeInto(host.querySelector<HTMLInputElement>(".command-palette-input")!, "示例");
  await clock.advance(200);
  await harness.flush();
  (document.activeElement as HTMLElement | null)?.blur();

  // 结果按搜索给的顺序：第一行是甲文。
  const searchRow = () => host.querySelector<HTMLElement>(".search-row");
  /** 同一篇在焦点、栏目、订阅与搜索结果里的已读与收藏。 */
  const everywhere = () => [
    focus.findArticle(ARTICLE_A), column.findArticle(ARTICLE_A), feeds.getSnapshot().articles.find((row) => row.id === ARTICLE_A),
  ].map((row) => [row?.read, row?.starred]).concat([[searchRow()?.dataset.read === "true", !!searchRow()?.querySelector(".search-row-star")]]);
  const ratings = () => [focus.findArticle(ARTICLE_A)?.feedback, column.findArticle(ARTICLE_A)?.feedback];
  const upPressed = () => host.querySelector(".reader-ending-actions button")?.getAttribute("aria-pressed");
  expect(searchRow()?.textContent).toContain("甲文");
  expect(everywhere()).toEqual([[false, false], [false, false], [false, false], [false, false]]);

  // 打开：宿主标已读；订阅侧栏的未读数随之刷新。
  const counts = box.stub!.callCount("feedCounts");
  await act(async () => { await reader.current!.openArticle(ARTICLE_A, { returnToList: true }); });
  await harness.flush();
  expect(everywhere()).toEqual([[true, false], [true, false], [true, false], [true, false]]);
  expect(box.stub!.callCount("feedCounts")).toBe(counts + 1);

  // 收藏，再改回未读。
  pressKey("s"); await harness.flush();
  expect(everywhere()).toEqual([[true, true], [true, true], [true, true], [true, true]]);
  expect(notify).toHaveBeenLastCalledWith({ message: i18n.t("session.starred", { ns: "focus" }) });
  expect(host.querySelector(`.reader-head-actions button[aria-label='${i18n.t("menu.unstar", { ns: "reader" })}']`)).not.toBeNull();
  pressKey("m"); await harness.flush();
  expect(everywhere()).toEqual([[false, true], [false, true], [false, true], [false, true]]);

  // 文末的赞经训练条记下；提示里撤销后，阅读器与两个焦点列表一起改回。
  act(() => host.querySelector<HTMLButtonElement>(".reader-ending-actions button")!.click());
  await harness.flush();
  expect(ratings()).toEqual([1, 1]);
  expect(upPressed()).toBe("true");
  const liked = [...notify.mock.calls].reverse().map(([notice]) => notice as { onAction?: () => void }).find((notice) => notice.onAction)!;
  await act(async () => { liked.onAction!(); });
  await harness.flush();
  expect(ratings()).toEqual([undefined, undefined]);
  expect(upPressed()).toBe("false");

  // `x` 只记一次踩，接着读下一篇。
  pressKey("x"); await harness.flush();
  expect(ratings()).toEqual([-1, -1]);
  expect(host.querySelector(".reader-title")?.textContent).toBe("乙文");
  expect(everywhere()).toEqual([[false, true], [false, true], [false, true], [false, true]]);

  stopFeeds(); focus.stop(); column.stop();
});
