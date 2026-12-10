import { feedHealthKind, feedHealthDetail, feedHealthLabel, formatFeedError } from "./feedHealth";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { api, type ArticleView, type FeedTree } from "../../lib/api";
import { feedKeys, feedQueryOptions } from "../../lib/feedQuery";
import { formatError } from "../../lib/errors";
import { formatDay, formatPublished, formatPublishedFull, useMinuteClock } from "../../lib/time";
import { useRetainedScroll } from "../../lib/useRetainedScroll";
import { useToolbarFit } from "../../lib/useToolbarFit";
import { useTranslation } from "../../i18n";
import { useViewEnter } from "../../lib/motion";
import { useExposureTracker, type ExposureObserver } from "../../lib/useExposureTracker";
import { Icon } from "../../components/Icon";
import { Segmented } from "../../components/Segmented";
import { SourceAvatar } from "../../components/ArticleCard";
import { HiddenListDialog } from "../focus";
import { feedsInScope, findFeed, scopeTitle, scopeUnread } from "./feedTree";
import { feedAlert } from "./feedAlert";
import { formatRefreshTime } from "./refreshTime";
import { useFeedsSession, type FeedsSession } from "./feedsSession";
import { ArticleTitle } from "../../components/ArticleTitle";
import { punctuate } from "../../components/punctuate";

const LIST_SCOPES = ["all", "unread", "starred"] as const;

type Item = { kind: "day"; label: string } | { kind: "row"; row: ArticleView; position: number };

/** 按本地日期分组：组头与文章一起进虚拟列表。 */
function timelineItems(articles: ArticleView[], now: number): Item[] {
  const out: Item[] = [];
  let last = "";
  articles.forEach((row, position) => {
    const label = formatDay(row.published_at, now);
    if (label !== last) { out.push({ kind: "day", label }); last = label; }
    out.push({ kind: "row", row, position });
  });
  return out;
}

/** 范围内抓取失败或久未更新的源，空范围时逐条列出原因。 */
function troubledFeeds(tree: FeedTree | undefined, scope: string) {
  if (!tree) return [];
  return feedsInScope(tree, scope)
    .filter((item) => item.error || feedHealthKind(item.health) === "failing" || feedHealthKind(item.health) === "stale")
    .map((item) => ({ id: item.id, title: item.title, reason: formatFeedError(item.error) || feedHealthDetail(item) || feedHealthLabel(item.health) }));
}

function MeasuredItem({ index, measure, observe, row, position, style, children }: {
  index: number; measure: (el: HTMLDivElement | null) => void; observe: ExposureObserver;
  row?: ArticleView; position: number; style: CSSProperties; children: React.ReactNode;
}) {
  const ref = useCallback((el: HTMLDivElement | null) => {
    measure(el);
    if (row) observe(el, row.id, position, false);
  }, [measure, observe, row, position]);
  return <div ref={ref} data-index={index} style={style}>{children}</div>;
}

/** 订阅时间线：按发布时间倒序，没有分数、原因与合辑，规则先过滤。 */
export const FeedsScreen = memo(function FeedsScreen({ session, active, onOpen, onFetch, onEditFeed }: {
  session: FeedsSession;
  active: boolean;
  onOpen: (id: number) => void;
  onEditFeed?: (id: number) => void;
  /** 抓取全部订阅源；完成后重读时间线。 */
  onFetch: () => Promise<unknown>;
}) {
  const { t } = useTranslation("feeds");
  const state = useFeedsSession(session);
  const tree = useQuery(feedQueryOptions()).data;
  const now = useMinuteClock();
  const root = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  useToolbarFit(toolbar);
  const [scrollMargin, setScrollMargin] = useState(0);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const client = useQueryClient();
  const observe = useExposureTracker({ surface: "feeds", root: scroll, active });
  const items = useMemo(() => timelineItems(state.articles, now), [state.articles, now]);
  const title = scopeTitle(tree, state.scope);
  const unread = scopeUnread(state.counts, state.scope);
  const singleFeed = state.scope.startsWith("feed:");

  useEffect(() => { session.start(); }, [session]);
  useEffect(() => {
    session.setActive(active);
    return () => session.setActive(false);
  }, [session, active]);
  useRetainedScroll(root, active);
  // 切回这个主栏目：新内容淡入并上移 4px，旧内容不做退场。
  useViewEnter(root, active);
  const virtual = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroll.current,
    estimateSize: (i) => items[i]?.kind === "day" ? 36 : 76,
    overscan: 10,
    getItemKey: (i) => { const item = items[i]; return item?.kind === "row" ? `r${item.row.id}` : `d${i}-${item?.label}`; },
    useCachedMeasurements: !active,
    scrollMargin,
  });

  // 页眉随列表滚走，虚拟列表扣掉它的高度。
  useLayoutEffect(() => {
    const el = scroll.current;
    const top = list.current;
    if (!active || !el || !top) return;
    const measure = () => {
      if (!el.clientHeight) return;
      const next = Math.round(top.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop);
      setScrollMargin((old) => old === next ? old : next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [active]);

  // 换范围或列表范围后回到会话给的位置：看过的范围回到上次离开处，否则回到顶部。
  const restoreTop = useRef(state.restoreTop);
  restoreTop.current = state.restoreTop;
  useLayoutEffect(() => { if (scroll.current) scroll.current.scrollTop = restoreTop.current; }, [state.revision]);
  useEffect(() => {
    const el = scroll.current;
    if (!active || !el) return;
    const note = () => session.noteScroll(el.scrollTop);
    el.addEventListener("scroll", note, { passive: true });
    return () => el.removeEventListener("scroll", note);
  }, [active, session]);

  // 接近底部时续页；没有填满一屏时也续。
  const requestedFor = useRef(-1);
  useEffect(() => {
    const el = scroll.current;
    if (!active || !el || state.loading || state.loadingMore || state.moreError || !state.hasMore) return;
    const maybeLoad = () => {
      if (requestedFor.current === state.articles.length) return;
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 480 || el.scrollHeight <= el.clientHeight + 80) {
        requestedFor.current = state.articles.length;
        void session.loadMore();
      }
    };
    maybeLoad();
    el.addEventListener("scroll", maybeLoad, { passive: true });
    return () => el.removeEventListener("scroll", maybeLoad);
  }, [active, session, state.loading, state.loadingMore, state.moreError, state.hasMore, state.articles.length]);

  // 吸顶组头：取视口顶部那一项所在的日期。
  const firstVisible = virtual.getVirtualItems().find((v) => v.end > (virtual.scrollOffset ?? 0));
  let sticky = "";
  if (firstVisible && (virtual.scrollOffset ?? 0) > scrollMargin) {
    for (let i = firstVisible.index; i >= 0; i--) { const item = items[i]; if (item?.kind === "day") { sticky = item.label; break; } }
  }

  const fetchAll = async () => {
    if (fetching) return;
    setFetching(true);
    try { await onFetch(); await session.refresh(); } finally { setFetching(false); }
  };
  const troubled = state.articles.length === 0 && !state.loading ? troubledFeeds(tree, state.scope) : [];
  // 单个订阅失败或限流时，题头带徽标与一行说明；恢复正常后自动消失。
  const scopedFeed = singleFeed && tree ? findFeed(tree, Number(state.scope.slice(5))) : undefined;
  const alert = scopedFeed ? feedAlert(scopedFeed, now) : null;
  const retry = async () => {
    if (!scopedFeed || retrying) return;
    setRetrying(true);
    setRetryError("");
    try {
      await api.refreshFeed(scopedFeed.id);
      await client.invalidateQueries({ queryKey: feedKeys.tree });
      await session.refresh();
    } catch (err) { setRetryError(formatError(err)); } finally { setRetrying(false); }
  };

  return <div className="main-view feeds-view" ref={root} hidden={!active} inert={!active}>
    {hiddenOpen ? <HiddenListDialog scope={{ scope: state.scope, listScope: state.listScope, label: title.name }} onClose={() => setHiddenOpen(false)}
      onOpenArticle={(id) => { setHiddenOpen(false); onOpen(id); }} onChanged={() => void session.refresh()} /> : null}
    <div className="toolbar" ref={toolbar} data-tauri-drag-region="deep">
      <Segmented className="toolbar-group segmented" role="group" aria-label={t("screen.scopeLabel")}>
        {LIST_SCOPES.map((id) => <button key={id} type="button" className="tab" data-on={state.listScope === id ? "1" : "0"}
          onClick={() => { if (id !== state.listScope) void session.setListScope(id); }}>{t(`screen.scope.${id}`)}</button>)}
      </Segmented>
      <span className="toolbar-spacer" />
      <div className="toolbar-actions">
        <button type="button" className="tab tool" title={t("screen.markReadTitle")} aria-label={t("screen.markRead")}
          disabled={!unread} onClick={() => void session.markScopeRead()}>
          <Icon name="check" size={15} /><span className="tool-label">{t("screen.markRead")}</span>
        </button>
        <button type="button" className="tab tool" title={t("screen.fetchTitle")} aria-label={t("screen.refresh")} aria-busy={fetching} onClick={() => void fetchAll()}>
          <Icon name="refresh" size={15} /><span className="tool-label">{t("screen.refresh")}</span>
        </button>
      </div>
    </div>
    <div className="scroll feeds-scroll" ref={scroll} tabIndex={-1}>
      <div className="feeds-column">
        <header className="feeds-head">
          <div className="feeds-path">{title.path.length ? t("screen.pathNested", { path: title.path.join(" › ") }) : t("screen.path")}</div>
          <h1>{title.name}{singleFeed && onEditFeed && <button type="button" className="tool-btn icon-only" title={t("quickSettings")} aria-label={t("quickSettings")}
            onClick={() => onEditFeed(Number(state.scope.slice(5)))}><Icon name="settings" size={16} /></button>}
            {alert ? <span className="feeds-alert-badge" data-tone={alert.kind === "limited" ? "warn" : "danger"}>
              {alert.kind === "limited" ? t("screen.alert.limitedBadge", { until: formatRefreshTime(alert.until, now) }) : t("screen.alert.failedBadge")}</span> : null}
            <small>{t("screen.unreadLine", { count: unread })}</small></h1>
          {alert ? <div className="feeds-alert" data-tone={alert.kind === "limited" ? "warn" : "danger"} role="status">
            <span>{alert.kind === "limited" ? t("screen.alert.limited", { until: formatRefreshTime(alert.until, now) })
              : t("screen.alert.failed", { error: alert.error })}{retryError ? ` ${t("screen.alert.retryFailed", { error: retryError })}` : ""}</span>
            {alert.kind === "failed" ? <button type="button" className="btn sm" disabled={retrying} aria-busy={retrying} onClick={() => void retry()}>
              {t(retrying ? "screen.alert.retrying" : "screen.alert.retry")}</button> : null}
          </div> : null}
        </header>
        <div className="feeds-sticky" aria-hidden="true">{sticky ? <div className="feeds-day" data-sticky="1">{sticky}</div> : null}</div>
        {state.articles.length === 0 && !state.loading ? <div className="feeds-empty">
          <p>{t("screen.empty")}</p>
          {troubled.map((feed) => <small key={feed.id}>{t("screen.troubled", { title: feed.title, reason: feed.reason })}</small>)}
        </div> : null}
        <div className="feeds-list" ref={list} aria-busy={state.loading} style={{ height: virtual.getTotalSize(), position: "relative" }}>
          {virtual.getVirtualItems().map((v) => {
            const item = items[v.index];
            if (!item) return null;
            const style: CSSProperties = { position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${v.start - scrollMargin}px)` };
            if (item.kind === "day") return <MeasuredItem key={v.key} index={v.index} measure={virtual.measureElement} observe={observe} position={-1} style={style}>
              <div className="feeds-day">{item.label}</div>
            </MeasuredItem>;
            const row = item.row;
            return <MeasuredItem key={v.key} index={v.index} measure={virtual.measureElement} observe={observe} row={row} position={item.position} style={style}>
              <button type="button" className="feeds-item" data-read={row.read ? "1" : "0"} data-article-id={row.id} onClick={() => onOpen(row.id)}>
                <span className="feeds-item-dot" aria-label={row.read ? t("screen.read") : t("screen.unread")} />
                <span className="feeds-item-body">
                  <span className="feeds-item-title"><ArticleTitle row={row} /></span>
                  {row.summary ? <span className="feeds-item-summary">{punctuate(row.summary)}</span> : null}
                  {singleFeed ? null : <span className="feeds-item-source"><SourceAvatar title={row.feed_title} iconHref={row.feed_icon_href} /><span>{row.feed_title}</span></span>}
                </span>
                <time dateTime={row.published_at ? new Date(row.published_at).toISOString() : undefined} title={formatPublishedFull(row.published_at)}>
                  {formatPublished(row.published_at, now)}
                </time>
              </button>
            </MeasuredItem>;
          })}
        </div>
        {state.moreError ? <div className="notice error" role="alert">
          <span>{state.moreError}</span>
          <button type="button" className="btn sm" onClick={() => void session.loadMore()} disabled={state.loadingMore}>{t("screen.retryMore")}</button>
        </div> : null}
        {!state.hasMore && !state.loading && state.hiddenCount > 0 ? <button type="button" className="feeds-hidden" onClick={() => setHiddenOpen(true)}>
          {t("screen.hidden", { count: state.hiddenCount })}
        </button> : null}
      </div>
    </div>
  </div>;
});
