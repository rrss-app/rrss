import { InfiniteQueryObserver, type InfiniteData, type InfiniteQueryObserverResult, type QueryClient } from "@tanstack/react-query";
import type { ArticleView, FeedsCursor, FeedsPage } from "../../lib/api";
import { returnsToList, searchOf } from "./readerNavigation";
import type { ReaderSearch } from "./readerSearch";
import type { ReaderPorts, ReaderSession, Session } from "./readerSession";
import { sourceArticles, sourceTimelineOptions, type SourceTimelineKey } from "./sourceTimeline";

type SourcePages = InfiniteData<FeedsPage, FeedsCursor | null>;
export type ReaderSourceResult = InfiniteQueryObserverResult<SourcePages, Error>;

/** 阅读区宽度达到该值才真正钉住篇目抽屉；窄于此时钉住偏好仍保留，但按浮层显示。 */
export const READER_DRAWER_PIN_MIN_WIDTH = 1100;
/** 指针进入左缘感应条后多久拉出篇目：掠过或甩向「返回」时不打开；条内上下移动不重新计时。 */
const DRAWER_EDGE_MS = 440;

/** 数据库文章 ID 为正；合辑选中键独立编码，避免与文章 ID 碰撞。 */
export function readerDrawerKey(row: ArticleView): number { return row.row_kind === 1 ? -row.cluster_id : row.id; }

/** 抽屉显示进入阅读器的列表，还是当前这篇所属订阅源的时间线。 */
export type ReaderDrawerView = "list" | "source";

export type ReaderDrawerState = {
  open: boolean;
  view: ReaderDrawerView;
  /** 用户的钉住偏好；阅读区够宽（`canPin`）时才真正钉住。 */
  pinned: boolean;
  canPin: boolean;
  selectedId?: number;
  /** 来源视图的「全部 / 未读 / 收藏」：只属于来源视图，换了订阅源回到「全部」。 */
  sourceFilter: { feedId: number; scope: string };
  /** 踩掉的行每变一次加一：篇目与上下篇按它重新过滤。 */
  dismissed: number;
  /** 来源视图与来源岔路的数据：当前这篇所属订阅源的时间线。 */
  source: ReaderSourceResult;
};

/** 这一页在上下篇里的位置：列表、搜索结果或来源岔路（按来源视图的当前筛选）。 */
export type ReaderPager = {
  /** 这篇在列表（或来源岔路）里的那一行。 */
  article?: ArticleView;
  hasPrev: boolean;
  hasNext: boolean;
  /** 顶栏位置：列表里第几篇，或来源岔路里第几篇。 */
  position?: { source: boolean; index: number; total: number; more: boolean };
  /** 文末的下一篇卡。 */
  showNext: boolean;
  next?: Pick<ArticleView, "title" | "feed_title"> & { published_at?: number | null };
  /** 从搜索打开：第几条结果。 */
  searchPosition?: { index: number; total: number };
  /** 顶栏「踩并看下一篇」：在列表或来源岔路里。 */
  rateNext: boolean;
};

/** 篇目抽屉此刻显示什么：进入阅读器的列表，或这篇所属订阅源的时间线。 */
export type ReaderDrawerPanel = {
  /** 有可导航列表时才有列表视图；从搜索、对话引用等打开时只有来源视图。 */
  listShown: boolean;
  /** 这篇有订阅源时间线可看（网页文章与没有订阅页的宿主没有）。 */
  canShowSource: boolean;
  sourceShown: boolean;
  /** 抽屉开着且有东西可显示。 */
  open: boolean;
  /** 开着且真正钉住。 */
  pinned: boolean;
  rows: ArticleView[];
  scope: string;
  hasMore: boolean;
  loadingMore: boolean;
  expandedCluster?: number | null;
};

/**
 * 篇目抽屉：开合、列表 / 来源视图、钉住、选中行、来源时间线与这段阅读里踩掉的行，
 * 以及沿列表、来源岔路与搜索结果走的上下篇。换篇与返回交给会话控制器。
 */
export function createReaderDrawer(session: ReaderSession, search: ReaderSearch, host: () => ReaderPorts, client: QueryClient, body: () => HTMLElement | null) {
  const observer = new InfiniteQueryObserver<FeedsPage, Error, SourcePages, SourceTimelineKey, FeedsCursor | null>(client, sourceTimelineOptions(0, "all", false));
  let applied = "0/all/false";
  let state: ReaderDrawerState = { open: false, view: "list", pinned: false, canPin: false, selectedId: undefined, sourceFilter: { feedId: 0, scope: "all" }, dismissed: 0, source: observer.getCurrentResult() };
  const dismissedIds = new Set<number>();
  let edgeTimer: number | undefined;
  let stage: ResizeObserver | null = null;
  /** 上次按哪些输入核对过选中行。 */
  let checked: { open: boolean; view: ReaderDrawerView; data: unknown; viewId: number | undefined } = { open: false, view: "list", data: undefined, viewId: undefined };
  const listeners = new Set<() => void>();

  const nav = () => { const ports = host().nav; return ports.getCurrent?.() ?? ports; };
  const pinnedNow = () => state.pinned && state.canPin;
  const navigationRows = () => nav().articles.filter((article) => article.row_kind === 0 && !dismissedIds.has(article.id));
  const navigationIds = () => navigationRows().map((article) => article.id);
  const listedRows = () => nav().articles.filter((article) => article.row_kind === 1 || (article.row_kind === 0 && !dismissedIds.has(article.id)));
  const visibleSourceRows = (data = state.source.data) => sourceArticles(data).filter((article) => !dismissedIds.has(article.id));
  /** 有可导航列表时才有列表视图；岔路里看进入阅读器的那篇。 */
  const hasList = (current: Session | null) => !!current && session.origin(current).entry.kind === "list";
  const sourceFeedId = () => {
    const current = session.current();
    return current && current.entry.kind !== "web" && host().onShowFeed ? current.view.feed_id : 0;
  };
  const sourceScope = (feedId = sourceFeedId()) => state.sourceFilter.feedId === feedId ? state.sourceFilter.scope : "all";
  const sourceShown = () => state.view === "source" && sourceFeedId() > 0;

  /** 来源时间线只在来源视图开着或身处来源岔路时取。 */
  function syncSource() {
    const feedId = sourceFeedId();
    const scope = sourceScope(feedId);
    const enabled = host().open && ((state.open && state.view === "source") || session.current()?.entry.kind === "source");
    const key = `${feedId}/${scope}/${enabled}`;
    if (key === applied) return;
    applied = key;
    observer.setOptions(sourceTimelineOptions(feedId, scope, enabled));
  }

  function select(id: number | undefined) {
    if (id !== state.selectedId) publish({ selectedId: id });
  }

  /** 篇目换了（开合、换视图、来源数据、换篇、列表变化）时，选中行不在其中就改选当前这篇或第一行。 */
  function reconcile() {
    if (!state.open) return;
    const rows = state.view === "source" ? visibleSourceRows() : listedRows();
    const currentId = session.current()?.view.id;
    const selected = state.selectedId;
    const next = rows.some((row) => readerDrawerKey(row) === selected)
      ? selected
      : rows.find((row) => row.row_kind === 0 && row.id === currentId)?.id ?? (rows[0] ? readerDrawerKey(rows[0]) : undefined);
    select(next);
  }

  function changed() {
    syncSource();
    const next = { open: state.open, view: state.view, data: state.source.data, viewId: session.current()?.view.id };
    if (next.open === checked.open && next.view === checked.view && next.data === checked.data && next.viewId === checked.viewId) return;
    checked = next;
    reconcile();
  }

  function publish(patch: Partial<ReaderDrawerState>) {
    state = { ...state, ...patch };
    changed();
    for (const listener of listeners) listener();
  }

  session.subscribe(changed);

  const cancelOpen = () => {
    if (edgeTimer !== undefined) { window.clearTimeout(edgeTimer); edgeTimer = undefined; }
  };

  /** 打开列表视图，选中进入阅读器的那篇（岔路里也是原文）。 */
  function openList() {
    const current = session.current();
    if (!current || !hasList(current)) return;
    cancelOpen();
    publish({ view: "list", selectedId: session.origin(current).view.id, open: true });
  }

  function openSourceView() {
    const current = session.current();
    if (!current) return;
    cancelOpen();
    publish({ view: "source", selectedId: current.view.id, open: true });
  }

  /** 用户收起抽屉（关闭钮、遮罩、Esc、再点来源名）：收起来源视图时焦点回到来源名。 */
  function dismiss() {
    const fromSource = state.open && state.view === "source";
    publish({ open: false });
    if (fromSource) body()?.querySelector<HTMLElement>("button.reader-source")?.focus({ preventScroll: true });
  }

  /** L：来源视图切回列表；列表视图收起；收起时打开列表（没有列表时开关来源视图）。 */
  function toggle() {
    const current = session.current();
    if (!current) return;
    if (state.open) {
      if (state.view === "source" && hasList(current)) openList();
      else dismiss();
    } else if (hasList(current)) openList();
    else if (sourceFeedId() > 0) openSourceView();
  }

  /** 来源视图开着时离开的原文，返回时重新打开它。 */
  const openInSource = (id: number) => session.openSource(id, state.open && state.view === "source");

  /** 来源岔路里的下一篇：已取的页里没有就先取下一页。 */
  async function sourceNeighbor(id: number, dir: -1 | 1, rows = visibleSourceRows()) {
    const at = rows.findIndex((row) => row.id === id);
    if (at < 0) return undefined;
    if (rows[at + dir] || dir === -1 || !state.source.hasNextPage) return rows[at + dir]?.id;
    const current = session.current();
    const result = await observer.fetchNextPage();
    if (!current || session.current() !== current) return undefined;
    const next = visibleSourceRows(result.data);
    return next[next.findIndex((row) => row.id === id) + 1]?.id;
  }

  /** 列表视图点行：回到原列表读那篇；在岔路里点就是岔路结束。 */
  function openListArticle(id: number) {
    const current = session.current();
    if (!pinnedNow()) publish({ open: false });
    select(id);
    void session.openArticle(id, { returnToList: current ? returnsToList(session.origin(current).entry) : undefined, via: "drawer" });
  }

  const expand = (id: number | null) => { void host().nav.setExpanded?.(id); };

  function openListRow(key: number) {
    const row = listedRows().find(row => readerDrawerKey(row) === key);
    if (!row) return;
    if (row.row_kind === 1) expand(nav().expandedCluster === row.cluster_id ? null : row.cluster_id);
    else openListArticle(row.id);
  }

  /** 来源视图点行：与篇目一样，未钉住时收起抽屉。 */
  function openFromSource(id: number) {
    if (session.current()?.view.id === id) {
      if (!pinnedNow()) dismiss();
      return;
    }
    // 离开原文时的抽屉样子按收起之前算：返回时重新打开来源视图。
    const fromSource = state.open && state.view === "source";
    if (!pinnedNow()) publish({ open: false });
    session.openSource(id, fromSource);
  }

  /** 列表里踩：只记踩、收起那一行；踩的是正在读的这篇时接着打开下一篇（没有下一篇就离开）。 */
  async function rateInList(id: number) {
    const current = session.current();
    if (!current || !hasList(current) || dismissedIds.has(id)) return;
    const rows = navigationRows();
    const row = rows.find((article) => article.id === id);
    if (!row) return;
    const reading = id === current.view.id;
    session.rate(row, false, true);
    dismissedIds.add(id);
    publish({ dismissed: state.dismissed + 1 });
    const at = rows.findIndex((article) => article.id === id);
    if (reading && !rows[at + 1] && nav().hasMore) {
      await host().nav.loadMore();
      if (!session.owns(current.ticket) || session.current() !== current) return;
    }
    const remaining = navigationRows();
    const nextId = remaining[at]?.id ?? remaining[at - 1]?.id;
    if (nextId) select(nextId);
    if (!reading) return;
    if (!pinnedNow()) publish({ open: false });
    if (nextId) await session.openArticle(nextId, { returnToList: returnsToList(current.entry), via: "drawer" });
    else session.leave();
  }

  /**
   * 来源视图里踩：只记踩、收起那一行。踩的是来源岔路里正在读的这篇时，接着打开来源里的下一篇
   * （没有下一篇就上一篇，都没有时回到原文）；在原文上踩它在来源里的那一行不换篇。
   */
  async function rateInSource(id: number) {
    const current = session.current();
    if (!current || dismissedIds.has(id)) return;
    const rows = visibleSourceRows();
    const row = rows.find((article) => article.id === id);
    if (!row) return;
    const leaving = id === current.view.id && current.entry.kind === "source";
    const nextId = leaving ? await sourceNeighbor(id, 1, rows) ?? rows[rows.indexOf(row) - 1]?.id : undefined;
    if (session.current() !== current) return;
    session.rate(row, false, true);
    dismissedIds.add(id);
    publish({ dismissed: state.dismissed + 1 });
    if (!leaving) return;
    if (nextId !== undefined) openInSource(nextId);
    else session.close();
  }

  /** 顶栏「踩并看下一篇」与阅读区里的 X：来源岔路里在来源走，其余在列表走。 */
  async function rateCurrent() {
    const current = session.current();
    if (!current) return;
    if (current.entry.kind === "source") await rateInSource(current.view.id);
    else await rateInList(current.view.id);
  }

  /** 上下篇：来源岔路在来源视图的当前筛选里走；相关阅读先回到原来那篇；搜索按结果顺序；其余按列表。 */
  async function step(dir: -1 | 1): Promise<void> {
    const shown = session.current();
    if (shown?.entry.kind === "source") {
      const nextId = await sourceNeighbor(shown.view.id, dir);
      if (nextId !== undefined && session.current() === shown) openInSource(nextId);
      return;
    }
    if (shown?.entry.kind === "related") {
      if (session.returnTop()) {
        session.back();
        await step(dir);
      }
      return;
    }
    const current = session.current();
    const found = current && searchOf(current.entry);
    if (current && found) {
      await search.neighbor(current, found, dir);
      return;
    }
    if (!current || current.entry.kind !== "list") return;
    const ids = navigationIds();
    const pos = ids.indexOf(current.view.id);
    if (pos < 0) return;
    let nextId = ids[pos + dir];
    if (!nextId && dir === 1 && nav().hasMore) {
      await host().nav.loadMore();
      if (!session.owns(current.ticket) || session.current() !== current) return;
      const nextIds = navigationIds();
      const nextPos = nextIds.indexOf(current.view.id);
      if (nextPos < 0) return;
      nextId = nextIds[nextPos + 1];
    }
    if (nextId) await session.openArticle(nextId, { returnToList: returnsToList(current.entry) });
  }

  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state,
    /** 订阅来源时间线；卸下时一并停掉左缘计时（阅读区尺寸观察随阅读区节点卸下）。 */
    mount() {
      const stop = observer.subscribe(result => publish({ source: result }));
      syncSource();
      return () => {
        stop();
        cancelOpen();
      };
    },
    /** 列表或筛选换了：重新核对选中行。 */
    listChanged: reconcile,
    /** 列表重置或换筛选：之前踩掉的行不再收起。 */
    clearDismissed() { dismissedIds.clear(); },
    dismissedIds: () => [...dismissedIds],
    /** 阅读区宽度决定钉住能否生效。 */
    observeStage(node: HTMLDivElement | null) {
      stage?.disconnect();
      stage = null;
      if (!node || typeof ResizeObserver === "undefined") return;
      const apply = () => { const canPin = node.clientWidth >= READER_DRAWER_PIN_MIN_WIDTH; if (canPin !== state.canPin) publish({ canPin }); };
      const observer = new ResizeObserver(apply);
      observer.observe(node);
      stage = observer;
      apply();
    },
    pinnedNow,
    select,
    /** 钉住开着时跟随新打开的这篇。 */
    follow(id: number) { if (state.open && pinnedNow()) select(id); },
    hide() { if (state.open) publish({ open: false }); },
    restoreSource(selected: number | undefined) { publish({ view: "source", selectedId: selected, open: true }); },
    /** 阅读器关闭：抽屉收起并回到列表视图。 */
    reset() {
      cancelOpen();
      publish({ open: false, view: "list", selectedId: undefined });
    },
    sync: syncSource,
    openList,
    dismiss,
    toggle,
    toggleSource() {
      if (state.open && state.view === "source") dismiss();
      else openSourceView();
    },
    togglePin() { publish({ pinned: !state.pinned }); },
    scheduleOpen() {
      if (state.open || edgeTimer !== undefined) return;
      edgeTimer = window.setTimeout(() => { edgeTimer = undefined; openList(); }, DRAWER_EDGE_MS);
    },
    cancelOpen,
    expand,
    openListArticle,
    openFromSource,
    rateInList,
    rateInSource,
    rateCurrent,
    step,
    setListScope(scope: string) { dismissedIds.clear(); void host().nav.setScope?.(scope); },
    setSourceScope(scope: string) { publish({ sourceFilter: { feedId: sourceFeedId(), scope } }); },
    loadMoreList() { void host().nav.loadMore(); },
    loadMoreSource() { if (!state.source.isFetchingNextPage) void observer.fetchNextPage(); },
    retrySource() { void observer.refetch(); },
    /** 键盘在抽屉里：Enter 打开选中行、X 踩选中行、↑↓ 在这些行里移动。 */
    openSelected(key: number) { if (state.view === "source") openFromSource(key); else openListRow(key); },
    rateSelected(id: number) { return state.view === "source" ? rateInSource(id) : rateInList(id); },
    rows: () => state.view === "source" ? visibleSourceRows() : listedRows(),
    panel(current: Session): ReaderDrawerPanel {
      const listShown = hasList(current);
      const canShowSource = sourceFeedId() > 0;
      const shownSource = sourceShown();
      const list = nav();
      return {
        listShown, canShowSource, sourceShown: shownSource,
        open: state.open && (shownSource || listShown),
        pinned: state.open && pinnedNow(),
        rows: shownSource ? visibleSourceRows() : listShown ? listedRows() : [],
        scope: shownSource ? sourceScope() : list.scope ?? "all",
        hasMore: shownSource ? !!state.source.hasNextPage : !!list.hasMore,
        loadingMore: shownSource ? state.source.isFetchingNextPage : !!list.loadingMore,
        expandedCluster: list.expandedCluster,
      };
    },
    pager(current: Session): ReaderPager {
      const entry = current.entry;
      const found = searchOf(entry);
      const sourceDetour = entry.kind === "source";
      const navRows = entry.kind === "list" ? navigationRows() : [];
      const ids = found ? found.results : navRows.map((row) => row.id);
      const pos = ids.indexOf(current.view.id);
      const paged = entry.kind === "list" || !!found;
      const sourceRows = sourceShown() || sourceDetour ? visibleSourceRows() : [];
      const sourcePos = sourceDetour ? sourceRows.findIndex((row) => row.id === current.view.id) : -1;
      const sourceMore = !!state.source.hasNextPage;
      return {
        article: navRows.find(row => row.id === current.view.id) ?? (sourceDetour ? sourceRows[sourcePos] : undefined),
        hasPrev: sourceDetour ? sourcePos > 0 : paged && pos > 0,
        hasNext: sourceDetour ? sourcePos >= 0 && (sourcePos < sourceRows.length - 1 || sourceMore) : paged && pos >= 0 && (pos < ids.length - 1 || (!found && host().nav.hasMore)),
        position: sourceDetour ? sourcePos >= 0 ? { source: true, index: sourcePos, total: sourceRows.length, more: sourceMore } : undefined
          : returnsToList(entry) && pos >= 0 ? { source: false, index: pos, total: ids.length, more: nav().hasMore } : undefined,
        showNext: returnsToList(entry) || !!found || sourceDetour,
        next: found ? found.resultRows.find(row => row.id === ids[pos + 1]) : sourceDetour ? sourceRows[sourcePos + 1] : pos >= 0 ? navRows[pos + 1] : undefined,
        searchPosition: found ? { index: Math.max(0, pos), total: ids.length } : undefined,
        rateNext: entry.kind === "list" || sourceDetour,
      };
    },
    /** 正文显示后预取的下一篇。 */
    prefetchTarget(): number | undefined {
      const current = session.current();
      if (!host().open || !current) return undefined;
      const found = searchOf(current.entry);
      const ids = found ? found.results : current.entry.kind === "source" ? visibleSourceRows().map((row) => row.id) : current.entry.kind === "list" ? navigationIds() : [];
      return ids[ids.indexOf(current.view.id) + 1];
    },
  };
}

export type ReaderDrawer = ReturnType<typeof createReaderDrawer>;
