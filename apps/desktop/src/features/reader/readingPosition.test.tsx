import { QueryClient } from "@tanstack/react-query";
import { act, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MediaRef, ReaderView } from "../../lib/api";
import { ReaderOverlay } from "./ReaderOverlay";
import { createReaderUnits } from "./readerUnits";
import { useReadingPosition, type ReaderAnchor, type ReaderPosition } from "./readingPosition";
import { createReactHarness } from "../../test/react";
import { blockAt, layoutReader, offsetOf, paragraphs, readerFrames, readerLayout, scrollFor, userScroll } from "../../test/fixtures/readerLayout";

const harness = createReactHarness();
let frames: ReturnType<typeof readerFrames>;
beforeEach(() => { readerLayout(); frames = readerFrames(); });
afterEach(() => { harness.cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

type Mode = "original" | "bilingual" | "translated";
/** 阅读区只需要已接上的阅读器单元；这里没有打开的会话，各回调都不会被调用。 */
function readerUnits() {
  const units = createReaderUnits(new QueryClient());
  const noop = () => {};
  units.connect({
    open: true, nav: { articles: [], hasMore: false, loadMore: async () => {} },
    onRequestOpen: noop, onClose: noop, onReadChange: noop, onToggleStar: async () => false, onRate: noop, onCite: noop, notify: noop,
    finishReading: noop, detachTranslation: noop, translate: noop, cycleMode: noop,
  });
  return units;
}
type Screen = { article: ReaderView; mode: Mode; anchor?: ReaderAnchor; status?: boolean };

/** 只有这里认识阅读位置的接线；各场景只读写正文与滚动位置。 */
function mountReader(article: ReaderView, open: { initial?: ReaderPosition; restore?: boolean; anchor?: ReaderAnchor; mode?: Mode } = {}) {
  let set: (patch: Partial<Screen>) => void = () => {};
  const key = `${article.id}/${article.source_hash}`;
  const positions = new Map(open.initial ? [[key, open.initial]] : []);
  const units = readerUnits();
  function View() {
    const [state, setState] = useState<Screen>({ article, mode: open.mode ?? "original", anchor: open.anchor });
    set = patch => act(() => setState(cur => ({ ...cur, ...patch })));
    const position = useReadingPosition(`${state.article.id}/${state.article.source_hash}`, state.anchor, !!open.restore, positions);
    return <ReaderOverlay units={units} dismissible reader={state.article} onBody={position.onBody}
      translation={{ mode: state.mode, busy: false, translate: () => {}, status: state.status ? <div className="reader-translation-status" /> : undefined }} />;
  }
  const mounted = harness.mount(<View />);
  frames.frame();
  const body = mounted.host.querySelector<HTMLElement>(".drawer-body")!;
  return {
    host: mounted.host,
    body,
    commit(patch: Partial<Screen>) { set(patch); },
    update(patch: Partial<Screen>) { set(patch); frames.frame(); },
    scrollTo(id: number, offset: number) { userScroll(body, scrollFor(mounted.host, body, id, offset)); frames.frame(); },
    saved: () => positions.get(key),
    unmount: mounted.unmount,
  };
}
const bilingual = (view: ReaderView): ReaderView => ({ ...view, translation_ready: true, translated_document: view.document });

it("keeps the reading position through unrelated re-renders, whether released or still held from opening", () => {
  const base = layoutReader();
  const reader = mountReader(base);
  // 只露出段尾几像素的块也不能被推走。
  for (const visible of [6, 12, 24, 31]) {
    reader.scrollTo(3, -(130 - visible));
    const before = reader.body.scrollTop;
    reader.update({ article: { ...base, starred: !base.starred } });
    reader.update({ article: base });
    expect(reader.body.scrollTop).toBe(before);
  }
  reader.unmount();

  const held = mountReader(base, { initial: { block: "5", offset: -40, height: 130 } });
  const opened = held.body.scrollTop;
  expect(offsetOf(held.host, 5)).toBe(-40);
  held.update({ article: { ...base, feedback: 1 } });
  expect(held.body.scrollTop).toBe(opened);
});

it("keeps the block being read in place when a translation is inserted", () => {
  const base = layoutReader();
  const reader = mountReader(base);
  reader.scrollTo(4, -60);
  reader.update({ article: bilingual(base), mode: "bilingual" });
  expect(offsetOf(reader.host, 4)).toBe(-60);
  reader.unmount();

  // 打开后还没动手时译文到达：守住恢复的位置。
  const held = mountReader(base, { initial: { block: "4", offset: -60, height: 130 } });
  held.update({ article: bilingual(base), mode: "bilingual" });
  expect(offsetOf(held.host, 4)).toBe(-60);
});

it("keeps the block being read in place when an image above it arrives", () => {
  const blocks = [...paragraphs(2), { t: "img" as const, src: "a.png", alt: "" }, ...paragraphs(12, "Q")];
  const sized: MediaRef = { src: "a.png", href: "/a.png", width: 640, height: 400, error: "" };
  const base = layoutReader(1, blocks);
  const reader = mountReader(base);
  reader.scrollTo(6, -30);
  reader.update({ article: { ...base, media: [sized] } });
  expect(blockAt(reader.host, 2).tagName).toBe("FIGURE");
  expect(offsetOf(reader.host, 6)).toBe(-30);
  reader.unmount();

  // 无尺寸图（SVG）在打开守位期间解码撑高：仍守住恢复的位置。
  const unsized: MediaRef = { ...sized, width: null, height: null };
  const held = mountReader({ ...base, media: [unsized] }, { initial: { block: "6", offset: -30, height: 130 } });
  expect(offsetOf(held.host, 6)).toBe(-30);
  act(() => { blockAt(held.host, 2).querySelector("img")!.dispatchEvent(new Event("load")); });
  frames.frame();
  expect(blockAt(held.host, 2).querySelector("img")!.dataset.loaded).toBe("true");
  expect(offsetOf(held.host, 6)).toBe(-30);
});

it("keeps one line of the current block when switching bilingual back to original, and on reopen", () => {
  const base = layoutReader(1, paragraphs(12));
  const reader = mountReader(base);
  // 上方插入摘要区撑高时，仍保持该段原本露出的 8px，不额外往下推到 32px。
  reader.scrollTo(3, -(130 - 8));
  reader.update({ article: { ...base, summary: "added" } });
  expect(offsetOf(reader.host, 3)).toBe(-(130 - 8));
  reader.update({ article: base });

  reader.update({ article: bilingual(base), mode: "bilingual" });
  reader.scrollTo(3, -210);
  reader.update({ mode: "original" });
  const shrunk = blockAt(reader.host, 3).getBoundingClientRect();
  expect(shrunk.bottom - shrunk.top + offsetOf(reader.host, 3)).toBe(32);

  // 同高度重开保留原微露位置；块变矮重开时保底留 32px。
  reader.scrollTo(3, -120);
  reader.unmount();
  expect(reader.saved()).toEqual({ block: "3", offset: -120, height: 130 });
  const same = mountReader(base, { initial: reader.saved() });
  expect(offsetOf(same.host, 3)).toBe(-120);
  same.unmount();
  const smaller = mountReader(base, { initial: { block: "3", offset: -210, height: 260 } });
  expect(offsetOf(smaller.host, 3) + 130).toBe(32);
});

it("holds a search hit highlighted across view switches and follows the next hit", () => {
  const base = layoutReader();
  const reader = mountReader(bilingual(base), { anchor: { blockId: 8, persist: true }, initial: { block: "2", offset: 0 } });
  const hit = () => reader.host.querySelector<HTMLElement>(".reader-search-hit")?.dataset.blockId;
  expect(hit()).toBe("8");
  expect(offsetOf(reader.host, 8)).toBe(120);
  reader.update({ mode: "bilingual" });
  expect(hit()).toBe("8");
  reader.update({ anchor: { blockId: 11, persist: true } });
  expect(hit()).toBe("11");
  expect(offsetOf(reader.host, 11)).toBe(120);
  reader.update({ mode: "original" });
  expect(hit()).toBe("11");
  reader.update({ anchor: undefined });
  expect(hit()).toBeUndefined();
});

it("restores the saved position on a source return instead of jumping back to the hit", () => {
  const base = layoutReader();
  const reader = mountReader(base, { restore: true, initial: { block: "5", offset: -40, height: 130 }, anchor: { blockId: 11, persist: true } });
  expect(offsetOf(reader.host, 5)).toBe(-40);
  expect(reader.host.querySelector<HTMLElement>(".reader-search-hit")?.dataset.blockId).toBe("11");
});

it("a block height change below the viewport never moves the reading position", () => {
  const reader = mountReader(layoutReader());
  reader.scrollTo(4, -10);
  const before = reader.body.scrollTop;
  act(() => { blockAt(reader.host, 12).style.minHeight = "900px"; });
  frames.frame();
  expect(reader.body.scrollTop).toBe(before);
  expect(offsetOf(reader.host, 4)).toBe(-10);
});

it("locates a message anchor above the viewport center, highlights it briefly and cleans up on close", async () => {
  const clock = harness.useClock();
  const reader = mountReader(layoutReader(), { anchor: { blockId: 8 }, initial: { block: "5", offset: 120 } });
  const target = blockAt(reader.host, 8);
  expect(offsetOf(reader.host, 8)).toBe(120);
  expect(target.classList.contains("reader-block-highlight")).toBe(true);
  await clock.advance(1199);
  expect(target.classList.contains("reader-block-highlight")).toBe(true);
  await clock.advance(1);
  expect(target.classList.contains("reader-block-highlight")).toBe(false);
  reader.unmount();
});

it("locates block 0 (the first body paragraph) and keeps a search hit highlighted", async () => {
  const clock = harness.useClock();
  const reader = mountReader(layoutReader(), { anchor: { blockId: 0, persist: true }, initial: { block: "5", offset: 120 } });
  expect(offsetOf(reader.host, 0)).toBe(120);
  await clock.advance(5000);
  expect(blockAt(reader.host, 0).classList.contains("reader-search-hit")).toBe(true);
});

it.each([undefined, -1, 999])("falls back to the saved reading position for absent or invalid block %s", blockId => {
  const reader = mountReader(layoutReader(), { anchor: blockId === undefined ? undefined : { blockId }, initial: { block: "5", offset: 120 } });
  expect(offsetOf(reader.host, 5)).toBe(120);
  expect(reader.host.querySelector(".reader-block-highlight")).toBeNull();
});

// 以下是收成状态机后修正的边界：旧实现在任意重渲染时把守位换成可见首块，放开后也不理会不经 React 的块高度变化。

it("holds the search hit itself, not whichever block an unrelated re-render saw first", () => {
  const base = layoutReader();
  const reader = mountReader(base, { anchor: { blockId: 8, persist: true } });
  reader.update({ article: { ...base, starred: true } });
  // 命中块上面那一块露出段尾：它变高（配图、屏外估高被实测替换）时命中块仍停在原处。
  act(() => { blockAt(reader.host, 7).style.minHeight = "400px"; });
  frames.frame();
  expect(offsetOf(reader.host, 8)).toBe(120);
  reader.update({ article: bilingual(base), mode: "bilingual" });
  expect(offsetOf(reader.host, 8)).toBe(120);
  expect(reader.host.querySelector<HTMLElement>(".reader-search-hit")?.dataset.blockId).toBe("8");
});

it("keeps the block being read in place when a block above changes height without a re-render", () => {
  const blocks = [...paragraphs(2), { t: "img" as const, src: "a.svg", alt: "" }, ...paragraphs(12, "Q")];
  const unsized: MediaRef = { src: "a.svg", href: "/a.svg", width: null, height: null, error: "" };
  const reader = mountReader(layoutReader(1, blocks, { media: [unsized] }));
  reader.scrollTo(6, -30);
  // 无尺寸图（SVG）解码撑高：只有图片自己的状态变了。
  act(() => { blockAt(reader.host, 2).querySelector("img")!.dispatchEvent(new Event("load")); });
  frames.frame();
  expect(offsetOf(reader.host, 6)).toBe(-30);
  // 屏外块的估高被实测替换（懒加载、content-visibility）。
  act(() => { blockAt(reader.host, 1).style.minHeight = "600px"; });
  frames.frame();
  expect(offsetOf(reader.host, 6)).toBe(-30);
  // 在顶部时不追：上方变高后仍停在顶部。
  reader.scrollTo(0, 400);
  userScroll(reader.body, 0);
  frames.frame();
  act(() => { blockAt(reader.host, 0).style.minHeight = "500px"; });
  frames.frame();
  expect(reader.body.scrollTop).toBe(0);
});

it("lets the reader scroll away from the opening position and keeps following the new one", () => {
  const base = layoutReader();
  const reader = mountReader(base, { anchor: { blockId: 8, persist: true } });
  reader.scrollTo(3, -50);
  // 同一个锚点对象的重渲染不再跳回命中。
  reader.update({ article: { ...base, feedback: -1 } });
  expect(offsetOf(reader.host, 3)).toBe(-50);
  reader.update({ article: bilingual(base), mode: "bilingual" });
  expect(offsetOf(reader.host, 3)).toBe(-50);
});

it("keeps the block on screen when a status strip appears above the body, held or released", () => {
  const base = layoutReader();
  // 重开回到保存的位置（仍在守位）后，部分译文带出状态条：正文下移，读到的段不跟着下移。
  const held = mountReader(base, { initial: { block: "5", offset: -40, height: 130 } });
  held.update({ article: bilingual(base), mode: "bilingual", status: true });
  expect(offsetOf(held.host, 5)).toBe(-40);
  held.update({ status: false });
  expect(offsetOf(held.host, 5)).toBe(-40);
  held.unmount();

  const reader = mountReader(base);
  reader.scrollTo(5, 100);
  reader.update({ status: true });
  expect(offsetOf(reader.host, 5)).toBe(100);
  // 只露出状态条高度以内的段尾时，守住相对正文顶部的偏移，不把它藏到状态条下面。
  reader.update({ status: false });
  expect(offsetOf(reader.host, 5)).toBe(100);
  reader.scrollTo(4, -110);
  reader.update({ status: true });
  expect(offsetOf(reader.host, 4)).toBe(-110 + 45);
});

it("records the scrolled block before the next frame and reconciles layout commits synchronously", () => {
  const base = layoutReader();
  const reader = mountReader(base);
  // 滚动事件之后、同一帧 rAF 还没跑之前就提交了译文插入：不能丢掉刚滚到的块，也不能等到 ResizeObserver 才对准。
  userScroll(reader.body, scrollFor(reader.host, reader.body, 4, -30));
  reader.commit({ article: bilingual(base), mode: "bilingual" });
  expect(offsetOf(reader.host, 4)).toBe(-30);
  frames.frame();
  expect(offsetOf(reader.host, 4)).toBe(-30);
  reader.unmount();

  // 打开守位期间切到双语：提交后立刻停在原位，不用等下一帧。
  const held = mountReader(base, { initial: { block: "4", offset: -30, height: 130 } });
  held.commit({ article: bilingual(base), mode: "bilingual", status: true });
  expect(offsetOf(held.host, 4)).toBe(-30);
  frames.frame();
  expect(offsetOf(held.host, 4)).toBe(-30);
});
