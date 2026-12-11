import { describe, expect, it } from "vitest";
import {
  captureReturn, createReaderNavigation, readerEntry, readerExit, readerListOwner, returnRootThread, returnsToList, searchSession,
  type ReaderEntry, type ReaderFrame, type ReaderOpenOptions,
} from "./readerNavigation";

type Page = { view: { id: number }; entry: ReaderEntry };
const page = (id: number, options: ReaderOpenOptions = {}, at: Parameters<typeof readerEntry>[1] = {}): Page => ({ view: { id }, entry: readerEntry(options, at) });
const frame = (p: Page): ReaderFrame => ({ id: p.view.id, entry: p.entry });
const thread = { kind: "thread" as const, threadId: 9, title: "Thread" };
const listPage = (id: number) => page(id, { returnToList: true });
const ids = (pages: readonly Page[]) => pages.map(p => p.view.id);
const web = (url: string) => ({ url });
const search = searchSession({ query: "q", results: [1, 2, 3], bodyMatch: false });

/** 进入阅读器后再按入口表岔开：返回栈里放进 `origin`，当前页是 `current`。 */
function onPath(origin: Page[], current: Page) {
  const nav = createReaderNavigation<Page>();
  nav.reset(origin);
  return { nav, current };
}

describe("list entries: focus, column and feeds", () => {
  it.each(["focus", "column", "feeds"] as const)("%s opens start a new path, close to the main view and hand the return to its own list", list => {
    const nav = createReaderNavigation<Page>();
    nav.reset([listPage(1), page(2, { skipNav: true })]);
    const current = listPage(3);
    nav.reset();
    expect(current.entry).toMatchObject({ kind: "list", returnToList: true });
    expect(nav.pages()).toEqual([]);
    expect(nav.back(current)).toEqual({ exit: { to: "main" } });
    expect(nav.listReturn(current)).toBe(3);
    expect(readerListOwner(list, { focus: "focus-session", column: "column-session" })).toBe(list === "feeds" ? null : `${list}-session`);
  });

  it("a reopen of the same article keeps its conversation; another article drops it", () => {
    const first = page(1, { skipNav: true, citationSource: thread });
    expect(page(1, { returnToList: true }, { same: first.entry }).entry).toMatchObject({ kind: "list", from: thread, back: thread });
    expect(page(2, { returnToList: true }).entry).toMatchObject({ from: undefined, back: undefined });
  });

  it("settings and neighbors keep the pager without returning to the list", () => {
    expect(page(1).entry).toEqual({ kind: "list", returnToList: false, from: undefined, back: undefined });
    expect(createReaderNavigation<Page>().listReturn(page(1))).toBeNull();
  });

  it("a failed list open has no layer to withdraw: with nothing on screen the reader closes to the main view", () => {
    const nav = createReaderNavigation<Page>();
    nav.reset();
    expect(nav.back(null)).toEqual({ exit: { to: "main" } });
    expect(nav.listReturn(null)).toBeNull();
  });
});

describe("web links", () => {
  it("stack the page they leave and come back to it", () => {
    const origin = listPage(1);
    const { nav } = onPath([], origin);
    const step = nav.branch({ via: "link", url: "https://a.example" }, origin);
    expect(step).toMatchObject({ kind: "open", failure: "page" });
    expect(ids(nav.pages())).toEqual([1]);
    const shown = page(10, { skipNav: true }, { web: web("https://a.example") });
    expect(shown.entry.kind).toBe("web");
    expect(nav.listReturn(shown)).toBeNull();
    expect(nav.back(shown)).toEqual({ page: origin });
    expect(nav.back(origin)).toEqual({ exit: { to: "main" } });
    expect(readerExit(shown)).toEqual({ to: "main" });
  });

  it("ignore the address already on screen, do not stack retries, and stack nothing the reader no longer holds", () => {
    const shown = page(10, { skipNav: true }, { web: web("https://a.example") });
    const { nav } = onPath([listPage(1)], shown);
    expect(nav.branch({ via: "link", url: "https://a.example" }, shown)).toEqual({ kind: "skip" });
    expect(nav.branch({ via: "link", url: "https://a.example", retry: true }, null)).toMatchObject({ kind: "open" });
    expect(nav.branch({ via: "link", url: "https://b.example" }, null)).toMatchObject({ kind: "open" });
    expect(ids(nav.pages())).toEqual([1]);
  });

  it("unwind to an article already on the path once the link resolves, even through an alias", () => {
    const first = page(10, { skipNav: true }, { web: web("https://a.example") });
    const second = page(11, { skipNav: true }, { web: web("https://b.example") });
    const { nav } = onPath([listPage(1), first], second);
    nav.branch({ via: "link", url: "https://a.example/alias" }, second);
    expect(nav.toward(10)).toEqual({ kind: "unwind", page: first });
    expect(ids(nav.pages())).toEqual([1]);
    expect(nav.toward(99)).toBeNull();
  });

  it("stop on the failure page when they fail: the stacked page stays as its return", () => {
    const origin = listPage(1);
    const { nav } = onPath([], origin);
    const step = nav.branch({ via: "link", url: "https://blocked.example" }, origin);
    expect(step).toMatchObject({ failure: "page" });
    nav.branch({ via: "link", url: "https://blocked.example", retry: true }, null);
    expect(nav.top()).toBe(origin);
    expect(nav.back(null)).toEqual({ page: origin });
  });
});

describe("web extraction", () => {
  it("refreshes the page on screen, unwinds to one on the path, and otherwise stacks the current page", () => {
    const origin = listPage(1);
    const shown = page(10, { skipNav: true }, { web: web("https://a.example") });
    const { nav } = onPath([origin], shown);
    expect(nav.branch({ via: "extracted", id: 10 }, shown)).toEqual({ kind: "refresh" });
    expect(nav.branch({ via: "extracted", id: 11 }, shown)).toMatchObject({ kind: "open", failure: "page" });
    expect(ids(nav.pages())).toEqual([1, 10]);
    expect(nav.branch({ via: "extracted", id: 1 }, page(11, { skipNav: true }, { web: web("https://b.example") }))).toEqual({ kind: "unwind", page: origin });
    expect(nav.pages()).toEqual([]);
  });

  it("does not stack a page the reader no longer holds", () => {
    const nav = createReaderNavigation<Page>();
    expect(nav.branch({ via: "extracted", id: 11 }, null)).toMatchObject({ kind: "open" });
    expect(nav.pages()).toEqual([]);
  });
});

describe("related reading", () => {
  it("stacks the article it leaves without reopening its source view, and returns to it", () => {
    const origin = { ...listPage(1), entry: { ...listPage(1).entry, sourceReturn: true } };
    const { nav } = onPath([], origin);
    expect(nav.branch({ via: "related", id: 3 }, origin)).toMatchObject({ kind: "open", failure: "withdraw" });
    const related = page(3, { skipNav: true, via: "related" });
    expect(related.entry.kind).toBe("related");
    expect(nav.top()?.entry.sourceReturn).toBeUndefined();
    expect(nav.listReturn(related)).toBe(1);
    expect(nav.origin(related).view.id).toBe(1);
    expect(nav.back(related)).toMatchObject({ page: { view: { id: 1 } } });
  });

  it("is not offered inside a detour, for the same article or for a page the reader no longer holds", () => {
    const related = page(3, { skipNav: true, via: "related" });
    const { nav } = onPath([listPage(1)], related);
    expect(nav.branch({ via: "related", id: 4 }, related)).toEqual({ kind: "skip" });
    expect(nav.branch({ via: "related", id: 1 }, listPage(1))).toEqual({ kind: "skip" });
    expect(nav.branch({ via: "related", id: 4 }, null)).toEqual({ kind: "skip" });
    expect(ids(nav.pages())).toEqual([1]);
  });

  it("unwinds to an article already on the path instead of stacking it again", () => {
    const first = listPage(1);
    const { nav } = onPath([first], listPage(2));
    expect(nav.branch({ via: "related", id: 1 }, listPage(2))).toEqual({ kind: "unwind", page: first });
    expect(nav.pages()).toEqual([]);
  });

  it("withdraws its stacked layer when the article fails to open, and only that layer", () => {
    const origin = listPage(1);
    const { nav } = onPath([], origin);
    const step = nav.branch({ via: "related", id: 3 }, origin);
    if (step.kind !== "open") throw new Error("expected an open");
    expect(step.withdraw()).toMatchObject({ view: { id: 1 } });
    expect(nav.pages()).toEqual([]);
    expect(step.withdraw()).toBeNull();
    const again = nav.branch({ via: "related", id: 3 }, origin);
    if (again.kind !== "open") throw new Error("expected an open");
    nav.reset();
    expect(again.withdraw()).toBeNull();
  });
});

describe("the source view", () => {
  it("stacks once on entering, remembers the drawer, and moves inside the detour without stacking", () => {
    const origin = listPage(1);
    const { nav } = onPath([], origin);
    expect(nav.branch({ via: "source", id: 2, sourceView: true }, origin)).toMatchObject({ kind: "open", failure: "withdraw" });
    const detour = page(2, { skipNav: true, via: "source" });
    expect(nav.branch({ via: "source", id: 3, sourceView: true }, detour)).toMatchObject({ kind: "open" });
    expect(ids(nav.pages())).toEqual([1]);
    expect(nav.top()?.entry.sourceReturn).toBe(true);
    expect(nav.listReturn(page(3, { skipNav: true, via: "source" }))).toBe(1);
    expect(nav.back(detour)).toMatchObject({ page: { view: { id: 1 }, entry: { sourceReturn: true } } });
  });

  it("skips the article on screen and unwinds to one already on the path", () => {
    const origin = listPage(1);
    const detour = page(2, { skipNav: true, via: "source" });
    const { nav } = onPath([origin], detour);
    expect(nav.branch({ via: "source", id: 2, sourceView: true }, detour)).toEqual({ kind: "skip" });
    expect(nav.branch({ via: "source", id: 1, sourceView: true }, detour)).toEqual({ kind: "unwind", page: origin });
  });

  it("withdraws the layer it stacked on failure; inside the detour there is nothing to withdraw", () => {
    const origin = listPage(1);
    const { nav } = onPath([], origin);
    const first = nav.branch({ via: "source", id: 2, sourceView: false }, origin);
    if (first.kind !== "open") throw new Error("expected an open");
    expect(first.withdraw()).toMatchObject({ view: { id: 1 }, entry: { sourceReturn: false } });
    nav.reset([origin]);
    const inside = nav.branch({ via: "source", id: 3, sourceView: true }, page(2, { skipNav: true, via: "source" }));
    if (inside.kind !== "open") throw new Error("expected an open");
    expect(inside.withdraw()).toBeNull();
    expect(nav.pages()).toEqual([origin]);
  });
});

describe("citations and conversation resume", () => {
  it("a message entry has no list, keeps its conversation and closes back to it", () => {
    const shown = page(5, { skipNav: true, citationSource: thread });
    expect(shown.entry).toMatchObject({ kind: "loose", from: thread, back: thread });
    expect(readerExit(shown)).toEqual({ to: "thread", threadId: 9 });
    expect(readerExit(page(5, { skipNav: true, citationSource: { kind: "new" } }))).toEqual({ to: "main" });
    expect(readerExit(page(5, { skipNav: true, citationSource: thread, returnThread: null }))).toEqual({ to: "main" });
  });

  it("captures the path without bodies and resumes it with the recorded entries and a fresh conversation link", () => {
    const origin = { ...listPage(1), entry: { ...listPage(1).entry, sourceReturn: true } };
    const shown = page(10, { skipNav: true }, { web: web("https://a.example") });
    const { frame: root, parents, entry } = captureReturn(frame(shown), [frame(origin)]);
    expect(entry).toEqual({ route: { kind: "loose" }, back: null, parents: [frame(origin)] });
    const nav = createReaderNavigation<Page>();
    nav.reset(parents.map(parent => ({ view: { id: parent.id }, entry: parent.entry })));
    const resumed = page(root.id, { citationSource: thread, returnThread: root.entry.back ?? null }, { restored: root.entry });
    expect(resumed.entry).toMatchObject({ kind: "web", from: thread, back: null });
    expect(readerExit(resumed)).toEqual({ to: "main" });
    expect(nav.back(resumed)).toMatchObject({ page: { view: { id: 1 }, entry: { sourceReturn: true } } });
  });

  it("asking the same conversation again keeps the earlier entry: the root adopts it and the path keeps each article once", () => {
    const earlier = captureReturn(frame(listPage(1)), []).entry;
    const fromThread = page(2, { skipNav: true, citationSource: thread });
    const shown = page(3, { skipNav: true }, { web: web("https://a.example") });
    expect(returnRootThread(captureReturn(frame(shown), [frame(fromThread)]).entry)).toEqual(thread);
    const merged = captureReturn(frame(shown), [frame(fromThread)], earlier);
    expect(merged.parents.map(p => p.id)).toEqual([2]);
    expect(merged.parents[0].entry).toMatchObject({ kind: "list", returnToList: true, from: thread, back: null });
    expect(merged.frame.entry.kind).toBe("web");
    const looped = captureReturn(frame(page(4, { skipNav: true })), [frame(fromThread)], captureReturn(frame(listPage(1)), [frame(page(4))]).entry);
    expect(looped.parents).toEqual([]);
    expect(looped.frame).toEqual(frame(page(4)));
    expect(returnRootThread(merged.entry)).toBeNull();
  });
});

describe("search and the article drawer", () => {
  it("a search entry closes back to the search at the article being read, unless it belongs to a conversation", () => {
    const shown = page(2, { skipNav: true, search: { query: "q", results: [1, 2, 3], bodyMatch: false } }, { search });
    expect(shown.entry).toMatchObject({ kind: "search", search: { results: [1, 2, 3] } });
    const nav = createReaderNavigation<Page>();
    expect(nav.back(shown)).toEqual({ exit: { to: "search", articleId: 2 } });
    const reopened = page(2, { skipNav: true }, { search, same: page(2, { skipNav: true, citationSource: thread }).entry });
    expect(readerExit(reopened)).toEqual({ to: "thread", threadId: 9 });
    expect(nav.listReturn(shown)).toBeNull();
  });

  it("the drawer starts a new path from a detour and keeps the origin's list return", () => {
    const origin = listPage(1);
    const related = page(3, { skipNav: true, via: "related" });
    const { nav } = onPath([origin], related);
    const drawer = page(2, { via: "drawer", returnToList: returnsToList(nav.origin(related).entry) });
    nav.reset();
    expect(drawer.entry).toMatchObject({ kind: "list", returnToList: true });
    expect(nav.back(drawer)).toEqual({ exit: { to: "main" } });
    expect(nav.listReturn(drawer)).toBe(2);
  });
});
