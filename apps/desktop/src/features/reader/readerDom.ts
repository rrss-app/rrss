/** 正文块：只取顶层块，双语的一对仍算一个块。 */
export const READER_BLOCKS = "[data-reader-document] > [data-block-id]";
/** 文内搜索当前命中块的类名；由阅读位置挂上与补回，命中条按它找回当前命中。 */
export const SEARCH_HIT = "reader-search-hit";

export function scrollReaderToTop(body: Element | null) {
  body?.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
}
