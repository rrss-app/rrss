import { useSyncExternalStore } from "react";
import { api, type ArticleView, type FeedCountsView, type FeedsCursor, type FeedsPage } from "../../lib/api";
import { articleState, type ArticleChange, type ArticleState, type RowField } from "../../lib/articleState";
import { createFirstRead, createGeneration, createHiddenSync } from "../../lib/listLifecycle";
import { formatNotice } from "../../lib/notice";
import { i18n } from "../../i18n";

export type FeedsNotice = { message: string };

export type FeedsSnapshot = {
  scope: string;
  listScope: string;
  articles: ArticleView[];
  hasMore: boolean;
  nextCursor: FeedsCursor | null;
  hiddenCount: number;
  counts: FeedCountsView | null;
  loading: boolean;
  loadingMore: boolean;
  moreError: string;
  revision: number;
  /** 换范围后列表应回到的位置：命中缓存时是上次离开的位置，否则是顶部。 */
  restoreTop: number;
};

const EMPTY: FeedsSnapshot = {
  scope: "all", listScope: "all", articles: [], hasMore: false, nextCursor: null, hiddenCount: 0,
  counts: null, loading: false, loadingMore: false, moreError: "", revision: 0, restoreTop: 0,
};

type CachedView = Pick<FeedsSnapshot, "articles" | "hasMore" | "nextCursor" | "hiddenCount"> & { scrollTop: number };
/** 最近看过的范围数；每个只存已加载的行和滚动位置。 */
const CACHE_LIMIT = 12;
const viewKey = (scope: string, listScope: string) => `${scope}\n${listScope}`;
const ROW_FIELDS: readonly RowField[] = ["read", "starred"];

/** 订阅域的唯一快照。切走不销毁；迟到响应按代次丢弃。
 * 换范围时先显示该范围的缓存（行与滚动位置），同时重取首页核对：首页没变就保留已续的页，变了才整体替换并回到顶部。
 * 行上的已读、收藏读快照时合并文章状态，缓存的范围切回来时也是最新的。 */
export function createFeedsSession(notify: (notice: FeedsNotice) => void, articleStore: ArticleState = articleState) {
  let state: FeedsSnapshot = { ...EMPTY, articles: [] };
  const cache = new Map<string, CachedView>();
  let scrollTop = 0;
  const listeners = new Set<() => void>();
  const reads = createGeneration();
  let started = false;
  // 首次读取先读出保存的范围与筛选；失效重读与隐藏补拉都排在它之后。
  const firstRead = createFirstRead();
  const hiddenSync = createHiddenSync<void>({ ready: firstRead.settled, run: () => void refresh() });
  let moreRequest: Promise<void> | null = null;
  let writes: Promise<void> = Promise.resolve();

  const publish = (patch: Partial<FeedsSnapshot>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };
  const current = reads.isCurrent;
  const snapshot = () => {
    const rows = articleStore.mergeRows(state.articles, ROW_FIELDS);
    if (rows !== state.articles) state = { ...state, articles: rows };
    return state;
  };
  const readPage = (scope: string, listScope: string, cursor: FeedsCursor | null) =>
    articleStore.sync(() => api.feedsPage(scope, listScope, cursor), (page) => page.articles, ROW_FIELDS);

  function persist(id: "feeds_scope" | "feeds_list_scope", value: string) {
    const gen = reads.current();
    writes = writes.catch(() => undefined).then(async () => {
      if (!current(gen)) return;
      try {
        await api.setSetting(id, value);
      } catch (err) {
        if (current(gen)) notify({ message: formatNotice(i18n.t("session.setFailed", { ns: "feeds" }), err) });
      }
    });
  }

  function arm(patch: Partial<FeedsSnapshot>) {
    const gen = reads.next();
    moreRequest = null;
    publish({ loading: true, loadingMore: false, moreError: "", revision: state.revision + 1, ...patch });
    return gen;
  }

  /** 记下当前范围的已加载行与位置；空白的加载中视图不记。 */
  function remember() {
    if (!state.articles.length && state.loading) return;
    const key = viewKey(state.scope, state.listScope);
    cache.delete(key);
    cache.set(key, { articles: state.articles, hasMore: state.hasMore, nextCursor: state.nextCursor, hiddenCount: state.hiddenCount, scrollTop });
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  }

  function switchTo(scope: string, listScope: string) {
    remember();
    const hit = cache.get(viewKey(scope, listScope));
    scrollTop = hit?.scrollTop ?? 0;
    return arm({
      scope, listScope, articles: hit?.articles ?? [], hasMore: hit?.hasMore ?? false,
      nextCursor: hit?.nextCursor ?? null, hiddenCount: hit?.hiddenCount ?? 0, restoreTop: scrollTop,
    });
  }

  async function loadPage(gen: number) {
    const scope = state.scope;
    const listScope = state.listScope;
    try {
      const page: FeedsPage = await readPage(scope, listScope, null);
      if (!current(gen)) return;
      if (page.scope !== scope) persist("feeds_scope", page.scope);
      const shown = state.articles;
      const unchanged = shown.length > page.articles.length && page.articles.every((row, i) => shown[i].id === row.id);
      if (unchanged) {
        // 首页与正在显示的一致：换上新行，保留已续的页和位置。
        publish({ scope: page.scope, articles: [...page.articles, ...shown.slice(page.articles.length)], hiddenCount: page.hidden_count });
      } else {
        const moved = shown.length > 0 && (shown.length !== page.articles.length || page.articles.some((row, i) => shown[i].id !== row.id));
        publish({
          scope: page.scope, articles: page.articles, hasMore: page.has_more,
          nextCursor: page.next_cursor, hiddenCount: page.hidden_count,
          ...(moved && scrollTop > 0 ? { revision: state.revision + 1, restoreTop: 0 } : {}),
        });
        if (moved) scrollTop = 0;
      }
    } catch (err) {
      if (current(gen)) notify({ message: formatNotice(i18n.t("session.loadFailed", { ns: "feeds" }), err) });
    } finally {
      if (current(gen)) publish({ loading: false });
    }
  }

  const sameCounts = (a: FeedCountsView | null, b: FeedCountsView) => {
    if (!a || a.total !== b.total || a.feeds.length !== b.feeds.length || a.folders.length !== b.folders.length) return false;
    for (let i = 0; i < a.feeds.length; i += 1) {
      if (a.feeds[i].id !== b.feeds[i].id || a.feeds[i].unread !== b.feeds[i].unread) return false;
    }
    for (let i = 0; i < a.folders.length; i += 1) {
      if (a.folders[i].id !== b.folders[i].id || a.folders[i].unread !== b.folders[i].unread) return false;
    }
    return true;
  };

  async function loadCounts(gen: number) {
    try {
      const counts = await api.feedCounts();
      if (current(gen) && !sameCounts(state.counts, counts)) publish({ counts });
    } catch (err) {
      if (current(gen)) notify({ message: formatNotice(i18n.t("session.loadFailed", { ns: "feeds" }), err) });
    }
  }

  /** `scope` 给定时（从卡片来源名进入）用它取代保存的范围，列表范围仍读设置。 */
  async function boot(gen: number, scope?: string, listScope?: string) {
    try {
      const schema = await api.settingsSchema();
      if (!current(gen)) return;
      const value = (id: string) => schema.values.find((item) => item.id === id)?.value || "all";
      publish({ scope: scope ?? value("feeds_scope"), listScope: listScope ?? value("feeds_list_scope") });
    } catch (err) {
      if (!current(gen)) return;
      notify({ message: formatNotice(i18n.t("session.loadFailed", { ns: "feeds" }), err) });
      publish({ scope: scope ?? "all", listScope: "all" });
    }
    await Promise.all([loadPage(gen), loadCounts(gen)]);
  }

  function loadMore(): Promise<void> {
    if (moreRequest) return moreRequest;
    const cursor = state.nextCursor;
    if (state.loading || !state.hasMore || cursor === null) return Promise.resolve();
    const gen = reads.current();
    const scope = state.scope;
    const listScope = state.listScope;
    publish({ loadingMore: true, moreError: "" });
    const request = (async () => {
      try {
        const page = await readPage(scope, listScope, cursor);
        if (!current(gen)) return;
        const seen = new Set(state.articles.map((row) => row.id));
        publish({
          articles: [...state.articles, ...page.articles.filter((row) => !seen.has(row.id))],
          hasMore: page.has_more, nextCursor: page.next_cursor, hiddenCount: page.hidden_count,
        });
      } catch (err) {
        if (current(gen)) publish({ moreError: formatNotice(i18n.t("session.loadFailed", { ns: "feeds" }), err) });
      } finally {
        if (current(gen)) { moreRequest = null; publish({ loadingMore: false }); }
      }
    })();
    moreRequest = request;
    return request;
  }

  function setScope(scope: string, listScope?: string) {
    hiddenSync.clear();
    const gen = switchTo(scope, listScope ?? state.listScope);
    persist("feeds_scope", scope);
    if (listScope !== undefined) persist("feeds_list_scope", listScope);
    if (started) return loadPage(gen);
    // 还没进过订阅模式：直接以这个范围启动，免得随后的 start 读回旧设置把它盖掉。
    started = true;
    return firstRead.track(boot(gen, scope, listScope));
  }

  function setListScope(listScope: string) {
    hiddenSync.clear();
    const gen = switchTo(state.scope, listScope);
    persist("feeds_list_scope", listScope);
    return loadPage(gen);
  }

  /** 抓取或改动隐藏后重读：其他范围的缓存都可能过期，只留当前视图等首页核对。 */
  function refresh() {
    hiddenSync.clear();
    cache.clear();
    const gen = arm({ restoreTop: scrollTop });
    return Promise.all([loadPage(gen), loadCounts(gen)]).then(() => undefined);
  }

  async function markScopeRead() {
    const gen = reads.current();
    const scope = state.scope;
    try {
      articleStore.setMany(await api.markScopeRead(scope), { read: true });
      if (!current(gen)) return;
      await loadCounts(gen);
    } catch (err) {
      if (current(gen)) notify({ message: formatNotice(i18n.t("session.markReadFailed", { ns: "feeds" }), err) });
    }
  }

  /** 阅读器打开 / 改回未读、收藏后记入文章状态；真正的写入由阅读器现有流程负责。 */
  const setRead = (id: number, read: boolean) => articleStore.set(id, { read });
  const setStarred = (id: number, starred: boolean) => articleStore.set(id, { starred });

  /** 文章状态的订阅回调：有人看着本快照时才挂上。行在读快照时合并；单篇已读变了刷新未读数（隐藏时也刷，侧栏要用）。 */
  let detachArticles: (() => void) | undefined;
  function articlesChanged(changes: readonly ArticleChange[]) {
    const before = state;
    if (snapshot() !== before) listeners.forEach((listener) => listener());
    if (changes.some((change) => change.kind === "write" && change.patch.read !== undefined)) void loadCounts(reads.current());
  }

  function start() {
    if (started) return;
    started = true;
    void firstRead.track(boot(arm({})));
  }

  return {
    getSnapshot: snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      detachArticles ??= articleStore.subscribe(articlesChanged);
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        detachArticles?.();
        detachArticles = undefined;
      };
    },
    start, setScope, setListScope, loadMore, refresh, markScopeRead, setRead, setStarred,
    /** 列表滚动时上报位置，换走时连同已加载的行一起缓存。 */
    noteScroll: (top: number) => { scrollTop = top; },
    /** 侧栏「订阅」项的总数在进入订阅模式前也要有，只刷新计数、不取文章。 */
    refreshCounts: () => loadCounts(reads.current()),
    /** 订阅页是否处于当前前台：隐藏期间只记脏并刷新未读数，切回前台且首次读取结束后再补一次文章页请求。 */
    setActive: hiddenSync.setVisible,
    /** 后台数据变了：侧栏未读数总是立即刷新；文章页隐藏时只记脏并丢掉其他范围的缓存，可见时等首次读取后重读。 */
    invalidate: async () => {
      if (!started) return loadCounts(reads.current());
      if (hiddenSync.defer()) {
        cache.clear();
        return loadCounts(reads.current());
      }
      await firstRead.settled();
      return refresh();
    },
  };
}

export type FeedsSession = ReturnType<typeof createFeedsSession>;

export function useFeedsSession(session: FeedsSession) {
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}
