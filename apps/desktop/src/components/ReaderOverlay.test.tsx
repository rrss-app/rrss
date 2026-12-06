import { act, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReaderView } from "../lib/api";
import { ReaderOverlay, type ReaderPosition } from "./ReaderOverlay";
import { readerView } from "../test/fixtures/reader";
import { createReactHarness } from "../test/react";
import { click } from "../test/fixtures/shell";

const harness = createReactHarness();
afterEach(() => { harness.cleanup(); vi.restoreAllMocks(); });
const props = {
  dismissible: true, summarizing: false, translating: false, translateMode: "original" as const, mediaLoading: false,
  onClose: () => {}, onCiteArticle: () => {}, onCiteSelection: () => {}, onSummarize: () => {}, onTranslate: () => {},
  onTranslateMode: () => {}, onRate: () => {},
};
const reader = readerView(1, { truncated: true });
function setup(summarizing = false) {
  const cb = { onCiteArticle: vi.fn(), onRegenerate: vi.fn(), onSummarize: vi.fn(), onFetchFulltext: vi.fn(), onStar: vi.fn() };
  let render: (next: ReaderView) => void = () => {};
  function Screen() {
    const [article, setArticle] = useState(reader);
    render = (next) => { act(() => setArticle(next)); };
    return <ReaderOverlay {...props} reader={article} summarizing={summarizing} {...cb} />;
  }
  const { host } = harness.mount(<Screen />);
  const tools = host.querySelector<HTMLDetailsElement>(".reader-tools")!;
  const trigger = tools.querySelector("summary")!;
  const button = (name: string) => [...host.querySelectorAll("button")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === name)!;
  return { host, cb, render, tools, trigger, button };
}
it("keeps secondary actions collapsed and closes the panel after an action", () => {
  const { tools, trigger, button, cb } = setup();
  expect(tools.open).toBe(false);
  for (const [label, callback] of [["引用全文到对话", cb.onCiteArticle], ["重新翻译全文", cb.onRegenerate], ["抓取全文", cb.onFetchFulltext]] as const) {
    act(() => { tools.open = true; button(label).click(); });
    expect(callback).toHaveBeenCalledOnce();
    expect(tools.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
  }
});
it("Escape closes the tools before the reader", () => {
  const { tools, trigger } = setup();
  const windowKey = vi.fn();
  window.addEventListener("keydown", windowKey);
  try {
    tools.open = true;
    act(() => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(tools.open).toBe(false);
    expect(windowKey).not.toHaveBeenCalled();
  } finally { window.removeEventListener("keydown", windowKey); }
});
it("closes on outside pointer interaction and article navigation", () => {
  const { tools, host, render } = setup();
  tools.open = true;
  act(() => host.querySelector(".reader-title")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  expect(tools.open).toBe(false);
  tools.open = true;
  render({ ...reader, id: 2 });
  expect(tools.open).toBe(false);
});
it("keeps progress visible while tools are collapsed", () => {
  const { host, tools, button } = setup(true);
  expect(tools.open).toBe(false);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("正在生成摘要");
  expect(button("摘要生成中…").disabled).toBe(true);
});
it("reserves room for the persistent translation controls", () => {
  const { host, render } = setup();
  render({ ...reader, translation_ready: true, translated_document: reader.document });
  expect(host.querySelector(".reader.has-translation")).not.toBeNull();
  expect(host.querySelectorAll('.reader-view-rail [role="radio"]')).toHaveLength(3);
});

it("shows a translation failure without hiding the reader, and allows dismissing it", () => {
  const onDismissNote = vi.fn();
  const { host } = harness.mount(<ReaderOverlay {...props} reader={readerView(1, { translation_note: "翻译失败：HTTP 403 Invalid API Key" })} onDismissNote={onDismissNote} />);
  expect(host.querySelector(".reader-notice")?.textContent).toContain("翻译失败：HTTP 403 Invalid API Key");
  expect(host.querySelector(".reader-stage")).not.toBeNull();
  expect(host.querySelector(".reader-title")?.textContent).toBe("甲文");
  click(host.querySelector(".reader-notice-dismiss"));
  expect(onDismissNote).toHaveBeenCalledOnce();
});
it("shows starred state on the star control", () => {
  const { host } = harness.mount(<ReaderOverlay {...props} reader={readerView(1, { starred: true })} onStar={() => {}} />);
  expect(host.querySelector(".reader-head-actions button[aria-label='取消收藏']")?.getAttribute("aria-pressed")).toBe("true");
});
it("connects all four ending actions to the existing reader callbacks and reflects saved feedback", () => {
  const onRate = vi.fn(), onStar = vi.fn(), onCiteArticle = vi.fn();
  let update = (_next: ReaderView) => {};
  function Screen() {
    const [value, setValue] = useState(reader);
    update = setValue;
    return <ReaderOverlay {...props} reader={value} onRate={onRate} onStar={onStar} onCiteArticle={onCiteArticle} />;
  }
  const { host } = harness.mount(<Screen />);
  const actions = () => [...host.querySelectorAll<HTMLButtonElement>(".reader-ending-actions button")];
  for (const button of actions()) click(button);
  expect(onRate.mock.calls).toEqual([[true], [false]]);
  expect(onStar).toHaveBeenCalledOnce();
  expect(onCiteArticle).toHaveBeenCalledOnce();
  act(() => update({ ...reader, feedback: -1, starred: true }));
  expect(actions().map(button => button.getAttribute("aria-pressed"))).toEqual(["false", "true", "true", null]);
});
it("flags a summary written from an older body and offers to regenerate it", () => {
  const onSummarize = vi.fn();
  const fresh = harness.mount(<ReaderOverlay {...props} reader={readerView(4, { summary: "旧摘要。" })} />);
  expect(fresh.host.querySelector(".reader-summary-stale")).toBeNull();
  harness.cleanup();
  const { host } = harness.mount(<ReaderOverlay {...props} reader={readerView(4, { summary: "旧摘要。", summary_stale: true })} onSummarize={onSummarize} />);
  const note = host.querySelector(".reader-summary-stale")!;
  expect(note.textContent).toContain("按之前的正文写的");
  act(() => note.querySelector("button")!.click());
  expect(onSummarize).toHaveBeenCalledOnce();
});
it("explains pruned articles and offers the original and a refetch", () => {
  const onFetchFulltext = vi.fn();
  const { host } = harness.mount(<ReaderOverlay {...props} reader={readerView(3, { pruned: true, truncated: false })} onFetchFulltext={onFetchFulltext} />);
  const notice = host.querySelector(".reader-pruned")!;
  expect(notice.textContent).toContain("正文已按保留策略清理");
  const refetch = [...notice.querySelectorAll("button")].find((b) => b.textContent === "重新抓取正文")!;
  act(() => refetch.click());
  expect(onFetchFulltext).toHaveBeenCalledOnce();
  expect([...host.querySelectorAll(".reader-tools button")].some((b) => b.textContent?.startsWith("抓取全文"))).toBe(true);
});

function measuredReader() {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const body = this.closest<HTMLElement>(".drawer-body");
    const top = this.dataset.blockId === undefined ? 0 : 400 + Number(this.dataset.blockId) * 200 - (body?.scrollTop ?? 0);
    return { top, bottom: top + 200, left: 0, right: 640, width: 640, height: 200, x: 0, y: top, toJSON: () => ({}) };
  });
  return readerView(1, { document: { v: 1, blocks: Array.from({ length: 12 }, (_, i) => ({ t: "p", inlines: [{ t: "t", text: `段落 ${i}` }] })) } });
}
it("locates a message anchor above the viewport center, highlights briefly and cleans up on close", async () => {
  const clock = harness.useClock();
  const view = measuredReader();
  const { host, unmount } = harness.mount(<ReaderOverlay {...props} reader={view} anchor={{ blockId: 8 }} readingPosition={{ block: "5", offset: 120 }} />);
  const target = host.querySelector<HTMLElement>('[data-reader-document] > [data-block-id="8"]')!;
  expect(target.getBoundingClientRect().top).toBe(120);
  expect(target.classList.contains("reader-block-highlight")).toBe(true);
  await clock.advance(1199);
  expect(target.classList.contains("reader-block-highlight")).toBe(true);
  await clock.advance(1);
  expect(target.classList.contains("reader-block-highlight")).toBe(false);
  unmount();
});
it("locates block 0 (the first body paragraph) and keeps a search hit highlighted", async () => {
  const clock = harness.useClock();
  const view = measuredReader();
  const { host } = harness.mount(<ReaderOverlay {...props} reader={view} anchor={{ blockId: 0, persist: true }} readingPosition={{ block: "5", offset: 120 }} />);
  const target = host.querySelector<HTMLElement>('[data-reader-document] > [data-block-id="0"]')!;
  expect(target.getBoundingClientRect().top).toBe(120);
  await clock.advance(5000);
  expect(target.classList.contains("reader-search-hit")).toBe(true);
});
it.each([undefined, -1, 999])("falls back to the saved reading position for absent or invalid block %s", (blockId) => {
  const view = measuredReader();
  const { host } = harness.mount(<ReaderOverlay {...props} reader={view} anchor={blockId === undefined ? undefined : { blockId }} readingPosition={{ block: "5", offset: 120 }} />);
  expect(host.querySelector<HTMLElement>('[data-reader-document] > [data-block-id="5"]')!.getBoundingClientRect().top).toBe(120);
  expect(host.querySelector(".reader-block-highlight")).toBeNull();
});
it("keeps a partially visible top block steady across unrelated re-renders and only clamps when the block shrinks", () => {
  const BODY_TOP = 48;
  const gap = 20;
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(752);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("drawer-body")) {
      return { top: BODY_TOP, bottom: BODY_TOP + 752, left: 0, right: 640, width: 640, height: 752, x: 0, y: BODY_TOP, toJSON: () => ({}) };
    }
    const body = this.closest<HTMLElement>(".drawer-body");
    if (this.dataset.blockId !== undefined && this.parentElement?.hasAttribute("data-reader-document")) {
      const id = Number(this.dataset.blockId);
      const blockHeight = this.querySelector(".block-tr") ? 260 : 130;
      const summaryHeight = body?.querySelector(".reader-summary") ? 180 : 0;
      const top = BODY_TOP + 300 + summaryHeight + id * (blockHeight + gap) - (body?.scrollTop ?? 0);
      return { top, bottom: top + blockHeight, left: 0, right: 640, width: 640, height: blockHeight, x: 0, y: top, toJSON: () => ({}) };
    }
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  });
  const base = readerView(1, { document: { v: 1, blocks: Array.from({ length: 12 }, (_, i) => ({ t: "p", inlines: [{ t: "t", text: `P${i}` }] })) } });
  let saved: ReaderPosition | undefined;
  let update = (_next: ReaderView, _mode?: "original" | "bilingual") => {};
  function Screen({ initial }: { initial?: ReaderPosition }) {
    const [state, setState] = useState<{ article: ReaderView; mode: "original" | "bilingual" }>({ article: base, mode: "original" });
    update = (article, mode = state.mode) => act(() => setState({ article, mode }));
    return <ReaderOverlay {...props} reader={state.article} translateMode={state.mode} readingPosition={initial} onReadingPosition={pos => { saved = pos; }} />;
  }
  const { host, unmount } = harness.mount(<Screen />);
  const body = host.querySelector<HTMLElement>(".drawer-body")!;

  for (const visible of [6, 12, 24, 31]) {
    const scrollBefore = 300 + 3 * (130 + gap) + 130 - visible;
    body.scrollTop = scrollBefore;
    update({ ...base, starred: !base.starred });
    expect(body.scrollTop).toBe(scrollBefore);
  }

  // 上方插入摘要区撑高 180px 时，仍保持该段原本露出的 8px，不额外往下推到 32px。
  body.scrollTop = 300 + 3 * (130 + gap) + 130 - 8;
  const topBeforeInsert = host.querySelector<HTMLElement>('[data-reader-document] > [data-block-id="3"]')!.getBoundingClientRect().top;
  update({ ...base, summary: "added" });
  expect(host.querySelector<HTMLElement>('[data-reader-document] > [data-block-id="3"]')!.getBoundingClientRect().top).toBe(topBeforeInsert);

  // 双语（260px）切回原文（130px）使当前块变矮时，保底留出 32px，避免滑进下一段。
  const bilingual = { ...base, translation_ready: true, translated_document: base.document };
  update(bilingual, "bilingual");
  body.scrollTop = 300 + 3 * (260 + gap) + 210; // 第 3 段双语下露出 50px（偏移 -210px）
  update(bilingual, "original");
  const shrunkBlock = host.querySelector<HTMLElement>('[data-reader-document] > [data-block-id="3"]')!;
  expect(shrunkBlock.getBoundingClientRect().bottom - BODY_TOP).toBe(32);

  // 同高度重开保留原微露位置；块变矮重开时保底留 32px。
  body.scrollTop = 300 + 3 * (130 + gap) + 130 - 10;
  const exactScroll = body.scrollTop;
  unmount();
  expect(saved).toEqual({ block: "3", offset: -120, height: 130 });

  const sameHeightMount = harness.mount(<Screen initial={saved} />);
  expect(sameHeightMount.host.querySelector<HTMLElement>(".drawer-body")!.scrollTop).toBe(exactScroll);
  sameHeightMount.unmount();

  const shrunkSaved: ReaderPosition = { block: "3", offset: -210, height: 260 };
  const shrunkMount = harness.mount(<Screen initial={shrunkSaved} />);
  expect(shrunkMount.host.querySelector<HTMLElement>('[data-reader-document] > [data-block-id="3"]')!.getBoundingClientRect().bottom - BODY_TOP).toBe(32);
  shrunkMount.unmount();
});
