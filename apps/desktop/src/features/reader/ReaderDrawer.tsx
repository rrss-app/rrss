import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import type { ArticleView, ReaderView } from "../../lib/api";
import { useExposureTracker, type ExposureObserver } from "../../lib/useExposureTracker";
import { SourceAvatar } from "../../components/ArticleCard";
import { Icon } from "../../components/Icon";
import { RelativeTime } from "../../components/RelativeTime";
import { Segmented } from "../../components/Segmented";
import { ThumbIcon } from "../../components/ThumbIcon";
import { readerDrawerKey } from "./readerDrawerUnit";
import { useReaderDrawer, useReaderSession } from "./readerHooks";
import type { ReaderUnits } from "./readerUnits";

/** 篇目抽屉的来源视图：当前这篇所属订阅源的时间线（样子同列表视图，数据与筛选自持）。 */
type ReaderDrawerSource = {
  title: string;
  iconHref?: string;
  /** 有可导航列表时显示在表头上方，点它切回列表视图。 */
  listTitle?: string;
  onList: () => void;
  onOpenFeeds: () => void;
  pending: boolean;
  error: boolean;
  loadError: boolean;
  onRetry: () => void;
};

/** 篇目抽屉：列表视图是进入阅读器的列表，来源视图是这篇所属订阅源的时间线；数据与动作都取自抽屉单元。 */
export function ReaderArticleDrawer({ units, reader, closing, active }: { units: ReaderUnits; reader: ReaderView; closing: boolean; active: boolean }) {
  const { t } = useTranslation("reader");
  const state = useReaderDrawer(units);
  const { session: current } = useReaderSession(units);
  const listRef = useRef<HTMLDivElement>(null);
  const { drawer, session } = units;
  const panel = current ? drawer.panel(current) : null;
  const sourceView = !!panel?.sourceShown;
  const listTitle = units.host().listTitle;
  const source: ReaderDrawerSource | undefined = sourceView ? {
    title: reader.feed_title, iconHref: reader.feed_icon_href,
    listTitle: panel.listShown ? listTitle ?? t("drawer.defaultTitle") : undefined, onList: drawer.openList,
    onOpenFeeds: () => session.showFeed(reader.feed_id),
    pending: state.source.isPending, error: state.source.isError && !state.source.data, loadError: state.source.isFetchNextPageError,
    onRetry: drawer.retrySource,
  } : undefined;
  const rows = panel?.rows ?? [];
  const selectedId = state.selectedId;
  const view = sourceView ? "source" : "list";
  const hasMore = !!panel?.hasMore;
  const loadingMore = !!panel?.loadingMore;
  const expandedCluster = panel?.expandedCluster;
  const onLoadMore = sourceView ? drawer.loadMoreSource : drawer.loadMoreList;
  const onOpen = sourceView ? drawer.openFromSource : drawer.openListArticle;
  const onRate = sourceView ? (id: number) => void drawer.rateInSource(id) : panel?.listShown ? (id: number) => void drawer.rateInList(id) : undefined;
  // 来源视图是一条订阅时间线，曝光按订阅时间线记，不混进篇目（推荐）的数据。
  const observe = useExposureTracker({ surface: sourceView ? "feeds" : "drawer", root: listRef, active });
  useEffect(() => {
    if (!selectedId) return;
    listRef.current?.querySelector<HTMLElement>(`[data-reader-drawer-row="${selectedId}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [selectedId, view]);
  const canLoad = hasMore && !loadingMore && !(sourceView && source?.loadError);
  const onScroll = () => {
    const list = listRef.current;
    if (list && canLoad && list.scrollTop + list.clientHeight >= list.scrollHeight - 80) onLoadMore();
  };
  // 来源视图一页没铺满时没有滚动可等，直接接着取下一页。
  useEffect(() => {
    const list = listRef.current;
    if (sourceView && list && canLoad && rows.length > 0 && list.scrollHeight <= list.clientHeight) onLoadMore();
  });
  if (!panel) return null;
  const scopes = ["all", "unread", "starred"] as const;
  let articlePosition = 0;
  const empty = sourceView && source && !source.pending && !source.error && rows.length === 0;
  return <aside className={`reader-article-drawer${sourceView ? " is-source" : ""}`} aria-label={sourceView && source ? source.title : t("head.drawer")} data-closing={closing || undefined} {...(closing ? { inert: true } : {})}>
    {source?.listTitle ? <button type="button" className="reader-drawer-crumb" title={t("drawer.backToList", { title: source.listTitle })} onClick={source.onList}>
      <Icon name="chevronLeft" size={12} />{source.listTitle}
    </button> : null}
    <div className="reader-article-drawer-head">
      {source ? <><SourceAvatar title={source.title} size={20} iconHref={source.iconHref} /><strong title={source.title}>{source.title}</strong></>
        : <><strong>{listTitle ?? t("drawer.defaultTitle")}</strong><span className="reader-article-drawer-count">{rows.filter((row) => row.row_kind === 0).length}</span></>}
      <span className="drawer-head-spacer" />
      {source ? <button type="button" className="tool-btn icon-only reader-source-all" aria-label={t("source.openFeeds")} title={t("source.openFeeds")} onClick={source.onOpenFeeds}><Icon name="rss" size={15} /></button> : null}
      {state.canPin ? <button type="button" className="tool-btn icon-only" aria-label={panel.pinned ? t("drawer.unpin") : t("drawer.pin")} aria-pressed={panel.pinned} title={panel.pinned ? t("drawer.unpin") : t("drawer.pin")} onClick={drawer.togglePin}><Icon name="pin" size={15} /></button> : null}
      <button type="button" className="tool-btn icon-only" aria-label={t("drawer.collapse")} title={source?.listTitle ? t("drawer.collapse") : t("drawer.collapseTitle")} onClick={drawer.dismiss}><Icon name="close" size={15} /></button>
    </div>
    <Segmented className="reader-article-drawer-scopes" role="group" aria-label={t("drawer.filter")}>
      {scopes.map((id) => <button key={id} type="button" aria-pressed={panel.scope === id} onClick={() => sourceView ? drawer.setSourceScope(id) : drawer.setListScope(id)}>{t(`drawer.scope.${id}`)}</button>)}
    </Segmented>
    <div className="reader-article-drawer-list" key={view} ref={listRef} onScroll={onScroll}>
      {source?.pending ? <div className="reader-article-drawer-loading" role="status">{t("source.loading")}</div> : null}
      {source?.error ? <button type="button" className="tool-btn reader-article-drawer-retry" onClick={source.onRetry}>{t("source.retry")}</button> : null}
      {empty ? <p className="reader-article-drawer-empty">{panel.scope === "all" ? t("source.empty") : t("source.emptyScope")}</p> : null}
      {rows.map((row) => {
        const cluster = row.row_kind === 1;
        const key = readerDrawerKey(row);
        const position = articlePosition;
        if (row.row_kind === 0) articlePosition++;
        // 时间与焦点列表同一种相对时间，不跟随浏览器区域格式；来源视图里不重复来源名。
        const feed = sourceView ? "" : row.feed_title;
        const meta = cluster
          ? [t("drawer.clusterSize", { count: row.cluster_size }), row.cluster_span].filter(Boolean).join(" · ")
          : <>{feed}{row.published_at ? <>{feed ? " · " : ""}<RelativeTime ms={row.published_at} /></> : null}</>;
        const copy = <span className="reader-article-drawer-copy"><strong>{cluster ? <><span className="reader-article-drawer-cluster">{t("drawer.cluster")}</span>{row.cluster_label}</> : row.title}</strong><small>{meta}</small></span>;
        const gutter = <span className="reader-article-drawer-gutter" aria-hidden="true"><span className="reader-article-drawer-dot" /></span>;
        return <ReaderDrawerRow key={`${row.row_kind}-${row.id}`} row={row} currentId={reader.id} selectedId={selectedId} position={position} observe={observe}>
          {cluster ? <button type="button" className="reader-article-drawer-main" aria-expanded={expandedCluster === row.cluster_id} onMouseEnter={() => drawer.select(key)} onFocus={() => drawer.select(key)} onClick={() => drawer.expand(expandedCluster === row.cluster_id ? null : row.cluster_id)}>{gutter}{copy}</button> : <button type="button" className="reader-article-drawer-main" aria-current={row.id === reader.id ? "true" : undefined} onMouseEnter={() => drawer.select(row.id)} onFocus={() => drawer.select(row.id)} onClick={() => onOpen(row.id)}>{gutter}{copy}</button>}
          {!cluster && onRate ? <button type="button" className="reader-article-drawer-rate" aria-label={t("drawer.rate", { title: row.title })} title={t("drawer.rateTitle")} onMouseDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); onRate(row.id); }}><ThumbIcon down /></button> : null}
        </ReaderDrawerRow>;
      })}
      {loadingMore ? <div className="reader-article-drawer-loading">{t("drawer.loading")}</div> : null}
      {source?.loadError && !loadingMore ? <button type="button" className="tool-btn reader-article-drawer-retry" onClick={onLoadMore}>{t("source.retry")}</button> : null}
    </div>
    <div className="reader-article-drawer-foot"><span><kbd>↑↓</kbd>{t("drawer.footMove")}</span><span><kbd>Enter</kbd>{t("drawer.footOpen")}</span><span><kbd>X</kbd>{t("ending.rating.down")}</span><span><kbd>L</kbd>{source?.listTitle ? t("drawer.footBackToList") : t("drawer.footCollapse")}</span></div>
  </aside>;
}

/** 与焦点行一样保持 ref 稳定，选中、合辑展开等重渲染不重置可见计时。 */
function ReaderDrawerRow({ row, currentId, selectedId, position, observe, children }: {
  row: ArticleView;
  currentId: number;
  selectedId?: number;
  position: number;
  observe: ExposureObserver;
  children: ReactNode;
}) {
  const { id, row_kind: kind } = row;
  const ref = useCallback((element: HTMLDivElement | null) => {
    if (kind === 0) observe(element, id, position);
  }, [observe, kind, id, position]);
  const cluster = kind === 1;
  return <div ref={ref} className={`reader-article-drawer-row${cluster ? " is-cluster" : ""}${!cluster && id === currentId ? " current" : ""}${readerDrawerKey(row) === selectedId ? " selected" : ""}${row.read ? " read" : " unread"}`} data-reader-drawer-row={readerDrawerKey(row)}>{children}</div>;
}
