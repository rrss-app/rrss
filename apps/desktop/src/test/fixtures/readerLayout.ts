import { act } from "react";
import { vi } from "vitest";
import type { Block } from "../../lib/blockIr";
import { readerView } from "./reader";

/**
 * 阅读正文的确定性排版：jsdom 不排版，这里按块的内容给高度（原文 130、双语一对 260、
 * 图片按宿主宽高或加载后撑开、`min-height` 模拟屏外估高被实测替换），块顶由前面的块累加。
 * `frame()` 按浏览器一帧的顺序先跑 rAF、再通知尺寸真的变了的 ResizeObserver。
 */
export const BODY_TOP = 48;
export const VIEW = 752;
export const HEAD = 300;
export const SUMMARY = 180;
export const GAP = 20;
/** 正文上方的翻译状态条：出现时正文盒子下移、变矮。 */
export const STATUS = 45;
const END = 200;
const BLOCKS = "[data-reader-document] > [data-block-id]";

export function blockHeight(node: Element): number {
  const fixed = Number.parseFloat((node as HTMLElement).style.minHeight);
  if (Number.isFinite(fixed)) return fixed;
  if (node.querySelector(".block-tr")) return 260;
  const image = node.querySelector("img");
  if (image) {
    const height = image.getAttribute("height");
    // 无尺寸图（SVG）：解码前只有一行占位，加载后按自然尺寸撑开。
    return height ? Number(height) : image.dataset.loaded === "true" ? 320 : 24;
  }
  if (node.classList.contains("embed")) return 40;
  return 130;
}

function bodyOf(node: Element) {
  return node.closest<HTMLElement>(".drawer-body");
}
function bodyTop(body: HTMLElement) {
  return BODY_TOP + (body.parentElement?.querySelector(":scope > .reader-translation-status") ? STATUS : 0);
}
function headHeight(body: HTMLElement | null) {
  return HEAD + (body?.querySelector(".reader-summary") ? SUMMARY : 0);
}
function contentHeight(body: HTMLElement) {
  let height = headHeight(body) + END;
  for (const node of body.querySelectorAll(BLOCKS)) height += blockHeight(node) + GAP;
  return height;
}
function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, left: 0, right: 640, width: 640, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

export function readerLayout() {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("drawer-body") ? VIEW - (bodyTop(this) - BODY_TOP) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("drawer-body") ? contentHeight(this) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("drawer-body")) return rect(bodyTop(this), this.clientHeight);
    const body = bodyOf(this);
    if (body && this.classList.contains("reader-column")) return rect(bodyTop(body) - body.scrollTop, contentHeight(body));
    if (body && this.dataset.blockId !== undefined && this.parentElement?.hasAttribute("data-reader-document")) {
      let top = bodyTop(body) + headHeight(body) - body.scrollTop;
      for (let node = this.parentElement.firstElementChild; node && node !== this; node = node.nextElementSibling) top += blockHeight(node) + GAP;
      return rect(top, blockHeight(this));
    }
    return rect(0, 0);
  });
}

type Observer = { callback: ResizeObserverCallback; targets: Map<Element, number> };
/** 程序化滚动的 scroll 事件到下一帧开头才派发（同浏览器的 scroll steps）。 */
const pendingScrolls = new Set<Element>();

/**
 * rAF 排队、ResizeObserver 只在尺寸真的变了时通知；`frame()` 按浏览器一帧的顺序：
 * 先派发上一帧积下的 scroll 事件，再跑 rAF，最后通知 ResizeObserver。
 */
export function readerFrames() {
  pendingScrolls.clear();
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  const observers = new Set<Observer>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  class FakeResizeObserver {
    private entry: Observer;
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: new Map() };
      observers.add(this.entry);
    }
    observe(target: Element) { if (!this.entry.targets.has(target)) this.entry.targets.set(target, -1); }
    unobserve(target: Element) { this.entry.targets.delete(target); }
    disconnect() { this.entry.targets.clear(); }
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  return {
    frame() {
      act(() => {
        const scrolled = [...pendingScrolls];
        pendingScrolls.clear();
        for (const target of scrolled) target.dispatchEvent(new Event("scroll"));
        const queued = [...frames.values()];
        frames.clear();
        for (const callback of queued) callback(performance.now());
        for (const observer of [...observers]) {
          const changed: ResizeObserverEntry[] = [];
          for (const [target, last] of observer.targets) {
            const height = target.isConnected ? target.getBoundingClientRect().height : last;
            if (height === last) continue;
            observer.targets.set(target, height);
            changed.push({ target } as ResizeObserverEntry);
          }
          if (changed.length) observer.callback(changed, observer as unknown as ResizeObserver);
        }
      });
    },
  };
}

/** 用户滚轮：先有输入事件，再改滚动位置并派发 scroll。 */
export function userScroll(body: HTMLElement, top: number) {
  act(() => {
    body.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    body.scrollTop = top;
    body.dispatchEvent(new Event("scroll"));
  });
}

/** 程序化滚动的宿主替身：立即落到目标位置（平滑滚动按落点算），scroll 事件留到下一帧开头。 */
export function programmaticScroll() {
  const land = (body: Element, top: number) => {
    body.scrollTop = Math.max(0, top);
    pendingScrolls.add(body);
  };
  const scrollTo = vi.fn(function (this: Element, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.top !== undefined) land(this, options.top);
  });
  const scrollBy = vi.fn(function (this: Element, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.top !== undefined) land(this, this.scrollTop + options.top);
  });
  const scrollIntoView = vi.fn(function (this: Element, options?: ScrollIntoViewOptions | boolean) {
    const body = bodyOf(this);
    if (!body || !this.matches(BLOCKS)) return;
    const box = this.getBoundingClientRect();
    const center = typeof options === "object" && options.block === "center";
    land(body, body.scrollTop + box.top - BODY_TOP - (center ? (VIEW - box.height) / 2 : 0));
  });
  Object.assign(HTMLElement.prototype, { scrollTo, scrollBy, scrollIntoView });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  return { scrollTo, scrollBy, scrollIntoView };
}
export function restoreProgrammaticScroll() {
  for (const name of ["scrollTo", "scrollBy", "scrollIntoView"] as const) delete (HTMLElement.prototype as Partial<HTMLElement>)[name];
}

export function blockAt(host: ParentNode, id: number) {
  return host.querySelector<HTMLElement>(`${BLOCKS}[data-block-id="${id}"]`)!;
}
/** 块顶相对没有状态条时正文视口顶部的偏移（即屏幕位置）。 */
export function offsetOf(host: ParentNode, id: number) {
  return blockAt(host, id).getBoundingClientRect().top - BODY_TOP;
}
/** 让第 `id` 块的顶部停在视口内 `offset` 处所需的 scrollTop。 */
export function scrollFor(host: ParentNode, body: HTMLElement, id: number, offset: number) {
  return body.scrollTop + offsetOf(host, id) - offset;
}

export function paragraphs(count: number, prefix = "P") {
  return Array.from({ length: count }, (_, i) => ({ t: "p" as const, inlines: [{ t: "t" as const, text: `${prefix}${i}` }] }));
}
export function layoutReader(id = 1, blocks: Block[] = paragraphs(16), extra: Parameters<typeof readerView>[1] = {}) {
  return readerView(id, { document: { v: 1, blocks }, ...extra });
}
