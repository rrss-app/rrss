import {
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReadSessionVia } from "../../bindings";
import { LIBRARY_FIXTURE_EN } from "../../components/BlockView";
import { i18n, useTranslation } from "../../i18n";
import { onEmbedCover, onMediaReady, type ArticleView, type CitationView } from "../../lib/api";
import { parseDocument } from "../../lib/blockIr";
import { WebLinksContext } from "../../lib/webLinks";
import { settingsSchemaOptions } from "../../settings/settingsQuery";
import { AutoTranslateStrip } from "./AutoTranslateStrip";
import { ReaderOverlay } from "./ReaderOverlay";
import { usePrefetchTarget, useReaderSession, useReaderShortcuts } from "./readerHooks";
import type { ReaderExit } from "./readerNavigation";
import { searchHitsOf } from "./readerSearch";
import { PREVIEW_SOURCE, readerKey, type ReaderClosed, type ReaderNav, type ReaderNotice, type TranslateMode } from "./readerSession";
import { createReaderUnits, type ReaderHostHandle } from "./readerUnits";
import { useReadingPosition } from "./readingPosition";
import { TranslationStatus, translationAction } from "./TranslationStatus";
import { translationNotes, unitFailed } from "./translationState";
import { useReaderTranslation } from "./useReaderTranslation";
import { useReadingSession } from "./useReadingSession";
import { WebFailure, WebReadingBar } from "./WebReading";

export type { ReaderOpenOptions, ReaderSearchOpen } from "./readerNavigation";
export type { ReaderClosed, ReaderNotice, ReaderReturnPoint, TranslateMode } from "./readerSession";
export type { ReaderHostHandle } from "./readerUnits";

export type ReaderHostProps = {
  /** 阅读器叠层是否在导航栈中；关闭后在途结果全部作废。 */
  open: boolean;
  /** 阅读器是最上层叠层（沿用宿主叠层契约）。 */
  dismissible: boolean;
  /** 阅读器快捷键生效（最上层且没有搜索 / 离开确认压在上面）。 */
  shortcuts: boolean;
  inert: boolean;
  style?: CSSProperties;
  /** 上下篇上下文：当前列表、续载以及与焦点共用的筛选 / 合辑展开。 */
  nav: ReaderNav;
  /** 列表打开时阅读会话记的来源；订阅时间线为 `feeds`，焦点栏目为 `focus_column`。 */
  listVia?: ReadSessionVia;
  /** 篇目抽屉的标题：打开阅读器的列表名，缺省「今日焦点」。 */
  listTitle?: string;
  onRequestOpen: () => void;
  onOpenUrl?: (href: string) => void;
  onClose: () => void;
  /** 阅读器关闭后交还列表：返回定位的那篇（岔路里是岔开之前的那篇）与这段时间踩掉的行。 */
  onClosed?: (closed: ReaderClosed) => void;
  /** 正在读的那篇换了（关闭时为 `null`）：搜索回选按它定位。 */
  onReading?: (articleId: number | null) => void;
  /** 列表同步：宿主已在打开时标记已读，或用户在阅读器里标回未读。 */
  onReadChange: (id: number, read: boolean) => void;
  /** 收藏动作由应用层执行（列表与刷新随之更新）；返回是否成功。 */
  onToggleStar: (id: number, starred: boolean) => Promise<boolean>;
  /** `changed`：撤销这次评分或取消赞之后的评分（1 赞、-1 踩、0 没有）。返回 `true` 表示已按 `up` 记下。 */
  onRate: (article: ArticleView, up: boolean, changed?: (feedback: number) => void) => void | Promise<boolean>;
  /** `x` 与篇目里的踩：只记反馈、不弹规则建议；未提供时退回 `onRate`。 */
  onDislike?: (article: ArticleView) => void | Promise<boolean>;
  onCite: (chip: CitationView) => void;
  citationTray?: ReactNode;
  onTrayEscape?: () => boolean;
  onContinueAsking?: () => void;
  /** 阅读器自己关闭时告诉根壳回哪里：主视图、来源会话，或搜索浮层（带上关闭时正在读的那篇）。 */
  onExit?: (exit: ReaderExit) => void;
  onShowFeed?: (feedId: number) => void;
  onTranslateSettings?: () => void;
  notify: (notice: ReaderNotice) => void;
  onAsk: (title: string, message: string, onOk: () => void) => void;
};

function ReaderOpening({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation("reader");
  return <div className="overlay reader-stage" data-reader-opening="true">
    <div className="drawer reader" role="dialog" aria-label={t("host.opening")} aria-busy="true">
      <div className="drawer-head reader-head" data-tauri-drag-region="deep"><button type="button" className="tool-btn reader-back" onClick={onClose}>{t("host.back")}</button></div>
      <div className="reader-opening-body" data-reader-opening-skeleton="true" role="status" aria-label={t("host.opening")}>
        <div className="reader-opening-source"><i /><i /></div>
        <div className="reader-opening-title"><i /></div>
        <div className="reader-opening-meta"><i /></div>
        <div className="reader-opening-rule" aria-hidden="true" />
        {[0, 1, 2].map((paragraph) => <div className="reader-opening-paragraph" key={paragraph}><i /><i /><i /></div>)}
      </div>
    </div>
  </div>;
}

/**
 * 阅读器装配：把阅读会话控制器、篇目抽屉与搜索命中接到根壳回调，以及只存在于组件里的
 * 阅读统计、翻译会话与阅读位置。根壳经句柄打开 / 返回 / 关闭，阅读状态经回调传出。
 */
export const ReaderHost = forwardRef<ReaderHostHandle, ReaderHostProps>(function ReaderHost(props, ref) {
  const { open, dismissible, shortcuts, inert, style, nav } = props;
  const { t } = useTranslation("reader");
  const queryClient = useQueryClient();
  const [units] = useState(() => createReaderUnits(queryClient));
  const webLinks = useContext(WebLinksContext);
  const state = useReaderSession(units);
  const { session, mode } = state;
  const baseReader = session?.view ?? null;
  const readingSession = useReadingSession({
    open, dismissible, inert, view: baseReader, ticket: session?.ticket ?? null,
    openedAt: session?.openedAt ?? null, via: session?.readingVia ?? "focus", translated: mode !== "original",
  });
  const settings = useQuery({ ...settingsSchemaOptions(), enabled: open });
  const debug = settings.data?.values.some(value => value.id === "ui_debug_mode" && value.value === "1") ?? false;
  const preview = baseReader?.source_hash?.startsWith(PREVIEW_SOURCE) ?? false;
  const translation = useReaderTranslation(preview ? null : baseReader, session?.ticket ?? null, units.session.owns, next => {
    units.session.setView(next.id, cur => cur.source_hash !== next.source_hash ? next : {
      ...cur, translated_title: next.translated_title, translated_document: next.translated_document,
      translation_ready: next.translation_ready, translation_note: next.translation_note,
    });
  }, units.session.firstTranslation, settings.dataUpdatedAt);
  const tr = translation.state;
  const invalidated = tr.data?.snapshot.phase === "invalidated";
  const reader = useMemo(() => baseReader && (tr.data ? {
    ...baseReader,
    translated_document: invalidated ? null : tr.data.document,
    translated_title: invalidated ? "" : tr.data.title,
    translation_ready: !invalidated && tr.data.ready,
    translation_note: "",
  } : baseReader), [baseReader, tr.data, invalidated]);

  // 命中段只在正文版本未变时生效；版本变了按阅读位置规则打开，不跳。同一块换了会话（重新打开）也要重新定位，所以带上票据。
  const searchBlockId = searchHitsOf(session)?.blockId;
  const searchTicket = session?.ticket;
  const searchAnchor = useMemo(() => searchBlockId === undefined || !searchTicket ? undefined : { blockId: searchBlockId, persist: true as const },
    [searchBlockId, searchTicket]);
  // 阅读位置：正文挂上时按保存的位置、命中或引用锚点恢复；`Home` / `Space` / 定位未译处滚动后放开守位。
  const position = useReadingPosition(reader ? `${reader.id}/${reader.source_hash}` : null, searchAnchor ?? session?.anchor, !!session?.entry.sourceReturn);
  const positionOnBody = position.onBody;
  const releasePosition = position.release;
  const readingOnBody = readingSession.onBody;
  const translationOnBody = translation.onBody;
  const onReaderBody = useCallback((body: HTMLDivElement | null) => {
    // 先定好阅读位置，翻译视口与阅读统计从定好的位置开始观察。
    positionOnBody(body);
    translationOnBody(body);
    readingOnBody(body);
  }, [positionOnBody, translationOnBody, readingOnBody]);

  const regenerate = () => {
    const current = units.session.current();
    if (!current || tr.busy) return;
    props.onAsk(i18n.t("host.regenerate.title", { ns: "reader" }), i18n.t("host.regenerate.detail", { ns: "reader" }), () => {
      if (units.session.owns(current.ticket)) void translation.start("regenerate");
    });
  };
  const translate = () => {
    const current = units.session.current();
    if (preview && current) {
      units.session.setView(current.view.id, cur => ({ ...cur, translated_title: "Opening Day", translated_document: LIBRARY_FIXTURE_EN, translation_ready: true }));
      units.session.suggestMode("bilingual");
      return;
    }
    if (tr.busy) return;
    const action = translationAction(tr);
    if (action.kind === "regenerate") return regenerate();
    if (action.kind === "recover") return translation.recover();
    if (action.kind === "save") return translation.retrySave();
    if (action.kind === "retry") return translation.start("retry_failed");
    return translation.start();
  };
  const locateFailed = () => {
    const block = tr.data?.snapshot.unit_map.find((_, i) => unitFailed(tr.data!.snapshot.units[i]));
    if (block === undefined) return;
    units.session.changeMode("bilingual");
    requestAnimationFrame(() => {
      document.querySelector(block === null ? ".drawer.reader .reader-title" : `.drawer.reader [data-reader-document] [data-block-id="${block}"]`)?.scrollIntoView({ block: "center" });
      releasePosition();
    });
  };
  const cycleMode = () => {
    if (!reader?.translation_ready) return;
    const modes: TranslateMode[] = ["original", "bilingual", "translated"];
    const i = modes.indexOf(units.session.getSnapshot().mode);
    units.session.changeMode(modes[(i + 1) % modes.length]);
  };

  units.connect({
    open, nav, listVia: props.listVia, listTitle: props.listTitle,
    onRequestOpen: props.onRequestOpen, onClose: props.onClose, onExit: props.onExit, onClosed: props.onClosed, onReading: props.onReading,
    onReadChange: props.onReadChange, onToggleStar: props.onToggleStar, onRate: props.onRate, onDislike: props.onDislike, onCite: props.onCite,
    onOpenUrl: props.onOpenUrl, onShowFeed: props.onShowFeed, onTranslateSettings: props.onTranslateSettings,
    onContinueAsking: props.onContinueAsking, onTrayEscape: props.onTrayEscape, notify: props.notify,
    extract: webLinks?.extract,
    finishReading: readingSession.finish,
    detachTranslation: translation.detach,
    translate: () => void translate(),
    cycleMode,
  });

  // 自动翻译：打开没有译文的外文文章时按「点翻译」同样启动；已有译文的直接进入默认视图。每次打开只做一次。
  const autoKey = readerKey(baseReader);
  const autoAllowed = !preview && session?.entry.kind !== "web";
  useEffect(() => {
    const auto = baseReader?.auto_translate;
    if (!auto || !autoAllowed || !autoKey || units.session.getSnapshot().auto?.key === autoKey) return;
    const mode: TranslateMode = auto.view === "translated" ? "translated" : "bilingual";
    if (auto.body === "start") {
      // 等打开时的只读握手结束：它可能找回进行中的翻译，期间的 start 会被忽略。
      if (!translation.published || tr.data || tr.busy) return;
      units.session.claimAuto(autoKey, mode);
      void translation.start();
    } else if (auto.body === "cached" && baseReader.translation_ready) {
      units.session.claimAuto(autoKey, mode);
      units.session.suggestMode(mode);
    }
    // 每次打开只接管一次（按文章与正文版本记下），其余渲染直接返回。
  }, [autoKey, autoAllowed, baseReader, tr.data, tr.busy, translation, translation.published, units]);
  useEffect(() => {
    // 渐进译文是会话覆盖层；把实际可阅读的数据也记入缓存，重开仍须重新握手。
    if (reader && session && !preview) units.session.remember(reader, session.ticket);
  }, [units, reader, session, preview]);
  const blockNotes = useMemo(() => translationNotes(tr.data, parseDocument(baseReader?.document), mode, debug),
    [tr.data, mode, debug, baseReader?.document]);
  useEffect(() => {
    const flush = () => units.session.flushMode();
    document.addEventListener("selectionchange", flush);
    return () => document.removeEventListener("selectionchange", flush);
  }, [units]);

  useEffect(() => {
    if (nav.reset === undefined) return;
    units.drawer.clearDismissed();
  }, [nav.reset, nav.scope, units]);
  useEffect(() => {
    units.drawer.listChanged();
  }, [nav.articles, nav.scope, nav.reset, units]);

  // 正文显示后再备下一篇。
  const shownId = open ? session?.view.id : undefined;
  const prefetchId = usePrefetchTarget(units);
  useEffect(() => units.session.prefetch(shownId, prefetchId), [units, shownId, prefetchId]);

  // 叠层关闭时在绘制前把列表定位与踩掉的行交还根壳，再作废在途结果。
  useLayoutEffect(() => units.setOpen(open), [open, units]);
  useEffect(() => units.mount(), [units]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onMediaReady((event) => {
      units.session.acceptMedia(event.article_id, event.media);
    }).then((u) => { if (disposed) u(); else unlisten = u; }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [units]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onEmbedCover((event) => {
      units.session.acceptCover(event.article_id, event.cover);
    }).then((u) => { if (disposed) u(); else unlisten = u; }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [units]);

  useReaderShortcuts(units, shortcuts, reader !== null, releasePosition);
  useImperativeHandle(ref, () => units.handle, [units]);

  if (!open) return null;
  if (state.opening?.late && !session) return <ReaderOpening onClose={units.session.close} />;
  const failure = state.failure;
  if (failure) return <div className="overlay reader-stage" style={style} {...(inert ? { inert: true } : {})}>
    <div className="drawer reader">
      <WebReadingBar page={failure} returnTitle={units.session.returnTop()?.view.title} onBack={units.session.close} />
      <div className="drawer-body"><div className="reader-column web-column"><WebFailure page={failure} onRetry={() => void units.session.openWebLink(failure.url, true)} /></div></div>
    </div>
  </div>;
  if (!session || !reader) return null;

  const action = translationAction(tr);
  return (
    <ReaderOverlay
      units={units}
      reader={reader}
      onBody={onReaderBody}
      style={style}
      dismissible={dismissible}
      inert={inert}
      citationTray={props.citationTray}
      translation={{
        mode,
        busy: tr.busy,
        label: action.kind === "regenerate" ? t("status.action.start") : action.label,
        status: <TranslationStatus view={tr} debug={debug} onAction={() => void translate()} onLocate={locateFailed} />,
        strip: reader.auto_translate && autoAllowed ? <AutoTranslateStrip auto={reader.auto_translate}
          started={state.auto?.key === autoKey} ready={reader.translation_ready} busy={tr.busy} never={state.neverFeed === reader.feed_id}
          onTranslate={() => void translate()} onSettings={props.onTranslateSettings}
          onNever={reader.feed_id > 0 ? () => void units.session.stopFeedTranslation(reader.feed_id) : undefined} /> : null,
        notes: blockNotes,
        translate: () => void translate(),
        regenerate: reader.translation_ready ? regenerate : undefined,
      }}
    />
  );
});
