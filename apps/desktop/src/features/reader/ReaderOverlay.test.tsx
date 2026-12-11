import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReaderView } from "../../lib/api";
import { createArticleState } from "../../lib/articleState";
import { i18n } from "../../i18n";
import { createApiStub, type ApiStub } from "../../test/api";
import { deferred } from "../../test/deferred";
import { createEventStub, type EventStub } from "../../test/events";
import { ARTICLE_A, ARTICLE_B, TWO_ARTICLE_PAGE, readerView, translationReply } from "../../test/fixtures/reader";
import { click, handleReaderReads } from "../../test/fixtures/shell";
import { createReactHarness } from "../../test/react";
import { ReaderHost, type ReaderHostHandle, type ReaderHostProps } from "./ReaderHost";

const box = vi.hoisted(() => ({ stub: null as ApiStub | null, events: null as EventStub | null }));

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  const api = await import("../../test/api");
  const events = await import("../../test/events");
  return { ...actual, api: api.createApiProxy(() => box.stub), ...events.eventListenerExports(() => box.events) };
});

const harness = createReactHarness();
const win = window as Window & { __TAURI_INTERNALS__?: unknown };
const t = i18n.getFixedT(null, "reader");

beforeEach(() => {
  win.__TAURI_INTERNALS__ = {};
  box.stub = createApiStub();
  handleReaderReads(box.stub);
  box.events = createEventStub();
});
afterEach(() => {
  harness.cleanup();
  vi.restoreAllMocks();
  delete win.__TAURI_INTERNALS__;
  box.stub?.assertNoUnexpectedCalls();
});

/** 阅读区经阅读器装配挂上：打开 `views` 里的文章，根壳回调只记录调用。 */
async function openReader(...views: ReaderView[]) {
  const byId = new Map(views.map(view => [view.id, view]));
  box.stub!.handle("openArticle", id => byId.get(id) ?? readerView(id));
  box.stub!.handle("translateSnapshot", id => translationReply(byId.get(id) ?? readerView(id)));
  const ref = createRef<ReaderHostHandle>();
  const articles = createArticleState();
  const calls = {
    onRequestOpen: vi.fn(), onClose: vi.fn(),
    // 评分流程记下评分后，阅读器经文章状态标出。
    onRate: vi.fn<ReaderHostProps["onRate"]>((article, up) => articles.set(article.id, { feedback: up ? 1 : -1 })), onAsk: vi.fn(), onCite: vi.fn(), notify: vi.fn(),
  };
  let open = false;
  let rerender = () => {};
  const props = (): ReaderHostProps => ({
    open, dismissible: open, shortcuts: open, inert: false,
    nav: { articles: TWO_ARTICLE_PAGE.articles, hasMore: false, loadMore: async () => {} },
    articles,
    ...calls,
  });
  function Probe() {
    const [, tick] = useState(0);
    rerender = () => tick(n => n + 1);
    return <ReaderHost ref={ref} {...props()} />;
  }
  calls.onRequestOpen.mockImplementation(() => { open = true; rerender(); });
  calls.onClose.mockImplementation(() => { open = false; rerender(); });
  const { host } = harness.mount(<QueryClientProvider client={new QueryClient()}><Probe /></QueryClientProvider>);
  const show = async (id: number) => {
    await act(async () => { await ref.current!.openArticle(id); });
    await harness.flush();
  };
  await show(views[0]?.id ?? ARTICLE_A);
  const tools = () => host.querySelector<HTMLDetailsElement>(".reader-tools")!;
  const button = (name: string) => [...host.querySelectorAll("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent) === name)!;
  return { host, calls, show, tools, trigger: () => tools().querySelector("summary")!, button };
}

it("keeps secondary actions collapsed and closes the panel after an action", async () => {
  const view = readerView(ARTICLE_A, { truncated: true, translation_ready: true, translated_document: readerView(ARTICLE_A).document });
  box.stub!.handle("citeArticle", id => ({ kind: "article", article_id: id, title: "", feed_title: "", url: "", excerpt: "", block_id: 0 }));
  const fulltext = deferred<ReaderView>();
  box.stub!.handle("fetchFulltext", () => fulltext.promise);
  const { tools, trigger, button, calls } = await openReader(view);
  expect(tools().open).toBe(false);
  for (const name of [t("menu.citeFull"), t("menu.retranslate"), t("tools.fetchFulltext")]) {
    act(() => { tools().open = true; button(name).click(); });
    expect(tools().open).toBe(false);
    expect(document.activeElement).toBe(trigger());
  }
  await harness.flush();
  expect(calls.onCite).toHaveBeenCalledOnce();
  expect(calls.onAsk).toHaveBeenCalledOnce();
  expect(box.stub!.callCount("fetchFulltext")).toBe(1);
  await act(async () => { fulltext.resolve(view); });
});

it("Escape closes the tools before the reader", async () => {
  const { tools, trigger, calls } = await openReader(readerView(ARTICLE_A));
  const windowKey = vi.fn();
  window.addEventListener("keydown", windowKey);
  try {
    tools().open = true;
    act(() => trigger().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(tools().open).toBe(false);
    expect(windowKey).not.toHaveBeenCalled();
    expect(calls.onClose).not.toHaveBeenCalled();
  } finally { window.removeEventListener("keydown", windowKey); }
});

it("closes the tools on outside pointer interaction and article navigation", async () => {
  const { tools, host, show } = await openReader(readerView(ARTICLE_A));
  tools().open = true;
  act(() => host.querySelector(".reader-title")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  expect(tools().open).toBe(false);
  tools().open = true;
  await show(ARTICLE_B);
  expect(host.querySelector(".reader-title")?.textContent).toBe(readerView(ARTICLE_B).title);
  expect(tools().open).toBe(false);
});

it("keeps summary progress visible while tools are collapsed", async () => {
  const pending = deferred<string>();
  box.stub!.handle("summarize", () => pending.promise);
  const { host, tools, button } = await openReader(readerView(ARTICLE_A));
  click(button(t("menu.summarize")));
  expect(tools().open).toBe(false);
  expect(host.querySelector('.reader-summary [role="status"]')?.textContent).toContain(t("body.summarizing"));
  expect(button(t("menu.summarizing")).disabled).toBe(true);
  await act(async () => { pending.resolve("Summary"); });
});

it("reserves room for the persistent translation controls", async () => {
  const { host } = await openReader(readerView(ARTICLE_A, { translation_ready: true, translated_document: readerView(ARTICLE_A).document }));
  expect(host.querySelector(".reader.has-translation")).not.toBeNull();
  expect(host.querySelectorAll('.reader-view-rail [role="radio"]')).toHaveLength(3);
});

it("shows a translation failure without hiding the reader, and allows dismissing it", async () => {
  const { host } = await openReader(readerView(ARTICLE_A, { translation_note: "Translation failed: HTTP 403 Invalid API Key" }));
  expect(host.querySelector(".reader-notice")?.textContent).toContain("HTTP 403 Invalid API Key");
  expect(host.querySelector(".reader-title")?.textContent).toBe(readerView(ARTICLE_A).title);
  click(host.querySelector(".reader-notice-dismiss"));
  expect(host.querySelector(".reader-notice")).toBeNull();
  expect(host.querySelector(".reader-stage")).not.toBeNull();
});

it("shows starred state on the star control", async () => {
  const { host } = await openReader(readerView(ARTICLE_A, { starred: true }));
  expect(host.querySelector(`.reader-head-actions button[aria-label='${t("menu.unstar")}']`)?.getAttribute("aria-pressed")).toBe("true");
});

it("connects all four ending actions to the reader and reflects saved feedback", async () => {
  box.stub!.handle("citeArticle", id => ({ kind: "article", article_id: id, title: "", feed_title: "", url: "", excerpt: "", block_id: 0 }));
  const star = vi.fn();
  box.stub!.handle("starArticle", star);
  const { host, calls } = await openReader(readerView(ARTICLE_A));
  const actions = () => [...host.querySelectorAll<HTMLButtonElement>(".reader-ending-actions button")];
  for (let index = 0; index < 4; index++) {
    click(actions()[index]);
    await harness.flush();
  }
  expect(calls.onRate.mock.calls.map(([article, up]) => [article.id, up])).toEqual([[ARTICLE_A, true], [ARTICLE_A, false]]);
  expect(star).toHaveBeenCalledWith(ARTICLE_A, true);
  expect(calls.onCite).toHaveBeenCalledOnce();
  expect(actions().map(button => button.getAttribute("aria-pressed"))).toEqual(["false", "true", "true", null]);
});

it("flags a summary written from an older body and offers to regenerate it", async () => {
  box.stub!.handle("summarize", () => "Fresh summary");
  const fresh = await openReader(readerView(ARTICLE_A, { summary: "Old summary." }));
  expect(fresh.host.querySelector(".reader-summary-stale")).toBeNull();
  harness.cleanup();
  const { host } = await openReader(readerView(ARTICLE_B, { summary: "Old summary.", summary_stale: true }));
  const note = host.querySelector(".reader-summary-stale")!;
  expect(note.textContent).toContain(t("body.summaryStale"));
  act(() => note.querySelector("button")!.click());
  await harness.flush();
  expect(box.stub!.callCount("summarize")).toBe(1);
  expect(host.querySelector(".reader-summary-stale")).toBeNull();
});

it("explains pruned articles and offers the original and a refetch", async () => {
  const view = readerView(ARTICLE_A, { pruned: true, truncated: false });
  box.stub!.handle("fetchFulltext", () => view);
  const { host } = await openReader(view);
  const notice = host.querySelector(".reader-pruned")!;
  expect(notice.textContent).toContain(t("body.pruned"));
  const refetch = [...notice.querySelectorAll("button")].find(b => b.textContent === t("body.refetch"))!;
  act(() => refetch.click());
  await harness.flush();
  expect(box.stub!.callCount("fetchFulltext")).toBe(1);
  expect([...host.querySelectorAll(".reader-tools button")].some(b => b.textContent?.startsWith(t("tools.fetchFulltext")))).toBe(true);
});
