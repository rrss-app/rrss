import type { QueryClient } from "@tanstack/react-query";
import { LIBRARY_FIXTURE } from "../../components/BlockView";
import { classifyEmbed } from "../../components/embedUrl";
import type { EmbedCoverView, FulltextError, ReadSessionEndedBy, ReadSessionVia, WebVerifyStateEvent } from "../../bindings";
import { i18n } from "../../i18n";
import { api, type ArticleView, type CitationView, type MediaRef, type ReaderView, type RelatedArticleView } from "../../lib/api";
import { starArticle } from "../../lib/articleActions";
import { articleState, type ArticleChange, type ArticleState, type RowField } from "../../lib/articleState";
import { parseDocument } from "../../lib/blockIr";
import { formatError } from "../../lib/errors";
import { feedKeys } from "../../lib/feedQuery";
import { warmImages } from "../../lib/imageWarm";
import { formatNotice } from "../../lib/notice";
import { isTauri } from "../../lib/preview";
import { openOriginal, trackEvent } from "../../lib/signals";
import { formatPublishedFull } from "../../lib/time";
import type { ReaderCitationSource } from "./ReaderCitationTray";
import { createReaderCache } from "./readerCache";
import {
  captureReturn, createReaderNavigation, readerEntry, webOf,
  type ReaderEntry, type ReaderExit, type ReaderOpenOptions, type ReaderReturnEntry, type ReaderSearchOpen, type ReaderStep, type SearchSession,
} from "./readerNavigation";
import { createReaderRequestTracker, type ReaderOpKind, type ReaderOpTicket, type ReaderTicket } from "./readerRequests";
import { markSourceRead } from "./sourceTimeline";
import { readerHasSelection } from "./useReaderTranslation";
import { inferReadingVia } from "./useReadingSession";
import type { WebPage } from "./WebReading";

/** 无宿主预览合成的阅读视图；没有真实翻译服务，走整包示例译文，不建渐进会话。 */
export const PREVIEW_SOURCE = "preview-";

export type TranslateMode = "original" | "bilingual" | "translated";

export type ReaderNotice = { message: string; actionLabel?: string; onAction?: () => void };

/** 上下篇上下文里随列表变化的部分。 */
export type ReaderNavSnapshot = { articles: ArticleView[]; hasMore: boolean; loadingMore?: boolean; scope?: string; expandedCluster?: number | null; revision?: number; reset?: number };

/** 上下篇上下文：当前列表、续载以及与焦点共用的筛选 / 合辑展开。 */
export type ReaderNav = ReaderNavSnapshot & {
  loadMore: () => Promise<void>;
  setScope?: (scope: string) => Promise<unknown>;
  setExpanded?: (id: number | null) => Promise<unknown>;
  setCurrent?: (id: number | null) => void;
  getCurrent?: () => ReaderNavSnapshot;
};

/** 阅读器关闭时交还给列表：返回定位的那篇（岔路里是岔开之前的那篇）与这段时间踩掉的行。 */
export type ReaderClosed = { returnArticleId: number | null; dismissedIds: number[] };

/**
 * 阅读器对外与对 React 一侧的接口：根壳回调、列表上下文，以及只存在于组件里的阅读统计与翻译会话。
 * 由装配层每次渲染时接上，各单元在事件发生时读取，不在单元里另存它们的副本。
 */
export type ReaderPorts = {
  open: boolean;
  nav: ReaderNav;
  listVia?: ReadSessionVia;
  listTitle?: string;
  onRequestOpen: () => void;
  onClose: () => void;
  onExit?: (exit: ReaderExit) => void;
  onClosed?: (closed: ReaderClosed) => void;
  onReading?: (articleId: number | null) => void;
  /** 阅读工具与文末的赞 / 踩：交给评分流程（可撤销的提示与规则建议），评分经文章状态写入。 */
  onRate: (article: ArticleView, up: boolean) => void;
  onCite: (chip: CitationView) => void;
  onOpenUrl?: (href: string) => void;
  onShowFeed?: (feedId: number) => void;
  onTranslateSettings?: () => void;
  onContinueAsking?: () => void;
  onTrayEscape?: () => boolean;
  notify: (notice: ReaderNotice) => void;
  extract?: (url: string) => Promise<WebVerifyStateEvent | null>;
  /** 结束这一页的阅读统计。 */
  finishReading: (endedBy: ReadSessionEndedBy) => void;
  /** 翻译会话脱离旧页；新一页由翻译会话按票据重新握手。 */
  detachTranslation: () => void;
  /** 「翻译」与「切换视图」：取决于翻译会话的当前状态，由装配层给出。 */
  translate: () => void;
  cycleMode: () => void;
};

/** 一次打开：正文、票据与阅读统计之外，导航状态都在 `entry`（从哪里进来、引用会话、是否从来源岔路回来）。 */
export type Session = { ticket: ReaderTicket; view: ReaderView; readingVia: ReadSessionVia; openedAt: number | null; anchor?: ReaderOpenOptions["anchor"]; entry: ReaderEntry };
type ReturnFrame = { id: number; readingVia: ReadSessionVia; entry: ReaderEntry };
type RestoredEntry = { frame: ReturnFrame; parents: Session[] };
const returnFrame = ({ view, readingVia, entry }: Session): ReturnFrame => ({ id: view.id, readingVia, entry });
/** 岔开打开：这次打开压过的返回栈，打不开时据此收场。 */
type BranchOpen = Extract<ReaderStep<Session>, { kind: "open" }>;

export type ReaderReturnPoint = Readonly<{ id: number; title: string; entry: Readonly<ReaderReturnEntry<ReturnFrame>>; resume: (source?: ReaderCitationSource) => Promise<void> }>;

export type ReaderWebFailure = WebPage & { error: Pick<FulltextError, "kind"> };

export type ReaderSessionState = {
  session: Session | null;
  /** 正在等哪一次打开；`late` 时已推入叠层显示骨架。 */
  opening: { ticket: ReaderTicket; id: number; late: boolean } | null;
  failure: ReaderWebFailure | null;
  /** 当前页正在进行的阅读工具操作（busy）。 */
  ops: Partial<Record<ReaderOpKind, ReaderOpTicket>>;
  /** 正在重新提取网页的那次打开（会话代际）。 */
  extracting: number | null;
  /** 译文视图；正文版本一变就回到原文。 */
  mode: TranslateMode;
  /** 自动翻译接管了哪一次打开（按文章与正文版本记下）以及它的默认视图。 */
  auto: { key: string; mode: TranslateMode } | null;
  /** 刚在语言条上设为「不再自动翻译」的订阅源。 */
  neverFeed: number | null;
};

/** 会话控制器要通知抽屉与搜索命中的几处：都发生在打开、换页或恢复的那一刻。 */
export type ReaderSessionLinks = {
  /** 抽屉钉住打开时跟随新打开的这篇。 */
  follow: (id: number) => void;
  /** 选中篇目里的一行。 */
  select: (id: number | undefined) => void;
  /** 网页链接打开：收起抽屉。 */
  hide: () => void;
  /** 回到离开时开着来源视图的一页：重新打开来源视图并选中这一篇。 */
  restoreSource: (select: number | undefined) => void;
  /** 打开搜索结果：和正文并行取命中段。 */
  fetchHits: (ticket: ReaderTicket, id: number, search: ReaderSearchOpen) => void;
  /** 显示搜索打开的一页：命中段先到了就带上。 */
  searchFor: (ticket: ReaderTicket, search: ReaderSearchOpen) => SearchSession;
};

/** 文末「相关阅读」最多几条。 */
export const RELATED_LIMIT = 3;
export const relatedKey = (articleId: number) => ["related_articles", articleId, RELATED_LIMIT] as const;

/** 当前篇显示后多久开始预取下一篇：让正文先排好、首屏图片先解码。 */
const PREFETCH_DELAY_MS = 400;
/** 打开超过这么久还没有正文时推入叠层显示骨架。 */
const LATE_OPEN_MS = 250;
/** 预热只取前几张已缓存到本地的图片：首屏和紧随其后的最要紧，整篇都解码太占内存。 */
const mediaHrefs = (view: ReaderView) => view.media.map((media) => media.href).filter(Boolean).slice(0, 6);
/** 一次打开的身份：同一篇换了正文版本也算新的一次。 */
export const readerKey = (view?: ReaderView | null) => (view ? `${view.id}:${view.source_hash}` : "");

function mergeReaderMedia(view: ReaderView, incoming: MediaRef): ReaderView {
  const exists = view.media.some((item) => item.src === incoming.src);
  const media = exists ? view.media.map((item) => (item.src === incoming.src ? incoming : item)) : [...view.media, incoming];
  return { ...view, media };
}

function mergeEmbedCover(view: ReaderView, cover: EmbedCoverView): ReaderView {
  const covers = view.embed_covers ?? [];
  const exists = covers.some((item) => item.url === cover.url);
  const next = exists ? covers.map((item) => item.url === cover.url ? cover : item) : [...covers, cover];
  return { ...view, embed_covers: next };
}

function needsEmbedCovers(view: ReaderView): boolean {
  return parseDocument(view.document).blocks.some((block) => {
    if (block.t !== "embed") return false;
    const kind = classifyEmbed(block.url, block.kind).kind;
    if (kind !== "youtube" && kind !== "bilibili") return false;
    const openUrl = classifyEmbed(block.url, block.kind);
    return !(view.embed_covers ?? []).some((cover) => !cover.failed && cover.cover_href && (cover.url === block.url || (openUrl.kind !== "external" && cover.open_url === openUrl.openUrl)));
  });
}

/** 阅读视图上随文章状态的字段；已读不在视图上，收录在入口上。 */
const READER_FIELDS: readonly RowField[] = ["starred", "feedback"];

/** 列表里找不到这篇时按阅读视图拼出评分要用的行。 */
function articleRow(view: ReaderView, rows: ArticleView[]): ArticleView {
  return rows.find((article) => article.row_kind === 0 && article.id === view.id) ?? {
    id: view.id, title: view.title, feed_id: 0, feed_title: "", feed_icon_href: "", published_at: null, url: view.url,
    read: true, starred: view.starred, score: view.score, summary: view.summary, row_kind: 0,
    cluster_id: 0, cluster_size: 1, cluster_label: "", cluster_span: "", interest_reason: null, noisy: false, spot_check: false, explore: false,
  };
}

const INITIAL: ReaderSessionState = { session: null, opening: null, failure: null, ops: {}, extracting: null, mode: "original", auto: null, neverFeed: null };

/**
 * 阅读会话控制器：请求票据、当前这一页（正文、入口与返回栈）、打开 / 恢复 / 返回，以及对当前文章的操作。
 * 迟到结果按票据作废；抽屉与搜索命中只在打开、换页与恢复的那一刻经 `links` 通知。
 * 已读、收藏、评分与收录直接经文章状态写入，并订阅它：别处（列表、训练条的撤销）改了同一篇，
 * 当前页、返回栈与阅读缓存随之一致；显示与读回的快照也合并已知状态。
 */
export function createReaderSession(host: () => ReaderPorts, links: ReaderSessionLinks, client: QueryClient, articles: ArticleState = articleState) {
  const requests = createReaderRequestTracker();
  const cache = createReaderCache();
  const returns = createReaderNavigation<Session>();
  /** 预取的下一篇：只读快照（不标已读），打开时当作缓存先显示，再由打开结果核对。 */
  const prefetched = new Map<number, ReaderView>();
  /** 已为哪次打开推入叠层显示骨架；这次打开失败时要把空壳关掉。 */
  let lateTicket: ReaderTicket | null = null;
  let lateTimer: number | undefined;
  /** 用户这次打开里手动选过视图；正文版本一变就作废。 */
  let userMode = false;
  /** 有划词选区时先不切视图，选区收起后再切。 */
  let pendingMode: TranslateMode | null = null;
  let state = INITIAL;
  const listeners = new Set<() => void>();

  function startLateTimer(ticket: ReaderTicket) {
    lateTimer = window.setTimeout(() => {
      lateTimer = undefined;
      lateTicket = ticket;
      host().onRequestOpen();
      const opening = state.opening;
      if (opening?.ticket === ticket) set({ opening: { ...opening, late: true } });
    }, LATE_OPEN_MS);
  }

  function set(patch: Partial<ReaderSessionState>) {
    const prev = state;
    const next = { ...prev, ...patch };
    // 正文版本变了（换篇、换版、关闭）：译文视图回到原文，这一页的手动选择与待切换一并作废。
    if (prev.session?.view.source_hash !== next.session?.view.source_hash) {
      userMode = false;
      pendingMode = null;
      next.mode = "original";
    }
    state = next;
    if (prev.opening?.ticket !== next.opening?.ticket) {
      window.clearTimeout(lateTimer);
      lateTimer = undefined;
      if (next.opening) startLateTimer(next.opening.ticket);
    }
    const prevId = prev.session?.view.id ?? null;
    const nextId = next.session?.view.id ?? null;
    if (prevId !== nextId) host().onReading?.(nextId);
    for (const listener of listeners) listener();
  }
  const setSession = (session: Session | null) => { if (session !== state.session) set({ session }); };

  const owns = (ticket: ReaderTicket) => requests.owns(ticket);
  /** 阅读器仍持有的当前页；正在换篇或已关闭时没有。 */
  const owned = () => {
    const current = state.session;
    return current && requests.owns(current.ticket) ? current : null;
  };
  const nav = () => { const ports = host().nav; return ports.getCurrent?.() ?? ports; };

  /** 合并文章状态里已知的收藏与评分；没有差别时原样返回。 */
  function withKnown(view: ReaderView): ReaderView {
    const known = articles.get(view.id);
    const starred = known.starred ?? view.starred;
    const feedback = known.feedback ?? view.feedback;
    return starred === view.starred && feedback === view.feedback ? view : { ...view, starred, feedback };
  }

  /** 已收录的网页文章不再是临时文章；没有变化时原样返回。 */
  function withCollected(page: Session): Session {
    const info = page.entry.kind === "web" ? page.entry.web.info : undefined;
    if (page.entry.kind !== "web" || !info?.temporary || !articles.get(page.view.id).collected) return page;
    return { ...page, entry: { ...page.entry, web: { ...page.entry.web, info: { ...info, temporary: false } } } };
  }

  /** 文章状态变了（本阅读器或别处写入、读回校正）：当前页、返回栈与阅读缓存跟着改。 */
  function articlesChanged(changes: readonly ArticleChange[]) {
    for (const { id, patch } of changes) {
      if (patch.starred !== undefined || patch.feedback !== undefined) {
        cache.update(id, withKnown);
        const cur = state.session;
        if (cur?.view.id === id && withKnown(cur.view) !== cur.view) setView(id, (view) => view);
      }
      if (patch.collected) {
        returns.map(withCollected);
        if (state.session) setSession(withCollected(state.session));
      }
    }
  }

  function setView(articleId: number, update: (cur: ReaderView) => ReaderView) {
    const cur = state.session;
    if (!cur || cur.view.id !== articleId) return;
    const view = withKnown(update(cur.view));
    if (requests.owns(cur.ticket) && !view.source_hash.startsWith(PREVIEW_SOURCE)) cache.write(view, cur.ticket);
    // 引用锚点只用于这次打开；正文换版后按现有位置规则从顶部开始。
    set({ session: { ...cur, view, anchor: view.source_hash === cur.view.source_hash ? cur.anchor : undefined } });
  }

  function acceptMedia(articleId: number, incoming: MediaRef) {
    const update = (view: ReaderView) => mergeReaderMedia(view, incoming);
    cache.update(articleId, update);
    setView(articleId, update);
  }

  function acceptCover(articleId: number, cover: EmbedCoverView) {
    const update = (view: ReaderView) => mergeEmbedCover(view, cover);
    cache.update(articleId, update);
    setView(articleId, update);
  }

  /** 显示一份阅读视图并把它记为当前会话；之前会话的工具 busy 状态随之作废。 */
  function show(ticket: ReaderTicket, view: ReaderView, options?: ReaderOpenOptions, openedAt: number | null = null, web?: WebPage, restored?: ReturnFrame) {
    userMode = false; pendingMode = null;
    const same = state.session?.view.id === view.id ? state.session.entry : undefined;
    const search = options?.search ? links.searchFor(ticket, options.search) : undefined;
    const entry = readerEntry(options, { web, search, same, restored: restored?.entry });
    const next = withCollected({ ticket, view: withKnown(view), openedAt, readingVia: restored?.readingVia ?? inferReadingVia(options, host().listVia), anchor: options?.anchor, entry });
    set({ opening: null, mode: "original", auto: null, ops: {}, session: next });
    host().nav.setCurrent?.(entry.kind === "list" ? view.id : null);
    host().onRequestOpen();
  }

  function finishOp(ticket: ReaderOpTicket) {
    if (state.ops[ticket.kind] === ticket) set({ ops: { ...state.ops, [ticket.kind]: undefined } });
  }

  /**
   * 对当前显示的文章执行一次阅读工具操作。结果与失败只在操作仍归属当前会话且未被同类操作取代时生效；
   * busy 的清理只针对本次操作。正在等待另一篇打开时忽略操作，不替尚未显示的文章发请求。
   */
  async function runOp<T>(
    kind: ReaderOpKind,
    request: (articleId: number) => Promise<T>,
    onResult: (result: T, articleId: number) => void,
    onError: (err: unknown, articleId: number) => void,
  ) {
    const cur = state.session;
    if (!cur || state.ops[kind]) return;
    const op = requests.beginOp(kind, cur.ticket);
    if (!op) return;
    set({ ops: { ...state.ops, [kind]: op } });
    try {
      const result = await request(op.articleId);
      if (requests.ownsOp(op)) onResult(result, op.articleId);
    } catch (err) {
      if (requests.ownsOp(op)) onError(err, op.articleId);
    } finally {
      finishOp(op);
    }
  }

  function previewView(id: number): ReaderView {
    const row = host().nav.articles.find((a) => a.id === id);
    return {
      id,
      feed_id: row?.feed_id ?? 0,
      feed_title: row?.feed_title ?? "",
      source_hash: `${PREVIEW_SOURCE}${id}`,
      title: row?.title ?? i18n.t("host.previewTitle", { ns: "reader" }),
      meta: [row?.feed_title, formatPublishedFull(row?.published_at)].filter(Boolean).join(" · "),
      feed_icon_href: row?.feed_icon_href ?? "",
      url: row?.url ?? "",
      summary: row?.summary ?? "",
      score: row?.score ?? 0,
      feedback: 0,
      document: LIBRARY_FIXTURE,
      reasons: [],
      media: [],
      translated_title: "",
      translated_document: null,
      translation_ready: false,
      translation_note: "",
      truncated: false, pruned: false, summary_stale: false,
      starred: row?.starred ?? false,
      embed_covers: [],
    };
  }

  /** `branch`：岔开的打开已按入口表压过返回栈；其余打开（列表、抽屉、上下篇、搜索、消息、引用恢复）开始新的返回路径。 */
  async function openArticle(id: number, opts?: ReaderOpenOptions, web?: WebPage, restored?: RestoredEntry, branch?: BranchOpen) {
    if (restored) returns.reset(restored.parents);
    else if (!branch) returns.reset();
    set({ failure: null });
    links.follow(id);
    host().detachTranslation();
    const ticket = requests.open(id);
    const early = prefetched.get(id);
    prefetched.delete(id);
    const cached = cache.read(ticket) ?? early;
    if (cached) show(ticket, cached, opts, null, web, restored?.frame);
    else set({ opening: { ticket, id, late: false } });
    const search = opts?.search;
    if (search && search.bodyMatch && !search.blocks) links.fetchHits(ticket, id, search);
    try {
      // 打开动作成功后宿主已标已读，文章状态随之记下（即使响应已过期也不撤回，失败则不记）；
      // 打开的结果是最新快照，校正这之前写下的收藏与评分。
      const r = cache.reconcile(await articles.sync(() => articles.open(id, () => api.openArticle(id)), (view) => [view], READER_FIELDS), ticket, cached);
      trackEvent(id, "open");
      if (!requests.owns(ticket)) return;
      const openedAt = Date.now();
      if (cached) {
        if (state.session?.ticket !== ticket) return;
        setView(id, () => r);
        set({ session: { ...state.session!, openedAt } });
      } else show(ticket, r, opts, openedAt, web, restored?.frame);
      if (needsEmbedCovers(r)) {
        void api.prefetchEmbeds(id).catch(() => {});
      }
      if (r.media.some((m) => !m.href)) {
        const op = requests.beginOp("media", ticket);
        if (!op) return;
        set({ ops: { ...state.ops, media: op } });
        try {
          const media = await api.prefetch(id);
          if (requests.ownsOp(op)) setView(id, (cur) => ({ ...cur, media }));
        } finally {
          finishOp(op);
        }
      }
    } catch (err) {
      if (!requests.owns(ticket)) return;
      if (web) { failWeb(web.url, err); return; }
      if (!cached && !isTauri()) {
        show(ticket, previewView(id), opts, null, web, restored?.frame);
        return;
      }
      set({ opening: null });
      // 岔开换篇失败：原页仍在显示。撤回这次压进返回栈的那一层（没压就原地接管原页），不污染返回路径。
      const shown = state.session;
      if (branch?.failure === "withdraw" && shown && shown.ticket !== ticket) resume(branch.withdraw() ?? shown);
      if (!state.session && lateTicket === ticket) leave();
      host().notify({ message: formatNotice(i18n.t("host.openFailedPrefix", { ns: "reader" }), err) });
    }
  }

  function failWeb(url: string, err: unknown) {
    const kind = err && typeof err === "object" && "kind" in err ? err.kind : null;
    const error: Pick<FulltextError, "kind"> = { kind: kind === "Waf" || kind === "Empty" || kind === "NotArticle" || kind === "Changed" ? kind : "Network" };
    set({ opening: null, session: null, failure: { url, error } });
    host().onRequestOpen();
  }

  async function openWebLink(url: string, retry = false) {
    const step = returns.branch({ via: "link", url, retry }, owned());
    if (step.kind !== "open") return;
    host().finishReading("back");
    host().detachTranslation();
    const ticket = requests.open(0);
    set({ failure: null, ops: {}, opening: { ticket, id: 0, late: false } });
    links.hide();
    try {
      const info = await api.openWebLink(url);
      if (!requests.owns(ticket)) return;
      const found = returns.toward(info.article_id);
      if (!found) {
        await openArticle(info.article_id, { skipNav: true }, { url, info }, undefined, step);
        return;
      }
      resume(found.page);
      // 重新打开会再抓一次网页；已在返回路径上的这篇换上宿主刚存好的正文。
      await refreshRestored(info.article_id, () => {});
    } catch (err) {
      if (requests.owns(ticket)) failWeb(url, err);
    }
  }

  async function openExtracted(event: WebVerifyStateEvent) {
    if (event.article_id == null) return;
    const id = event.article_id;
    const step = returns.branch({ via: "extracted", id }, owned());
    if (step.kind === "unwind") resume(step.page);
    if (step.kind !== "open") {
      await refreshRestored(id, error => host().notify({ message: formatNotice(i18n.t("host.extractFailedPrefix", { ns: "reader" }), error) }));
      return;
    }
    await openArticle(id, { skipNav: true }, { url: event.url }, undefined, step);
  }

  /** 当前会话正是这篇时就地换上宿主的最新正文；不是这篇时返回 false，交给调用方打开。 */
  async function refreshRestored(id: number, onError: (error: unknown) => void) {
    const current = state.session;
    if (current?.view.id !== id || !requests.owns(current.ticket)) return false;
    try {
      const view = await api.reader(id);
      if (requests.owns(current.ticket)) setView(id, () => view);
    } catch (error) {
      if (requests.owns(current.ticket)) onError(error);
    }
    return true;
  }

  async function reextract() {
    const cur = state.session;
    if (!cur || !requests.owns(cur.ticket) || state.extracting === cur.ticket.session) return;
    const web = webOf(cur.entry);
    const url = web?.info?.actual_url ?? web?.url ?? cur.view.url;
    set({ extracting: cur.ticket.session });
    try {
      const result = await host().extract?.(url);
      if (!requests.owns(cur.ticket) || !result || result.url !== url) return;
      if (result.state !== "Extracted") { host().notify({ message: result.error ? formatError(result.error) : result.reason ?? i18n.t("host.noArticle", { ns: "reader" }) }); return; }
      if (result.article_id !== cur.view.id) return;
      const view = await api.reader(cur.view.id);
      if (requests.owns(cur.ticket)) setView(cur.view.id, () => view);
    } catch (error) {
      if (requests.owns(cur.ticket)) host().notify({ message: formatNotice(i18n.t("host.extractFailedPrefix", { ns: "reader" }), error) });
    } finally {
      if (state.extracting === cur.ticket.session) set({ extracting: null });
    }
  }

  /**
   * 在来源岔路里打开一篇（来源视图点行、岔路里的上下篇）。岔路只进一次返回栈：
   * 从原文进来时原文入栈，岔路里换篇不再压栈，返回一步回到原文；目标已在返回路径上时回到那一层。
   * `sourceView`：离开原文时抽屉开在来源视图，回来时重新打开它。
   */
  function openSource(id: number, sourceView: boolean) {
    const cur = owned();
    const step = returns.branch({ via: "source", id, sourceView }, cur);
    if (step.kind === "unwind") resume(step.page, id);
    if (step.kind !== "open" || !cur) return;
    links.select(id);
    markSourceRead(client, cur.view.feed_id, id);
    host().finishReading("next");
    void openArticle(id, { skipNav: true, via: "source" }, undefined, undefined, step);
  }

  /** 打开文末的相关阅读：当前这篇进返回栈，Esc / 「回到上一篇」回到它的文末；上下篇仍按原来的列表走。 */
  function openRelated(item: RelatedArticleView) {
    const cur = owned();
    const step = returns.branch({ via: "related", id: item.article_id }, cur);
    if (step.kind === "unwind") resume(step.page);
    if (step.kind !== "open" || !cur) return;
    host().finishReading("next");
    client.setQueryData<RelatedArticleView[]>(relatedKey(cur.view.id), rows => rows?.map(row => row.article_id === item.article_id ? { ...row, read: true } : row));
    void openArticle(item.article_id, { skipNav: true, via: "related" }, undefined, undefined, step);
  }

  /**
   * 让阅读器重新持有一页：返回路径上的一层，或换篇失败后仍在显示的原页。
   * 离开它时抽屉开在来源视图，就重新打开来源视图并选中刚离开（或刚点）的那篇。
   */
  function resume(previous: Session, select = state.session?.view.id) {
    if (previous.entry.sourceReturn) links.restoreSource(select);
    host().finishReading("back");
    host().detachTranslation();
    // 返回栈上的页可能停留了一阵：换上文章状态里的最新收藏、评分与收录。
    const next = withCollected({ ...previous, view: withKnown(previous.view), ticket: requests.open(previous.view.id), openedAt: Date.now() });
    set({ session: next, failure: null, opening: null, ops: {} });
    host().nav.setCurrent?.(next.entry.kind === "list" ? next.view.id : null);
  }

  // 收录已提交就记入文章状态：即使用户打开了下一张网页，返回记录也经订阅反映它。
  const collect = () => runOp("collect", id => articles.write(id, { collected: true }, () => api.collectArticle(id)), () => {},
    err => host().notify({ message: formatNotice(i18n.t("host.collectFailedPrefix", { ns: "reader" }), err) }));

  /** 返回一步：回到返回路径上的上一层；没有上一层时结束阅读，告诉根壳关闭后回哪里。 */
  function back() {
    const step = returns.back(state.session);
    if ("page" in step) {
      resume(step.page);
      return true;
    }
    requests.close();
    set({ opening: null });
    host().finishReading("back");
    host().onExit?.(step.exit);
    return false;
  }

  function close() {
    if (!back()) host().onClose();
  }

  /** 不经返回路径直接关闭（踩掉最后一篇、打开失败的空壳）：回到主视图。 */
  function leave() {
    host().onExit?.({ to: "main" });
    host().onClose();
  }

  /** 去订阅页看这个源：结束这次阅读，交给根壳。 */
  function showFeed(feedId: number) {
    host().finishReading("back");
    requests.close();
    host().onShowFeed?.(feedId);
  }

  function captureReturnPoint(ancestor?: ReaderReturnEntry<ReturnFrame>): ReaderReturnPoint | null {
    const current = state.session;
    if (!current || !requests.owns(current.ticket)) return null;
    // 只保留导航元数据；正文仍由有界阅读缓存持有，淘汰的祖先按需只读重取。
    const { frame, parents, entry } = captureReturn(returnFrame(current), returns.pages().map(returnFrame), ancestor);
    return { id: current.view.id, title: current.view.title, entry, resume: async source => {
      const ticket = requests.open(frame.id);
      let views: ReaderView[];
      try { views = await Promise.all(parents.map(parent => cache.peek(parent.id) ?? api.reader(parent.id))); }
      catch (error) { if (requests.owns(ticket)) throw error; return; }
      if (!requests.owns(ticket)) return;
      await openArticle(frame.id, { citationSource: source, returnThread: frame.entry.back ?? null }, webOf(frame.entry),
        { frame, parents: parents.map((parent, index) => ({ readingVia: parent.readingVia, entry: parent.entry, view: views[index], ticket, openedAt: null })) });
    } };
  }

  /**
   * 评分：踩（`dismiss`：`x` 与篇目里的踩）只记一次踩，不弹规则建议，便于连续丢弃；
   * 其余交给评分流程（可撤销的提示与规则建议）。阅读视图随文章状态标出。
   */
  function rate(article: ArticleView, up: boolean, dismiss = false) {
    if (dismiss) void dislike(article.id);
    else host().onRate(article, up);
  }

  async function dislike(id: number) {
    try {
      await articles.write(id, { feedback: -1 }, () => api.rate(id, false));
      trackEvent(id, "down");
    } catch (err) {
      host().notify({ message: formatNotice(i18n.t("notice.rateFailed", { ns: "shell" }), err) });
    }
  }

  /** 阅读工具与文末的赞 / 踩：按这篇在列表里的那一行评分。 */
  function rateShown(up: boolean) {
    const view = state.session?.view;
    if (view) rate({ ...articleRow(view, nav().articles), feedback: view.feedback || undefined }, up);
  }

  const fetchFulltext = () =>
    runOp(
      "fulltext",
      (id) => api.fetchFulltext(id),
      (next, id) => {
        setView(id, () => next);
        host().notify({ message: i18n.t("host.fulltextUpdated", { ns: "reader" }) });
      },
      (err, id) => {
        const msg = formatNotice("", err);
        const url = state.session?.view.id === id ? state.session.view.url : "";
        host().notify({
          message: msg || i18n.t("host.fulltextFailed", { ns: "reader" }),
          actionLabel: url ? i18n.t("host.viewOriginal", { ns: "reader" }) : undefined,
          onAction: url ? () => void openOriginal(id, url) : undefined,
        });
      },
    );

  const summarize = () =>
    runOp(
      "summary",
      (id) => api.summarize(id),
      (text, id) => setView(id, (cur) => ({ ...cur, summary: text, summary_stale: false })),
      (err) => host().notify({ message: formatNotice(i18n.t("host.summaryFailedPrefix", { ns: "reader" }), err) }),
    );

  async function toggleStar() {
    const cur = state.session;
    if (!cur) return;
    const { id, starred } = cur.view;
    await starArticle(id, !starred, host().notify, articles);
  }

  async function markUnread() {
    const cur = state.session;
    if (!cur) return;
    const id = cur.view.id;
    try {
      await articles.write(id, { read: false }, () => api.markRead(id, false));
    } catch (err) {
      host().notify({ message: formatNotice(i18n.t("host.unreadFailedPrefix", { ns: "reader" }), err) });
    }
  }

  async function citeArticle() {
    const cur = state.session;
    if (!cur) return;
    const { id, title, url } = cur.view;
    const onCite = host().onCite;
    try {
      const chip = await api.citeArticle(id);
      articles.set(id, { collected: true });
      onCite(chip);
      trackEvent(id, "cite");
    } catch {
      onCite({ kind: "article", article_id: id, title, feed_title: "", url, excerpt: "", block_id: 0 });
    }
  }

  async function citeSelection(excerpt: string, blockId: number) {
    const cur = state.session;
    if (!cur) return;
    const { id, title, url } = cur.view;
    const onCite = host().onCite;
    try {
      const chip = await api.citeSelection(id, excerpt, blockId);
      articles.set(id, { collected: true });
      onCite(chip);
      trackEvent(id, "cite");
    } catch {
      onCite({ kind: "span", article_id: id, title, feed_title: "", url, excerpt, block_id: blockId });
    }
  }

  /** 语言条上的「这个源不再自动翻译」：写入按源覆盖，订阅树随返回值更新。 */
  async function stopFeedTranslation(feedId: number) {
    try {
      const tree = await api.saveFeed({ id: feedId, title: null, url: null, folder_id: null, retention: null, interval: null, auto_translate: "never" });
      client.setQueryData(feedKeys.tree, tree);
      set({ neverFeed: feedId });
    } catch (err) {
      host().notify({ message: formatNotice(i18n.t("autoTranslate.neverFailed", { ns: "reader" }), err) });
    }
  }

  /** 用户切换译文视图；正在划词时等选区收起再切。 */
  function changeMode(mode: TranslateMode) {
    userMode = true;
    if (readerHasSelection()) pendingMode = mode;
    else set({ mode });
  }

  /** 选区收起：补上划词期间点的视图切换。 */
  function flushMode() {
    if (!readerHasSelection() && pendingMode) {
      const mode = pendingMode;
      pendingMode = null;
      set({ mode });
    }
  }

  /** 没手动选过视图时切到这一视图（译文到达、示例译文）。 */
  function suggestMode(mode: TranslateMode) {
    if (!userMode) set({ mode });
  }

  /** 第一块译文到达：切到自动翻译记下的默认视图，否则双语。 */
  function firstTranslation() {
    const auto = state.auto;
    suggestMode(auto && auto.key === readerKey(state.session?.view) ? auto.mode : "bilingual");
  }

  /** 自动翻译接管这次打开；每次打开（按文章与正文版本）只接管一次。 */
  function claimAuto(key: string, mode: TranslateMode) {
    if (state.auto?.key === key) return false;
    set({ auto: { key, mode } });
    return true;
  }

  /** 正文显示后再备下一篇：取只读快照并预热两篇的前几张本地图片，按 J / K 切换时图片直接出现。 */
  function prefetch(shownId: number | undefined, nextId: number | undefined) {
    const cur = state.session;
    if (shownId === undefined || !cur) return;
    warmImages(mediaHrefs(cur.view));
    if (nextId === undefined || cache.has(nextId)) return;
    const ready = prefetched.get(nextId);
    if (ready) { warmImages(mediaHrefs(ready)); return; }
    const timer = window.setTimeout(() => {
      void api.reader(nextId).then((view) => {
        prefetched.set(nextId, view);
        // 只留最近两篇，快速翻页时不堆积。
        for (const id of prefetched.keys()) if (prefetched.size > 2) prefetched.delete(id);
        warmImages(mediaHrefs(view));
      }, () => {});
    }, PREFETCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }

  /** 渐进译文是会话覆盖层；把实际可阅读的数据也记入缓存，重开仍须重新握手。 */
  function remember(view: ReaderView, ticket: ReaderTicket) {
    if (requests.owns(ticket)) cache.write(view, ticket);
  }

  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state,
    current: () => state.session,
    owns,
    owned,
    /** 进入阅读器的那篇：岔路里是岔开之前的那篇。 */
    origin: (current: Session) => returns.origin(current),
    /** 返回路径上的上一层（返回按钮上的标题）。 */
    returnTop: () => returns.top(),
    /** 关闭时交还列表定位的那篇。 */
    listReturn: () => returns.listReturn(state.session),
    /** 改当前这一页的入口（搜索命中位置、收起命中）。 */
    amend(update: (current: Session) => Session | null) {
      const current = state.session;
      const next = current && update(current);
      if (next) setSession(next);
    },
    setView,
    acceptMedia,
    acceptCover,
    openArticle: (id: number, opts?: ReaderOpenOptions) => openArticle(id, opts),
    openWebLink,
    openExtracted,
    openSource,
    openRelated,
    reextract,
    collect,
    back,
    close,
    leave,
    showFeed,
    captureReturn: captureReturnPoint,
    rate,
    rateShown,
    fetchFulltext,
    summarize,
    toggleStar,
    markUnread,
    citeArticle,
    citeSelection,
    stopFeedTranslation,
    dismissNote() {
      const view = state.session?.view;
      if (view) setView(view.id, (cur) => ({ ...cur, translation_note: "" }));
    },
    changeMode,
    flushMode,
    suggestMode,
    firstTranslation,
    claimAuto,
    prefetch,
    remember,
    /** 挂载期间订阅文章状态；返回取消订阅。 */
    attach: () => articles.subscribe(articlesChanged),
    /** 阅读器关闭：在途的打开 / 工具结果都不再属于任何会话。 */
    reset() {
      requests.close();
      returns.reset();
      set({ failure: null, session: null, opening: null, ops: {} });
    },
    dispose() {
      window.clearTimeout(lateTimer);
      lateTimer = undefined;
    },
  };
}

export type ReaderSession = ReturnType<typeof createReaderSession>;
