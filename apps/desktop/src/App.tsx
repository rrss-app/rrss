import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { markCloseReceived } from "./lib/closeTiming";
import { i18n, useTranslation } from "./i18n";
import { useFeedUpdates } from "./app/useFeedUpdates";
import { readingMinutes } from "./lib/readingTime";
import { api, onWindowCloseRequested, type ArticleView, type CitationView, type ThreadView } from "./lib/api";
import type { WebVerifyStateEvent } from "./bindings";
import { WebLinksContext } from "./lib/webLinks";
import { useWebLinks, WebSafetyWarning, WebWindowScene } from "./features/reader";
import { trackEvent } from "./lib/signals";
import { isTauri } from "./lib/preview";
import { isMetaK, isTypingTarget } from "./lib/shortcuts";
import { useModalFocus, type ModalLayerId } from "./lib/useModalFocus";
import { useOverlayStack } from "./lib/useOverlayStack";
import { useWindowKeydown } from "./lib/useWindowKeydown";
import { ConfirmBar } from "./components/ConfirmBar";
import { CloseAskDialog, trayLabels } from "./app/CloseAskDialog";
import { LanguageLine, LanguageSwitch } from "./app/LanguageSwitch";
import { AboutOverlay } from "./components/AboutOverlay";
import { Toast } from "./components/Toast";
import { ProbePage, RenderFixture } from "./components/DevPages";
import { Icon } from "./components/Icon";
import { MainViewFrame } from "./components/MainViewFrame";
import { ChipBar } from "./settings/chips";
import { formatNotice } from "./lib/notice";
import { createArticleWriteOrder } from "./lib/articleWriteOrder";
import { useLingering } from "./lib/motion";
import { siteRulesKey, siteRulesOptions, siteRulesWriteKey } from "./settings/siteRulesQuery";
import { rulesKeys, rulesQueryOptions } from "./settings/rulesQuery";
import { memoryKeys, prefetchMemory } from "./settings/memoryQuery";
import { diagnosticsKeys, prefetchDiagnostics } from "./settings/diagnosticsQuery";
import { feedKeys, feedQueryOptions } from "./lib/feedQuery";
import type { FeedView, FeedTree } from "./lib/api";
import { findFeed } from "./features/feeds";
import { QuickFeedSettings } from "./settings/SubscribePane";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { prefetchTranslateSettings, translateKeys } from "./settings/translateQuery";
import { piKeys, prefetchPiSettings } from "./settings/piQuery";
import { usePiInstallNotice } from "./settings/usePiInstall";
import { prefetchAiSettings } from "./settings/aiQuery";
import { aiKeys } from "./settings/aiKeys";
import { prefetchSettingsSchema, settingsKeys } from "./settings/settingsQuery";
import { retentionKeys, retentionQueryOptions } from "./settings/retentionQuery";
import { backupKeys, backupQueryOptions } from "./settings/backupQuery";
import { settingsChanged, type SettingsEditState } from "./settings/editState";
import type { AskOptions, SettingsTabId } from "./settings/SettingsPanel";
import { readerListOwner, returnRootThread, type ReaderExit, type ReaderHostHandle, type ReaderOpenOptions, type ReaderReturnPoint } from "./features/reader";
import { ChatActivity, ChatContextMeter, ChatModelChip, ChatPane, Composer, JumpToLatest, LinkPreview, createDraftStore, createJumpController, useConversationRuntime } from "./features/chat";
import { DigestScreen } from "./features/digest";
import { FocusScreen, FocusTraining, SetupChecklistReopen, columnName, createFocusSession, type FocusNotice, type FocusTrainingHandle } from "./features/focus";
import { FocusColumnScreen, FocusCommandPalette, FocusReader, FocusSettings, type ReaderList } from "./app/FocusAdapters";
import { AddFeedDialog, FeedsScreen, createFeedsSession } from "./features/feeds";
import { useReaderCitations } from "./app/useReaderCitations";
import { Sidebar, type MainView, type SidebarHandle } from "./app/Sidebar";
import { WindowControls } from "./app/WindowControls";

const THEMES = ["system", "light", "dark"] as const;

/**
 * 设置各分类共用查询层预载。只预热还没读过的查询：已有快照的页面打开时按新鲜度自己重读，
 * 读取失败的由用户显式重试，预载不能替用户重试，也不能在写入中途插一次读取。
 */
function primeSettingsPages(client: QueryClient) {
  if (!isTauri()) return;
  const warm = (key: readonly unknown[], prefetch: () => unknown) => { if (!client.getQueryState(key)) void prefetch(); };
  if (!client.isMutating({ mutationKey: feedKeys.write })) warm(feedKeys.tree, () => client.prefetchQuery(feedQueryOptions()));
  if (!client.isMutating({ mutationKey: rulesKeys.write })) warm(rulesKeys.page("all"), () => client.prefetchQuery(rulesQueryOptions("all")));
  warm(memoryKeys.page(""), () => prefetchMemory(client));
  warm(aiKeys.page, () => prefetchAiSettings(client));
  warm(translateKeys.page, () => prefetchTranslateSettings(client));
  warm(piKeys.page, () => prefetchPiSettings(client));
  warm(diagnosticsKeys.page, () => prefetchDiagnostics(client));
  // 注册表行、保留与备份也会在切分类时出现「正在读取」；占用统计要扫库，不预载。
  if (!client.isMutating({ mutationKey: siteRulesWriteKey })) warm(siteRulesKey, () => client.prefetchQuery(siteRulesOptions()));
  warm(settingsKeys.schema, () => prefetchSettingsSchema(client));
  if (!client.isMutating({ mutationKey: retentionKeys.write })) warm(retentionKeys.page, () => client.prefetchQuery(retentionQueryOptions()));
  if (!client.isMutating({ mutationKey: backupKeys.write })) warm(backupKeys.page, () => client.prefetchQuery(backupQueryOptions()));
}

type Overlay = "web-warning" | "confirm" | "about" | "settings" | "feed-edit" | "add-feed" | "reader" | "training" | "close-ask";
/** 打开阅读器时根壳所在的位置：主视图或会话、阅读列表与搜索保活。引用来源记下它，回到文章时原样恢复。 */
type ShellLocation = { view: MainView; threadId: number; context: string; list: ReaderList; search: boolean };
type ReaderCitationOrigin = ReaderReturnPoint & { location: ShellLocation };

export function App() {
  const [queries] = useState(() => new QueryClient({
    defaultOptions: { queries: { refetchOnWindowFocus: false } },
  }));
  const hash = typeof window !== "undefined" ? window.location.hash.replace("#", "") : "";
  if (hash === "probe") return <ProbePage />;
  if (hash === "render") return <RenderFixture />;
  return <QueryClientProvider client={queries}><DesktopShell /></QueryClientProvider>;
}

function DesktopShell() {
  const { t } = useTranslation("shell");
  const queries = useQueryClient();
  const [view, setViewState] = useState<MainView>("focus");
  // 进入订阅之前的视图。只在从别的视图切进来时记下，已在订阅里不覆盖；按钮和 Esc 都回到这里。
  const viewRef = useRef<MainView>("focus");
  const [feedsReturn, setFeedsReturn] = useState<MainView>("focus");
  // 主栏目到过才挂，之后只隐藏；没打开过的简报 / 对话不预载。
  const [visited, setVisited] = useState<ReadonlySet<MainView>>(() => new Set(["focus"]));
  const setView = useCallback((next: MainView) => {
    if (next === "feeds" && viewRef.current !== "feeds") setFeedsReturn(viewRef.current);
    viewRef.current = next;
    setViewState(next);
    setVisited((seen) => (seen.has(next) ? seen : new Set([...seen, next])));
  }, []);
  const [threadId, setThreadId] = useState(0);
  const [newChatContext, setNewChatContext] = useState("chat");
  const threadSelection = useRef(0);
  const selectChatLocation = useCallback((id: number, context = "chat") => {
    const selection = ++threadSelection.current;
    setThreadId(id);
    setNewChatContext(context);
    setView("chat");
    return selection;
  }, [setView]);
  const [threadHeading, setThreadHeading] = useState({ id: 0, title: t("chat.newThread"), archived: false });
  const onThreadTitle = useCallback((id: number, title: string, archived: boolean) => {
    setThreadHeading(previous => previous.id === id && previous.title === title && previous.archived === archived ? previous : { id, title, archived });
  }, []);
  const [toast, setToast] = useState<FocusNotice | null>(null);
  // 提示关掉后留 200ms 下沉淡出；换成新提示时直接在原处更新。
  const shownToast = useLingering(toast, 200);
  usePiInstallNotice(setToast);
  const [feedsSession] = useState(() => createFeedsSession(setToast));
  const [focus] = useState(() => createFocusSession(setToast, () => queries.fetchQuery(feedQueryOptions()), () => settingsChanged(queries)));
  const [column] = useState(() => createFocusSession(setToast, () => queries.fetchQuery(feedQueryOptions()), () => settingsChanged(queries), {
    onMarked: () => { void feedsSession.refreshCounts(); },
  }));
  const [columnId, setColumnId] = useState<string | null>(null);
  const [feedsPaused, setFeedsPaused] = useState(false);
  useFeedUpdates(queries, focus, column, feedsSession, columnId !== null, setToast, setFeedsPaused);
  // 只在打开栏目时订阅该栏目的标题标量；未开栏目或仅刷新抓取时间时不触发根壳重渲染。
  const columnTitle = useQuery({
    ...feedQueryOptions(),
    enabled: columnId !== null,
    select: (tree) => columnName(tree, columnId),
  }).data ?? "";
  const [readerList, setReaderList] = useState<ReaderList>("focus");
  const readerListRef = useRef<ReaderList>("focus");
  const [drafts] = useState(createDraftStore);
  const chatContext = threadId > 0 ? drafts.threadContext(threadId) : newChatContext;
  const [jump] = useState(createJumpController);
  const readerRef = useRef<ReaderHostHandle>(null);
  // 阅读器正在读的那篇（经 onReading 推来）：从搜索打开的文章再唤出搜索时据此回选。
  const readingRef = useRef<number | null>(null);
  const trainingRef = useRef<FocusTrainingHandle>(null);
  // 评分的所有写入方（训练条、阅读器 x / 篇目踩）共用一条按文章的写入顺序。
  const [ratings] = useState(createArticleWriteOrder);
  const sidebarRef = useRef<SidebarHandle>(null);
  const digestContext = useRef("digest:0");
  const [digestThreadRevision, setDigestThreadRevision] = useState(0);
  const setDigestContext = useCallback((context: string) => { digestContext.current = context; }, []);
  const current = useRef({ view, threadId });
  current.current = { view, threadId };
  const [siteRuleSeed, setSiteRuleSeed] = useState<{ domain: string; url: string }>();
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("subscribe");
  const [editFeed, setEditFeed] = useState<FeedView | null>(null);
  // 添加订阅弹层：从设置页打开时带上地址框里的地址，打开就查找。
  const [addFeedSeed, setAddFeedSeed] = useState("");
  // 起步清单「连接模型」：设置的模型页打开后直接弹出「添加连接」。
  const [connectSeed, setConnectSeed] = useState(false);
  // 源发现「网络设置」：切到「高级」页并滚到网络代理分组。
  const [settingsAnchor, setSettingsAnchor] = useState<string>();
  // 从「关于」重新显示起步清单：回到焦点页并展开清单。
  const [checklistReopen, setChecklistReopen] = useState(0);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  // 从搜索打开的文章还开着：浮层收起但保留会话，阅读器返回时回到搜索。
  const [searchAway, setSearchAway] = useState(false);
  const searchAwayRef = useRef(false);
  searchAwayRef.current = searchAway;
  const [searchReturnId, setSearchReturnId] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; message: string; onOk: () => void } & AskOptions | null>(null);
  const [leaveSaving, setLeaveSaving] = useState(false);
  // 设置分类只上报通用离开状态，根壳不区分分类。
  const settingsEditState = useRef<SettingsEditState | null>(null);
  const onSettingsEditStateChange = useCallback((state: SettingsEditState | null) => { settingsEditState.current = state; }, []);
  const reloadThreads = useCallback(() => sidebarRef.current?.reloadThreads(), []);
  // 运行层每次渲染都取最新回调，这里不必稳定引用。
  const chat = useConversationRuntime({ onError: (message, fix) => showChatError(message, fix), onDone: reloadThreads });
  const overlays = useOverlayStack<Overlay>({
    onBack: id => id === "reader" && (readerRef.current?.back() ?? false),
    guard: (id) => {
      if (id !== "settings" && id !== "feed-edit") return "ok";
      const edit = settingsEditState.current;
      return edit?.busy ? "busy" : edit?.dirty ? "dirty" : "ok";
    },
    onBusy: () => setToast({ message: t("settingsBusy", { label: settingsEditState.current?.label ?? t("settings.title") }) }),
    onDiscard: () => {
      if (settingsEditState.current) settingsEditState.current.dirty = false;
    },
    onClosed: (id) => {
      if (id === "web-warning") webLinks.cancel();
      if (id === "settings") { setConnectSeed(false); setSettingsAnchor(undefined); }
      if (id === "feed-edit") setEditFeed(null);
      // 搜索保活由阅读器的关闭去向决定（见 leaveReader）：引用发送转到对话时保留，引用来源还能回到这次阅读。
      // 列表的返回定位由阅读器关闭后经 onClosed 交还。
      if (id === "reader") {
        webLinks.cancel();
        readerCitations.end();
      }
    },
  });
  const { stack, top, open, closeTop, closeTopWithoutGuard, requestLeave, pendingLeave } = overlays;
  const topRef = useRef(top);
  topRef.current = top;
  // 订阅可能在弹层关掉以后才完成：只在弹层还是最上层时关它，不能误关别的层。
  const closeAddFeed = useCallback(() => { if (topRef.current === "add-feed") closeTopWithoutGuard(); }, [closeTopWithoutGuard]);
  const readerOpen = useRef(false);
  readerOpen.current = stack.includes("reader");
  // 能在设置里修好的对话错误带一个「去设置」，直接打开对应分类。
  const openChatFix = useCallback((tab: SettingsTabId) => { setSettingsTab(tab); open("settings"); }, [open]);
  function showChatError(message: string, fix?: SettingsTabId) {
    setToast(fix ? { message, actionLabel: t("settingsFix.action"), onAction: () => openChatFix(fix) } : { message });
  }
  const layer = (id: Overlay) => ({ zIndex: 20 + Math.max(0, stack.indexOf(id)) });
  const openSearch = useCallback(() => {
    // 阅读从搜索打开的文章时再唤出搜索：恢复原来的结果，选中正在读的这篇。
    if (searchAwayRef.current) setSearchReturnId(readingRef.current);
    setCommandPaletteOpen(true);
  }, []);
  const closeSearch = useCallback(() => { setCommandPaletteOpen(false); setSearchAway(false); }, []);
  const returnToSearch = useCallback((id: number) => {
    if (!searchAwayRef.current) return;
    setSearchReturnId(id);
    setCommandPaletteOpen(true);
    setSearchAway(false);
  }, []);
  const openDigest = useCallback(() => setView("digest"), [setView]);
  const openSettings = useCallback(() => open("settings"), [open]);
  const openFeedEdit = useCallback((id: number) => {
    const show = (tree: FeedTree | undefined) => {
      const feed = tree && findFeed(tree, id);
      if (feed) { setEditFeed(feed); open("feed-edit"); }
      return !!feed;
    };
    // 订阅树快照通常已在缓存；读失败或被回收时重读一次，不让齿轮和菜单点了没反应。
    if (show(queries.getQueryData<FeedTree>(feedKeys.tree))) return;
    queries.fetchQuery(feedQueryOptions()).then(show,
      (err) => setToast({ message: formatNotice(i18n.t("session.loadFailed", { ns: "feeds" }), err) }));
  }, [queries, open]);
  const openAbout = useCallback(() => open("about"), [open]);
  const openTraining = useCallback(() => open("training"), [open]);
  const readerCitations = useReaderCitations<ReaderCitationOrigin>({ drafts, chat, getThreads: () => sidebarRef.current?.getThreads() ?? [],
    getSourceArticle: (target): ReaderCitationOrigin | null => {
      const captured = readerRef.current?.captureReturn();
      if (!captured) return null;
      // 从会话打开引用后再向它追问，沿用已有祖先，不能把会话自己记成返回入口。
      const previous = current.current.view === "chat" && target.kind === "thread" && target.threadId === current.current.threadId && returnRootThread(captured.entry)?.threadId === target.threadId
        ? readerCitationsRef.current.origins.get(target.threadId) : undefined;
      const point = previous ? readerRef.current?.captureReturn(previous.entry) : captured;
      if (!point) return null;
      return { ...point, location: previous?.location ?? { ...current.current, context: newChatContext, list: readerListRef.current, search: searchAwayRef.current } };
    },
    notify: setToast, inert: (top !== undefined && top !== "reader") || commandPaletteOpen || !!pendingLeave,
    onSending: (id, context) => {
      const selection = selectChatLocation(id, context);
      // 转到对话不经阅读器的关闭去向：搜索保活留给引用来源回到这次阅读。
      if (top === "reader") overlays.closeTopWithoutGuard();
      if (id > 0) {
        void chat.loadMessages(id).catch((err) => setToast({ message: formatNotice(t("notice.threadLoadFailed"), err) }));
      }
      return acceptedId => {
        if (threadSelection.current === selection) setThreadId(acceptedId);
      };
    },
    onDigestSent: () => setDigestThreadRevision(n => n + 1),
  });
  const readerCitationsRef = useRef(readerCitations);
  readerCitationsRef.current = readerCitations;
  const defaultCitationSource = useCallback((): NonNullable<ReaderOpenOptions["citationSource"]> => current.current.view === "digest"
    ? { kind: "digest", digestId: Number(digestContext.current.slice("digest:".length)) } : { kind: "new" }, []);
  const openArticle = useCallback((id: number, options?: ReaderOpenOptions) => {
    // 阅读中经搜索 / 设置换篇等同站内换篇：托盘及已改选的发到目标保留。
    if (options?.citationSource || !readerOpen.current) readerCitationsRef.current.begin(options?.citationSource ?? defaultCitationSource());
    readerListOwner(readerListRef.current, { focus, column })?.readerOpened();
    return readerRef.current?.openArticle(id, options) ?? Promise.resolve();
  }, [column, defaultCitationSource, focus]);
  const chooseReaderList = useCallback((next: ReaderList) => { readerListRef.current = next; setReaderList(next); }, []);
  const openFocusArticle = useCallback((id: number) => { chooseReaderList("focus"); return openArticle(id, { returnToList: true }); }, [chooseReaderList, openArticle]);
  const openColumnArticle = useCallback((id: number) => { chooseReaderList("column"); return openArticle(id, { returnToList: true }); }, [chooseReaderList, openArticle]);
  const openFeedsArticle = useCallback((id: number) => { chooseReaderList("feeds"); void openArticle(id, { returnToList: true }); }, [chooseReaderList, openArticle]);
  const openColumn = useCallback((id: string) => { void column.setFeedScope(id); setColumnId(id); setView("column"); }, [column, setView]);
  const onColumnGone = useCallback(() => { setColumnId(null); if (viewRef.current === "column") setView("focus"); }, [setView]);
  const openAddFeed = useCallback((url = "") => { setAddFeedSeed(url); open("add-feed"); }, [open]);
  const openSubscribe = useCallback(() => openAddFeed(), [openAddFeed]);
  // 订阅或导入后：焦点与订阅视图拿同一棵新树。
  const feedsChanged = useCallback((tree?: FeedTree) => { void focus.feedsChanged(tree); void feedsSession.refresh(); }, [focus, feedsSession]);
  const openConnectModel = useCallback(() => { setSettingsTab("model"); setConnectSeed(true); open("settings"); }, [open]);
  const clearConnectSeed = useCallback(() => setConnectSeed(false), []);
  const clearSettingsAnchor = useCallback(() => setSettingsAnchor(undefined), []);
  const openFeedFromCard = useCallback((feedId: number) => { void feedsSession.setScope(`feed:${feedId}`); setView("feeds"); }, [feedsSession, setView]);
  const conversationSource = useCallback(() => {
    const { view, threadId } = current.current;
    if (view !== "chat") return undefined;
    if (threadId === 0 && newChatContext.startsWith("digest:")) {
      return { kind: "digest" as const, digestId: Number(newChatContext.slice("digest:".length)) };
    }
    return { kind: "thread" as const, threadId, title: sidebarRef.current?.getThreads().find(thread => thread.id === threadId)?.title ?? t("chat.newThread") };
  }, [newChatContext, t]);
  const openArticleFromMessage = useCallback((id: number, anchor?: ReaderOpenOptions["anchor"]) => {
    void openArticle(id, { skipNav: true, anchor, citationSource: conversationSource() });
  }, [openArticle, conversationSource]);
  const openWebReader = useCallback((href: string, extracted?: WebVerifyStateEvent) => {
    if (!readerOpen.current) readerCitationsRef.current.begin(conversationSource() ?? defaultCitationSource());
    // 网页阅读沿用阅读器当前所属的列表，不改指焦点。
    readerListOwner(readerListRef.current, { focus, column })?.readerOpened();
    if (extracted) void readerRef.current?.openExtracted(extracted);
    else void readerRef.current?.openWebLink(href);
  }, [conversationSource, defaultCitationSource, focus, column]);
  const webLinks = useWebLinks({ openReader: openWebReader, openExtracted: event => openWebReader(event.url, event), notify: setToast,
    showWarning: () => open("web-warning"), closeWarning: () => { if (top === "web-warning") closeTop(); },
    prepareCitation: () => {
      if (!readerOpen.current && !readerCitationsRef.current.tray) readerCitationsRef.current.begin(conversationSource() ?? defaultCitationSource());
      const add = readerCitationsRef.current.captureAdd();
      return chip => { readerRef.current?.markCollected(chip.article_id); add(chip); };
    },
  });
  const openContentLink = webLinks.openContentLink;
  const releaseWebView = useRef(webLinks.windows.release);
  releaseWebView.current = webLinks.windows.release;
  // 切回阅读视图时原网页场景先出栈，阅读器要等安全判定后才入栈；短暂为空不算离开。
  const hasWebHost = stack.includes("reader") || stack.includes("web-warning");
  useEffect(() => {
    if (hasWebHost) return;
    const timer = window.setTimeout(() => releaseWebView.current(), 1500);
    return () => window.clearTimeout(timer);
  }, [hasWebHost]);
  const origin = readerCitations.origins.get(threadId || chatContext);
  /** 回到引用来源：先恢复打开阅读器时根壳所在的位置，再恢复那次阅读。 */
  const openOriginArticle = () => {
    if (!origin) return;
    const source = conversationSource() ?? defaultCitationSource();
    readerCitations.begin(source);
    const { location } = origin;
    if (location.view === "chat") selectChatLocation(location.threadId, location.context);
    else setView(location.view);
    chooseReaderList(location.list);
    setSearchAway(location.search);
    readerListOwner(location.list, { focus, column })?.readerOpened();
    void origin.resume(source).catch(err => setToast({ message: formatNotice(i18n.t("host.openFailedPrefix", { ns: "reader" }), err) }));
  };
  /** 阅读器自己关闭后回哪里：留在主视图、回到来源会话，或重新打开搜索。 */
  const leaveReader = (exit: ReaderExit) => {
    if (exit.to === "search") { returnToSearch(exit.articleId); return; }
    setSearchAway(false);
    if (exit.to !== "thread") return;
    if (exit.threadId === 0 || exit.threadId === threadId) setView("chat");
    else selectChatLocation(exit.threadId);
  };
  const rateArticle = useCallback((row: ArticleView, up: boolean, changed?: (feedback: number) => void) => trainingRef.current?.rate(row, up, changed), []);
  // 两个焦点列表都可能显示这篇：评分标记一起改。
  const syncFeedback = useCallback((id: number, feedback: number) => { focus.setFeedback(id, feedback); column.setFeedback(id, feedback); }, [focus, column]);
  // 阅读器 `x` / 篇目里的踩只记反馈，不弹规则建议，便于连续丢弃；规则建议留给阅读工具和列表里的踩。
  const dislikeArticle = useCallback(async (row: ArticleView) => {
    try { await ratings.write(row.id, () => api.rate(row.id, false)); trackEvent(row.id, "down"); syncFeedback(row.id, -1); return true; }
    catch (err) { setToast({ message: formatNotice(t("notice.rateFailed"), err) }); return false; }
  }, [ratings, t, syncFeedback]);
  const addCitation = useCallback((citation: CitationView) => {
    drafts.addCitations(current.current.view === "digest" ? digestContext.current : drafts.threadContext(current.current.threadId), [citation]);
  }, [drafts]);

  // 根壳只订阅外观这个低频标量，不订阅焦点文章数组或订阅源数组。
  const savedTheme = useSyncExternalStore(focus.subscribe, () => focus.getRanking().theme || "system");
  const [theme, setTheme] = useState(savedTheme);
  useEffect(() => { setTheme(savedTheme); document.documentElement.dataset.theme = savedTheme; }, [savedTheme]);
  // 设置页各分类改在首次/重新打开设置时预热，避免启动阶段无条件拉取 11 路设置查询并产生 5 分钟定时唤醒。
  const settingsOpen = stack.includes("settings");
  useEffect(() => {
    if (settingsOpen) primeSettingsPages(queries);
  }, [settingsOpen, queries]);
  // 后台驻留：托盘菜单文字由前端给；宿主拦下关闭后弹关闭询问。托盘唤回同步统一走 useFeedUpdates。
  const openOverlay = useRef(open);
  openOverlay.current = open;
  useEffect(() => {
    const installTray = () => void api.trayInstall(trayLabels()).catch((error) => console.error("tray unavailable", error));
    installTray();
    // 换界面语言后托盘菜单跟着换文字（已建好的托盘只改文字）。
    i18n.on("languageChanged", installTray);
    let disposed = false;
    const stops: Array<() => void> = [];
    const keep = (subscription: Promise<() => void>) => void subscription
      .then((stop) => { if (disposed) stop(); else stops.push(stop); })
      // 没有宿主（预览、组件测试）时订阅不到窗口事件，忽略即可。
      .catch(() => {});
    keep(onWindowCloseRequested((hostReceivedAt) => { markCloseReceived(hostReceivedAt); openOverlay.current("close-ask"); }));
    return () => { disposed = true; i18n.off("languageChanged", installTray); stops.forEach((stop) => stop()); };
  }, []);

  const settingsRootRef = useRef<HTMLDivElement>(null);
  const feedEditRootRef = useRef<HTMLDivElement>(null);
  const confirmRootRef = useRef<HTMLDivElement>(null);
  const searchRootRef = useRef<HTMLDivElement>(null);
  const webWarningRootRef = useRef<HTMLDivElement>(null);
  const closeAskRootRef = useRef<HTMLDivElement>(null);
  const addFeedRootRef = useRef<HTMLDivElement>(null);
  const modalLayers: ModalLayerId[] = stack.filter((item): item is ModalLayerId & Overlay => item === "settings" || item === "feed-edit" || item === "add-feed" || item === "confirm" || item === "web-warning" || item === "close-ask");
  if (pendingLeave) modalLayers.push("confirm");
  if (commandPaletteOpen) modalLayers.push("search");
  const modalTop = commandPaletteOpen ? "search" : pendingLeave ? "confirm" : top === "settings" || top === "feed-edit" || top === "add-feed" || top === "confirm" || top === "web-warning" || top === "close-ask" ? top : null;
  useModalFocus({ layers: modalLayers, activeId: modalTop, suspended: false,
    roots: { settings: settingsRootRef, "feed-edit": feedEditRootRef, "add-feed": addFeedRootRef, confirm: confirmRootRef, search: searchRootRef, "web-warning": webWarningRootRef, "close-ask": closeAskRootRef },
    initialFocus: { settings: "[data-settings-back]", "add-feed": ".add-feed-field input", confirm: "[data-confirm-cancel]", search: "input", "close-ask": "[data-close-tray]" },
  });
  const trapBackground = modalTop !== null;

  useWindowKeydown(true, (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (isMetaK(event)) { event.preventDefault(); openSearch(); return; }
    if (event.key === "Escape" && commandPaletteOpen) { event.preventDefault(); closeSearch(); return; }
    if (!event.defaultPrevented && event.key === "Backspace" && top === "reader" && !commandPaletteOpen && !pendingLeave
      && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && !isTypingTarget(document.activeElement)) {
      event.preventDefault(); closeTop(); return;
    }
    if (!event.defaultPrevented && event.key === "Escape") {
      if (stack.length > 0 || pendingLeave) {
        event.preventDefault();
        closeTop();
      } else if (view === "feeds" && !isTypingTarget(document.activeElement)) { event.preventDefault(); setView(feedsReturn); }
    }
  });

  const { loadMessages, release, seedThread, resetNewModel } = chat;
  const selectThread = useCallback((id: number, saved?: ThreadView) => {
    selectChatLocation(id);
    if (id > 0) {
      seedThread(id, saved);
      void loadMessages(id).catch((err) => setToast({ message: formatNotice(t("notice.threadLoadFailed"), err) }));
    } else resetNewModel("chat");
  }, [t, loadMessages, resetNewModel, seedThread, selectChatLocation]);
  // 搜索里打开一条会话：载入最新一页，向前翻到命中的消息，滚到它并短暂高亮（N4 · 搜索对话）。
  const { loadOlder } = chat;
  const openThreadHit = useCallback(async (id: number, messageId: number | null) => {
    selectChatLocation(id);
    seedThread(id, sidebarRef.current?.getThreads().find((thread) => thread.id === id));
    try { await loadMessages(id); } catch (err) { setToast({ message: formatNotice(t("notice.threadLoadFailed"), err) }); return; }
    if (messageId == null) return;
    for (let page = 0; page < 50; page += 1) {
      const loaded = chat.store.get(id);
      if (loaded.messages.some((m) => m.id === messageId) || !loaded.hasMore) break;
      if (!(await loadOlder(id).catch(() => false))) break;
    }
    // 等这次渲染和「跟到底部」落定后再定位。
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const node = document.querySelector<HTMLElement>(`.chat-pane [data-message-id="${messageId}"]`);
      if (!node) return;
      node.scrollIntoView({ block: "center" });
      node.setAttribute("data-flash", "");
      window.setTimeout(() => node.removeAttribute("data-flash"), 1600);
    }));
  }, [t, chat.store, loadMessages, loadOlder, seedThread, selectChatLocation]);
  // 相近报道「引用整组到对话」：放进新对话的输入区，不打断当前对话的草稿。
  const citeGroup = useCallback((citations: CitationView[]) => {
    drafts.addCitations(drafts.threadContext(0), citations);
    setToast({ message: t("citeGroup.done", { count: citations.length }), actionLabel: t("citeGroup.action"), onAction: () => selectThread(0) });
  }, [drafts, selectThread, t]);
  const managePool = useCallback(() => { setSettingsTab("model"); open("settings"); }, [open]);
  // 源发现「页面打不开」的「网络设置」：代理在「高级」页。弹层是从设置里打开的，就先收起弹层再切分类并滚到网络一节。
  const openNetworkSettings = useCallback(() => {
    const showProxy = () => { setSettingsTab("advanced"); setSettingsAnchor("advanced-network-proxy"); };
    if (!stack.includes("settings")) { showProxy(); open("settings"); return; }
    if (top === "add-feed") closeTopWithoutGuard();
    requestLeave("settings", showProxy);
  }, [stack, top, open, closeTopWithoutGuard, requestLeave]);
  const askThreadAction = useCallback((title: string, message: string, onOk: () => void, options?: AskOptions) => {
    setConfirm({ title, message, onOk, ...options });
    open("confirm");
  }, [open]);
  // 只在换线程时回收上一条；切栏目不清当前对话，生成中的回复仍归原线程。
  useEffect(() => {
    if (threadId <= 0) return;
    return () => { release(threadId); };
  }, [threadId, release]);
  const send = async (text: string, citations: CitationView[]) => {
    const selection = threadSelection.current;
    const digestId = chatContext.startsWith("digest:") ? Number(chatContext.slice("digest:".length)) : null;
    const adoptThread = (id: number) => {
      if (digestId !== null) drafts.bindThread(id, chatContext);
      readerCitations.adoptOrigin(threadId || chatContext, id);
      if (threadSelection.current === selection) setThreadId(id);
    };
    try {
      await chat.sendMessage(threadId, text, citations, digestId, chatContext, {
        resolveDigestThread: digestId !== null,
        onResolved: adoptThread,
        onAccepted: id => {
          adoptThread(id);
          if (digestId !== null) setDigestThreadRevision(n => n + 1);
          if (threadSelection.current === selection && viewRef.current === view) setView("chat");
        },
      });
      return true;
    } catch (err) { setToast({ message: formatNotice(t("notice.sendFailed"), err) }); return false; }
  };

  const editWebRule = useCallback((domain: string, url: string) => {
    setSiteRuleSeed({ domain, url });
    setSettingsTab("web");
    open("settings");
  }, [open]);
  const webLinksValue = useMemo(() => ({ ...webLinks.context, editRule: editWebRule }), [webLinks.context, editWebRule]);
  const replyingHere = chat.isReplyingTo(threadId, chatContext);
  const webCovered = top !== "web-warning" || commandPaletteOpen || !!webLinks.menu || !!pendingLeave || stack.includes("confirm");
  return <WebLinksContext.Provider value={webLinksValue}><div className="shell" data-web-embedded={webLinks.windows.embedded ? "" : undefined}>
    <Sidebar ref={sidebarRef} view={view} threadId={threadId} inert={trapBackground} feeds={feedsSession} feedsReturn={feedsReturn} onEditFeed={openFeedEdit} onView={setView} onThread={selectThread} onThreadTitle={onThreadTitle}
      onSearch={openSearch} onSettings={openSettings} onTitleSettings={managePool} onAsk={askThreadAction} onAbout={openAbout} onAddFeed={openSubscribe}
      columnId={columnId} onOpenColumn={openColumn} onColumnGone={onColumnGone} notify={setToast} />
    <main className="main" inert={trapBackground}>
      <FocusScreen session={focus} active={view === "focus"} shortcuts={view === "focus" && stack.length === 0 && !commandPaletteOpen && !pendingLeave}
        onOpen={openFocusArticle} onCite={addCitation} onCiteGroup={citeGroup} onRate={rateArticle} ratings={ratings} onOpenDigest={openDigest} onOpenSearch={openSearch} onOpenFeed={openFeedFromCard} onManageModels={managePool} notify={setToast}
        onFeedsChanged={feedsChanged} onConnectModel={openConnectModel} onNetworkSettings={openNetworkSettings} languageLine={<LanguageLine />}
        feedsPaused={feedsPaused} reopenChecklist={checklistReopen} />
      {columnId ? <FocusColumnScreen feeds={feedsSession} session={column} active={view === "column"} scope={columnId} name={columnTitle || t("column.fallbackName")}
        shortcuts={view === "column" && stack.length === 0 && !commandPaletteOpen && !pendingLeave}
        onOpen={openColumnArticle} onCite={addCitation} onCiteGroup={citeGroup} onRate={rateArticle} ratings={ratings} onOpenDigest={openDigest} onOpenSearch={openSearch} onOpenFeed={openFeedFromCard} onManageModels={managePool} notify={setToast} /> : null}
      {visited.has("feeds") ? <FeedsScreen session={feedsSession} active={view === "feeds"} onOpen={openFeedsArticle} onFetch={focus.refresh} onEditFeed={openFeedEdit} /> : null}
      {visited.has("digest") ? <DigestScreen active={view === "digest"} chat={chat} drafts={drafts} onContext={setDigestContext} discussionRevision={digestThreadRevision}
        topmost={stack.length === 0 && !commandPaletteOpen && !pendingLeave}
        onChange={focus.reload} onOpenUrl={openContentLink} onOpenArticle={openArticleFromMessage} onManagePool={managePool} onFixChat={openChatFix} notify={setToast} /> : null}
      {visited.has("chat") ? <MainViewFrame visible={view === "chat"}>
        <header className="chat-header" data-tauri-drag-region="deep">
          {origin ? <button type="button" className="chat-backchip" onClick={openOriginArticle} title={t("chat.viewSourceTitle", { title: origin.title })}>
            <Icon name="fileText" size={13} /><span>{t("chat.viewSource")}</span><em>{origin.title}</em>
          </button> : null}<h1 title={threadHeading.id === threadId ? threadHeading.title : t("chat.newThread")}>{threadHeading.id === threadId ? threadHeading.title : t("chat.newThread")}</h1></header>
        {threadHeading.id === threadId && threadHeading.archived ? <div className="notice chat-archived" role="status">
          <Icon name="inbox" size={14} /><span>{t("chat.archivedNotice")}</span>
          <button type="button" className="btn sm" onClick={() => void api.unarchiveThread(threadId).then(reloadThreads,
            (err) => setToast({ message: formatNotice(t("notice.unarchiveFailed"), err) }))}>{t("chat.unarchive")}</button>
        </div> : null}
        <ChatPane store={chat.store} turns={chat.turns} threadId={threadId} context={chatContext} busy={replyingHere} jump={jump}
          onLoadOlder={chat.loadOlder} onOpenUrl={openContentLink} onOpenArticle={openArticleFromMessage} onFix={openChatFix} />
      </MainViewFrame> : null}
      {view !== "digest" ? <Composer drafts={drafts} context={chatContext} ariaLabel={t("chat.composerLabel")} placeholder={t("chat.composerPlaceholder")}
        otherThreadBusy={chat.busyThreadId !== null && !replyingHere} generating={chat.busyThreadId !== null}
        sending={chat.sending} disabled={false} ready collapsible={false} forceExpanded={chat.busyThreadId !== null} showWhenEmpty={view !== "focus" && view !== "column" && view !== "feeds"}
        onSend={send} onStop={() => void api.abort().catch((err) => setToast({ message: formatNotice(t("notice.stopFailed"), err) }))}
        onOpenArticle={openArticleFromMessage} activity={<ChatActivity store={chat.activity} />}
        jump={view === "chat" ? <JumpToLatest controller={jump} /> : null}
        model={<ChatModelChip value={chat.modelFor(threadId, chatContext)} thinking={chat.thinkingFor(threadId, chatContext)} disabled={chat.sending} onManagePool={managePool}
          onChange={(choice, label) => chat.chooseModel(threadId, chatContext, choice, label)}
          onThinking={(level, label) => chat.chooseThinking(threadId, chatContext, level, label)} />}
        meter={<ChatContextMeter value={chat.modelFor(threadId, chatContext)} usage={chat.contextFor(threadId)} />} /> : null}
    </main>
    <FocusReader onOpenUrl={openContentLink} ref={readerRef} focus={focus} column={column} columnName={columnTitle} feeds={feedsSession} list={readerList} open={stack.includes("reader")} dismissible={top === "reader"}
      onShowFeed={id => { setSearchAway(false); overlays.closeTopWithoutGuard(); void feedsSession.setScope(`feed:${id}`, "all"); setView("feeds"); }}
      shortcuts={top === "reader" && !commandPaletteOpen && !pendingLeave} inert={trapBackground} style={layer("reader")}
      onAsk={(title, message, onOk) => { setConfirm({ title, message, onOk }); open("confirm"); }}
      onTranslateSettings={() => { setSettingsTab("translate"); open("settings"); }}
      onRequestOpen={() => open("reader")} onClose={overlays.closeTopWithoutGuard}
      // 阅读期间保留当前条目供上下篇定位；关闭后列表按交还的篇目定位、收起踩掉的行，返回未读列表时按宿主范围重读。
      onClosed={closed => void readerListOwner(readerListRef.current, { focus, column })?.readerClosed(closed.returnArticleId, closed.dismissedIds)}
      onReading={id => { readingRef.current = id; }} onCite={readerCitations.add} citationTray={readerCitations.tray} onTrayEscape={readerCitations.escape} onContinueAsking={readerCitations.ask} onExit={leaveReader} notify={setToast} onRateArticle={rateArticle} onDislikeArticle={dislikeArticle} />
    {stack.includes("settings") && <div className="overlay settings-overlay" style={layer("settings")} inert={top !== "settings" || commandPaletteOpen || !!pendingLeave}>
      <div ref={settingsRootRef} className="drawer settings settings-drawer" role="dialog" aria-modal={modalTop === "settings" && !commandPaletteOpen}
        aria-labelledby="settings-title" aria-describedby="settings-desc">
        <FocusSettings focus={focus} siteRuleSeed={siteRuleSeed} onSiteRuleSeedUsed={() => setSiteRuleSeed(undefined)} navigationHead={<div className="settings-nav-head" data-tauri-drag-region="deep">
          <button type="button" className="tool-btn" data-settings-back onClick={closeTop}><Icon name="arrowLeft" size={16} />{t("settings.backToReader")}</button>
          <h2 id="settings-title">{t("settings.title")}</h2><span id="settings-desc" hidden>{t("settings.description")}</span>
        </div>} navigationFoot={<><div className="settings-theme"><span>{t("settings.theme")}</span><ChipBar className="segmented" value={theme} options={THEMES.map((id) => ({ id, label: t(`theme.${id}`) }))} onChange={(next) => {
            setTheme(next); document.documentElement.dataset.theme = next; void api.setSetting("theme_preference", next).catch(() => {});
          }} /></div><LanguageSwitch /></>} tab={settingsTab} onTab={(next) => {
          if (next !== settingsTab) overlays.requestLeave("settings", () => { setConnectSeed(false); setSettingsTab(next); });
        }} onEditStateChange={onSettingsEditStateChange} onAsk={(title, message, onOk, options) => {
          setConfirm({ title, message, onOk, ...options }); open("confirm");
        }} onOpenArticle={openArticle} onAddFeed={openAddFeed} connectSeed={connectSeed} onConnectSeedUsed={clearConnectSeed}
          anchorSeed={settingsAnchor} onAnchorSeedUsed={clearSettingsAnchor} />
      </div>
    </div>}
    {editFeed && stack.includes("feed-edit") && <div className="settings-dialog-scrim" style={layer("feed-edit")} inert={modalTop !== "feed-edit"}>
      <div ref={feedEditRootRef} className="panel settings-dialog quick-feed-dialog" role="dialog" aria-modal={modalTop === "feed-edit"} aria-labelledby="feed-edit-title">
        <QuickFeedSettings feed={editFeed} active={modalTop === "feed-edit"} onAsk={askThreadAction} onEditStateChange={onSettingsEditStateChange}
          onClose={overlays.closeTopWithoutGuard} onChanged={tree => {
            void focus.feedsChanged(tree);
            void feedsSession.refresh();
          }} />
      </div>
    </div>}
    {stack.includes("add-feed") && <AddFeedDialog rootRef={addFeedRootRef} style={layer("add-feed")} inert={modalTop !== "add-feed"} active={modalTop === "add-feed"}
      initialQuery={addFeedSeed} onClose={closeAddFeed} onDone={(message) => setToast({ message })} onChanged={feedsChanged}
      onNetworkSettings={openNetworkSettings} />}
    {stack.includes("about") && <AboutOverlay onClose={closeTop} style={layer("about")}>
      <SetupChecklistReopen notify={setToast} onShown={() => { closeTop(); setView("focus"); setChecklistReopen((n) => n + 1); }} />
    </AboutOverlay>}
    <FocusTraining ref={trainingRef} session={focus} ratings={ratings} onFeedback={syncFeedback} open={stack.includes("training")} style={layer("training")} onOpen={openTraining} onClose={closeTop} notify={setToast} />
    {stack.includes("confirm") && confirm && <ConfirmBar rootRef={confirmRootRef} inert={commandPaletteOpen} title={confirm.title} message={confirm.message}
      okLabel={confirm.okLabel} cancelLabel={confirm.cancelLabel} style={layer("confirm")}
      secondary={confirm.secondary && { label: confirm.secondary.label, onClick: () => { confirm.secondary!.onClick(); closeTop(); } }}
      onOk={() => { confirm.onOk(); closeTop(); }} onCancel={() => { confirm.onCancel?.(); closeTop(); }} />}
    {stack.includes("close-ask") && <CloseAskDialog rootRef={closeAskRootRef} inert={commandPaletteOpen} style={layer("close-ask")} onCancel={closeTop}
      onChoose={(choice, remember) => {
        closeTop();
        void api.windowCloseChoice(choice, remember).then(() => { if (remember) void settingsChanged(queries); })
          .catch((err) => setToast({ message: formatNotice(t("notice.closeWindowFailed"), err) }));
      }} />}
    {pendingLeave && <LeaveConfirm rootRef={confirmRootRef} inert={commandPaletteOpen} edit={settingsEditState.current} saving={leaveSaving}
      onSave={async () => {
        const save = settingsEditState.current?.save;
        if (!save || leaveSaving) return;
        setLeaveSaving(true);
        const ok = await save().catch(() => false);
        setLeaveSaving(false);
        // 保存失败留在原处，由那一块显示原因。
        if (ok) overlays.confirmLeave(); else overlays.cancelLeave();
      }}
      onDiscard={overlays.confirmLeave} onCancel={overlays.cancelLeave} />}
    {webLinks.menu}
    {stack.includes("web-warning") && (webLinks.warning || webLinks.windows.panel) ? <div className="overlay reader-stage" style={layer("web-warning")} inert={webCovered}>
      <div className="drawer reader" ref={webWarningRootRef} role="dialog" aria-modal="true" aria-label={webLinks.warning ? t("web.warningLabel") : t("web.label")}>
        {webLinks.warning ? <WebSafetyWarning warning={webLinks.warning} onCancel={closeTop} onContinue={webLinks.proceed} />
          : <WebWindowScene controller={webLinks.windows} covered={webCovered} onBack={closeTop} onOpenLink={openContentLink} onProxySettings={() => { setSettingsTab("advanced"); open("settings"); }} />}
      </div>
    </div> : null}
    {!stack.includes("reader") && readerCitations.tray ? <div className="web-citation-tray" inert={trapBackground}>{readerCitations.tray}</div> : null}
    <LinkPreview onOpenArticle={openArticleFromMessage} onCite={addCitation} notify={setToast} />
    <WindowControls />
    {shownToast.value && <Toast message={shownToast.value.message} holdMs={shownToast.value.holdMs} actionLabel={shownToast.value.actionLabel}
      onAction={shownToast.value.onAction} secondaryLabel={shownToast.value.secondaryLabel} onSecondary={shownToast.value.onSecondary}
      leaving={shownToast.leaving} onDismiss={() => setToast(null)} />}
    <FocusCommandPalette focus={focus} rootRef={searchRootRef} open={commandPaletteOpen} topmost={modalTop === "search"} keepAlive={searchAway} returnTo={searchReturnId}
      region={stack.length === 0 ? "main" : "window"}
      onClose={closeSearch} onSearch={focus.search} onHitBlocks={api.searchHitBlocks}
      onReadingMinutes={readPreviewMinutes}
      onOpen={(id, search) => { setSearchAway(true); void openArticle(id, { skipNav: true, search }); }}
      onSearchThreads={api.searchThreads} onOpenThread={(id, messageId) => void openThreadHit(id, messageId)}
      threadFolderName={(folderId) => sidebarRef.current?.getFolders().find((folder) => folder.id === folderId)?.name} />
  </div></WebLinksContext.Provider>;
}

/** 设置里有未保存修改时离开：能保存的给「保存并离开 / 不保存 / 继续编辑」三选，否则二选。 */
/** 搜索预览的阅读时长：读一次文章快照（只读，不标已读），与阅读页同一估时。 */
const readPreviewMinutes = (id: number) => api.reader(id).then((view) => readingMinutes(view.document));

function LeaveConfirm({ edit, saving, onSave, onDiscard, onCancel, rootRef, inert }: {
  edit: SettingsEditState | null;
  saving: boolean;
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
  rootRef: Ref<HTMLDivElement>;
  inert: boolean;
}) {
  const { t } = useTranslation("shell");
  const title = t("leave.title", { label: edit?.label ?? t("settings.title") });
  return edit?.save
    ? <ConfirmBar rootRef={rootRef} inert={inert} title={title} message={saving ? t("leave.saving") : t("leave.askSave")}
      okLabel={saving ? t("leave.savingOk") : t("leave.saveAndLeave")} secondary={{ label: t("leave.discard"), onClick: onDiscard }} cancelLabel={t("leave.keepEditing")}
      style={{ zIndex: 40 }} onOk={onSave} onCancel={onCancel} />
    : <ConfirmBar rootRef={rootRef} inert={inert} title={title} message={t("leave.willDiscard")}
      okLabel={t("leave.discardAndLeave")} cancelLabel={t("leave.keepEditing")} style={{ zIndex: 40 }} onOk={onDiscard} onCancel={onCancel} />;
}
