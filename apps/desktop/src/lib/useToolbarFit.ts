import { useLayoutEffect, type RefObject } from "react";

/**
 * 顶栏工具按钮的文字标签只在整条顶栏一行放得下时显示：放不下先收成图标（`data-compact`），收了仍放不下才换行。
 * 按实测宽度判断，不按固定断点：同一窗口宽度下中文放得下、英文可能放不下。
 * 观察顶栏的父元素而不是顶栏本身：收起标签会改变顶栏高度，观察自身会在同一帧再触发一次尺寸回调。
 */
export function useToolbarFit(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const bar = ref.current;
    const host = bar?.parentElement;
    if (!bar || !host || typeof ResizeObserver === "undefined") return;
    // 显示标签时排成一行所需的宽度。收起后量不到标签，按收起前量到的值判断何时放回。
    let needed = Infinity;
    const fit = () => {
      // 保活隐藏的栏目宽度为 0，回来时父元素尺寸变化会再量。
      if (!bar.clientWidth) return;
      if (bar.dataset.compact) {
        if (bar.clientWidth < needed) return;
        delete bar.dataset.compact;
      }
      if (rowCount(bar) > 1) {
        needed = oneRowWidth(bar);
        bar.dataset.compact = "1";
      }
    };
    // 内容变了（换语言、按钮增减）：放回标签重新量。
    const refit = () => {
      delete bar.dataset.compact;
      needed = Infinity;
      fit();
    };
    const resize = new ResizeObserver(fit);
    resize.observe(host);
    const mutation = new MutationObserver(refit);
    mutation.observe(bar, { childList: true, subtree: true, characterData: true });
    document.fonts?.addEventListener?.("loadingdone", refit);
    refit();
    return () => {
      resize.disconnect();
      mutation.disconnect();
      document.fonts?.removeEventListener?.("loadingdone", refit);
      delete bar.dataset.compact;
    };
  }, [ref]);
}

function rowCount(bar: HTMLElement) {
  let rows = 0;
  let bottom = -Infinity;
  for (const child of bar.children) {
    const box = child.getBoundingClientRect();
    if (!box.height) continue;
    if (box.top >= bottom - 1) {
      rows++;
      bottom = box.bottom;
    } else bottom = Math.max(bottom, box.bottom);
  }
  return rows;
}

function oneRowWidth(bar: HTMLElement) {
  const style = getComputedStyle(bar);
  const items = [...bar.children].filter((child) => getComputedStyle(child).display !== "none");
  let width = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + (parseFloat(style.columnGap) || 0) * Math.max(0, items.length - 1);
  for (const item of items) {
    // 弹性占位按 0 计：它只是把右侧按钮推到最右。
    if (item.classList.contains("toolbar-spacer")) continue;
    const own = getComputedStyle(item);
    width += item.getBoundingClientRect().width + parseFloat(own.marginLeft) + parseFloat(own.marginRight);
  }
  return Math.ceil(width);
}
