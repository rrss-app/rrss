import { useCallback, useEffect, useRef, useState } from "react";
import type { ReaderView, TranslationStartMode } from "../../bindings";
import type { ReaderTicket } from "./readerRequests";
import { createTranslationSession, type TranslationSessionView } from "./translationSession";
import { observeReaderViewport } from "./readerViewport";
import { sameTranslation, type TranslationData } from "./translationState";

const EMPTY: TranslationSessionView = { data: null, autoBilingual: false, busy: false, disconnected: false, issue: false, failure: null, note: "" };
function sameSessionView(a: TranslationSessionView, b: TranslationSessionView) {
  return a.data === b.data && a.autoBilingual === b.autoBilingual && a.busy === b.busy
    && a.disconnected === b.disconnected && a.issue === b.issue && a.failure === b.failure && a.note === b.note;
}
const sameJson = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
/** 恢复（切回窗口、改设置后的只读握手）读回同一份译文时内容完全相同，只是另一份对象。 */
function sameData(a: TranslationData | null, b: TranslationData | null) {
  if (a === b) return true;
  if (!a || !b) return false;
  const x = a.snapshot, y = b.snapshot;
  return sameTranslation(x.identity, y.identity) && x.seq === y.seq && x.phase === y.phase && x.save === y.save && x.error === y.error
    && a.title === b.title && a.ready === b.ready && sameJson(x.units, y.units)
    && a.document.blocks.length === b.document.blocks.length && a.document.blocks.every((block, i) => sameJson(block, b.document.blocks[i]));
}
/** 握手带回的宿主视图里，会话关心的只有正文版本与已存译文。 */
function sameStoredTranslation(a: ReaderView, b: ReaderView) {
  return a.id === b.id && a.source_hash === b.source_hash && a.translated_title === b.translated_title
    && a.translation_ready === b.translation_ready && a.translation_note === b.translation_note && sameJson(a.translated_document, b.translated_document);
}
export function readerHasSelection() {
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed && !!selection.anchorNode?.parentElement?.closest(".drawer.reader [data-reader-document]");
}

export function useReaderTranslation(reader: ReaderView | null, ticket: ReaderTicket | null, owns: (ticket: ReaderTicket) => boolean,
  onReader: (reader: ReaderView) => void, onFirstBody: () => void, settingsUpdatedAt: number) {
  const [view, setView] = useState<{ ticket: ReaderTicket; sourceHash: string; value: TranslationSessionView } | null>(null);
  const controller = useRef<ReturnType<typeof createTranslationSession> | null>(null);
  // ReaderHost 关闭后仍挂载。旧的 React 状态会留到下次渲染，不能让它持有整棵正文。
  const body = useRef<{ node: HTMLDivElement | null; revision: number }>({ node: null, revision: 0 });
  const [bodyRevision, setBodyRevision] = useState(0);
  const onBody = useCallback((node: HTMLDivElement | null) => {
    if (body.current.node === node) return;
    body.current = { node, revision: body.current.revision + 1 };
    setBodyRevision(body.current.revision);
  }, []);
  const viewport = useRef<ReturnType<typeof observeReaderViewport> | null>(null);
  const latest = useRef({ reader, owns, onReader, onFirstBody });
  latest.current = { reader, owns, onReader, onFirstBody };
  const sourceHash = reader?.source_hash;
  useEffect(() => {
    const source = latest.current.reader;
    if (!ticket || !source) return;
    let pending: TranslationSessionView | null = null, disposed = false, switched = false, selecting = false;
    let frame: number | undefined, timeout: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      if (disposed || !latest.current.owns(ticket) || !pending) return;
      // 暂存的是已合并的一份最新覆盖；选区再久也不会积累事件 / 文档副本。
      if ((selecting || readerHasSelection()) && pending.data && pending.data.snapshot.phase !== "invalidated") return;
      const value = pending; pending = null;
      if (!switched && value.autoBilingual && value.data?.ready) {
        switched = true;
        latest.current.onFirstBody();
      }
      // 内容没变不发布新快照：沿用已发布的译文对象，正文不重绘。
      setView(prev => {
        if (!prev || prev.ticket !== ticket || prev.sourceHash !== source.source_hash) return { ticket, sourceHash: source.source_hash, value };
        const next = value.data !== prev.value.data && sameData(prev.value.data, value.data) ? { ...value, data: prev.value.data } : value;
        return sameSessionView(prev.value, next) ? prev : { ticket, sourceHash: source.source_hash, value: next };
      });
    };
    const changed = (value: TranslationSessionView) => {
      pending = value;
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timeout);
      frame = requestAnimationFrame(flush);
      timeout = setTimeout(flush, 80);
    };
    const session = createTranslationSession(source, changed, next => {
      if (disposed || !latest.current.owns(ticket)) return;
      const current = latest.current.reader;
      if (current && sameStoredTranslation(current, next)) return;
      latest.current.onReader(next);
    });
    controller.current = session;
    const down = (event: PointerEvent) => { selecting = event.button === 0 && event.target instanceof Element && !!event.target.closest(".drawer.reader [data-reader-document]"); };
    const up = () => { selecting = false; flush(); };
    document.addEventListener("pointerdown", down);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
    document.addEventListener("selectionchange", flush);
    return () => {
      disposed = true; pending = null;
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timeout); session.dispose();
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      document.removeEventListener("selectionchange", flush);
      if (controller.current === session) controller.current = null;
    };
  }, [ticket, sourceHash]);
  useEffect(() => {
    // 票据与正文同时切换时，等 ref 的更新提交后再扫描新正文，避免重复观察。
    const { node, revision } = body.current;
    if (!node || !ticket || revision !== bodyRevision) return;
    const observer = observeReaderViewport(node, value => controller.current?.setViewport(value));
    viewport.current = observer;
    return () => { observer.dispose(); if (viewport.current === observer) viewport.current = null; };
  }, [bodyRevision, ticket, sourceHash]);
  const lastSettingsRead = useRef(settingsUpdatedAt);
  useEffect(() => {
    const previous = lastSettingsRead.current;
    lastSettingsRead.current = settingsUpdatedAt;
    // 设置保存会统一刷新查询；已落库的终态也需重查配置身份，不发起翻译。
    if (previous && settingsUpdatedAt !== previous) void controller.current?.recover();
  }, [settingsUpdatedAt]);
  return {
    state: view?.ticket === ticket && view.sourceHash === sourceHash ? view.value : EMPTY,
    /** 这次打开的会话已发布过状态（打开时的只读握手已开始或结束）；之前调用 start 会被忽略。 */
    published: view?.ticket === ticket && view.sourceHash === sourceHash,
    onBody,
    start: (mode: TranslationStartMode = "default") => { viewport.current?.read(); return controller.current?.start(mode); },
    recover: () => controller.current?.recover(),
    retrySave: () => controller.current?.retrySave(),
    detach: () => { viewport.current?.dispose(); viewport.current = null; controller.current?.dispose(); controller.current = null; },
  };
}
