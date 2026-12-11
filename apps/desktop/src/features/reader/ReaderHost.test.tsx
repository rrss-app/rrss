import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { handleReaderReads } from "../../test/fixtures/shell";
import { settingsKeys } from "../../settings/settingsQuery";
import { act, createRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiStub, type ApiStub } from "../../test/api";
import { createEventStub, type EventStub } from "../../test/events";
import { ARTICLE_A, ARTICLE_B, TWO_ARTICLE_PAGE, focusRow, readerView, translationReply, translationSnapshot } from "../../test/fixtures/reader";
import { createReactHarness } from "../../test/react";
import { ReaderHost, type ReaderHostHandle, type ReaderHostProps } from "./ReaderHost";
import { createArticleState } from "../../lib/articleState";
import { WebLinksContext } from "../../lib/webLinks";
import { i18n } from "../../i18n";
import { deferred } from "../../test/deferred";
import type { WebVerifyStateEvent } from "../../bindings";
import { READER_CACHE_SIZE } from "./readerCache";
import { blockAt, layoutReader, offsetOf, programmaticScroll, readerFrames, restoreProgrammaticScroll, readerLayout, scrollFor, userScroll, VIEW } from "../../test/fixtures/readerLayout";

const box = vi.hoisted(() => ({
  stub: null as ApiStub | null,
  events: null as EventStub | null,
}));

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  const api = await import("../../test/api");
  const events = await import("../../test/events");
  return {
    ...actual,
    api: api.createApiProxy(() => box.stub),
    ...events.eventListenerExports(() => box.events),
  };
});

describe("ReaderHost standalone", () => {
  const harness = createReactHarness();
  const win = window as Window & { __TAURI_INTERNALS__?: unknown };

  beforeEach(() => {
    win.__TAURI_INTERNALS__ = {};
    box.stub = createApiStub();
    handleReaderReads(box.stub);
    box.events = createEventStub();
  });

  afterEach(() => {
    harness.cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete win.__TAURI_INTERNALS__;
    box.stub?.assertNoUnexpectedCalls();
  });

  function key(name: string) {
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    });
  }

  /** 最小根壳：只维护「阅读器是否打开」，其余回调记录调用。`source` 时提供来源视图。 */
  function setup(paginated = false, extra: Array<ReturnType<typeof focusRow>> = [], webContext: React.ContextType<typeof WebLinksContext> = null, source = false) {
    let rows = paginated ? TWO_ARTICLE_PAGE.articles.slice(0, 1) : [...TWO_ARTICLE_PAGE.articles, ...extra];
    let hasMore = paginated;
    const nav = () => ({ articles: rows, hasMore });
    const ref = createRef<ReaderHostHandle>();
    // 阅读器直接经文章状态写入；`reads` 记下单篇写入带来的已读变化。
    const articles = createArticleState();
    const reads: Array<[number, boolean]> = [];
    articles.subscribe(changes => changes.forEach(({ id, patch, kind }) => { if (kind === "write" && patch.read !== undefined) reads.push([id, patch.read]); }));
    const calls = {
      onRequestOpen: vi.fn(),
      onClose: vi.fn(),
      onRate: vi.fn<ReaderHostProps["onRate"]>(),
      onAsk: vi.fn(),
      onCite: vi.fn(),
      onContinueAsking: vi.fn(),
      onExit: vi.fn(),
      onClosed: vi.fn(),
      onReading: vi.fn(),
      notify: vi.fn(),
    };
    const onShowFeed = vi.fn();
    let open = false;
    const props = (): ReaderHostProps => ({
      open,
      dismissible: open,
      shortcuts: open,
      inert: false,
      nav: { ...nav(), getCurrent: nav, loadMore: async () => { rows = TWO_ARTICLE_PAGE.articles; hasMore = false; } },
      articles,
      ...calls,
      ...(source ? { onShowFeed } : {}),
    });
    let rerender: () => void = () => {};
    function Probe() {
      const [, tick] = useState(0);
      rerender = () => tick((n) => n + 1);
      return <ReaderHost ref={ref} {...props()} />;
    }
    calls.onRequestOpen.mockImplementation(() => { open = true; rerender(); });
    calls.onClose.mockImplementation(() => { open = false; rerender(); });
    const client = new QueryClient();
    const mounted = harness.mount(<QueryClientProvider client={client}><WebLinksContext.Provider value={webContext}><Probe /></WebLinksContext.Provider></QueryClientProvider>);
    return { ref, calls, client, host: mounted.host, articles, reads };
  }

  const title = (host: HTMLElement) => host.querySelector(".reader-title")?.textContent;
  const body = (host: HTMLElement) => host.querySelector<HTMLDivElement>(".drawer-body")!;
  const summary = (host: HTMLElement) => host.querySelector(".reader-summary")?.textContent ?? "";
  async function open(ref: React.RefObject<ReaderHostHandle | null>, id: number) {
    await act(async () => { await ref.current!.openArticle(id); });
    await harness.flush();
  }
  it("does not refresh a different article when window extraction returns late", async () => {
    const url = "https://web.example.test/verified";
    const pending = deferred<WebVerifyStateEvent | null>();
    const extract = vi.fn(() => pending.promise);
    const currentSummary = "Current article summary";
    box.stub!.handle("openArticle", id => readerView(id, { summary: currentSummary, ...(id === ARTICLE_A ? { url, web_extracted_at: 1000 } : {}) }));
    box.stub!.handle("reader", id => readerView(id, { summary: "Unexpected late refresh" }));
    const { ref, host } = setup(false, [], { open: vi.fn(), menu: vi.fn(), hasWindow: () => true, extract });
    await open(ref, ARTICLE_A);
    act(() => [...host.querySelectorAll("button")].find(button => button.textContent === "重新抽取")!.click());
    expect(extract).toHaveBeenCalledWith(url);
    await open(ref, ARTICLE_B);
    act(() => pending.resolve({ label: "web-1", url, state: "Extracted", article_id: ARTICLE_A, title: "迟到正文", text_chars: 1000, image_count: 0, reason: null }));
    await harness.flush();
    expect(title(host)).toBe("乙文");
    expect(host.querySelector(".web-origin")).toBeNull();
    expect(summary(host)).toContain(currentSummary);
  });

  function measureBlocks() {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const top = this.dataset.blockId === undefined ? 0 : 400 + Number(this.dataset.blockId) * 200 - (this.closest(".drawer-body")?.scrollTop ?? 0);
      return { top, bottom: top + 200, left: 0, right: 640, width: 640, height: 200, x: 0, y: top, toJSON: () => ({}) };
    });
    return { v: 1, blocks: Array.from({ length: 12 }, (_, i) => ({ t: "p", inlines: [{ t: "t", text: `段落 ${i}` }] })) };
  }

  it("returning during web extraction isolates its late result", async () => {
    box.stub!.handle("openArticle", id => readerView(id));
    const { ref, host } = setup();
    await open(ref, ARTICLE_A);
    const pending = box.stub!.deferNext("openWebLink");
    act(() => { void ref.current!.openWebLink("https://web.example.test/story"); });
    expect(title(host)).toBe("甲文");
    act(() => { expect(ref.current!.back()).toBe(true); });
    pending.resolve({ article_id: 10, temporary: true, actual_host: "web.example.test", actual_url: "https://web.example.test/story", layer: "General" as const, text_chars: 100, image_count: 0 });
    await harness.flush();
    expect(title(host)).toBe("甲文");
    expect(box.stub!.callCount("openArticle")).toBe(1);
  });

  it("closing during web extraction isolates its late failure", async () => {
    const { ref, host, calls } = setup();
    const pending = box.stub!.deferNext("openWebLink");
    act(() => { void ref.current!.openWebLink("https://web.example.test/story"); });
    act(() => { ref.current!.close(); });
    await harness.flush();
    pending.reject({ kind: "Network", error: { code: "reader_fulltext_network", detail: "offline" } });
    await harness.flush();
    expect(calls.onRequestOpen).not.toHaveBeenCalled();
    expect(host.querySelector(".web-failure")).toBeNull();
  });

  it("can retry reading after a content change cancels extraction", async () => {
    const url = "https://web.example/story";
    box.stub!.handle("openArticle", id => readerView(id));
    box.stub!.handle("openWebLink", () => ({ article_id: ARTICLE_A, temporary: true,
      actual_host: "web.example", actual_url: url, layer: "General" as const, text_chars: 100, image_count: 0 }));
    const { ref, host } = setup();
    const pending = box.stub!.deferNext("openWebLink");
    act(() => { void ref.current!.openWebLink(url); });
    pending.reject({ kind: "Changed", error: { code: "web_extraction_page_changed" } });
    await harness.flush();
    const retry = [...host.querySelectorAll("button")].find(button => button.textContent === i18n.t("web.failure.retry", { ns: "reader" }));
    await act(async () => { retry!.click(); });
    await harness.flush();
    expect(title(host)).toBe(readerView(ARTICLE_A).title);
    expect(host.querySelector(".web-failure")).toBeNull();
  });

  it("a late collection updates the saved web page in the return stack", async () => {
    box.stub!.handle("openArticle", id => readerView(id));
    box.stub!.handle("openWebLink", url => ({ article_id: url.endsWith("/one") ? 10 : 11, temporary: true,
      actual_host: "web.example.test", actual_url: "https://web.example.test/story", layer: "General" as const, text_chars: 100, image_count: 0 }));
    const { ref, host } = setup();
    await act(async () => { await ref.current!.openWebLink("https://web.example.test/one"); });
    const pending = box.stub!.deferNext("collectArticle");
    act(() => { host.querySelector<HTMLButtonElement>('[aria-label="收录"]')!.click(); });
    await act(async () => { await ref.current!.openWebLink("https://web.example.test/two"); });
    pending.resolve();
    await harness.flush();
    act(() => { expect(ref.current!.back()).toBe(true); });
    expect(host.querySelector<HTMLButtonElement>('[aria-label="已收录"]')?.disabled).toBe(true);
    expect(host.querySelector(".web-origin")?.textContent).not.toContain("临时打开");
  });

  it("follows article state written elsewhere on the shown page, its cache, a citation's collection and a later open", async () => {
    box.stub!.handle("openArticle", id => readerView(id));
    box.stub!.handle("openWebLink", url => ({ article_id: url.endsWith("/one") ? 10 : 11, temporary: true,
      actual_host: "web.example.test", actual_url: "https://web.example.test/story", layer: "General" as const, text_chars: 100, image_count: 0 }));
    const { ref, host, articles } = setup();
    const upPressed = () => host.querySelector(".reader-ending-actions button")?.getAttribute("aria-pressed");
    await open(ref, ARTICLE_A);
    // 列表上收藏、训练条撤销后改回的评分：当前页立刻跟着改。
    act(() => articles.set(ARTICLE_A, { starred: true, feedback: 1 }));
    expect(host.querySelector('[aria-label="取消收藏"]')).not.toBeNull();
    expect(upPressed()).toBe("true");
    act(() => articles.set(ARTICLE_A, { feedback: 0 }));
    expect(upPressed()).toBe("false");
    // 不在显示的那篇只改缓存：再打开时先显示的缓存就是新状态。
    await open(ref, ARTICLE_B);
    act(() => articles.set(ARTICLE_A, { feedback: -1 }));
    box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    expect(host.querySelector('[aria-label="取消收藏"]')).not.toBeNull();
    expect(host.querySelector(".reader-ending-actions button[aria-pressed='true']")?.textContent).toContain(i18n.t("ending.rating.down", { ns: "reader" }));

    // 网页窗口里的引用收录了文章：当前网页与返回栈上的那页都不再是临时打开。
    await act(async () => { await ref.current!.openWebLink("https://web.example.test/one"); });
    await act(async () => { await ref.current!.openWebLink("https://web.example.test/two"); });
    expect(host.querySelector(".web-origin")?.textContent).toContain("临时打开");
    act(() => { articles.set(11, { collected: true }); articles.set(10, { collected: true }); });
    expect(host.querySelector<HTMLButtonElement>('[aria-label="已收录"]')?.disabled).toBe(true);
    act(() => { expect(ref.current!.back()).toBe(true); });
    expect(host.querySelector(".web-origin")?.textContent).not.toContain("临时打开");
  });

  it("shows cached content and position before open returns, then reconciles in place and syncs read once", async () => {
    const document = measureBlocks();
    box.stub!.handle("openArticle", id => readerView(id, { document }));
    const { ref, calls, host, articles, reads } = setup();
    await open(ref, ARTICLE_A);
    body(host).scrollTop = 1800;
    await open(ref, ARTICLE_B);
    // 别处把甲文改回了未读：缓存先显示时不算已读，打开在宿主完成后才记一次。
    articles.set(ARTICLE_A, { read: false });
    reads.length = 0; calls.onRequestOpen.mockClear();
    const count = box.stub!.callCount("openArticle");
    const pending = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    expect(title(host)).toBe("甲文");
    expect(body(host).scrollTop).toBe(1800);
    expect(box.stub!.callCount("openArticle")).toBe(count + 1);
    expect(reads).toEqual([]);
    const element = body(host);
    pending.resolve(readerView(ARTICLE_A, { document, summary: "核对后的摘要" }));
    await harness.flush();
    expect(summary(host)).toContain("核对后的摘要");
    expect(body(host)).toBe(element);
    expect(body(host).scrollTop).toBe(1800);
    expect(reads).toEqual([[ARTICLE_A, true]]);
    expect(calls.onRequestOpen).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });

  it("resets to the top on a changed source without replaying the opening citation anchor", async () => {
    const document = measureBlocks();
    let current = readerView(ARTICLE_A, { document });
    box.stub!.handle("openArticle", id => id === ARTICLE_A ? current : readerView(id));
    box.stub!.handle("translateSnapshot", id => translationReply(id === ARTICLE_A ? current : readerView(id)));
    const { ref, host } = setup();
    await open(ref, ARTICLE_A);
    await open(ref, ARTICLE_B);
    const pending = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A, { anchor: { blockId: 8 }, citationSource: { kind: "thread", threadId: 9, title: "缓存会话" } }); });
    await harness.flush();
    const previous = body(host);
    expect(previous.scrollTop).toBeGreaterThan(1000);
    expect(host.querySelector(".reader-block-highlight")).not.toBeNull();
    current = { ...current, source_hash: "changed" };
    pending.resolve(current);
    await harness.flush();
    expect(body(host)).not.toBe(previous);
    expect(body(host).scrollTop).toBe(0);
    expect(host.querySelector(".reader-block-highlight")).toBeNull();
    expect(host.querySelector('[aria-label="对话"]')).not.toBeNull();
    vi.restoreAllMocks();
  });

  it.each([false, true])("keeps a late open only in the cache after navigation / close (%s)", async closed => {
    box.stub!.handle("openArticle", id => readerView(id));
    const { ref, calls, host } = setup();
    await open(ref, ARTICLE_A);
    const pending = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await open(ref, ARTICLE_B);
    if (closed) act(() => ref.current!.close());
    const count = calls.onRequestOpen.mock.calls.length;
    pending.resolve(readerView(ARTICLE_A, { summary: "迟到的甲文快照" }));
    await harness.flush();
    expect(title(host)).toBe(closed ? undefined : "乙文");
    expect(calls.onRequestOpen).toHaveBeenCalledTimes(count);
    const next = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    expect(summary(host)).toContain("迟到的甲文快照");
    next.resolve(readerView(ARTICLE_A));
    await harness.flush();
  });

  it("does not let an older same-article response replace a newer cached snapshot", async () => {
    box.stub!.handle("openArticle", id => readerView(id));
    const { ref, host } = setup();
    await open(ref, ARTICLE_A);
    const old = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await open(ref, ARTICLE_B);
    const latest = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    latest.resolve(readerView(ARTICLE_A, { summary: "最新快照" }));
    await harness.flush();
    old.resolve(readerView(ARTICLE_A, { summary: "过期快照" }));
    await harness.flush();
    expect(summary(host)).toContain("最新快照");
    await open(ref, ARTICLE_B);
    box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    expect(summary(host)).toContain("最新快照");
  });

  it("does not overwrite a late snapshot with the old displayed session while another article is loading", async () => {
    box.stub!.handle("openArticle", id => readerView(id));
    const { ref, host } = setup();
    await open(ref, ARTICLE_A);
    const pendingA = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    const pendingB = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_B); });
    pendingA.resolve(readerView(ARTICLE_A, { summary: "迟到的新快照" }));
    await harness.flush();
    // 乙文尚未返回，旧甲文还在屏幕上。配图只合入缓存自己的最新数据。
    act(() => box.events!.emit("media:ready", { article_id: ARTICLE_A, media: { src: "photo.png", href: "rrss://media/photo", width: null, height: null, error: "" } }));
    await harness.flush();
    expect(summary(host)).not.toContain("迟到的新快照");
    pendingB.resolve(readerView(ARTICLE_B));
    await harness.flush();
    box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    expect(summary(host)).toContain("迟到的新快照");
  });

  it("evicts the least recently used article when the ninth is opened", async () => {
    box.stub!.handle("openArticle", id => readerView(id, { title: `文章 ${id}` }));
    const { ref, host } = setup();
    expect(READER_CACHE_SIZE).toBe(8);
    for (let id = 1; id <= READER_CACHE_SIZE; id++) await open(ref, id);
    await open(ref, 1); // 使用，而非响应到达时间决定 LRU。
    await open(ref, 9);
    const hit = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(1); });
    await harness.flush();
    expect(title(host)).toBe("文章 1");
    const miss = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(2); });
    await harness.flush();
    expect(title(host)).toBe("文章 1");
    miss.resolve(readerView(2, { title: "重新读取文章 2" }));
    hit.resolve(readerView(1));
    await harness.flush();
    expect(title(host)).toBe("重新读取文章 2");
  });

  it("keeps cached content on open failure, reports once, and does not sync read", async () => {
    box.stub!.handle("openArticle", id => readerView(id));
    const { ref, calls, host, articles, reads } = setup();
    await open(ref, ARTICLE_A);
    act(() => ref.current!.close());
    articles.set(ARTICLE_A, { read: false });
    reads.length = 0;
    const pending = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    pending.reject(new Error("offline"));
    await harness.flush();
    expect(title(host)).toBe("甲文");
    expect(host.textContent).toContain("正文 1");
    expect(calls.notify.mock.calls).toEqual([[{ message: "打开失败：offline" }]]);
    expect(reads).toEqual([]);
    expect(articles.get(ARTICLE_A).read).toBe(false);
  });

  it.each(["fulltext", "summary", "translation", "star", "feedback", "media", "cover"] as const)("writes %s updates through to the next cached open", async kind => {
    const clock = harness.useClock();
    const coverHref = "rrss://localhost/media/9";
    let current = readerView(ARTICLE_A, { truncated: true });
    box.stub!.handle("openArticle", id => id === ARTICLE_A ? current : readerView(id));
    box.stub!.handle("translateSnapshot", id => translationReply(id === ARTICLE_A ? current : readerView(id)));
    box.stub!.handle("starArticle", () => {});
    const { ref, calls, host, articles } = setup();
    // 评分流程记下评分后，阅读器经文章状态标出。
    calls.onRate.mockImplementation((article, up) => articles.set(article.id, { feedback: up ? 1 : -1 }));
    await open(ref, ARTICLE_A);
    if (kind === "fulltext") {
      box.stub!.handle("fetchFulltext", () => current = { ...current, source_hash: "fulltext", truncated: false,
        document: { v: 1, blocks: [{ t: "p", inlines: [{ t: "t", text: "新的完整正文" }] }] } });
      key("u");
    } else if (kind === "summary") {
      box.stub!.handle("summarize", () => "新生成摘要");
      act(() => host.querySelector<HTMLButtonElement>('[aria-label="生成本篇摘要"]')!.click());
    } else if (kind === "translation") {
      box.stub!.handle("translate", () => translationReply(current, translationSnapshot(current, {
        phase: "completed", save: "saved", units: ["done", "done"], title: "Cached translation",
        blocks: [{ index: 0, ir: { t: "p", inlines: [{ t: "t", text: "Translated body" }] } }],
      })));
      key("t");
    } else if (kind === "star") key("s");
    else if (kind === "feedback") {
      act(() => host.querySelector<HTMLButtonElement>('.reader-ending-actions button')!.click());
    } else if (kind === "media") {
      current = { ...current, document: { v: 1, blocks: [{ t: "img", src: "photo.png", alt: "图片" }] } };
      box.stub!.handle("fetchFulltext", () => current);
      key("u"); await harness.flush();
      act(() => box.events!.emit("media:ready", { article_id: ARTICLE_A, media: { src: "photo.png", href: "rrss://media/photo", width: null, height: null, error: "" } }));
    } else {
      current = { ...current, document: { v: 1, blocks: [{ t: "embed", url: "https://www.youtube.com/watch?v=example", kind: "youtube" }] } };
      box.stub!.handle("fetchFulltext", () => current);
      key("u"); await harness.flush();
      act(() => box.events!.emit("embed:cover", { article_id: ARTICLE_A, cover: { url: "https://www.youtube.com/watch?v=example", open_url: "https://www.youtube.com/watch?v=example", cover_href: coverHref, failed: false, title: "视频", site: "youtube", author: "", duration_secs: null } }));
    }
    await harness.flush(); await clock.advance(100);
    await open(ref, ARTICLE_B);
    box.stub!.deferNext("openArticle");
    box.stub!.deferNext("translateSnapshot");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    if (kind === "fulltext") expect(host.textContent).toContain("新的完整正文");
    if (kind === "summary") expect(summary(host)).toContain("新生成摘要");
    if (kind === "translation") { key("v"); expect(host.textContent).toContain("Translated body"); }
    if (kind === "star") expect(host.querySelector('[aria-label="取消收藏"]')).not.toBeNull();
    if (kind === "feedback") expect(host.querySelector('.reader-ending-actions button')?.getAttribute("aria-pressed")).toBe("true");
    if (kind === "media") expect(host.querySelector('img[src="rrss://media/photo"]')).not.toBeNull();
    if (kind === "cover") expect(host.querySelector(`img[src="${coverHref}"]`)).not.toBeNull();
  });

  it("protects edits made while a cached open is being checked", async () => {
    box.stub!.handle("openArticle", id => readerView(id));
    box.stub!.handle("summarize", () => "等待时写的摘要");
    box.stub!.handle("starArticle", () => {});
    const { ref, host } = setup();
    await open(ref, ARTICLE_A);
    await open(ref, ARTICLE_B);
    const pending = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    key("s");
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="生成本篇摘要"]')!.click());
    await harness.flush();
    pending.resolve(readerView(ARTICLE_A, { summary: "旧摘要" }));
    await harness.flush();
    expect(summary(host)).toContain("等待时写的摘要");
    expect(host.querySelector('[aria-label="取消收藏"]')).not.toBeNull();
  });

  it("does not undo fulltext replacement when the cached open returns its old body", async () => {
    let current = readerView(ARTICLE_A, { truncated: true });
    box.stub!.handle("openArticle", id => id === ARTICLE_A ? current : readerView(id));
    box.stub!.handle("translateSnapshot", id => translationReply(id === ARTICLE_A ? current : readerView(id)));
    box.stub!.handle("fetchFulltext", () => current = { ...current, source_hash: "replacement", truncated: false,
      document: { v: 1, blocks: [{ t: "p", inlines: [{ t: "t", text: "替换的全文" }] }] } });
    const { ref, host } = setup();
    await open(ref, ARTICLE_A);
    await open(ref, ARTICLE_B);
    const old = current;
    const pending = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    key("u"); await harness.flush();
    const element = body(host);
    pending.resolve(old);
    await harness.flush();
    expect(body(host)).toBe(element);
    expect(host.textContent).toContain("替换的全文");
  });

  it("keeps hostless preview outside the cache", async () => {
    delete win.__TAURI_INTERNALS__;
    box.stub!.handle("openArticle", () => { throw new Error("no host"); });
    const { ref, calls, host } = setup();
    await open(ref, ARTICLE_A);
    expect(title(host)).toBe("甲文");
    act(() => ref.current!.close());
    calls.onRequestOpen.mockClear();
    const pending = box.stub!.deferNext("openArticle");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    expect(title(host)).toBeUndefined();
    expect(calls.onRequestOpen).not.toHaveBeenCalled();
    pending.reject(new Error("no host"));
    await harness.flush();
    expect(title(host)).toBe("甲文");
    expect(box.stub!.callCount("translateSnapshot")).toBe(0);
  });

  it("rechecks and attaches translation even when the cached article already has a completed translation", async () => {
    const clock = harness.useClock();
    const current = readerView(ARTICLE_A, { translation_ready: true, translated_title: "Old title" });
    box.stub!.handle("openArticle", id => id === ARTICLE_A ? current : readerView(id));
    box.stub!.handle("translateSnapshot", id => translationReply(id === ARTICLE_A ? current : readerView(id)));
    const { ref, host } = setup();
    await open(ref, ARTICLE_A);
    await open(ref, ARTICLE_B);
    const count = box.stub!.callCount("translateSnapshot");
    box.stub!.deferNext("openArticle");
    const snapshot = box.stub!.deferNext("translateSnapshot");
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    expect(box.stub!.callCount("translateSnapshot")).toBe(count + 1);
    snapshot.resolve(translationReply(current, translationSnapshot(current, {
      phase: "completed", save: "saved", units: ["done", "done"], title: "Live translation",
      blocks: [{ index: 0, ir: { t: "p", inlines: [{ t: "t", text: "Latest translation" }] } }],
    })));
    await harness.flush(); await clock.advance(100);
    expect(box.stub!.callCount("translateAttach")).toBe(1);
    key("v");
    expect(title(host)).toBe("Live translation");
    expect(box.stub!.callCount("translate")).toBe(0);
  });

  it("opens through the handle, syncs read state, and handles m / v / s shortcuts itself", async () => {
    box.stub!.handle("openArticle", (id: number) =>
      readerView(id, id === ARTICLE_A ? { translation_ready: true, translated_title: "Article A" } : {}),
    );
    box.stub!.handle("translateSnapshot", id => translationReply(readerView(id, id === ARTICLE_A ? { translation_ready: true, translated_title: "Article A" } : {})));
    const marked: Array<[number, boolean]> = [];
    box.stub!.handle("markRead", (id: number, read: boolean) => { marked.push([id, read]); });
    const star = vi.fn();
    box.stub!.handle("starArticle", star);
    const { ref, calls, host, articles } = setup(true);

    await act(async () => { await ref.current!.openArticle(ARTICLE_A, { returnToList: true }); });
    await harness.flush();
    expect(articles.get(ARTICLE_A).read).toBe(true);
    expect(calls.onRequestOpen).toHaveBeenCalledOnce();
    expect(host.querySelector(".reader-title")?.textContent).toBe("甲文");
    expect(host.querySelector<HTMLButtonElement>('[aria-label="下一篇"]')?.disabled).toBe(false);

    key("v");
    await harness.flush();
    expect(host.querySelector(".reader-title")?.textContent).toBe("Article A");
    expect(host.querySelector('.reader-view-rail [aria-checked="true"]')?.getAttribute("aria-label")).toBe("双语");

    key("m");
    await harness.flush();
    expect(marked).toEqual([[ARTICLE_A, false]]);
    expect(articles.get(ARTICLE_A).read).toBe(false);

    key("s");
    await harness.flush();
    expect(star).toHaveBeenCalledWith(ARTICLE_A, true);
    expect(articles.get(ARTICLE_A).starred).toBe(true);
    expect(calls.notify).toHaveBeenLastCalledWith({ message: i18n.t("session.starred", { ns: "focus" }) });
    expect(host.querySelector('button[aria-label="取消收藏"]')).not.toBeNull();

    key("j");
    await harness.flush();
    expect(host.querySelector(".reader-title")?.textContent).toBe("乙文");
    expect(host.querySelector('.reader-view-rail')).toBeNull();
    // 根壳关闭时把列表定位交还给它：J 之后是乙文。
    act(() => calls.onClose());
    expect(calls.onClosed).toHaveBeenLastCalledWith({ returnArticleId: ARTICLE_B, dismissedIds: [] });
    await open(ref, ARTICLE_B);
    key("k");
    await harness.flush();
    expect(host.querySelector(".reader-title")?.textContent).toBe("甲文");
  });

  it("commits one article's read-state writes in the order the user made them", async () => {
    // 宿主可能反序完成：打开在完成时标已读，M 在完成时写未读。
    const read = new Map<number, boolean>();
    let openGate: Promise<void> | null = null;
    let markGate: Promise<void> | null = null;
    box.stub!.handle("openArticle", async (id: number) => { if (openGate) await openGate; read.set(id, true); return readerView(id); });
    box.stub!.handle("markRead", async (id: number, value: boolean) => { if (markGate) await markGate; read.set(id, value); });
    const { ref, articles } = setup();
    await open(ref, ARTICLE_A);
    await open(ref, ARTICLE_B);
    const opening = deferred<void>();
    openGate = opening.promise;
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    key("m"); await harness.flush();
    opening.resolve(); await harness.flush();
    expect(read.get(ARTICLE_A)).toBe(false);
    expect(articles.get(ARTICLE_A).read).toBe(false);
    openGate = null;
    const marking = deferred<void>();
    markGate = marking.promise;
    key("m"); await harness.flush();
    act(() => { void ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    marking.resolve(); await harness.flush();
    expect(read.get(ARTICLE_A)).toBe(true);
    expect(articles.get(ARTICLE_A).read).toBe(true);
  });

  it("keeps the conversation return only until a different article is opened", async () => {
    box.stub!.handle("openArticle", (id: number) => readerView(id));
    const { ref, calls, host } = setup();
    await act(async () => { await ref.current!.openArticle(ARTICLE_A, { citationSource: { kind: "thread", threadId: 9, title: "原会话" } }); });
    await harness.flush();
    expect(calls.onReading).toHaveBeenLastCalledWith(ARTICLE_A);
    key("q");
    expect(calls.onContinueAsking).toHaveBeenCalledOnce();
    // 同篇重新打开不等于换篇；关闭句柄用于根壳 Esc / Backspace。
    await act(async () => { await ref.current!.openArticle(ARTICLE_A); });
    act(() => ref.current!.close());
    expect(calls.onExit).toHaveBeenLastCalledWith({ to: "thread", threadId: 9 });
    await act(async () => { await ref.current!.openArticle(ARTICLE_A, { citationSource: { kind: "thread", threadId: 9, title: "原会话" } }); });
    key("j"); await harness.flush();
    key("k"); await harness.flush();
    key("q");
    expect(calls.onContinueAsking).toHaveBeenCalledOnce();
    expect(host.querySelector(".reader-title")?.textContent).toBe("甲文");
    act(() => ref.current!.close());
    expect(calls.onExit).toHaveBeenLastCalledWith({ to: "main" });
    expect(calls.onReading).toHaveBeenLastCalledWith(null);
  });

  it("resumes a citation detour with its original parent instead of the citation target", async () => {
    box.stub!.handle("openArticle", id => readerView(id));
    box.stub!.handle("openWebLink", () => ({ article_id: ARTICLE_B, temporary: true,
      actual_host: "return.example", actual_url: "https://return.example/story", layer: "General" as const, text_chars: 100, image_count: 0 }));
    const { ref, calls } = setup();
    await act(async () => { await ref.current!.openArticle(ARTICLE_A, { returnToList: true }); });
    await act(async () => { await ref.current!.openWebLink("https://return.example/story"); });
    const point = ref.current!.captureReturn()!;
    act(() => ref.current!.close());
    act(() => ref.current!.close());
    await harness.flush();
    await act(async () => { await point.resume({ kind: "thread", threadId: 9, title: "Citation conversation" }); });
    expect(calls.onReading).toHaveBeenLastCalledWith(ARTICLE_B);
    key("q");
    expect(calls.onContinueAsking).toHaveBeenCalledOnce();
    act(() => ref.current!.close());
    expect(calls.onReading).toHaveBeenLastCalledWith(ARTICLE_A);
    act(() => ref.current!.close());
    await harness.flush();
    expect(calls.onReading).toHaveBeenLastCalledWith(null);
    expect(calls.onClosed).toHaveBeenLastCalledWith({ returnArticleId: ARTICLE_A, dismissedIds: [] });
    expect(calls.onExit).not.toHaveBeenCalledWith(expect.objectContaining({ to: "thread" }));
  });

  it("keeps the original entry when a conversation citation opens a different article and a detour", async () => {
    box.stub!.handle("openArticle", id => readerView(id));
    box.stub!.handle("openWebLink", () => ({ article_id: 3, temporary: true,
      actual_host: "return.example", actual_url: "https://return.example/story", layer: "General" as const, text_chars: 100, image_count: 0 }));
    const { ref, calls } = setup();
    await act(async () => { await ref.current!.openArticle(ARTICLE_A, { returnToList: true }); });
    const original = ref.current!.captureReturn()!;
    await act(async () => { await ref.current!.openArticle(ARTICLE_B, { citationSource: { kind: "thread", threadId: 9, title: "Citation conversation" } }); });
    await act(async () => { await ref.current!.openWebLink("https://return.example/story"); });
    const point = ref.current!.captureReturn(original.entry)!;
    act(() => calls.onClose());
    await harness.flush();
    await act(async () => { await point.resume({ kind: "thread", threadId: 9, title: "Citation conversation" }); });
    expect(calls.onReading).toHaveBeenLastCalledWith(3);
    act(() => ref.current!.close());
    expect(calls.onReading).toHaveBeenLastCalledWith(ARTICLE_B);
    act(() => ref.current!.close());
    await harness.flush();
    expect(calls.onReading).toHaveBeenLastCalledWith(null);
    expect(calls.onClosed).toHaveBeenLastCalledWith({ returnArticleId: ARTICLE_B, dismissedIds: [] });
    expect(calls.onExit).not.toHaveBeenCalledWith(expect.objectContaining({ to: "thread" }));
  });

  it.each([false, true])("ignores a superseded return-path load, including failure (%s)", async failure => {
    box.stub!.handle("openArticle", id => readerView(id));
    box.stub!.handle("openWebLink", () => ({ article_id: ARTICLE_B, temporary: true,
      actual_host: "return.example", actual_url: "https://return.example/story", layer: "General" as const, text_chars: 100, image_count: 0 }));
    const { ref, calls } = setup();
    await open(ref, ARTICLE_A);
    await act(async () => { await ref.current!.openWebLink("https://return.example/story"); });
    const point = ref.current!.captureReturn()!;
    for (let id = 3; id <= 11; id++) await open(ref, id);
    act(() => ref.current!.close());
    await harness.flush();
    const pending = box.stub!.deferNext("reader");
    let restoring!: Promise<void>;
    act(() => { restoring = point.resume(); });
    await harness.flush();
    await open(ref, 3);
    await act(async () => {
      if (failure) pending.reject(new Error("Return source unavailable"));
      else pending.resolve(readerView(ARTICLE_A));
      await restoring;
    });
    expect(calls.onReading).toHaveBeenLastCalledWith(3);
    act(() => { expect(ref.current!.back()).toBe(false); });
  });

  it("does not replay a citation anchor after fulltext changes the body version", async () => {
    const document = { v: 1, blocks: Array.from({ length: 3 }, () => ({ t: "p", inlines: [{ t: "t", text: "正文" }] })) };
    const view = readerView(ARTICLE_A, { truncated: true, document });
    box.stub!.handle("openArticle", () => view);
    box.stub!.handle("translateSnapshot", () => translationReply(view));
    box.stub!.handle("fetchFulltext", () => ({ ...view, source_hash: "new-body", truncated: false }));
    const { ref, host } = setup();
    await act(async () => { await ref.current!.openArticle(ARTICLE_A, { anchor: { blockId: 2 } }); });
    await harness.flush();
    expect(host.querySelector(".reader-block-highlight")).not.toBeNull();
    key("u"); await harness.flush();
    expect(host.querySelector(".reader-block-highlight")).toBeNull();
  });

  it("keeps T translation and U fulltext shortcuts with their original eligibility", async () => {
    const view = readerView(ARTICLE_A, { truncated: true });
    box.stub!.handle("openArticle", () => view);
    box.stub!.handle("translateSnapshot", () => translationReply(view));
    const translate = vi.fn(() => translationReply(view));
    const fulltext = vi.fn(() => ({ ...view, truncated: false }));
    box.stub!.handle("translate", translate);
    box.stub!.handle("fetchFulltext", fulltext);
    const { ref } = setup();
    await act(async () => { await ref.current!.openArticle(ARTICLE_A); });
    await harness.flush();
    key("t");
    await harness.flush();
    expect(translate).toHaveBeenCalledWith(ARTICLE_A, "default", null);
    key("u");
    await harness.flush();
    expect(fulltext).toHaveBeenCalledWith(ARTICLE_A);
    key("u");
    await harness.flush();
    expect(box.stub!.callCount("fetchFulltext")).toBe(1);
  });

  it("starts translation once when automatic translation applies, and waits for a click when it does not", async () => {
    // 翻译会话的首次发布按帧合并；推进时钟让它确定发生，不靠真实时间碰巧过了一帧。
    const clock = harness.useClock();
    const auto = { lang: "en", title: null, words: 120, max_words: 6000, view: "translated" };
    const start = readerView(ARTICLE_A, { auto_translate: { ...auto, body: "start" } });
    const long = readerView(ARTICLE_B, { auto_translate: { ...auto, body: "too_long", words: 9800 } });
    box.stub!.handle("openArticle", (id: number) => (id === ARTICLE_A ? start : long));
    box.stub!.handle("translateSnapshot", (id: number) => translationReply(id === ARTICLE_A ? start : long));
    const translate = vi.fn((id: number) => translationReply(id === ARTICLE_A ? start : long));
    box.stub!.handle("translate", translate);
    const { ref, host } = setup();
    await open(ref, ARTICLE_A);
    await clock.advance(100);
    await harness.flush();
    expect(translate).toHaveBeenCalledTimes(1);
    expect(translate).toHaveBeenCalledWith(ARTICLE_A, "default", null);

    await open(ref, ARTICLE_B);
    await clock.advance(100);
    await harness.flush();
    expect(translate).toHaveBeenCalledTimes(1);
    const action = host.querySelector<HTMLButtonElement>(".reader-lang-strip button");
    expect(action).not.toBeNull();
    act(() => action!.click());
    await harness.flush();
    expect(translate).toHaveBeenLastCalledWith(ARTICLE_B, "default", null);
  });

  it("drops every in-flight result once the shell closes the reader", async () => {
    const gates: Array<{ id: number; resolve: (v: ReturnType<typeof readerView>) => void }> = [];
    box.stub!.handle("openArticle", (id: number) => {
      const pending = deferred<ReturnType<typeof readerView>>();
      gates.push({ id, resolve: pending.resolve });
      return pending.promise;
    });
    const { ref, calls, host, articles } = setup();

    void ref.current!.openArticle(ARTICLE_A);
    await harness.flush();
    gates[0].resolve(readerView(ARTICLE_A));
    await harness.flush();
    expect(host.querySelector(".reader-title")?.textContent).toBe("甲文");

    key("j");
    await harness.flush();
    expect(gates.map((g) => g.id)).toEqual([ARTICLE_A, ARTICLE_B]);
    act(() => calls.onClose());
    await harness.flush();
    expect(host.querySelector(".reader-stage")).toBeNull();

    gates[1].resolve(readerView(ARTICLE_B));
    await harness.flush();
    expect(calls.onRequestOpen).toHaveBeenCalledOnce();
    expect(articles.get(ARTICLE_B).read).toBe(true);
    expect(host.querySelector(".reader-stage")).toBeNull();
  });

  it("opens the article drawer and rates the current row before moving forward", async () => {
    box.stub!.handle("openArticle", (id: number) => readerView(id));
    const rate = vi.fn(() => ({ up: false, previous: 0, previous_at: 0, suggested_rule_id: null }));
    box.stub!.handle("rate", rate);
    const { ref, calls, host, articles } = setup();
    await act(async () => { await ref.current!.openArticle(ARTICLE_A, { returnToList: true }); });
    await harness.flush();
    key("l");
    expect(host.querySelector(".reader-article-drawer")).not.toBeNull();
    key("x");
    await harness.flush();
    // `x` 只记一次踩，不走评分流程（不弹规则建议）。
    expect(rate).toHaveBeenCalledWith(ARTICLE_A, false);
    expect(articles.get(ARTICLE_A).feedback).toBe(-1);
    expect(calls.onRate).not.toHaveBeenCalled();
    expect(host.querySelector(".reader-title")?.textContent).toBe("乙文");
    expect(host.querySelector('[data-reader-drawer-row="1"]')).toBeNull();
  });

  it("rates another drawer row without leaving the current article", async () => {
    box.stub!.handle("openArticle", (id: number) => readerView(id));
    const rate = vi.fn(() => ({ up: false, previous: 0, previous_at: 0, suggested_rule_id: null }));
    box.stub!.handle("rate", rate);
    const { ref, calls, host, articles } = setup(false, [focusRow(3, "丙文")]);
    await act(async () => { await ref.current!.openArticle(ARTICLE_A, { returnToList: true }); });
    await harness.flush();
    key("l");
    key("ArrowDown");
    key("x");
    await harness.flush();
    expect(rate).toHaveBeenCalledWith(ARTICLE_B, false);
    expect(articles.get(ARTICLE_B).feedback).toBe(-1);
    expect(calls.onRate).not.toHaveBeenCalled();
    expect(host.querySelector(".reader-title")?.textContent).toBe("甲文");
    expect(host.querySelector('[data-reader-drawer-row="2"]')).toBeNull();
    expect(host.querySelector(".reader-article-drawer")).not.toBeNull();
    expect(host.querySelector(".reader-article-drawer-row.selected")?.getAttribute("data-reader-drawer-row")).toBe("3");
    expect(host.querySelector('[data-reader-drawer-row="1"] [aria-current="true"]')).not.toBeNull();
  });

  it("rechecks saved translation after settings change without starting generation", async () => {
    const clock = harness.useClock();
    const cached = readerView(ARTICLE_A, { translation_ready: true, translated_title: "Article A" });
    box.stub!.handle("openArticle", () => cached);
    box.stub!.handle("translateSnapshot", () => translationReply(cached, translationSnapshot(cached, {
      phase: "completed", save: "saved", units: ["done", "done"], title: "Article A",
      blocks: [{ index: 0, ir: { t: "p", inlines: [{ t: "t", text: "Translated paragraph" }] } }],
    })));
    const { ref, client, host } = setup();
    await act(async () => { await ref.current!.openArticle(ARTICLE_A); });
    await clock.advance(100);
    await harness.flush();
    expect(host.querySelector(".reader-view-rail")).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(host.querySelector("[data-reader-document] p")!);
    window.getSelection()!.addRange(range);
    const calls = box.stub!.callCount("translateSnapshot");
    box.stub!.handle("translateSnapshot", () => translationReply(readerView(ARTICLE_A)));
    act(() => client.setQueryData(settingsKeys.schema, client.getQueryData(settingsKeys.schema), {
      updatedAt: client.getQueryState(settingsKeys.schema)!.dataUpdatedAt + 1,
    }));
    await clock.advance(100);
    await harness.flush();
    expect(box.stub!.callCount("translateSnapshot")).toBe(calls + 1);
    expect(host.querySelector(".reader-view-rail")).toBeNull();
    expect(box.stub!.callCount("translate")).toBe(0);
    window.getSelection()!.removeAllRanges();
  });

  describe("navigation entries", () => {
    const view = (id: number, extra: Parameters<typeof readerView>[1] = {}) => readerView(id, { title: `Article ${id}`, feed_title: "Example source", ...extra });
    const webInfo = (article_id: number, url: string) => ({ article_id, temporary: true, actual_host: "web.example", actual_url: url, layer: "General" as const, text_chars: 100, image_count: 0 });
    const relatedItem = (id: number) => ({ article_id: id, feed_id: 1, feed_title: "Example source", icon_href: "", title: `Article ${id}`, published_at: null, one_liner: "", read: false, similarity: 0.9 });
    const extracted = (id: number, url: string): WebVerifyStateEvent => ({ label: "web-1", url, state: "Extracted", article_id: id, title: null, text_chars: 100, image_count: 0, reason: null });
    const waf = { kind: "Waf", error: { code: "reader_fulltext_waf", detail: "HTTP 403" } };
    /** 查询结果经计时器通知；等一轮再刷新。 */
    const settle = async () => { await harness.flush(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); await harness.flush(); };
    beforeEach(() => {
      box.stub!.handle("openArticle", id => view(id));
      box.stub!.handle("reader", id => view(id));
    });

    it("list opens start a new return path and close back to the main view with the list return", async () => {
      box.stub!.handle("openWebLink", url => webInfo(10, url));
      const { ref, host, calls } = setup();
      await act(async () => { await ref.current!.openArticle(ARTICLE_A, { returnToList: true }); });
      await act(async () => { await ref.current!.openWebLink("https://web.example/story"); });
      expect(title(host)).toBe("Article 10");
      await act(async () => { await ref.current!.openArticle(ARTICLE_B, { returnToList: true }); });
      act(() => ref.current!.close());
      expect(calls.onClose).toHaveBeenCalledOnce();
      expect(calls.onExit).toHaveBeenCalledExactlyOnceWith({ to: "main" });
      expect(calls.onClosed).toHaveBeenCalledExactlyOnceWith({ returnArticleId: ARTICLE_B, dismissedIds: [] });
    });

    it("a search entry pages through its results and closes back to the search at the article being read", async () => {
      box.stub!.handle("searchHitBlocks", () => ({ source_hash: "other", total: 0, title_match: true, hits: [] }));
      const { ref, host, calls } = setup();
      await act(async () => { await ref.current!.openArticle(ARTICLE_A, { skipNav: true, search: { query: "q", results: [ARTICLE_A, ARTICLE_B], bodyMatch: false } }); });
      key("j"); await harness.flush();
      expect(title(host)).toBe("Article 2");
      act(() => ref.current!.close());
      expect(calls.onExit).toHaveBeenCalledExactlyOnceWith({ to: "search", articleId: ARTICLE_B });
      expect(calls.onClose).toHaveBeenCalledOnce();
      expect(calls.onClosed).toHaveBeenCalledExactlyOnceWith({ returnArticleId: null, dismissedIds: [] });
    });

    it("related reading detours once from the end and returns to the article it left", async () => {
      box.stub!.handle("relatedArticles", id => id === ARTICLE_A ? [relatedItem(3)] : []);
      const { ref, host, calls } = setup();
      const detour = async () => {
        await act(async () => { await ref.current!.openArticle(ARTICLE_A, { returnToList: true }); });
        await settle();
        await act(async () => host.querySelector<HTMLButtonElement>(".reader-related-row")!.click());
        await harness.flush();
        expect(title(host)).toBe("Article 3");
        expect(host.querySelector(".reader-related-row")).toBeNull();
      };
      // 岔路里由根壳关闭：列表仍定位到岔开之前的那篇。
      await detour();
      act(() => calls.onClose());
      expect(calls.onClosed).toHaveBeenLastCalledWith({ returnArticleId: ARTICLE_A, dismissedIds: [] });
      await detour();
      act(() => { expect(ref.current!.back()).toBe(true); });
      expect(title(host)).toBe("Article 1");
      act(() => { expect(ref.current!.back()).toBe(false); });
    });

    it("the source view detours once, moves inside the detour without stacking and returns to the origin", async () => {
      box.stub!.handle("feedsPage", () => ({ articles: [1, 2, 3].map(id => focusRow(id, `Article ${id}`)), has_more: false, next_cursor: null, hidden_count: 0, scope: "feed:1" }));
      const { ref, host, calls } = setup(false, [], null, true);
      const detour = async () => {
        await act(async () => { await ref.current!.openArticle(ARTICLE_A, { returnToList: true }); });
        act(() => host.querySelector<HTMLButtonElement>("button.reader-source")!.click());
        await settle();
        await act(async () => host.querySelector<HTMLButtonElement>('[data-reader-drawer-row="2"] .reader-article-drawer-main')!.click());
        await harness.flush();
        expect(title(host)).toBe("Article 2");
        key("j"); await harness.flush();
        expect(title(host)).toBe("Article 3");
      };
      // 岔路里由根壳关闭：列表仍定位到岔开之前的那篇。
      await detour();
      act(() => calls.onClose());
      expect(calls.onClosed).toHaveBeenLastCalledWith({ returnArticleId: ARTICLE_A, dismissedIds: [] });
      await detour();
      act(() => { expect(ref.current!.back()).toBe(true); });
      expect(title(host)).toBe("Article 1");
      act(() => { expect(ref.current!.back()).toBe(false); });
    });

    it("a web link stacks the page it leaves, ignores the same address and unwinds to an article already on the path", async () => {
      box.stub!.handle("openWebLink", url => webInfo(url.endsWith("/alias") ? ARTICLE_A : 10, url));
      const { ref, host } = setup();
      await open(ref, ARTICLE_A);
      await act(async () => { await ref.current!.openWebLink("https://web.example/story"); });
      expect(title(host)).toBe("Article 10");
      await act(async () => { await ref.current!.openWebLink("https://web.example/story"); });
      expect(box.stub!.callCount("openWebLink")).toBe(1);
      await act(async () => { await ref.current!.openWebLink("https://web.example/alias"); });
      await harness.flush();
      expect(title(host)).toBe("Article 1");
      act(() => { expect(ref.current!.back()).toBe(false); });
    });

    it("a failed web link stops on the failure page, whose back restores the article it left without stacking retries", async () => {
      const { ref, host } = setup();
      await open(ref, ARTICLE_A);
      const failing = box.stub!.deferNext("openWebLink");
      act(() => { void ref.current!.openWebLink("https://web.example/blocked"); });
      failing.reject(waf);
      await harness.flush();
      expect(host.querySelector(".web-failure")).not.toBeNull();
      const retry = box.stub!.deferNext("openWebLink");
      act(() => [...host.querySelectorAll<HTMLButtonElement>(".web-failure button")].find(button => button.textContent === i18n.t("web.failure.retry", { ns: "reader" }))!.click());
      retry.reject(waf);
      await harness.flush();
      expect(host.querySelector(".web-failure")).not.toBeNull();
      act(() => { expect(ref.current!.back()).toBe(true); });
      expect(title(host)).toBe("Article 1");
      act(() => { expect(ref.current!.back()).toBe(false); });
    });

    it("web extraction refreshes the article on screen, unwinds to one on the path, and otherwise stacks the current page", async () => {
      const { ref, host } = setup();
      await open(ref, ARTICLE_A);
      box.stub!.handle("reader", id => view(id, { summary: "Refreshed body" }));
      await act(async () => { await ref.current!.openExtracted(extracted(ARTICLE_A, "https://web.example/a")); });
      expect(summary(host)).toContain("Refreshed body");
      await act(async () => { await ref.current!.openExtracted(extracted(10, "https://web.example/b")); });
      expect(title(host)).toBe("Article 10");
      await act(async () => { await ref.current!.openExtracted(extracted(ARTICLE_A, "https://web.example/a")); });
      expect(title(host)).toBe("Article 1");
      act(() => { expect(ref.current!.back()).toBe(false); });
    });

    it("a related article that fails to open withdraws its return layer and keeps the article it left", async () => {
      box.stub!.handle("relatedArticles", id => id === ARTICLE_A ? [relatedItem(3)] : []);
      box.stub!.handle("summarize", () => "Summary after the failed detour");
      const { ref, host, calls } = setup();
      await act(async () => { await ref.current!.openArticle(ARTICLE_A, { returnToList: true }); });
      await settle();
      const failing = box.stub!.deferNext("openArticle");
      act(() => host.querySelector<HTMLButtonElement>(".reader-related-row")!.click());
      failing.reject(new Error("offline"));
      await harness.flush();
      expect(title(host)).toBe("Article 1");
      expect(calls.notify).toHaveBeenCalledOnce();
      // 原文仍归阅读器所有：阅读工具照常生效。
      act(() => host.querySelector<HTMLButtonElement>(`[aria-label="${i18n.t("menu.summarize", { ns: "reader" })}"]`)!.click());
      await harness.flush();
      expect(summary(host)).toContain("Summary after the failed detour");
      // 返回路径上没有多出来的一层：一步就关闭。
      act(() => ref.current!.close());
      expect(calls.onClose).toHaveBeenCalledOnce();
    });

    it.each(["link", "extraction"] as const)("a web %s whose article fails to load stops on the failure page, whose back restores the article it left", async via => {
      box.stub!.handle("openWebLink", url => webInfo(10, url));
      const { ref, host } = setup();
      await open(ref, ARTICLE_A);
      const failing = box.stub!.deferNext("openArticle");
      const url = "https://web.example/story";
      act(() => { void (via === "link" ? ref.current!.openWebLink(url) : ref.current!.openExtracted(extracted(10, url))); });
      await harness.flush();
      failing.reject(new Error("offline"));
      await harness.flush();
      expect(host.querySelector(".web-failure")).not.toBeNull();
      act(() => { expect(ref.current!.back()).toBe(true); });
      expect(title(host)).toBe("Article 1");
      act(() => { expect(ref.current!.back()).toBe(false); });
    });

    it("a source article that fails to open inside the detour stays on the detour article", async () => {
      box.stub!.handle("feedsPage", () => ({ articles: [1, 2, 3].map(id => focusRow(id, `Article ${id}`)), has_more: false, next_cursor: null, hidden_count: 0, scope: "feed:1" }));
      const { ref, host } = setup(false, [], null, true);
      await act(async () => { await ref.current!.openArticle(ARTICLE_A, { returnToList: true }); });
      act(() => host.querySelector<HTMLButtonElement>("button.reader-source")!.click());
      await settle();
      await act(async () => host.querySelector<HTMLButtonElement>('[data-reader-drawer-row="2"] .reader-article-drawer-main')!.click());
      await harness.flush();
      const failing = box.stub!.deferNext("openArticle");
      key("j");
      failing.reject(new Error("offline"));
      await harness.flush();
      expect(title(host)).toBe("Article 2");
      act(() => { expect(ref.current!.back()).toBe(true); });
      expect(title(host)).toBe("Article 1");
      act(() => { expect(ref.current!.back()).toBe(false); });
    });

    it("a message entry has no list and closes back to the main view", async () => {
      const { ref, host, calls } = setup();
      await act(async () => { await ref.current!.openArticle(ARTICLE_A, { skipNav: true, citationSource: { kind: "new" } }); });
      key("j"); await harness.flush();
      expect(title(host)).toBe("Article 1");
      act(() => ref.current!.close());
      expect(calls.onClose).toHaveBeenCalledOnce();
      expect(calls.onExit).toHaveBeenCalledExactlyOnceWith({ to: "main" });
      expect(calls.onClosed).toHaveBeenCalledExactlyOnceWith({ returnArticleId: null, dismissedIds: [] });
    });
  });

  describe("programmatic scrolls and the opening hold", () => {
    /** 打开时按锚点守位；`grow` 改屏外一块的高度，守位没放开就会把视图拉回锚点。 */
    async function held(anchor = 8) {
      readerLayout();
      const frames = readerFrames();
      const scroll = programmaticScroll();
      const view = layoutReader(ARTICLE_A);
      box.stub!.handle("openArticle", () => view);
      const mounted = setup();
      await act(async () => { await mounted.ref.current!.openArticle(ARTICLE_A, { anchor: { blockId: anchor } }); });
      await harness.flush();
      frames.frame();
      const reader = body(mounted.host);
      expect(offsetOf(mounted.host, anchor)).toBe(120);
      const grow = (id: number) => { act(() => { blockAt(mounted.host, id).style.minHeight = "900px"; }); frames.frame(); };
      return { ...mounted, view, frames, scroll, reader, grow };
    }
    afterEach(restoreProgrammaticScroll);

    it("Home releases the hold and stays at the top", async () => {
      const { reader, frames, scroll, grow } = await held();
      key("Home");
      expect(scroll.scrollTo).toHaveBeenCalledOnce();
      frames.frame();
      grow(15);
      expect(reader.scrollTop).toBe(0);
    });

    it("Space releases the hold and keeps the page it scrolled to", async () => {
      const { host, reader, frames, scroll, grow } = await held();
      const start = reader.scrollTop;
      act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })); });
      expect(scroll.scrollBy).toHaveBeenCalledOnce();
      frames.frame();
      const paged = reader.scrollTop;
      expect(paged).toBe(start + VIEW * 0.85);
      grow(15);
      expect(reader.scrollTop).toBe(paged);
      expect(offsetOf(host, 8)).not.toBe(120);
    });

    // 未滚动（仍在打开守位）时定位：滚动发生在 rAF 里，同一帧的尺寸变化不能把它拉回守位。
    it.each([true, false])("locating an untranslated block centers it and keeps it there (scrolled first: %s)", async scrolledFirst => {
      const failed = 10;
      const { host, view, reader, frames, grow } = await held(3);
      const unit_map = [null, ...Array.from({ length: 16 }, (_, i) => i)];
      box.stub!.handle("translateSnapshot", () => translationReply(view, translationSnapshot(view, {
        phase: "partial", save: "saved", title: "T", unit_map,
        units: unit_map.map(block => block === failed ? { failed: "network" as const } : "done" as const),
        blocks: unit_map.flatMap(index => index === null || index === failed ? [] : [{ index, ir: { t: "p" as const, inlines: [{ t: "t" as const, text: `T${index}` }] } }]),
      })));
      act(() => window.dispatchEvent(new Event("focus")));
      await harness.flush();
      frames.frame();
      if (scrolledFirst) {
        userScroll(reader, scrollFor(host, reader, 2, -40));
        frames.frame();
      }
      const locate = host.querySelector<HTMLButtonElement>(".reader-translation-actions .tool-btn:not(.primary)")!;
      act(() => locate.click());
      frames.frame();
      frames.frame();
      const center = (VIEW - blockAt(host, failed).getBoundingClientRect().height) / 2;
      expect(offsetOf(host, failed)).toBe(center);
      grow(15);
      expect(offsetOf(host, failed)).toBe(center);
    });
  });
});
