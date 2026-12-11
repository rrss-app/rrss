import { useCallback, useEffect, useRef } from "react";
import type { ReadSessionEndedBy, ReadSessionVia, ReadingSpeedsView } from "../../bindings";
import { api, type ReaderView } from "../../lib/api";
import { registerBeforeExit } from "../../lib/beforeExit";
import { parseDocument } from "../../lib/blockIr";
import { pageShown, subscribePresence, windowPresence } from "../../lib/presence";
import { flushSignals, trackReadSession } from "../../lib/signals";
import type { ReaderOpenOptions } from "./readerNavigation";
import type { ReaderTicket } from "./readerRequests";
import { createReadingSession, readingBlocks, type ReadingSessionSeed } from "./readingSession";
import { observeReaderViewport } from "./readerViewport";

/** 搜索优先；抽屉切换显式覆盖原会话的 returnToList。列表打开记为列表所属的来源（焦点或订阅）。 */
export function inferReadingVia(options?: ReaderOpenOptions, list: ReadSessionVia = "focus"): ReadSessionVia {
  if (options?.search) return "search";
  if (options?.citationSource || options?.anchor) return "citation";
  if (options?.via === "related") return "related";
  if (options?.via === "drawer" || options?.via === "source") return "drawer";
  if (!options?.skipNav && options?.returnToList) return list;
  return options?.skipNav ? "digest" : "drawer";
}

const FOCUS_TIMEOUT = 10 * 60_000;
/** 与 rrss-core/src/signals/engagement.rs 的 BOUNCE_ACTIVE_MS 对齐：短于该阈值的续读不上报，避免跨日误判为 Bounce。 */
const BOUNCE_ACTIVE_MS = 5_000;
// 阅读器首次挂载预取；包含失败结果，整个前端生命周期只请求一次。
let speedsRequest: Promise<ReadingSpeedsView | null> | undefined;
let cachedSpeeds: ReadingSpeedsView | null | undefined;
type Options = {
  open: boolean; dismissible: boolean; inert?: boolean;
  view: ReaderView | null; ticket: ReaderTicket | null; openedAt: number | null;
  via: ReadSessionVia; translated: boolean;
};
type ResumePending = {
  articleId: number;
  ticket: ReaderTicket;
  via: ReadSessionVia;
  localDay: string;
  seed: ReadingSessionSeed;
};
type CurrentSession = {
  articleId: number;
  ticket: ReaderTicket;
  via: ReadSessionVia;
  model: ReturnType<typeof createReadingSession>;
  lastBlock?: number;
  resumed: boolean;
  priorResume?: ResumePending;
};
type Runtime = {
  options: Options;
  speeds: ReadingSpeedsView | null | undefined;
  current: CurrentSession | null;
  completedTicket: ReaderTicket | null;
  resumePending: ResumePending | null;
  viewport: ReturnType<typeof observeReaderViewport> | null;
  visible: number[]; disposeBody: (() => void) | null;
  active: boolean; blurredAt: number | null; focusTimer: ReturnType<typeof setTimeout> | null;
  playing: Set<HTMLMediaElement>; mediaTimer: ReturnType<typeof setInterval> | null;
  mounted: boolean;
};

function localDayKey(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function startSession(runtime: Runtime, now: number, resume?: ResumePending): boolean {
  const { open, view, ticket, openedAt, via, translated } = runtime.options;
  if (!open || !view || !ticket || openedAt === null || view.source_hash?.startsWith("preview-")) return false;
  const blocks = readingBlocks(parseDocument(view.document).blocks);
  const mode = translated ? "translated" : "original";
  const speeds = runtime.speeds;
  const charsPerMs = speeds ? {
    chinese: speeds[`chinese_${mode}`] ?? undefined,
    english: speeds[`english_${mode}`] ?? undefined,
  } : undefined;
  const sameDay = resume !== undefined && resume.localDay === localDayKey(now);
  const seed = sameDay ? resume.seed : undefined;
  const sessionVia = resume ? resume.via : via;
  const startAt = resume ? now : openedAt;
  runtime.current = {
    articleId: view.id,
    ticket,
    via: sessionVia,
    lastBlock: blocks.at(-1)?.id,
    resumed: resume !== undefined,
    priorResume: resume,
    model: createReadingSession({
      articleId: view.id,
      openedAt: startAt,
      via: sessionVia,
      blocks,
      translated,
      charsPerMs,
      seed,
    }),
  };
  runtime.resumePending = null;
  runtime.active = false;
  runtime.blurredAt = null;
  if (runtime.visible.length) runtime.current.model.setVisibleBlocks(runtime.visible, now);
  return true;
}

function finish(runtime: Runtime, now: number, endedBy: ReadSessionEndedBy, opts?: { resumable?: boolean }) {
  const current = runtime.current;
  if (!current) {
    if (!opts?.resumable) runtime.resumePending = null;
    return;
  }
  runtime.current = null;
  if (runtime.focusTimer) clearTimeout(runtime.focusTimer);
  runtime.focusTimer = null;
  const record = current.model.finish(now, endedBy);
  const dropped = current.resumed && record.active_ms < BOUNCE_ACTIVE_MS;
  if (!dropped) trackReadSession(record);
  if (opts?.resumable) {
    // 收托盘或 focus_timeout 不锁死同篇 ticket；若续读段太短被丢弃，保留之前已上报的同日进度种子。
    runtime.resumePending = dropped
      ? (current.priorResume ?? null)
      : {
          articleId: current.articleId,
          ticket: current.ticket,
          via: current.via,
          localDay: localDayKey(now),
          seed: current.model.snapshot(),
        };
  } else {
    runtime.completedTicket = current.ticket;
    runtime.resumePending = null;
  }
}

function syncActive(runtime: Runtime, now: number) {
  const presence = windowPresence();
  const foreground = document.hasFocus() && pageShown();
  // 后台计时器可能被暂停；恢复事件也先检查已经过去的期限。
  if (runtime.blurredAt !== null && now - runtime.blurredAt >= FOCUS_TIMEOUT) {
    finish(runtime, runtime.blurredAt + FOCUS_TIMEOUT, "focus_timeout", { resumable: true });
  }
  if (presence === "tray") {
    runtime.blurredAt = null;
    if (runtime.focusTimer) clearTimeout(runtime.focusTimer);
    runtime.focusTimer = null;
    if (runtime.current) {
      finish(runtime, now, "close", { resumable: true });
      void flushSignals();
    }
    runtime.active = false;
    return false;
  }
  if (foreground) {
    runtime.blurredAt = null;
    if (runtime.focusTimer) clearTimeout(runtime.focusTimer);
    runtime.focusTimer = null;
  } else {
    runtime.blurredAt ??= now;
    if (runtime.current && !runtime.focusTimer) {
      runtime.focusTimer = setTimeout(() => {
        runtime.focusTimer = null;
        syncActive(runtime, Date.now());
      }, Math.max(0, runtime.blurredAt + FOCUS_TIMEOUT - now));
    }
  }
  const { open, dismissible, inert, view } = runtime.options;
  const active = foreground && open && dismissible && !inert && runtime.current?.articleId === view?.id;
  runtime.current?.model.setActive(active, now);
  if (active && !runtime.active) runtime.current?.model.activity(now);
  runtime.active = active;
  if (active && runtime.current?.lastBlock !== undefined && runtime.visible.includes(runtime.current.lastBlock)) {
    runtime.current.model.markEnd();
  }
  return active;
}

function maybeResume(runtime: Runtime, now: number): boolean {
  const pending = runtime.resumePending;
  if (!pending || runtime.current) return false;
  const { open, dismissible, inert, view, ticket } = runtime.options;
  if (!(document.hasFocus() && pageShown()) || !open || !dismissible || inert) return false;
  if (!view || !ticket || pending.ticket !== ticket || pending.articleId !== view.id) return false;
  return startSession(runtime, now, pending);
}

function activity(runtime: Runtime, now = Date.now(), canResume = false) {
  if (canResume) maybeResume(runtime, now);
  if (syncActive(runtime, now)) runtime.current?.model.activity(now);
}

/** 聚合状态只存在 ref 中；正文绑定独立于翻译，预览和未确认的缓存不启动会话。 */
export function useReadingSession(options: Options) {
  const runtime = useRef<Runtime>({
    options, speeds: cachedSpeeds, current: null, completedTicket: null, resumePending: null,
    viewport: null, visible: [], disposeBody: null,
    active: false, blurredAt: null, focusTimer: null, playing: new Set(), mediaTimer: null, mounted: false,
  });
  runtime.current.options = options;
  useEffect(() => {
    let mounted = true;
    speedsRequest ??= api.readingSpeeds().catch(() => null).then(value => { cachedSpeeds = value; return value; });
    void speedsRequest.then(value => { if (mounted) runtime.current.speeds = value; });
    return () => { mounted = false; };
  }, []);
  const { open, view, ticket, openedAt, via, translated, dismissible, inert } = options;

  const onBody = useCallback((body: HTMLElement | null) => {
    const state = runtime.current;
    state.disposeBody?.();
    state.visible = [];
    state.current?.model.setVisibleBlocks([], Date.now());
    state.disposeBody = null;
    if (!body) return;
    const onScrollActivity = () => activity(state, Date.now(), true);
    const onPassiveActivity = () => activity(state, Date.now(), false);
    const setPlaying = (media: HTMLMediaElement, playing: boolean) => {
      activity(state, Date.now(), playing);
      if (playing) state.playing.add(media);
      else state.playing.delete(media);
      if (state.playing.size && !state.mediaTimer) {
        state.mediaTimer = setInterval(() => {
          for (const media of state.playing) if (!body.contains(media) || media.paused || media.ended) state.playing.delete(media);
          if (state.playing.size) activity(state, Date.now(), false);
          else if (state.mediaTimer) { clearInterval(state.mediaTimer); state.mediaTimer = null; }
        }, 5_000);
      } else if (!state.playing.size && state.mediaTimer) {
        clearInterval(state.mediaTimer); state.mediaTimer = null;
      }
    };
    const mediaChanged = (event: Event) => {
      if (event.target instanceof HTMLMediaElement) setPlaying(event.target, event.type === "playing");
    };
    for (const media of body.querySelectorAll<HTMLMediaElement>("audio, video")) {
      if (!media.paused && !media.ended) setPlaying(media, true);
    }
    body.addEventListener("scroll", onScrollActivity, { passive: true });
    body.addEventListener("wheel", onScrollActivity, { passive: true });
    body.addEventListener("timeupdate", onPassiveActivity, true);
    for (const event of ["playing", "pause", "ended", "emptied"]) body.addEventListener(event, mediaChanged, true);
    const observer = observeReaderViewport(body, ({ visible }) => {
      state.visible = visible;
      const now = Date.now();
      syncActive(state, now);
      if (state.current?.articleId === state.options.view?.id) state.current?.model.setVisibleBlocks(visible, now);
    });
    state.viewport = observer;
    state.disposeBody = () => {
      observer.dispose(); state.viewport = null;
      body.removeEventListener("scroll", onScrollActivity); body.removeEventListener("wheel", onScrollActivity);
      body.removeEventListener("timeupdate", onPassiveActivity, true);
      for (const event of ["playing", "pause", "ended", "emptied"]) body.removeEventListener(event, mediaChanged, true);
      state.playing.clear();
      if (state.mediaTimer) clearInterval(state.mediaTimer);
      state.mediaTimer = null;
    };
  }, []);

  useEffect(() => {
    const state = runtime.current, now = Date.now();
    if (!open) finish(state, now, "back");
    else if (state.current && state.current.articleId !== view?.id) finish(state, now, "next");
    if (state.resumePending && (!open || state.resumePending.articleId !== view?.id || state.resumePending.ticket !== ticket)) {
      state.resumePending = null;
    }
    if (open && view && ticket && openedAt !== null && !view.source_hash?.startsWith("preview-")
      && state.completedTicket !== ticket && state.resumePending?.ticket !== ticket) {
      if (!state.current) startSession(state, now);
      else state.current.ticket = ticket;
    }
    syncActive(state, now);
    state.current?.model.setTranslated(translated, now);
    state.viewport?.read();
  }, [open, view, ticket, openedAt, via, translated, dismissible, inert]);

  useEffect(() => {
    const state = runtime.current;
    state.mounted = true;
    let movedAt = -Infinity;
    const onKeyActivity = () => activity(state, Date.now(), true);
    const onSelectionActivity = () => activity(state, Date.now(), false);
    const onPointer = () => {
      const now = Date.now();
      if (now - movedAt < 1_000) return;
      movedAt = now; activity(state, now, false);
    };
    const onFocus = () => syncActive(state, Date.now());
    const onHide = () => finish(state, Date.now(), "close");
    window.addEventListener("keydown", onKeyActivity, true);
    window.addEventListener("pointermove", onPointer, { passive: true });
    document.addEventListener("selectionchange", onSelectionActivity);
    window.addEventListener("focus", onFocus); window.addEventListener("blur", onFocus);
    const stopPresence = subscribePresence(onFocus);
    const stopBeforeExit = registerBeforeExit(() => finish(state, Date.now(), "close"));
    // 在 startSignals 的冒泡监听器写出队列之前入队。
    window.addEventListener("pagehide", onHide, true);
    return () => {
      state.mounted = false;
      window.removeEventListener("keydown", onKeyActivity, true); window.removeEventListener("pointermove", onPointer);
      document.removeEventListener("selectionchange", onSelectionActivity);
      window.removeEventListener("focus", onFocus); window.removeEventListener("blur", onFocus);
      stopPresence(); stopBeforeExit(); window.removeEventListener("pagehide", onHide, true);
      if (state.focusTimer) clearTimeout(state.focusTimer);
      state.focusTimer = null;
      // StrictMode 的同次提交重挂不应写出一个虚假的关闭会话。
      queueMicrotask(() => {
        if (state.mounted) return;
        finish(state, Date.now(), "close");
        state.disposeBody?.();
        state.disposeBody = null;
      });
    };
  }, []);

  return { onBody, finish: useCallback((endedBy: ReadSessionEndedBy) => finish(runtime.current, Date.now(), endedBy), []) };
}
