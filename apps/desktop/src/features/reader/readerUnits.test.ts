import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReaderView, SearchHitBlocksView } from "../../lib/api";
import { createApiStub, type ApiStub } from "../../test/api";
import { deferred } from "../../test/deferred";
import { ARTICLE_A, ARTICLE_B, TWO_ARTICLE_PAGE, readerView } from "../../test/fixtures/reader";
import { searchHitsOf } from "./readerSearch";
import type { ReaderPorts } from "./readerSession";
import { createReaderUnits } from "./readerUnits";

const box = vi.hoisted(() => ({ stub: null as ApiStub | null }));

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  const api = await import("../../test/api");
  return { ...actual, api: api.createApiProxy(() => box.stub) };
});

const win = window as Window & { __TAURI_INTERNALS__?: unknown };
beforeEach(() => {
  win.__TAURI_INTERNALS__ = {};
  box.stub = createApiStub();
});
afterEach(() => {
  vi.useRealTimers();
  delete win.__TAURI_INTERNALS__;
  box.stub?.assertNoUnexpectedCalls();
});

/** 三个单元脱离 React：根壳回调只记录调用，叠层开合与装配层一样经 `setOpen` 告诉单元。 */
function setup() {
  const units = createReaderUnits(new QueryClient());
  const ports: ReaderPorts = {
    open: false,
    nav: { articles: TWO_ARTICLE_PAGE.articles, hasMore: false, loadMore: async () => {} },
    onRequestOpen: vi.fn(() => { if (!ports.open) { ports.open = true; units.setOpen(true); } }),
    onClose: vi.fn(() => { ports.open = false; units.setOpen(false); }),
    onExit: vi.fn(),
    onClosed: vi.fn(),
    onReading: vi.fn(),
    onReadChange: vi.fn(),
    onToggleStar: vi.fn(async () => true),
    onRate: vi.fn(),
    onDislike: vi.fn(),
    onCite: vi.fn(),
    notify: vi.fn(),
    finishReading: vi.fn(),
    detachTranslation: vi.fn(),
    translate: vi.fn(),
    cycleMode: vi.fn(),
  };
  units.connect(ports);
  const stop = units.mount();
  return { units, ports, stop };
}

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

it("pushes the article being read and hands the list return and dismissed rows back when the overlay closes", async () => {
  box.stub!.handle("openArticle", id => readerView(id));
  const { units, ports, stop } = setup();
  await units.handle.openArticle(ARTICLE_A, { returnToList: true });
  expect(ports.onReading).toHaveBeenLastCalledWith(ARTICLE_A);
  expect(units.session.getSnapshot().session?.view.id).toBe(ARTICLE_A);

  // 在篇目里踩掉另一篇：只记反馈、收起那一行，不换篇。
  await units.drawer.rateInList(ARTICLE_B);
  expect(ports.onDislike).toHaveBeenCalledWith(expect.objectContaining({ id: ARTICLE_B }));
  expect(units.drawer.dismissedIds()).toEqual([ARTICLE_B]);
  expect(units.session.getSnapshot().session?.view.id).toBe(ARTICLE_A);

  units.handle.close();
  expect(ports.onExit).toHaveBeenCalledExactlyOnceWith({ to: "main" });
  expect(ports.onClosed).toHaveBeenCalledExactlyOnceWith({ returnArticleId: ARTICLE_A, dismissedIds: [ARTICLE_B] });
  expect(ports.onReading).toHaveBeenLastCalledWith(null);
  expect(units.session.getSnapshot().session).toBeNull();
  expect(units.drawer.getSnapshot().open).toBe(false);
  stop();
});

it("shows the opening skeleton only after the late-open delay and drops the result once the overlay closes", async () => {
  vi.useFakeTimers();
  const opening = deferred<ReaderView>();
  box.stub!.handle("openArticle", () => opening.promise);
  const { units, ports, stop } = setup();
  const pending = units.handle.openArticle(ARTICLE_A);
  expect(units.session.getSnapshot().opening).toMatchObject({ id: ARTICLE_A, late: false });
  vi.advanceTimersByTime(249);
  expect(ports.onRequestOpen).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(ports.onRequestOpen).toHaveBeenCalledOnce();
  expect(units.session.getSnapshot().opening?.late).toBe(true);

  ports.onClose();
  expect(units.session.getSnapshot().opening).toBeNull();
  opening.resolve(readerView(ARTICLE_A));
  await pending;
  expect(units.session.getSnapshot().session).toBeNull();
  // 打开动作在宿主已完成：列表照样按原文同步已读。
  expect(ports.onReadChange).toHaveBeenCalledWith(ARTICLE_A, true);
  stop();
});

it("keeps search hits that arrive before the article and cycles through them", async () => {
  const article = deferred<ReaderView>();
  box.stub!.handle("openArticle", () => article.promise);
  const hit = (block_id: number) => ({ block_id, ordinal: block_id, section: "", text: "" });
  const blocks: SearchHitBlocksView = { source_hash: readerView(ARTICLE_A).source_hash, total: 2, title_match: false, hits: [hit(3), hit(7)] };
  box.stub!.handle("searchHitBlocks", () => blocks);
  const { units, stop } = setup();
  const pending = units.handle.openArticle(ARTICLE_A, { skipNav: true, search: { query: "q", results: [ARTICLE_A, ARTICLE_B], bodyMatch: true } });
  await flush();
  article.resolve(readerView(ARTICLE_A));
  await pending;
  expect(searchHitsOf(units.session.current())).toEqual({ blockIds: [3, 7], index: 0, blockId: 3 });

  units.search.step(1);
  expect(searchHitsOf(units.session.current())?.blockId).toBe(7);
  units.search.step(1);
  expect(searchHitsOf(units.session.current())?.blockId).toBe(3);
  units.search.dismiss();
  expect(searchHitsOf(units.session.current())).toBeNull();
  stop();
});
