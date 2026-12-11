import { api, type SearchHitBlocksView } from "../../lib/api";
import { searchOf, searchSession, type ReaderSearchOpen, type SearchSession } from "./readerNavigation";
import type { ReaderTicket } from "./readerRequests";
import type { ReaderSession, Session } from "./readerSession";

/** 正文命中段导航：第几处（零起）、共几处，以及当前那一块。 */
export type ReaderSearchHits = { blockIds: number[]; index: number; blockId: number };

/** 这一页的命中段：只在正文版本与取命中段时一致时生效，否则按阅读位置规则打开，不跳。 */
export function searchHitsOf(session: Session | null): ReaderSearchHits | null {
  const search = session ? searchOf(session.entry) : undefined;
  const hits = search?.hits;
  if (!session || !search || !hits || hits.sourceHash !== session.view.source_hash || hits.blockIds.length === 0) return null;
  const index = Math.min(search.index, hits.blockIds.length - 1);
  return { blockIds: hits.blockIds, index, blockId: hits.blockIds[index] };
}

/**
 * 搜索命中：从搜索打开时与正文并行取命中段、在命中段之间跳转与收起，以及按搜索结果走上下篇。
 * 搜索上下文随页记在会话入口里（`entry.search`），这里只改它。
 */
export function createReaderSearch(session: ReaderSession) {
  // 阅读器自己取的命中段可能先于文章到达，先存着，显示这次打开时再用。
  let early: { ticket: ReaderTicket; blocks: SearchHitBlocksView } | null = null;

  /** 改当前会话的搜索上下文（命中段位置、收起命中）。 */
  const update = (change: (search: SearchSession, current: Session) => SearchSession | null) => session.amend(current => {
    const entry = current.entry;
    const search = entry.kind === "search" ? change(entry.search, current) : null;
    return entry.kind === "search" && search ? { ...current, entry: { ...entry, search } } : null;
  });

  return {
    /** 和打开并行取命中段；到达时这次打开仍是当前会话才生效。 */
    fetch(ticket: ReaderTicket, id: number, search: ReaderSearchOpen) {
      early = null;
      void api.searchHitBlocks(id, search.query).then((blocks) => {
        if (!session.owns(ticket)) return;
        const current = session.current();
        if (current?.ticket !== ticket) { early = { ticket, blocks }; return; }
        if (current.entry.kind !== "search") return;
        session.amend(cur => cur === current ? { ...cur, entry: { ...current.entry, search: searchSession({ ...search, blocks }) } } : null);
      }, () => {});
    },
    /** 显示搜索打开的一页：命中段先到了就带上。 */
    sessionFor(ticket: ReaderTicket, search: ReaderSearchOpen): SearchSession {
      return searchSession(early?.ticket === ticket && !search.blocks ? { ...search, blocks: early.blocks } : search);
    },
    /** 在命中段之间循环跳转。 */
    step(dir: -1 | 1) {
      update((search, current) => {
        const hits = search.hits;
        if (!hits || hits.sourceHash !== current.view.source_hash || hits.blockIds.length === 0) return null;
        const total = hits.blockIds.length;
        return { ...search, index: (search.index + dir + total) % total };
      });
    },
    dismiss() {
      update(search => search.hits ? { ...search, hits: undefined } : null);
    },
    /** 从搜索打开：上下篇按搜索结果顺序，邻篇同样打开到它的命中段。 */
    async neighbor(current: Session, search: SearchSession, dir: -1 | 1) {
      const { results, query } = search;
      const nextId = results[results.indexOf(current.view.id) + dir];
      if (nextId !== undefined) await session.openArticle(nextId, { skipNav: true, search: { query, results, resultRows: search.resultRows, bodyMatch: true } });
    },
  };
}

export type ReaderSearch = ReturnType<typeof createReaderSearch>;
