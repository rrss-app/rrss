import type { SearchHitBlocksView, SearchHitView } from "../../lib/api";
import type { ReaderCitationSource } from "./ReaderCitationTray";
import type { WebPage } from "./WebReading";

type Thread = Extract<ReaderCitationSource, { kind: "thread" }>;

export type ReaderOpenOptions = {
  /** drawer：篇目抽屉换篇，保留返回列表语义但单独记录入口；related / source：文末相关阅读与来源视图的岔路。 */
  via?: "drawer" | "related" | "source";
  /** 引用发送的来源；普通打开默认同时以该会话为返回目标。 */
  citationSource?: ReaderCitationSource;
  /** 恢复阅读入口时独立指定返回会话；null 表示返回原来的主视图。 */
  returnThread?: Thread | null;
  /** 消息摘录的原文块；失效时沿用按篇阅读位置。 */
  anchor?: { blockId: number };
  /** 从简报 / 对话等非列表入口打开：不提供上下篇。 */
  skipNav?: boolean;
  /** 列表入口：关闭时把当前篇交还列表定位。 */
  returnToList?: boolean;
  /** 从搜索打开：定位到命中段、N / Shift+N 跳命中，上下篇按搜索结果顺序，返回回到搜索。 */
  search?: ReaderSearchOpen;
};

export type ReaderSearchOpen = {
  query: string;
  /** 本次搜索结果的文章顺序，作上下篇。 */
  results: number[];
  resultRows?: Array<Pick<SearchHitView, "id" | "title" | "feed_title">>;
  /** 正文有没有命中；只标题命中时从头打开，不取命中段。 */
  bodyMatch: boolean;
  /** 搜索浮层已取到的命中段；没有时阅读器自己取。 */
  blocks?: SearchHitBlocksView;
  /** 打开到这一段（预览里点了某处命中）；默认第一处。 */
  blockId?: number;
};

/** 阅读会话里的搜索上下文。命中段只在正文版本与取命中段时一致时生效，否则按阅读位置规则打开。 */
export type SearchSession = { query: string; results: number[]; resultRows: Array<Pick<SearchHitView, "id" | "title" | "feed_title">>; hits?: { sourceHash: string; blockIds: number[] }; index: number };

export function searchSession(search: ReaderSearchOpen): SearchSession {
  const blocks = search.blocks;
  const blockIds = blocks?.hits.map((hit) => hit.block_id) ?? [];
  const at = search.blockId === undefined ? 0 : blockIds.indexOf(search.blockId);
  return { query: search.query, results: search.results, resultRows: search.resultRows ?? [], hits: blocks ? { sourceHash: blocks.source_hash, blockIds } : undefined, index: Math.max(0, at) };
}

/**
 * 这一页从哪里进来，决定上下篇、篇目抽屉、关闭后交还列表与岔路：
 * list 是列表、篇目抽屉、上下篇与设置里打开（`returnToList` 时关闭后列表定位到它）；loose 是消息摘录、简报等没有列表的入口；
 * search 的上下篇按搜索结果走；web 是链接或网页提取打开的网页文章；related / source 是文末相关阅读与来源视图的岔路。
 */
export type ReaderRoute =
  | { kind: "list"; returnToList: boolean }
  | { kind: "loose" }
  | { kind: "search"; search: SearchSession }
  | { kind: "web"; web: WebPage }
  | { kind: "related" }
  | { kind: "source" };

/**
 * 一页的导航状态。除入口外随页走两项：`from` / `back` 是引用会话（继续追问 / 关闭后回到它，null 回主视图）；
 * `sourceReturn` 表示离开这页时抽屉开在来源视图，回来时按记下的位置恢复并重新打开来源视图。
 */
export type ReaderEntry = ReaderRoute & { from?: Thread; back?: Thread | null; sourceReturn?: boolean };

export const isDetour = (entry: ReaderEntry) => entry.kind === "related" || entry.kind === "source";
export const searchOf = (entry: ReaderEntry) => entry.kind === "search" ? entry.search : undefined;
export const webOf = (entry: ReaderEntry) => entry.kind === "web" ? entry.web : undefined;
export const returnsToList = (entry: ReaderEntry) => entry.kind === "list" && entry.returnToList;

/**
 * 按打开选项得出新一页的入口。同一篇重新打开沿用原来的会话关联；恢复返回路径时沿用记下的入口，
 * 会话关联仍按这次打开重新算。
 */
export function readerEntry(options: ReaderOpenOptions = {}, at: { web?: WebPage; search?: SearchSession; same?: ReaderEntry; restored?: ReaderEntry } = {}): ReaderEntry {
  const { web, search, same, restored } = at;
  const route: ReaderEntry = restored ?? (web ? { kind: "web", web }
    : options.via === "related" || options.via === "source" ? { kind: options.via }
    : search ? { kind: "search", search }
    : options.skipNav ? { kind: "loose" } : { kind: "list", returnToList: options.returnToList ?? false });
  const source = options.citationSource;
  const from = source?.kind === "thread" ? source : source ? undefined : same?.from;
  const back = options.returnThread !== undefined ? options.returnThread : source ? from : same?.back;
  return { ...route, from, back };
}

/** 关闭阅读器后回哪里：根壳据此留在主视图、回到来源会话或重新打开搜索。 */
export type ReaderExit = { to: "main" } | { to: "thread"; threadId: number } | { to: "search"; articleId: number };

export type ReaderPage = { view: { id: number }; entry: ReaderEntry };

export function readerExit(page: ReaderPage | null): ReaderExit {
  if (page?.entry.back) return { to: "thread", threadId: page.entry.back.threadId };
  if (page?.entry.kind === "search") return { to: "search", articleId: page.view.id };
  return { to: "main" };
}

/** 岔开的入口：链接、网页提取、相关阅读与来源视图。其余入口（列表、篇目抽屉、上下篇、搜索、消息、引用恢复）开始新的返回路径。 */
export type ReaderBranch =
  | { via: "link"; url: string; retry?: boolean }
  | { via: "extracted"; id: number }
  | { via: "related"; id: number }
  | { via: "source"; id: number; sourceView: boolean };

/**
 * 一次岔开的处理：skip 不用打开；unwind 目标已在返回路径上，回到那一层；refresh 目标正是当前页，就地换正文；
 * open 已按入口表压栈。打不开时 withdraw 撤回压栈的那层，page 停在网页失败页（压栈的那页留作它的返回）。
 */
export type ReaderStep<P> =
  | { kind: "skip" }
  | { kind: "unwind"; page: P }
  | { kind: "refresh" }
  | { kind: "open"; failure: "withdraw" | "page"; withdraw: () => P | null };

type BranchRule<B extends ReaderBranch> = {
  skip: (current: ReaderPage | null, branch: B) => boolean;
  layer: (current: ReaderPage | null, branch: B) => ReaderPage | null;
  failure: "withdraw" | "page";
};

/**
 * 入口表：岔开时什么时候不用打开、压进返回栈的那一层（null 不压）、打不开时怎样收场。
 * 「当前页」只在阅读器仍持有它时传入；目标已在返回路径上时一律回到那一层，不再压栈。
 */
const BRANCHES: { [V in ReaderBranch["via"]]: BranchRule<Extract<ReaderBranch, { via: V }>> } = {
  // 链接：当前页压栈；同一网址不重开；失败页上重试不再压栈。目标要等打开后才知道，届时再按返回路径去重。
  link: {
    skip: (current, branch) => !branch.retry && !!current && webOf(current.entry)?.url === branch.url,
    layer: (current, branch) => branch.retry ? null : current,
    failure: "page",
  },
  // 网页提取：正是当前页时就地换正文，否则当前页压栈。
  extracted: { skip: () => false, layer: current => current, failure: "page" },
  // 相关阅读：岔路里不再列；当前页压栈，返回回到它的文末（不重开来源视图）。
  related: {
    skip: (current, branch) => !current || isDetour(current.entry) || current.view.id === branch.id,
    layer: current => current && { ...current, entry: { ...current.entry, sourceReturn: undefined } },
    failure: "withdraw",
  },
  // 来源视图：岔路只进一次返回栈，岔路里换篇不再压；返回时按离开时抽屉的样子重开来源视图。
  source: {
    skip: (current, branch) => !current || current.view.id === branch.id,
    layer: (current, branch) => current && current.entry.kind !== "source" ? { ...current, entry: { ...current.entry, sourceReturn: branch.sourceView } } : null,
    failure: "withdraw",
  },
};

/** 阅读器的返回栈：每页带着入口，岔开时按入口表压栈，返回一步出栈，栈空时给出关闭后去向。 */
export function createReaderNavigation<P extends ReaderPage>() {
  let stack: P[] = [];
  /** 回到下标处那一层：它和它之上的层出栈。 */
  const unwind = (index: number) => {
    const page = stack[index];
    stack = stack.slice(0, index);
    return page;
  };
  /** 目标已在返回路径上：回到那一层（同一篇只留最早那层）。 */
  const toward = (id: number): Extract<ReaderStep<P>, { kind: "unwind" }> | null => {
    const at = stack.findIndex(page => page.view.id === id);
    return at < 0 ? null : { kind: "unwind", page: unwind(at) };
  };
  return {
    pages: (): readonly P[] => stack,
    top: () => stack.at(-1),
    /** 开始新的返回路径；恢复引用入口时换成记下的祖先。 */
    reset(parents: P[] = []) { stack = parents; },
    toward,
    unwind,
    branch(branch: ReaderBranch, current: P | null): ReaderStep<P> {
      const rule = BRANCHES[branch.via] as BranchRule<ReaderBranch>;
      if (rule.skip(current, branch)) return { kind: "skip" };
      if (branch.via !== "link") {
        const found = toward(branch.id);
        if (found) return found;
        if (branch.via === "extracted" && current?.view.id === branch.id) return { kind: "refresh" };
      }
      const layer = rule.layer(current, branch) as P | null;
      const at = stack.length;
      if (layer) stack = [...stack, layer];
      // 只撤回自己压的那层；之后返回栈已被别的导航改动就不动。
      return { kind: "open", failure: rule.failure, withdraw: () => layer && stack.length === at + 1 ? unwind(at) : null };
    },
    /** 返回一步：有上一层就出栈交给调用方恢复，否则给出关闭后去向。 */
    back(current: P | null): { page: P } | { exit: ReaderExit } {
      return stack.length ? { page: unwind(stack.length - 1) } : { exit: readerExit(current) };
    },
    map(update: (page: P) => P) { stack = stack.map(update); },
    /** 进入阅读器的那篇：岔路里是岔开之前的那篇。 */
    origin(current: P): P {
      return isDetour(current.entry) ? stack.find(page => !isDetour(page.entry)) ?? current : current;
    },
    /** 关闭时交还列表定位的那篇：岔路里是岔开之前的那篇。 */
    listReturn(current: P | null): number | null {
      const origin = current && isDetour(current.entry) ? stack.find(page => !isDetour(page.entry)) : current;
      return origin && returnsToList(origin.entry) ? origin.view.id : null;
    },
  };
}

export type ReaderNavigation<P extends ReaderPage> = ReturnType<typeof createReaderNavigation<P>>;

/** 返回路径上记下的一层：只留导航，正文由阅读缓存持有、按需重取。 */
export type ReaderFrame = { id: number; entry: ReaderEntry };

/** 引用记下的返回入口：根页的入口（网页记成没有列表）、关闭后回到的会话与之前的返回路径。 */
export type ReaderReturnEntry<F extends ReaderFrame = ReaderFrame> = { route: Exclude<ReaderRoute, { kind: "web" }>; back: Thread | null; parents: F[] };

const routeOf = (entry: ReaderEntry): ReaderReturnEntry["route"] => {
  switch (entry.kind) {
    case "web": case "loose": return { kind: "loose" };
    case "list": return { kind: "list", returnToList: entry.returnToList };
    case "search": return { kind: "search", search: entry.search };
    default: return { kind: entry.kind };
  }
};

/**
 * 记下引用的返回入口。给了 `ancestor`（再向同一会话追问时沿用的旧入口）时，根页换成祖先的入口与返回会话，
 * 再接在祖先的返回路径后面去重：同一篇只留最早那层。
 */
export function captureReturn<F extends ReaderFrame>(frame: F, parents: F[], ancestor?: ReaderReturnEntry<F>) {
  if (ancestor) {
    const adopt = (root: F): F => ({ ...root, entry: { ...(root.entry.kind === "web" ? root.entry : ancestor.route),
      from: root.entry.from, back: ancestor.back, sourceReturn: root.entry.sourceReturn } });
    const path: F[] = [];
    for (const next of [...ancestor.parents, ...(parents.length ? [adopt(parents[0]), ...parents.slice(1), frame] : [adopt(frame)])]) {
      const existing = path.findIndex(item => item.id === next.id);
      if (existing < 0) path.push(next);
      else path.splice(existing + 1);
    }
    frame = path.at(-1)!;
    parents = path.slice(0, -1);
  }
  const entry: ReaderReturnEntry<F> = { route: routeOf(frame.entry), back: frame.entry.back ?? null, parents };
  return { frame, parents, entry };
}

/** 引用入口最初是从哪个会话打开的：再向这个会话追问时沿用它记下的祖先，不把会话自己记成返回入口。 */
export const returnRootThread = (entry: ReaderReturnEntry) => entry.parents.length ? entry.parents[0].entry.back : entry.back;

export type ReaderListKind = "focus" | "column" | "feeds";

/**
 * 阅读器归属的列表会话：打开时开始浏览，关闭时交还返回定位与踩掉的行。归属只跟打开阅读器的列表走：
 * 订阅页没有这样的会话；网页阅读不改归属，沿用阅读器当前所属的列表。
 */
export function readerListOwner<T>(list: ReaderListKind, sessions: { focus: T; column: T }): T | null {
  return list === "feeds" ? null : sessions[list];
}
