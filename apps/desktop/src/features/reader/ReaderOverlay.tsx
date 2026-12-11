import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "../../i18n";
import { api, openExternal, type ReaderView } from "../../lib/api";
import { openOriginal } from "../../lib/signals";
import { BlockView, type ReaderSelection } from "../../components/BlockView";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { keepsNativeContextMenu, type MenuAnchor } from "../../components/FloatingMenu";
import { Icon } from "../../components/Icon";
import { ReasonRow } from "../../components/ReasonRow";
import { revealSearchHit, useSearchTermHighlight } from "../../components/searchTermHighlight";
import { ThumbIcon } from "../../components/ThumbIcon";
import { Tooltip } from "../../components/Tooltip";
import { ReaderContextMenu, READER_MODES } from "./ReaderContextMenu";
import { ReaderArticleDrawer } from "./ReaderDrawer";
import { ReaderEnding } from "./ReaderEnding";
import { ReaderMasthead } from "./ReaderMasthead";
import { ReaderSelectionTranslation } from "./ReaderSelectionTranslation";
import { ReaderTool } from "./ReaderTool";
import { READER_BLOCKS, SEARCH_HIT, scrollReaderToTop } from "./readerDom";
import { useReaderDrawer, useReaderSession } from "./readerHooks";
import { isDetour, searchOf, webOf } from "./readerNavigation";
import { searchHitsOf } from "./readerSearch";
import { RELATED_LIMIT, relatedKey, type TranslateMode } from "./readerSession";
import type { ReaderUnits } from "./readerUnits";
import { WebFirstTip, WebOrigin, WebReadingActions, WebReadingNav } from "./WebReading";

/** 翻译会话给阅读区的部分：视图、进度、提示与动作（由装配层按翻译会话的当前状态给出）。 */
export type ReaderTranslationView = {
  mode: TranslateMode;
  busy: boolean;
  /** 顶栏「翻译」按钮的说明。 */
  label?: string;
  status?: ReactNode;
  /** 自动翻译的语言条，放在标题与元信息下方。 */
  strip?: ReactNode;
  notes?: ReadonlyMap<number, string>;
  translate: () => void;
  regenerate?: () => void;
};

/** 相关阅读：岔路里的文章与网页不再列，免得越走越远；没有向量或找不到够近的时返回空，整块不出现。 */
function useRelatedReading(units: ReaderUnits) {
  const { session } = useReaderSession(units);
  const relatedId = session && !isDetour(session.entry) && session.entry.kind !== "web" ? session.view.id : null;
  const related = useQuery({
    queryKey: relatedKey(relatedId ?? 0),
    queryFn: () => api.relatedArticles(relatedId!, RELATED_LIMIT),
    enabled: relatedId != null,
    staleTime: 5 * 60_000,
    retry: false,
  }, units.client);
  return related.data && related.data.length ? related.data : undefined;
}

/**
 * 阅读区：顶栏、正文、文末、命中条与篇目抽屉。导航、篇目与文章操作取自阅读器的三个单元，
 * 翻译视图与正文滚动容器的接线由装配层传入。
 */
export function ReaderOverlay({ units, reader, translation, onBody, style, dismissible, inert = false, citationTray }: {
  units: ReaderUnits;
  /** 显示用的阅读视图（叠上渐进译文）。 */
  reader: ReaderView;
  translation: ReaderTranslationView;
  /** 正文滚动容器挂上 / 卸下；换篇或正文换版时换一个元素。阅读位置由装配方挂在这里。 */
  onBody?: (body: HTMLDivElement | null) => void;
  style?: CSSProperties;
  dismissible: boolean;
  inert?: boolean;
  citationTray?: ReactNode;
}) {
  const { t } = useTranslation("reader");
  const { session: current, ops, extracting } = useReaderSession(units);
  // 抽屉的开合、钉住与选中行变化时重绘顶栏与遮罩。
  useReaderDrawer(units);
  const related = useRelatedReading(units);
  const { session, drawer, search } = units;
  const host = units.host();
  const tools = useRef<HTMLDetailsElement>(null);
  const toolsTrigger = useRef<HTMLElement>(null);
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [selection, setSelection] = useState<{ pick: ReaderSelection; articleId: number } | null>(null);

  const entry = current?.entry;
  const web = entry ? webOf(entry) : undefined;
  const detour = !!entry && isDetour(entry);
  const found = entry ? searchOf(entry) : undefined;
  const hits = searchHitsOf(current);
  const searchTerm = found?.query;
  const pager = current ? drawer.pager(current) : null;
  const panel = current ? drawer.panel(current) : null;
  const returnTitle = session.returnTop()?.view.title;
  const translateMode = translation.mode;
  const translating = translation.busy;
  const summarizing = !!ops.summary;
  const fetchingFulltext = !!ops.fulltext;
  const collecting = !!ops.collect;
  const returnThreadTitle = entry?.back?.title;
  const paging = !!entry && entry.kind !== "related";
  const position = pager?.position;
  const positionLabel = !position ? undefined
    : position.source ? t("head.sourcePosition", { position: `${position.index + 1} / ${position.total}${position.more ? "+" : ""}` })
      : `${position.index + 1} / ${position.total}${position.more ? "+" : ""}`;
  const drawerOpen = !!panel?.open;
  const drawerPinned = !!panel?.pinned;
  const onCollect = web?.info?.temporary ? () => void session.collect() : undefined;
  const onContinueAsking = entry?.from ? host.onContinueAsking : undefined;
  const onRate = session.rateShown;
  const onStar = () => void session.toggleStar();
  const onCiteArticle = () => void session.citeArticle();
  const onCiteSelection = (excerpt: string, blockId: number) => void session.citeSelection(excerpt, blockId);
  const onSummarize = () => void session.summarize();
  const onFetchFulltext = () => void session.fetchFulltext();
  const onNext = paging ? () => void drawer.step(1) : undefined;

  useSearchTermHighlight(body, hits ? searchTerm : undefined);
  // 只在正文元素挂上 / 卸下时通知（换篇、正文换版），回调换了身份也不重挂阅读位置。
  const onBodyRef = useRef(onBody);
  onBodyRef.current = onBody;
  const bindBody = useCallback((node: HTMLDivElement | null) => {
    setBody(node);
    units.bindBody(node);
    onBodyRef.current?.(node);
  }, [units]);
  const showContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || keepsNativeContextMenu(event.target)) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    event.preventDefault();
    closeTools();
    setMenu({ x: event.clientX, y: event.clientY });
  };
  const closeTools = () => {
    if (tools.current) tools.current.open = false;
  };
  const runTool = (action: () => void) => {
    closeTools();
    toolsTrigger.current?.focus();
    action();
  };
  useEffect(() => {
    closeTools();
    setMenu(null);
    setSelection(null);
  }, [reader.id, reader.source_hash, inert]);
  useEffect(() => {
    // 对话输入框可能仍持有焦点；把焦点带进阅读器，单键快捷键才能立即使用。
    body?.focus({ preventScroll: true });
  }, [body, returnThreadTitle]);
  // 收起时篇目抽屉与遮罩先播退场动画再卸载；钉住时收起没有遮罩，不让它闪一下。
  const drawerShown = useExitDelay(drawerOpen, DRAWER_EXIT_MS);
  const drawerClosing = drawerShown && !drawerOpen;
  const pinnedBeforeClose = useRef(drawerPinned);
  if (drawerOpen) pinnedBeforeClose.current = drawerPinned;
  const scrimShown = drawerShown && !(drawerOpen ? drawerPinned : pinnedBeforeClose.current);
  const dismissHits = () => {
    search.dismiss();
    units.body()?.focus({ preventScroll: true });
  };
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !tools.current?.contains(event.target)) closeTools();
    };
    // Esc 在事件发生时读各单元的当前状态：刚钉住后的 Esc 不能被当成收起浮层。
    const escape = (event: KeyboardEvent) => {
      if (inert || event.isComposing || event.keyCode === 229 || event.key !== "Escape") return;
      if (tools.current?.open) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeTools();
        toolsTrigger.current?.focus();
        return;
      }
      const shown = units.session.current();
      const panel = shown ? units.drawer.panel(shown) : null;
      if (panel?.open && !panel.pinned) {
        event.preventDefault();
        event.stopImmediatePropagation();
        units.drawer.dismiss();
      } else if (units.host().onTrayEscape?.()) {
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (searchHitsOf(shown)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        units.search.dismiss();
        units.body()?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", dismiss);
    // 划词 / 右键浮层先在 window capture 处理；工具菜单即使失焦也先于根壳的返回。
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape, true);
    };
  }, [inert, units]);

  const title =
    translateMode !== "original" && reader.translated_title
      ? reader.translated_title
      : reader.title;
  const webReader = !!web;
  const origin = web?.info || reader.web_extracted_at != null
    ? <WebOrigin info={web?.info} extractedAt={reader.web_extracted_at} url={web?.info?.actual_url ?? web?.url ?? reader.url}
      onExtract={() => void session.reextract()} extracting={!!current && extracting === current.ticket.session} />
    : undefined;

  return (
    <div ref={drawer.observeStage} className="overlay reader-stage" data-drawer-open={drawerOpen || undefined} data-drawer-pinned={drawerPinned || undefined} style={style} {...(inert ? { inert: true } : {})}>
      <div className={`drawer reader${reader.translation_ready ? " has-translation" : ""}`} data-citation-tray={!!citationTray || undefined} data-search-hits={(hits && !inert) || undefined}>
        <div className="drawer-head reader-head" data-tauri-drag-region="deep">
          <div className="reader-head-nav">
            {web ? <WebReadingNav page={web} returnTitle={returnTitle} onBack={session.close} /> : <>
              {detour ? <ReaderTool label={returnTitle ? t("head.returnTo", { title: returnTitle }) : t("head.returnPrev")}
                aria-label={t("head.returnPrev")} shortcut="Esc" className="reader-back" onClick={session.close}>
                <Icon name="arrowLeft" size={16} />{t("head.prev")}
              </ReaderTool> : <ReaderTool label={returnThreadTitle ? t("head.returnToThread", { title: returnThreadTitle }) : searchTerm ? t("head.returnToSearch", { term: searchTerm }) : t("head.back")}
                aria-label={returnThreadTitle ? t("head.thread") : searchTerm ? t("head.backToSearch") : t("head.back")} shortcut={hits ? "Backspace" : "Esc"} className="reader-back" onClick={session.close}>
                <Icon name="arrowLeft" size={16} />{returnThreadTitle ? t("head.thread") : searchTerm ? t("head.search") : t("head.back")}
              </ReaderTool>}
              {panel?.listShown ? <ReaderTool label={t("head.drawer")} shortcut="L" onClick={drawer.openList}><Icon name="list" size={16} /></ReaderTool> : null}
              {paging ? <span className="reader-head-divider" /> : null}
              {paging ? <div className="reader-pager" role="group" aria-label={t("head.pager")}>
                <ReaderTool label={t("head.prevArticle")} shortcut="K" disabled={!pager?.hasPrev} onClick={() => void drawer.step(-1)}><Icon name="chevronLeft" size={16} /></ReaderTool>
                <ReaderTool label={t("head.nextArticle")} shortcut="J" disabled={!pager?.hasNext} onClick={onNext}><Icon name="chevronRight" size={16} /></ReaderTool>
              </div> : null}
              {positionLabel ? <span className="reader-position" aria-label={t("head.position", { label: positionLabel })}>{positionLabel}</span> : null}
              {pager?.rateNext ? <ReaderTool label={t("head.rateNext")} shortcut="X" onClick={() => void drawer.rateCurrent()}><ThumbIcon down /></ReaderTool> : null}
            </>}
          </div>
          <ReaderScrollTitle body={body} title={title} />
          <div className="reader-head-actions">
            {web ? <WebReadingActions page={web} onCollect={() => void session.collect()} collecting={collecting} /> : null}
            {webReader ? <span className="reader-head-divider" /> : null}
            <ReaderTool label={translating ? t("tools.busy") : translation.label ?? t("tools.translate")} shortcut="T" data-reader-action="translate" onClick={translation.translate} disabled={translating}><Icon name="translate" size={16} /></ReaderTool>
            <ReaderTool label={summarizing ? t("menu.summarizing") : t("menu.summarize")} onClick={onSummarize} disabled={summarizing}><Icon name="sparkles" size={16} /></ReaderTool>
            {webReader ? null : <ReaderTool label={reader.starred ? t("menu.unstar") : t("menu.star")} shortcut="S" onClick={onStar} aria-pressed={reader.starred}><Icon name="star" size={16} filled={reader.starred} /></ReaderTool>}
            {webReader || !reader.url ? null : <ReaderTool label={t("menu.viewOriginal")} onClick={() => openOriginal(reader.id, reader.url)}><Icon name="external" size={16} /></ReaderTool>}
            <span className="reader-head-divider" />
            <details className="reader-tools" ref={tools}>
              <Tooltip as="summary" triggerRef={toolsTrigger} label={t("tools.more")} className="tool-btn reader-tool"><span aria-hidden="true">⋯</span></Tooltip>
              <div className="reader-tools-panel menu" role="group" aria-label={t("tools.more")}>
                <button type="button" className="menu-item" onClick={() => runTool(onCiteArticle)}><Icon name="quote" size={15} />{t("menu.citeFull")}</button>
                {translation.regenerate ? <button type="button" className="menu-item" onClick={() => runTool(translation.regenerate!)} disabled={translating}><Icon name="translate" size={15} />{t("menu.retranslate")}</button> : null}
                {reader.truncated || reader.pruned ? <button type="button" className="menu-item" aria-label={fetchingFulltext ? t("tools.fetching") : t("tools.fetchFulltext")} title={t("tools.fetchFulltextTitle")} onClick={() => runTool(onFetchFulltext)} disabled={fetchingFulltext}><Icon name="fileText" size={15} />{fetchingFulltext ? t("tools.fetching") : t("tools.fetchFulltext")}<kbd aria-hidden="true">U</kbd></button> : null}
                <div className="reader-tools-feedback">
                  <button type="button" className="menu-item" aria-pressed={reader.feedback === 1} onClick={() => runTool(() => onRate(true))}><ThumbIcon />{reader.feedback === 1 ? t("tools.liked") : t("ending.rating.up")}</button>
                  <button type="button" className="menu-item" aria-pressed={reader.feedback === -1} onClick={() => runTool(() => onRate(false))}><ThumbIcon down />{reader.feedback === -1 ? t("tools.disliked") : t("ending.rating.down")}</button>
                </div>
              </div>
            </details>
          </div>
        </div>
        {translation.status}
        {reader.translation_ready ? (
          <div className="reader-view-rail" role="radiogroup" aria-label={t("rail.label")}>
            <span className="reader-rail-thumb" aria-hidden="true" style={{ transform: `translateY(${READER_MODES.findIndex(m => m.id === translateMode) * 30}px)` }} />
            {READER_MODES.map((m) => (
              <Tooltip key={m.id} label={t(`mode.${m.id}`)} shortcut="V" placement="left" delay={300}>
                <button
                  type="button"
                  role="radio"
                  aria-label={t(`mode.${m.id}`)}
                  aria-checked={translateMode === m.id}
                  onClick={() => session.changeMode(m.id)}
                >
                  {t(`mode.${m.id}`)[0]}
                </button>
              </Tooltip>
            ))}
          </div>
        ) : null}
        <div key={`${reader.id}/${reader.source_hash}`} className="drawer-body" tabIndex={-1} ref={bindBody} onContextMenu={showContextMenu}
          onMouseDown={event => {
            // 自定义右键菜单保留原焦点与选区；原生菜单目标继续交给浏览器。
            if (event.button === 2 && !keepsNativeContextMenu(event.target)) event.preventDefault();
          }}>
          {web && current ? <WebFirstTip key={current.ticket.session} page={web} /> : null}
          <div className={`reader-column${origin ? " web-column" : ""}`}>
            {origin}
            <ReaderMasthead web={!!origin || webReader} reader={reader} article={pager?.article} title={title} onSource={panel?.canShowSource ? drawer.toggleSource : undefined} sourceOpen={drawerOpen && !!panel?.sourceShown} originalTitle={translateMode === "bilingual" && reader.translated_title ? reader.title : undefined}
              titleTranslation={translateMode === "original" ? reader.auto_translate?.title ?? undefined : undefined} />
            {translation.strip}
            {fetchingFulltext ? <span className="reader-progress" role="status"><Icon name="spinner" size={14} className="spin" />{t("body.fetchingFulltext")}</span> : null}
            {reader.translation_note ? (
              <div className="reader-notice">
                <Icon name="info" size={15} />
                <span>{reader.translation_note}</span>
                <button
                  type="button"
                  className="reader-notice-dismiss"
                  aria-label={t("body.dismissNotice")}
                  onClick={session.dismissNote}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            ) : null}
            {reader.summary || summarizing ? <div className="reader-summary" aria-busy={summarizing}>
              <span className="reader-summary-label" role={summarizing ? "status" : undefined}><Icon name="sparkles" size={13} />{summarizing ? t("body.summarizing") : t("body.summary")}</span>
              {summarizing ? <div className="reader-summary-skeleton" aria-hidden="true"><span /><span /><span /></div> : <p>{reader.summary}</p>}
            </div> : null}
            {reader.summary_stale ? <div className="reader-summary-stale" role="status">
              <span>{t("body.summaryStale")}</span>
              <button type="button" className="btn sm ghost" onClick={onSummarize} disabled={summarizing}>{summarizing ? t("body.generating") : t("body.regenerate")}</button>
            </div> : null}
            <ReasonRow reasons={reader.reasons} />
            <div className="reader-opening-rule" aria-hidden="true" />
            {reader.pruned ? (
              <div className="reader-notice reader-pruned" role="status">
                <Icon name="info" size={15} />
                <span>{t("body.pruned")}</span>
                {reader.url ? <button type="button" className="tool-btn" onClick={() => openOriginal(reader.id, reader.url)}>{t("body.openOriginal")}</button> : null}
                <button type="button" className="tool-btn" onClick={onFetchFulltext} disabled={fetchingFulltext}>
                  {fetchingFulltext ? t("tools.fetching") : t("body.refetch")}
                </button>
              </div>
            ) : null}
            <ErrorBoundary scope="reader"
              resetKey={reader.id}
              fallback={(_, reset) => (
                <div className="reader-body-error" role="alert">
                  <Icon name="info" size={15} />
                  <span>{t("body.renderError")}</span>
                  <button type="button" className="tool-btn" onClick={reset}>{t("body.retry")}</button>
                  {reader.url ? (
                    <button type="button" className="tool-btn" onClick={() => openOriginal(reader.id, reader.url)}>{t("menu.viewOriginal")}</button>
                  ) : null}
                </div>
              )}
            >
              <BlockView
                readerAppearance
                document={reader.document}
                translated={reader.translated_document}
                mode={reader.translation_ready ? translateMode : "original"}
                blockNotes={translation.notes}
                media={reader.media}
                mediaLoading={!!ops.media}
                onMediaRef={media => session.acceptMedia(reader.id, media)}
                embedCovers={reader.embed_covers}
                articleId={reader.id}
                selectable
                active={!inert}
                onOpenUrl={host.onOpenUrl ?? openExternal}
                onCite={onCiteSelection}
                onTranslateSelection={pick => setSelection({ pick, articleId: reader.id })}
              />
            </ErrorBoundary>
            {!origin ? <ReaderEnding reader={reader} onRate={onRate} onStar={onStar} onCite={onCiteArticle}
              showNext={!!pager?.showNext} hasNext={!!pager?.hasNext} nextArticle={pager?.next} onNext={onNext}
              searchPosition={pager?.searchPosition} onReturnToSearch={found ? session.close : undefined} returnShortcut={hits ? "Backspace" : "Esc"}
              related={related} onOpenRelated={session.openRelated} /> : null}
          </div>
        </div>
        <BackToTop body={body} />
        {hits && !inert ? (
          <div className="reader-search-pill" role="status" aria-label={t("hits.label")}>
            <Icon name="search" size={14} /><span className="reader-search-term" title={searchTerm}>{searchTerm}</span>
            <button type="button" className="reader-search-count" title={t("hits.locate")}
              aria-label={`${t("hits.locate")} · ${t("hits.position", { n: hits.index + 1, total: hits.blockIds.length })}`}
              onClick={event => {
                const block = body?.querySelector<HTMLElement>(`${READER_BLOCKS}.${SEARCH_HIT}`);
                const pill = event.currentTarget.parentElement;
                if (body && block && searchTerm && pill) revealSearchHit(body, block, searchTerm, pill.getBoundingClientRect());
              }}>
              <Icon name="focus" size={14} />{hits.index + 1} / {hits.blockIds.length}
            </button>
            {hits.blockIds.length > 1 ? <>
              <button type="button" aria-label={t("hits.prev")} title={t("hits.prev")} onClick={() => search.step(-1)}><Icon name="arrowUp" size={16} /></button>
              <button type="button" aria-label={t("hits.next")} title={t("hits.next")} onClick={() => search.step(1)}><Icon name="arrowUp" size={16} style={{ transform: "rotate(180deg)" }} /></button>
            </> : null}
            <button type="button" className="reader-search-dismiss" aria-label={t("hits.close")} title={t("hits.close")} onClick={dismissHits}><Icon name="close" size={16} /></button>
          </div>
        ) : null}
        {citationTray}
        {selection && selection.articleId === reader.id && !inert ? <ReaderSelectionTranslation selection={selection.pick} onClose={() => setSelection(null)}
          onCite={onCiteSelection} onSettings={() => host.onTranslateSettings?.()} /> : null}
        {menu && body && !inert ? <ReaderContextMenu reader={reader} anchor={menu} boundary={body} mode={translateMode}
          translating={translating} summarizing={summarizing} onClose={() => setMenu(null)} onMode={session.changeMode}
          onTranslate={translation.translate} onRegenerate={translation.regenerate ?? translation.translate} onSummarize={onSummarize}
          onCollect={onCollect} collecting={collecting} onContinueAsking={onContinueAsking} onCite={onCiteArticle} onStar={onStar} onTop={() => scrollReaderToTop(body)} /> : null}
      </div>
      {panel?.listShown ? <div className="reader-drawer-edge" onMouseEnter={drawer.scheduleOpen} onMouseLeave={drawer.cancelOpen} aria-hidden="true" /> : null}
      {scrimShown ? <button type="button" className="reader-drawer-scrim" aria-label={t("drawer.collapse")} data-closing={drawerClosing || undefined}
        tabIndex={drawerClosing ? -1 : undefined} onClick={drawerClosing ? undefined : drawer.dismiss} /> : null}
      {drawerShown ? <ReaderArticleDrawer units={units} reader={reader} closing={drawerClosing}
        active={drawerOpen && !drawerClosing && dismissible && !inert} /> : null}
    </div>
  );
}

const DRAWER_EXIT_MS = 180;

/** `open` 变假后再保留 `ms` 毫秒，给退场动画留时间；减少动效时立即卸载。 */
function useExitDelay(open: boolean, ms: number) {
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) { setShown(true); return; }
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setShown(false), reduced ? 0 : ms);
    return () => window.clearTimeout(timer);
  }, [open, ms]);
  return open || shown;
}

function ReaderScrollTitle({ body, title }: { body: HTMLDivElement | null; title: string }) {
  const { t } = useTranslation("reader");
  const [scroll, setScroll] = useState({ scrolled: false, progress: 0 });
  useEffect(() => {
    if (!body) return;
    const update = () => {
      const extent = body.scrollHeight - body.clientHeight;
      setScroll({ scrolled: body.scrollTop > 120, progress: extent > 0 ? Math.min(1, Math.max(0, body.scrollTop / extent)) : 0 });
    };
    update();
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    resize?.observe(body);
    if (body.firstElementChild) resize?.observe(body.firstElementChild);
    body.addEventListener("scroll", update, { passive: true });
    return () => { resize?.disconnect(); body.removeEventListener("scroll", update); };
  }, [body]);
  return <div className="reader-scroll-heading" data-scrolled={scroll.scrolled}>
    <button type="button" className="reader-scroll-title" aria-label={t("top.titleLabel", { title })} aria-hidden={!scroll.scrolled} tabIndex={scroll.scrolled ? 0 : -1} onClick={() => scrollReaderToTop(body)}>{title}</button>
    <span className="reader-scroll-line" aria-hidden="true"><span style={{ transform: `scaleX(${scroll.progress})` }} /></span>
  </div>;
}

function BackToTop({ body }: { body: HTMLDivElement | null }) {
  const { t } = useTranslation("reader");
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!body) return;
    const update = () => setVisible(body.scrollTop > body.clientHeight);
    update();
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    resize?.observe(body);
    body.addEventListener("scroll", update, { passive: true });
    return () => { resize?.disconnect(); body.removeEventListener("scroll", update); };
  }, [body]);
  return <button type="button" className="reader-to-top" data-visible={visible} aria-hidden={!visible} tabIndex={visible ? 0 : -1}
    title={t("top.title")} onClick={() => scrollReaderToTop(body)}><Icon name="arrowUp" />{t("menu.top")}</button>;
}
