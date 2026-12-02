import { useEffect } from "react";

const NAME = "rrss-search-term";
const DOCUMENT = "[data-reader-document]";
const BLOCK = "[data-block-id]";

type HighlightRegistry = { set: (name: string, value: unknown) => void; delete: (name: string) => void };
type HighlightCtor = new (...ranges: Range[]) => unknown;

function registry(): { highlights: HighlightRegistry; Highlight: HighlightCtor } | null {
  const css = globalThis.CSS as unknown as { highlights?: HighlightRegistry } | undefined;
  const Highlight = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  return css?.highlights && Highlight ? { highlights: css.highlights, Highlight } : null;
}

/** 与搜索一致：ASCII 不分大小写的字面子串；首尾配对引号按整句处理。 */
export function normalizeSearchTerm(query: string): string {
  const q = query.trim();
  const term = q.length >= 2 && q.startsWith('"') && q.endsWith('"') ? q.slice(1, -1).trim() : q;
  return term.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * 同一块里的文字节点连起来找：加粗、链接和西文标点的 `span` 会把一句话拆成几个节点，
 * 命中词可以跨节点。不跨块，免得把上一段末尾和下一段开头接成命中。
 */
export function rangesFor(root: Element, term: string): Range[] {
  const ranges: Range[] = [];
  let nodes: Text[] = [];
  let starts: number[] = [];
  let text = "";
  const locate = (pos: number, end: boolean): [Text, number] => {
    let k = nodes.length - 1;
    // 起点落在下一节点开头时取下一节点；终点落在节点末尾时留在本节点。
    while (k > 0 && (end ? starts[k] >= pos : starts[k] > pos)) k -= 1;
    return [nodes[k], pos - starts[k]];
  };
  const flush = () => {
    for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + term.length)) {
      const range = document.createRange();
      range.setStart(...locate(at, false));
      range.setEnd(...locate(at + term.length, true));
      ranges.push(range);
    }
    nodes = [];
    starts = [];
    text = "";
  };
  let owner: Element | null | undefined;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const block = node.parentElement?.closest(BLOCK) ?? null;
    if (block !== owner) {
      flush();
      owner = block;
    }
    nodes.push(node);
    starts.push(text.length);
    text += (node.nodeValue ?? "").replace(/[A-Z]/g, (c) => c.toLowerCase());
  }
  flush();
  return ranges;
}

/** 回到当前命中段里的词；翻译等视图可能只保留段落锚点。 */
export function revealSearchHit(body: HTMLElement, block: HTMLElement, query: string, toolbar: DOMRect) {
  const term = normalizeSearchTerm(query);
  const ranges = term ? rangesFor(block, term) : [];
  const rect = ranges.flatMap(range => Array.from(range.getClientRects())).find(r => r.height > 0 && r.width > 0)
    ?? block.getBoundingClientRect();
  const { top, bottom } = body.getBoundingClientRect();
  const visibleBottom = rect.left < toolbar.right && rect.right > toolbar.left ? Math.min(bottom, toolbar.top) : bottom;
  if (rect.top < top || rect.bottom > visibleBottom) {
    body.scrollTop += rect.top - top - Math.max(0, (visibleBottom - top - rect.height) / 2);
  } else if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    block.animate([{ backgroundColor: "var(--tint-press)" }, { backgroundColor: "transparent" }], 450);
  }
}

/**
 * 在正文里标出搜索词（CSS Highlight API，不改 DOM）。正文重绘时随之更新；
 * 不支持该 API 的环境只保留命中段高亮。
 */
export function useSearchTermHighlight(body: HTMLElement | null, query: string | undefined) {
  useEffect(() => {
    const api = registry();
    const term = query ? normalizeSearchTerm(query) : "";
    if (!api || !body || term.length < 2) return;
    let frame: number | undefined;
    const paint = () => {
      frame = undefined;
      const root = body.querySelector(DOCUMENT);
      api.highlights.set(NAME, new api.Highlight(...(root ? rangesFor(root, term) : [])));
    };
    paint();
    const observer = new MutationObserver(() => { if (frame === undefined) frame = requestAnimationFrame(paint); });
    observer.observe(body, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      api.highlights.delete(NAME);
    };
  }, [body, query]);
}
