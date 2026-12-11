import { describe, expect, it, vi } from "vitest";
import { createShellNavigation, initialShellNav, shellNavReducer, type ShellNavAction, type ShellNavState } from "./shellNavigation";

const run = (...actions: ShellNavAction[]) => actions.reduce(shellNavReducer, initialShellNav);

describe("main views and keep-alive", () => {
  it("starts on focus with only focus mounted and keeps every visited view", () => {
    expect(initialShellNav.view).toBe("focus");
    expect([...initialShellNav.visited]).toEqual(["focus"]);
    const state = run({ type: "view", view: "digest" }, { type: "view", view: "focus" }, { type: "view", view: "chat" });
    expect(state.view).toBe("chat");
    expect([...state.visited].sort()).toEqual(["chat", "digest", "focus"]);
  });

  it("remembers where feeds was entered from and never overwrites it from inside feeds", () => {
    const inFeeds = run({ type: "view", view: "digest" }, { type: "view", view: "feeds" });
    expect(inFeeds.feedsReturn).toBe("digest");
    // 已在订阅里再次进入订阅（例如阅读器「去这个源」）：返回目标不变。
    expect(shellNavReducer(inFeeds, { type: "view", view: "feeds" })).toBe(inFeeds);
    expect(shellNavReducer(inFeeds, { type: "showFeed" }).feedsReturn).toBe("digest");
    // 返回按钮与 Esc 都切到 feedsReturn；离开订阅不改它。
    const back = shellNavReducer(inFeeds, { type: "view", view: inFeeds.feedsReturn });
    expect(back.view).toBe("digest");
    expect(back.feedsReturn).toBe("digest");
    expect(shellNavReducer(run({ type: "view", view: "chat" }), { type: "view", view: "feeds" }).feedsReturn).toBe("chat");
  });

  it("keeps the same snapshot when nothing changes", () => {
    expect(shellNavReducer(initialShellNav, { type: "view", view: "focus" })).toBe(initialShellNav);
    expect(shellNavReducer(initialShellNav, { type: "readerList", list: "focus" })).toBe(initialShellNav);
    expect(shellNavReducer(initialShellNav, { type: "closeSearch" })).toBe(initialShellNav);
    expect(shellNavReducer(initialShellNav, { type: "columnGone" })).toBe(initialShellNav);
  });
});

describe("columns", () => {
  it("opens a column and only falls back to focus when the gone column is on screen", () => {
    const open = run({ type: "openColumn", columnId: "folder:1" });
    expect(open).toMatchObject({ view: "column", columnId: "folder:1" });
    expect(open.visited.has("column")).toBe(true);
    expect(shellNavReducer(open, { type: "columnGone" })).toMatchObject({ view: "focus", columnId: null });
    const elsewhere = shellNavReducer(open, { type: "view", view: "digest" });
    expect(shellNavReducer(elsewhere, { type: "columnGone" })).toMatchObject({ view: "digest", columnId: null });
  });
});

describe("chat selection generation", () => {
  it("bumps the generation on every selection and keeps the draft context", () => {
    const state = run({ type: "selectChat", threadId: 0, context: "digest:3" });
    expect(state).toMatchObject({ view: "chat", threadId: 0, newChatContext: "digest:3", selection: 1 });
    expect(shellNavReducer(state, { type: "selectChat", threadId: 7 })).toMatchObject({ threadId: 7, newChatContext: "chat", selection: 2 });
  });

  it("drops a late accepted thread id once the user picked another thread", () => {
    const nav = createShellNavigation();
    const sending = nav.selectChat(0);
    nav.acceptThread(sending, 41);
    expect(nav.getSnapshot().threadId).toBe(41);
    const ticket = nav.selection();
    nav.selectChat(9);
    nav.acceptThread(ticket, 42);
    expect(nav.getSnapshot().threadId).toBe(9);
  });

  it("follows a sent message to chat only while neither the selection nor the view moved", () => {
    const fromDigest = run({ type: "view", view: "digest" });
    expect(shellNavReducer(fromDigest, { type: "followToChat", selection: 0, from: "digest" }).view).toBe("chat");
    expect(shellNavReducer(fromDigest, { type: "followToChat", selection: 0, from: "focus" })).toBe(fromDigest);
    const moved = shellNavReducer(fromDigest, { type: "selectChat", threadId: 3 });
    expect(shellNavReducer(moved, { type: "followToChat", selection: 0, from: "chat" })).toBe(moved);
  });
});

describe("search keep-alive and reader exits", () => {
  const away = (): ShellNavState => run({ type: "openSearch", reading: null }, { type: "openedFromSearch" }, { type: "closeSearch" }, { type: "openedFromSearch" });

  it("reopens search on the article being read only while a search-opened article is still open", () => {
    const nav = createShellNavigation();
    nav.setReading(5);
    nav.openSearch();
    expect(nav.getSnapshot().search).toEqual({ open: true, away: false, returnId: null });
    nav.openedFromSearch();
    nav.setReading(8);
    nav.openSearch();
    expect(nav.getSnapshot().search).toEqual({ open: true, away: true, returnId: 8 });
    nav.closeSearch();
    expect(nav.getSnapshot().search).toEqual({ open: false, away: false, returnId: 8 });
  });

  it("does not render again when only the article being read changes", () => {
    const nav = createShellNavigation();
    const listener = vi.fn();
    nav.subscribe(listener);
    nav.setReading(3);
    expect(listener).not.toHaveBeenCalled();
  });

  it("returns to search, to a thread or stays on the main view", () => {
    const state = away();
    expect(shellNavReducer(state, { type: "leaveReader", exit: { to: "search", articleId: 4 } }).search).toEqual({ open: true, away: false, returnId: 4 });
    // 不是从搜索打开的：回到搜索不生效。
    expect(shellNavReducer(initialShellNav, { type: "leaveReader", exit: { to: "search", articleId: 4 } })).toBe(initialShellNav);
    expect(shellNavReducer(state, { type: "leaveReader", exit: { to: "main" } })).toMatchObject({ view: "focus", search: { away: false } });
    const sameThread = shellNavReducer(run({ type: "selectChat", threadId: 6 }, { type: "view", view: "focus" }), { type: "leaveReader", exit: { to: "thread", threadId: 6 } });
    expect(sameThread).toMatchObject({ view: "chat", threadId: 6, selection: 1 });
    const newThread = shellNavReducer(run({ type: "view", view: "digest" }), { type: "leaveReader", exit: { to: "thread", threadId: 0 } });
    expect(newThread).toMatchObject({ view: "chat", threadId: 0, selection: 0 });
    const other = shellNavReducer(state, { type: "leaveReader", exit: { to: "thread", threadId: 11 } });
    expect(other).toMatchObject({ view: "chat", threadId: 11, newChatContext: "chat", selection: 1, search: { away: false } });
  });

  it("go-to-source drops the search return and lands on feeds", () => {
    expect(shellNavReducer(away(), { type: "showFeed" })).toMatchObject({ view: "feeds", feedsReturn: "focus", search: { away: false } });
  });
});

describe("shell location capture and restore", () => {
  it("restores every captured field of the shell", () => {
    const nav = createShellNavigation();
    nav.selectChat(0, "digest:2");
    nav.chooseReaderList("feeds");
    nav.openedFromSearch();
    const location = nav.capture();
    expect(location).toEqual({ view: "chat", threadId: 0, context: "digest:2", list: "feeds", search: true });
    nav.setView("focus");
    nav.chooseReaderList("column");
    nav.closeSearch();
    nav.restore(location);
    expect(nav.capture()).toEqual(location);
    nav.restore({ view: "column", threadId: 0, context: "chat", list: "column", search: false });
    expect(nav.getSnapshot()).toMatchObject({ view: "column", readerList: "column", search: { away: false } });
  });

  it("restoring a thread location starts a new selection", () => {
    const state = run({ type: "restore", location: { view: "chat", threadId: 4, context: "chat", list: "focus", search: false } });
    expect(state).toMatchObject({ view: "chat", threadId: 4, selection: 1 });
  });
});
