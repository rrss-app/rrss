import { useCallback, useEffect, useSyncExternalStore } from "react";
import { isTypingTarget } from "../../lib/shortcuts";
import { readerDrawerKey } from "./readerDrawerUnit";
import { scrollReaderToTop } from "./readerDom";
import { searchOf } from "./readerNavigation";
import type { ReaderUnits } from "./readerUnits";

export const useReaderSession = (units: ReaderUnits) => useSyncExternalStore(units.session.subscribe, units.session.getSnapshot);
export const useReaderDrawer = (units: ReaderUnits) => useSyncExternalStore(units.drawer.subscribe, units.drawer.getSnapshot);

/** 阅读器快捷键：只在阅读器是最上层且有正文时生效；按键发生时读各单元的当前状态。 */
export function useReaderShortcuts(units: ReaderUnits, shortcuts: boolean, hasReader: boolean, release: () => void) {
  useEffect(() => {
    if (!shortcuts || !hasReader) return;
    const { session, drawer, search } = units;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isTypingTarget(document.activeElement)) return;
      // 右键 / 划词浮层自己处理方向键和 Enter；它们挂在 body 上，不在阅读区内。
      if (document.querySelector(".reader-context-menu, .reader-selection-menu, .reader-selection-translation, .reader-citation-target-menu, .reader-tools[open]")) return;
      const cur = session.current();
      if (!cur) return;
      const host = units.host();
      const key = e.key.toLowerCase();
      const stage = document.querySelector(".reader-stage");
      const behind = !(e.target instanceof Node && stage?.contains(e.target));
      const onReaderControl = !behind && e.target instanceof Element && !!e.target.closest("button, a, summary, input, textarea, select");
      const run = (action: () => void) => {
        e.preventDefault();
        // 焦点还在被阅读器盖住的列表上时，不能让那一行的 Enter / Space 再打开旧篇。
        if (behind) e.stopPropagation();
        action();
      };
      const endingCard = !behind && e.target instanceof Element ? e.target.closest<HTMLElement>(".reader-next") : null;
      if (endingCard && (key === "enter" || key === " " || key === "j")) {
        return run(() => {
          if (endingCard.dataset.hasNext === "true") void drawer.step(1);
          else endingCard.focus({ preventScroll: true });
        });
      }
      if (drawer.getSnapshot().open) {
        if (key === "l") return run(drawer.toggle);
        if (key === "escape" && !drawer.pinnedNow()) return;
        if (key === "arrowdown" || key === "arrowup") {
          const rows = drawer.rows();
          if (!rows.length) return;
          const index = Math.max(0, rows.findIndex((row) => readerDrawerKey(row) === drawer.getSnapshot().selectedId));
          const next = Math.max(0, Math.min(rows.length - 1, index + (key === "arrowdown" ? 1 : -1)));
          return run(() => drawer.select(readerDrawerKey(rows[next])));
        }
        const selectedId = drawer.getSnapshot().selectedId;
        if (key === "enter" && (!onReaderControl || (e.target instanceof Element && !!e.target.closest(".reader-article-drawer-main"))) && selectedId !== undefined) return run(() => drawer.openSelected(selectedId));
        if (key === "x") return run(() => { if (selectedId !== undefined && selectedId > 0) void drawer.rateSelected(selectedId); });
      }
      if (key === "q" && cur.entry.from) return run(() => host.onContinueAsking?.());
      if (key === "l") return run(drawer.toggle);
      if (key === "x") return run(() => void drawer.rateCurrent());
      if (key === "n" && searchOf(cur.entry)?.hits) return run(() => search.step(e.shiftKey ? -1 : 1));
      if (key === "j") return run(() => void drawer.step(1));
      if (key === "k") return run(() => void drawer.step(-1));
      if (key === "home") return run(() => { scrollReaderToTop(document.querySelector(".drawer.reader .drawer-body")); release(); });
      if (key === " " && (e.target === document.body || (e.target instanceof Element && e.target.matches(".drawer.reader .drawer-body")))) {
        return run(() => {
          const body = document.querySelector(".drawer.reader .drawer-body");
          if (!body) return;
          const atBottom = body.scrollHeight - body.clientHeight <= 4 || body.scrollTop + body.clientHeight >= body.scrollHeight - 4;
          if (!atBottom) {
            body.scrollBy({ top: body.clientHeight * 0.85, behavior: "smooth" });
            release();
            return;
          }
          const card = document.querySelector<HTMLElement>(".drawer.reader .reader-next");
          if (!card) return;
          card.focus({ preventScroll: true });
          card.scrollIntoView({ block: "nearest", behavior: "instant" });
          release();
          if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            delete card.dataset.pulse;
            void card.offsetWidth;
            card.dataset.pulse = "true";
            window.setTimeout(() => { if (card.isConnected) delete card.dataset.pulse; }, 600);
          }
        });
      }
      if (key === "t") return run(() => void host.translate());
      if (key === "v") return run(host.cycleMode);
      if (key === "u" && (cur.view.truncated || cur.view.pruned)) return run(() => void session.fetchFulltext());
      if (key === "s") return run(() => void session.toggleStar());
      if (key === "m") return run(() => void session.markUnread());
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [shortcuts, hasReader, units, release]);
}

/** 正文显示后要预取的下一篇：随当前篇、篇目与来源时间线变化。 */
export function usePrefetchTarget(units: ReaderUnits) {
  const subscribe = useCallback((listener: () => void) => {
    const stopSession = units.session.subscribe(listener);
    const stopDrawer = units.drawer.subscribe(listener);
    return () => { stopSession(); stopDrawer(); };
  }, [units]);
  return useSyncExternalStore(subscribe, units.drawer.prefetchTarget);
}
