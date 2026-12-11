import type { ReaderExit } from "../features/reader";
import type { ReaderList } from "./FocusAdapters";
import type { MainView } from "./Sidebar";

/** 打开阅读器时根壳所在的位置：主视图或会话、阅读列表与搜索保活。引用来源记下它，回到文章时原样恢复。 */
export type ShellLocation = { view: MainView; threadId: number; context: string; list: ReaderList; search: boolean };

/** 搜索浮层的导航态：`away` 是从搜索打开的文章还开着（浮层收起但保留会话），`returnId` 是回到搜索时选中的结果。 */
export type SearchNav = Readonly<{ open: boolean; away: boolean; returnId: number | null }>;

export type ShellNavState = Readonly<{
  view: MainView;
  /** 进入订阅之前的视图：只在从别的视图切进来时记下，已在订阅里不覆盖；按钮和 Esc 都回到这里。 */
  feedsReturn: MainView;
  /** 主栏目到过才挂，之后只隐藏；没打开过的简报 / 对话不预载。 */
  visited: ReadonlySet<MainView>;
  columnId: string | null;
  threadId: number;
  /** 新对话（`threadId` 为 0）的草稿上下文：普通对话是 `chat`，简报追问是 `digest:<id>`。 */
  newChatContext: string;
  /** 选择代际：每次选中会话位置加一。发送途中改选了别处，迟到的线程 id 不能写回。 */
  selection: number;
  /** 阅读器的上下篇跟随打开它的列表。 */
  readerList: ReaderList;
  search: SearchNav;
}>;

export type ShellNavAction =
  | { type: "view"; view: MainView }
  | { type: "selectChat"; threadId: number; context?: string }
  | { type: "acceptThread"; selection: number; threadId: number }
  | { type: "followToChat"; selection: number; from: MainView }
  | { type: "openColumn"; columnId: string }
  | { type: "columnGone" }
  | { type: "readerList"; list: ReaderList }
  | { type: "openSearch"; reading: number | null }
  | { type: "closeSearch" }
  | { type: "openedFromSearch" }
  | { type: "leaveReader"; exit: ReaderExit }
  | { type: "showFeed" }
  | { type: "restore"; location: ShellLocation };

export const initialShellNav: ShellNavState = {
  view: "focus",
  feedsReturn: "focus",
  visited: new Set<MainView>(["focus"]),
  columnId: null,
  threadId: 0,
  newChatContext: "chat",
  selection: 0,
  readerList: "focus",
  search: { open: false, away: false, returnId: null },
};

/** 只在字段真的变了时换新对象，订阅方据此跳过重渲染。 */
function patch(state: ShellNavState, next: Partial<ShellNavState>): ShellNavState {
  for (const key of Object.keys(next) as (keyof ShellNavState)[]) {
    if (next[key] !== state[key]) return { ...state, ...next };
  }
  return state;
}

function patchSearch(state: ShellNavState, next: Partial<SearchNav>): ShellNavState {
  const search = state.search;
  for (const key of Object.keys(next) as (keyof SearchNav)[]) {
    if (next[key] !== search[key]) return { ...state, search: { ...search, ...next } };
  }
  return state;
}

function setView(state: ShellNavState, view: MainView): ShellNavState {
  return patch(state, {
    view,
    feedsReturn: view === "feeds" && state.view !== "feeds" ? state.view : state.feedsReturn,
    visited: state.visited.has(view) ? state.visited : new Set([...state.visited, view]),
  });
}

function selectChat(state: ShellNavState, threadId: number, context = "chat"): ShellNavState {
  return { ...setView(state, "chat"), threadId, newChatContext: context, selection: state.selection + 1 };
}

/** 回到搜索：只在从搜索打开的文章还开着时生效。 */
function returnToSearch(state: ShellNavState, articleId: number): ShellNavState {
  if (!state.search.away) return state;
  return patchSearch(state, { returnId: articleId, open: true, away: false });
}

/** 主视图、会话、栏目、阅读列表与搜索保活的全部转移；纯函数，不碰叠层与会话。 */
export function shellNavReducer(state: ShellNavState, action: ShellNavAction): ShellNavState {
  switch (action.type) {
    case "view": return setView(state, action.view);
    case "selectChat": return selectChat(state, action.threadId, action.context);
    case "acceptThread":
      return action.selection === state.selection ? patch(state, { threadId: action.threadId }) : state;
    // 发送被接受后转到对话：期间没改选会话、也没换主视图才跟过去。
    case "followToChat":
      return action.selection === state.selection && state.view === action.from ? setView(state, "chat") : state;
    case "openColumn": return setView(patch(state, { columnId: action.columnId }), "column");
    case "columnGone": {
      const cleared = patch(state, { columnId: null });
      return cleared.view === "column" ? setView(cleared, "focus") : cleared;
    }
    case "readerList": return patch(state, { readerList: action.list });
    // 阅读从搜索打开的文章时再唤出搜索：恢复原来的结果，选中正在读的这篇。
    case "openSearch":
      return patchSearch(state, state.search.away ? { returnId: action.reading, open: true } : { open: true });
    case "closeSearch": return patchSearch(state, { open: false, away: false });
    case "openedFromSearch": return patchSearch(state, { away: true });
    // 阅读器自己关闭后回哪里：留在主视图、回到来源会话，或重新打开搜索。
    case "leaveReader": {
      const { exit } = action;
      if (exit.to === "search") return returnToSearch(state, exit.articleId);
      const left = patchSearch(state, { away: false });
      if (exit.to !== "thread") return left;
      if (exit.threadId === 0 || exit.threadId === left.threadId) return setView(left, "chat");
      return selectChat(left, exit.threadId);
    }
    // 阅读器「去这个源」：不再回到搜索，转到订阅页。
    case "showFeed": return setView(patchSearch(state, { away: false }), "feeds");
    // 回到引用来源：恢复打开阅读器时的主视图或会话、阅读列表与搜索保活。
    case "restore": {
      const { location } = action;
      const moved = location.view === "chat" ? selectChat(state, location.threadId, location.context) : setView(state, location.view);
      return patchSearch(patch(moved, { readerList: location.list }), { away: location.search });
    }
  }
}

/** 打开阅读器时根壳的位置。 */
export const captureLocation = (state: ShellNavState): ShellLocation => ({
  view: state.view, threadId: state.threadId, context: state.newChatContext, list: state.readerList, search: state.search.away,
});

/**
 * 根壳导航控制器：包住 `shellNavReducer`，经 `useSyncExternalStore` 订阅，`getSnapshot()` 同步可读，
 * 根壳的异步回调不必再把状态镜像进 ref。正在读的篇目只供再唤出搜索时回选，变化不触发重渲染。
 */
export function createShellNavigation(initial: ShellNavState = initialShellNav) {
  let state = initial;
  let reading: number | null = null;
  const listeners = new Set<() => void>();
  const dispatch = (action: ShellNavAction) => {
    const next = shellNavReducer(state, action);
    if (next === state) return;
    state = next;
    listeners.forEach((listener) => listener());
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => state,
    setView: (view: MainView) => dispatch({ type: "view", view }),
    /** 选中会话位置并切到对话；返回这次选择的代际。 */
    selectChat: (threadId: number, context?: string) => { dispatch({ type: "selectChat", threadId, context }); return state.selection; },
    /** 当前选择代际：发送前取一次，之后用来比对。 */
    selection: () => state.selection,
    acceptThread: (selection: number, threadId: number) => dispatch({ type: "acceptThread", selection, threadId }),
    followToChat: (selection: number, from: MainView) => dispatch({ type: "followToChat", selection, from }),
    openColumn: (columnId: string) => dispatch({ type: "openColumn", columnId }),
    columnGone: () => dispatch({ type: "columnGone" }),
    chooseReaderList: (list: ReaderList) => dispatch({ type: "readerList", list }),
    setReading: (id: number | null) => { reading = id; },
    openSearch: () => dispatch({ type: "openSearch", reading }),
    closeSearch: () => dispatch({ type: "closeSearch" }),
    openedFromSearch: () => dispatch({ type: "openedFromSearch" }),
    leaveReader: (exit: ReaderExit) => dispatch({ type: "leaveReader", exit }),
    showFeed: () => dispatch({ type: "showFeed" }),
    capture: () => captureLocation(state),
    restore: (location: ShellLocation) => dispatch({ type: "restore", location }),
  };
}

export type ShellNavigation = ReturnType<typeof createShellNavigation>;
