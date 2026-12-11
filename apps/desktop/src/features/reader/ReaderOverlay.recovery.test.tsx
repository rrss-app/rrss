import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReaderView } from "../../lib/api";
import { createArticleState } from "../../lib/articleState";
import { i18n } from "../../i18n";
import { createApiStub, type ApiStub } from "../../test/api";
import { createEventStub, type EventStub } from "../../test/events";
import { ARTICLE_A, ARTICLE_B, TWO_ARTICLE_PAGE, readerView } from "../../test/fixtures/reader";
import { click, handleReaderReads } from "../../test/fixtures/shell";
import { createReactHarness } from "../../test/react";
import { ReaderHost, type ReaderHostHandle } from "./ReaderHost";

const box = vi.hoisted(() => ({ stub: null as ApiStub | null, events: null as EventStub | null }));

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  const api = await import("../../test/api");
  const events = await import("../../test/events");
  return { ...actual, api: api.createApiProxy(() => box.stub), ...events.eventListenerExports(() => box.events) };
});

vi.mock("../../components/BlockView", async () => {
  const actual = await vi.importActual<typeof import("../../components/BlockView")>("../../components/BlockView");
  return {
    ...actual,
    BlockView(props: Parameters<typeof actual.BlockView>[0]) {
      if ((props.document as { boom?: boolean } | null)?.boom) throw new Error("body render failed");
      return actual.BlockView(props);
    },
  };
});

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
  delete win.__TAURI_INTERNALS__;
  box.stub?.assertNoUnexpectedCalls();
});

describe("reader body error boundary", () => {
  it("keeps the header, back and paging usable when the body throws, and recovers on the next article", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken: ReaderView = { ...readerView(ARTICLE_B), document: { boom: true } };
    box.stub!.handle("openArticle", id => id === ARTICLE_B ? broken : readerView(id));
    const ref = createRef<ReaderHostHandle>();
    const onClose = vi.fn();
    let open = false;
    let rerender = () => {};
    const articles = createArticleState();
    function Probe() {
      const [, tick] = useState(0);
      rerender = () => tick(n => n + 1);
      return <ReaderHost ref={ref} open={open} dismissible={open} shortcuts={open} inert={false}
        nav={{ articles: TWO_ARTICLE_PAGE.articles, hasMore: false, loadMore: async () => {} }}
        onRequestOpen={() => { open = true; rerender(); }} onClose={onClose} articles={articles}
        onRate={vi.fn()} onCite={vi.fn()} notify={vi.fn()} onAsk={vi.fn()} />;
    }
    const { host } = harness.mount(<QueryClientProvider client={new QueryClient()}><Probe /></QueryClientProvider>);
    const show = async (id: number) => {
      await act(async () => { await ref.current!.openArticle(id); });
      await harness.flush();
    };

    await show(ARTICLE_B);
    expect(host.querySelector(".reader-stage")).not.toBeNull();
    expect(host.querySelector(".reader-title")?.textContent).toBe(broken.title);
    expect(host.querySelector(".reader-body-error")).not.toBeNull();
    expect(host.querySelector("[data-reader-document]")).toBeNull();

    const back = [...host.querySelectorAll<HTMLButtonElement>(".reader-head-nav button")].find(b => b.textContent === i18n.t("head.back", { ns: "reader" }))!;
    click(back);
    expect(onClose).toHaveBeenCalledOnce();

    await show(ARTICLE_B);
    click(host.querySelector<HTMLButtonElement>(`.reader-pager button[aria-label="${i18n.t("head.prevArticle", { ns: "reader" })}"]`));
    await harness.flush();
    expect(host.querySelector(".reader-title")?.textContent).toBe(readerView(ARTICLE_A).title);
    expect(host.querySelector(".reader-body-error")).toBeNull();
    expect(host.querySelector("[data-reader-document]")?.textContent).toContain("1");
  });
});
