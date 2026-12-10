import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { READER_BLOCKS, SEARCH_HIT } from "../../components/ReaderOverlay";

export type ReaderPosition = { block: string | null; offset: number; height?: number };
/** `persist`：文内搜索开启时持续高亮；否则短暂闪一下。 */
export type ReaderAnchor = { blockId: number; persist?: boolean };
/** 每篇（文章 / 正文版本）最近的阅读位置，按写入先后淘汰。 */
export type ReaderPositions = Map<string, ReaderPosition>;
export const READING_POSITION_LIMIT = 200;

/** 视口顶部正在读的块：屏幕位置、当时正文顶部与块高。 */
type Mark = { block: string; top: number; bodyTop: number; height: number };
/**
 * - `held`：打开时要停的位置（保存的位置、引用锚点或搜索命中）。用户动手或程序化滚动之前，正文变高都把它对回原处；
 *   `bodyTop` 是上次对准时的正文顶部，正文盒子移动（上方插入状态条）时按它守住屏幕位置。
 * - `reading`：放开之后记住视口顶部正在读的块，每次滚动后重记；`mark` 为空表示在顶部，不追。
 */
type State = { kind: "held"; target: ReaderPosition; bodyTop: number } | { kind: "reading"; mark: Mark | null };

/** 块按文序排列，底边单调；二分只读 O(log n) 次布局，长文滚动和每次校正都不逐块测量。 */
function firstVisible(body: HTMLElement): HTMLElement | undefined {
  const nodes = body.querySelectorAll<HTMLElement>(READER_BLOCKS);
  const top = body.getBoundingClientRect().top + 4;
  let low = 0, high = nodes.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (nodes[mid].getBoundingClientRect().bottom > top) high = mid; else low = mid + 1;
  }
  return nodes[low];
}
function measure(body: HTMLElement): Mark | null {
  const block = body.scrollTop < 8 ? undefined : firstVisible(body);
  if (!block) return null;
  const rect = block.getBoundingClientRect();
  return { block: block.dataset.blockId!, top: rect.top, bodyTop: body.getBoundingClientRect().top, height: rect.height };
}

/**
 * 一篇正文（一个 `.drawer-body`）的阅读位置状态机。校正只在正文盒子或内容的尺寸真的变了时运行
 * （插入译文、切换译文视图、配图到达、无尺寸图解码、懒加载与屏外块估高被实测替换、窗口变宽窄），
 * React 提交后与 ResizeObserver 共用同一套尺寸比对，重渲染本身不校正。
 * 浏览器自己的滚动锚定由 `overflow-anchor: none`（reader.css）关掉，免得两边重复校正。
 */
export function createReadingPosition(body: HTMLElement, open: { initial?: ReaderPosition; restore?: boolean; anchor?: ReaderAnchor }, onPosition: (position: ReaderPosition) => void) {
  let state: State = { kind: "reading", mark: null };
  /** 最近一次由这里写入的 scrollTop；守位期间滚动停在别处，说明有人在滚，不再追。 */
  let expected = body.scrollTop;
  let frame: number | undefined, timer: number | undefined;
  let anchor = open.anchor;
  let highlighted: HTMLElement | null = null;
  const blockOf = (id: string | number) => body.querySelector<HTMLElement>(`${READER_BLOCKS}[data-block-id="${id}"]`);
  const scrollBy = (delta: number) => {
    if (Math.abs(delta) > 0.5) body.scrollTop += delta;
    expected = body.scrollTop;
  };
  /** 把块放回记下的偏移；重开默认原文可能比原来的双语块短，块变矮时至少留一行在当前段，不能滑进下一段。 */
  const locate = (position?: ReaderPosition) => {
    const block = position?.block ? blockOf(position.block) : null;
    if (!block) return null;
    const rect = block.getBoundingClientRect();
    const shrunk = position!.height === undefined || rect.height < position!.height - 0.5;
    const offset = shrunk ? Math.max(position!.offset, -Math.max(0, rect.height - 32)) : position!.offset;
    scrollBy(rect.top - body.getBoundingClientRect().top - offset);
    return block;
  };
  /** 块仍露得出来时守住它在屏幕上的位置（正文上方插入状态条也不跳），否则守住相对正文顶部的偏移。 */
  const follow = (mark: Mark) => {
    const block = blockOf(mark.block);
    if (!block) return;
    const rect = block.getBoundingClientRect();
    const bodyTop = body.getBoundingClientRect().top;
    const keepTop = mark.top + rect.height > bodyTop + 4 ? mark.top : bodyTop + (mark.top - mark.bodyTop);
    // 只有当前块自身变矮（如双语切回原文）才保底留一行，避免把只露段尾的位置往下推。
    const top = rect.height < mark.height - 0.5 ? Math.max(keepTop, bodyTop - Math.max(0, rect.height - 32)) : keepTop;
    scrollBy(rect.top - top);
  };
  const hold = (target: ReaderPosition) => { state = { kind: "held", target, bodyTop: body.getBoundingClientRect().top }; };
  /** 守位对准：正文盒子移动时，块仍露得出来就守住它在屏幕上的位置（同 `follow`），否则守住相对正文顶部的偏移。 */
  const keepHeld = (held: Extract<State, { kind: "held" }>) => {
    const bodyTop = body.getBoundingClientRect().top;
    const block = bodyTop !== held.bodyTop && held.target.block ? blockOf(held.target.block) : null;
    const onScreen = !!block && held.bodyTop + held.target.offset + block.getBoundingClientRect().height > bodyTop + 4;
    const target = onScreen ? { ...held.target, offset: held.target.offset + held.bodyTop - bodyTop } : held.target;
    state = { kind: "held", target, bodyTop };
    locate(target);
  };
  const release = () => {
    state = { kind: "reading", mark: measure(body) };
    expected = body.scrollTop;
  };
  const clearHighlight = () => {
    window.clearTimeout(timer);
    highlighted?.classList.remove("reader-block-highlight", SEARCH_HIT);
    highlighted = null;
  };
  const jump = (next?: ReaderAnchor) => {
    const id = next?.blockId;
    // 块序号从 0 起：第 0 块（正文第一段）同样可以作锚点。
    if (id === undefined || !Number.isSafeInteger(id) || id < 0) return false;
    const target = { block: String(id), offset: Math.min(120, body.clientHeight * 0.2) };
    const block = locate(target);
    if (!block) return false;
    hold(target);
    clearHighlight();
    highlighted = block;
    if (next!.persist) block.classList.add(SEARCH_HIT);
    else {
      block.classList.add("reader-block-highlight");
      timer = window.setTimeout(clearHighlight, 1200);
    }
    return true;
  };
  /** 文内搜索开启时，正文重绘（换译文视图、补图）换掉了块元素，补回命中高亮。 */
  const keepHit = () => {
    if (!anchor?.persist || (highlighted?.isConnected && highlighted.classList.contains(SEARCH_HIT))) return;
    const block = blockOf(anchor.blockId);
    if (!block) return;
    clearHighlight();
    highlighted = block;
    block.classList.add(SEARCH_HIT);
  };
  const persist = () => {
    frame = undefined;
    const mark = state.kind === "reading" ? state.mark : measure(body);
    onPosition(mark ? { block: mark.block, offset: mark.top - mark.bodyTop, height: mark.height } : { block: null, offset: 0 });
  };
  const scrolled = () => {
    const moved = Math.abs(body.scrollTop - expected);
    // 滚动事件本身先同步重记当前块，免得同一帧里的 rAF 改写正文后再来测出跳后的位置；持久化仍按帧合并。
    if (state.kind === "held" ? moved > 2 : moved > 0.5) {
      state = { kind: "reading", mark: measure(body) };
      expected = body.scrollTop;
    }
    frame ??= requestAnimationFrame(persist);
  };
  /** 用户动手（滚轮、触摸、按键、点按）即放开守位；放开后的位置由滚动后的事件重记。 */
  const input = () => { if (state.kind === "held") release(); };
  const measureSizes = () => {
    const rect = body.getBoundingClientRect();
    let content = 0;
    for (const child of body.children) content += child.getBoundingClientRect().height;
    return { top: rect.top, height: rect.height, content, count: body.children.length };
  };

  if (open.restore && open.initial) {
    // 从来源岔路回到这篇：按记下的阅读位置恢复，不再跳到打开时的锚点。
    if (locate(open.initial)) hold(open.initial);
    keepHit();
  } else if (!jump(anchor) && locate(open.initial)) hold(open.initial!);
  if (state.kind === "reading") release();
  let sizes = measureSizes();
  let observer: ResizeObserver | null = null;
  const sync = () => {
    const next = measureSizes();
    if (next.top === sizes.top && next.height === sizes.height && next.content === sizes.content && next.count === sizes.count) {
      keepHit();
      return;
    }
    if (next.count !== sizes.count) {
      for (const child of body.children) observer?.observe(child);
    }
    sizes = next;
    if (state.kind === "held") keepHeld(state);
    else if (state.mark) {
      follow(state.mark);
      state = { kind: "reading", mark: measure(body) };
    }
    keepHit();
  };
  observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
  observer?.observe(body);
  for (const child of body.children) observer?.observe(child);
  const inputs = ["wheel", "touchstart", "keydown", "mousedown"] as const;
  for (const type of inputs) body.addEventListener(type, input, { passive: true });
  body.addEventListener("scroll", scrolled, { passive: true });

  return {
    /** 程序化滚动（`Home`、`Space`、定位未译处）之后调用：放开守位，从滚到的位置继续守。 */
    release,
    /** React 提交后或 ResizeObserver 触发时调用：只有正文盒子或内容尺寸真的变了才校正，无关重渲染只补命中高亮。 */
    sync,
    /** 锚点换了（搜索命中前后跳、收起命中）：跳到新块并守住，没有锚点时收起高亮。 */
    target(next?: ReaderAnchor) {
      if (next === anchor) return;
      anchor = next;
      if (!next) clearHighlight();
      if (!jump(next)) keepHit();
    },
    dispose() {
      observer?.disconnect();
      for (const type of inputs) body.removeEventListener(type, input);
      body.removeEventListener("scroll", scrolled);
      clearHighlight();
      if (frame !== undefined) cancelAnimationFrame(frame);
      const mark = measure(body);
      onPosition(mark ? { block: mark.block, offset: mark.top - mark.bodyTop, height: mark.height } : { block: null, offset: 0 });
    },
  };
}

/**
 * 阅读器的阅读位置：正文元素挂上时按保存的位置、锚点或来源岔路恢复，卸下时记下位置。
 * 正文按文章与正文版本换元素，`key` 是挂上那一刻的「文章 / 正文版本」。
 */
export function useReadingPosition(key: string | null, anchor: ReaderAnchor | undefined, restore: boolean, positions?: ReaderPositions) {
  const [own] = useState<ReaderPositions>(() => new Map());
  const controller = useRef<ReturnType<typeof createReadingPosition> | null>(null);
  const latest = useRef({ key, anchor, restore, store: positions ?? own });
  latest.current = { key, anchor, restore, store: positions ?? own };
  const onBody = useCallback((body: HTMLElement | null) => {
    controller.current?.dispose();
    controller.current = null;
    const { key, anchor, restore, store } = latest.current;
    if (!body || key === null) return;
    controller.current = createReadingPosition(body, { initial: store.get(key), restore, anchor }, position => {
      store.set(key, position);
      if (store.size > READING_POSITION_LIMIT) store.delete(store.keys().next().value!);
    });
  }, []);
  useLayoutEffect(() => { controller.current?.target(anchor); }, [anchor]);
  // 提交后立即同步尺寸变化（如切换双语、出现状态条）与命中高亮；无尺寸变化时不动滚动位置。
  useLayoutEffect(() => { controller.current?.sync(); });
  const release = useCallback(() => { controller.current?.release(); }, []);
  return { onBody, release };
}
