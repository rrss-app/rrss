import { StrictMode, createRef } from "react";
import { act } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, openExternal, type DiscoveredFeed, type DiscoverFeedsResult, type FeedTree } from "../../lib/api";
import { i18n } from "../../i18n";
import { createReactHarness } from "../../test/react";
import { deferred } from "../../test/deferred";
import { AddFeedDialog } from "./AddFeedDialog";
import { AddFeedPanel } from "./AddFeedPanel";
import { discoverUrl } from "./addFeed";

vi.mock("../../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api")>();
  return {
    ...actual,
    openExternal: vi.fn(),
    api: { ...actual.api, feeds: vi.fn(), discoverFeeds: vi.fn(), cancelDiscoverFeeds: vi.fn(), addFeed: vi.fn(), createFolder: vi.fn(), moveTreeItems: vi.fn(), importOpml: vi.fn() },
  };
});

const harness = createReactHarness();
let client: QueryClient;
const TREE: FeedTree = { folders: [{ id: 3, name: "Reading", label: "Reading", indent: 0, position: 0, feeds: [] }], uncategorized: [], folder_combo: [] };
const label = (key: string, options?: Record<string, unknown>) => String(i18n.t(key as never, { ns: "feeds", ...options }));
const candidate = (url: string, patch: Partial<DiscoveredFeed> = {}): DiscoveredFeed => ({
  url, title: url.replace(/^https:\/\//, ""), feed_type: "rss", updated_at: null, entry_count: 5, sample_titles: ["A sample title"], subscribed: false, ...patch,
});

function mount(props: Partial<Parameters<typeof AddFeedPanel>[0]> = {}) {
  const onDone = vi.fn();
  const onComplete = vi.fn();
  const onChanged = vi.fn();
  const view = harness.mount(<QueryClientProvider client={client}>
    <AddFeedPanel variant="dialog" onDone={onDone} onComplete={onComplete} onChanged={onChanged} {...props} />
  </QueryClientProvider>);
  return { ...view, onDone, onComplete, onChanged };
}
function type(el: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const input = (host: HTMLElement) => host.querySelector<HTMLInputElement>(`input[aria-label="${label("addFeed.urlAria")}"]`)!;
async function find(host: HTMLElement, url: string) {
  type(input(host), url);
  act(() => host.querySelector<HTMLFormElement>("form")!.requestSubmit());
  await harness.flush();
}
const boxes = (host: HTMLElement) => [...host.querySelectorAll<HTMLInputElement>(".add-feed-cand input[type=checkbox]")];

describe("AddFeedPanel", () => {
  beforeEach(() => {
    client = new QueryClient();
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    notifyManager.setScheduler(queueMicrotask);
    vi.mocked(api.feeds).mockResolvedValue(structuredClone(TREE));
    vi.mocked(api.cancelDiscoverFeeds).mockResolvedValue({ kind: "cancelled" });
    vi.mocked(openExternal).mockResolvedValue(undefined);
  });
  afterEach(() => {
    harness.cleanup();
    client.clear();
    notifyManager.setScheduler((callback) => setTimeout(callback, 0));
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  it("normalizes bare domains to https while leaving non-http schemes untouched", () => {
    expect(discoverUrl("notes.example")).toBe("https://notes.example");
    expect(discoverUrl("notes.example:8443/rss")).toBe("https://notes.example:8443/rss");
    expect(discoverUrl("http://notes.example/feed")).toBe("http://notes.example/feed");
    expect(discoverUrl("ftp://notes.example/feed")).toBe("ftp://notes.example/feed");
    expect(discoverUrl("mailto:editor@notes.example")).toBe("mailto:editor@notes.example");
  });

  it("explains every result code and retries or opens the searched url even after editing the input", async () => {
    const outcomes: Array<[string, () => Promise<DiscoverFeedsResult>]> = [
      ["page_unavailable", () => Promise.reject({ kind: "page_unavailable" })],
      ["site_protection", () => Promise.reject({ kind: "site_protection" })],
      ["no_feed", () => Promise.reject({ kind: "no_feed" })],
      ["rsshub_available", () => Promise.resolve({ kind: "rsshub_available" })],
    ];
    const onNetworkSettings = vi.fn();
    const { host } = mount({ onNetworkSettings });
    for (const [code, reply] of outcomes) {
      vi.mocked(api.discoverFeeds).mockImplementationOnce(reply);
      await find(host, "https://site.example");
      const note = host.querySelector(`[data-outcome="${code}"]`);
      expect(note, code).not.toBeNull();
      expect(note!.getAttribute("role")).toBe("alert");
    }
    vi.mocked(api.discoverFeeds).mockRejectedValueOnce({ kind: "site_protection" });
    await find(host, "locked.example");
    type(input(host), "");
    act(() => host.querySelector<HTMLButtonElement>("[data-outcome] .add-feed-note-actions button")!.click());
    expect(openExternal).toHaveBeenCalledWith("https://locked.example");

    vi.mocked(api.discoverFeeds).mockRejectedValueOnce({ kind: "page_unavailable" });
    await find(host, "site.example");
    const actions = [...host.querySelectorAll<HTMLButtonElement>("[data-outcome] .add-feed-note-actions button")];
    expect(actions).toHaveLength(2);
    act(() => actions[1].click());
    expect(onNetworkSettings).toHaveBeenCalledTimes(1);
    type(input(host), "other.example");
    vi.mocked(api.discoverFeeds).mockResolvedValueOnce({ kind: "cancelled" });
    act(() => actions[0].click());
    await harness.flush();
    expect(host.querySelector("[data-outcome]")).toBeNull();
    expect(api.discoverFeeds).toHaveBeenLastCalledWith(expect.any(String), "https://site.example");
  });

  it("subscribes the picked candidates into a new folder via Enter and keeps subscribed ones out", async () => {
    vi.mocked(api.discoverFeeds).mockResolvedValue({ kind: "candidates", candidates: [
      candidate("https://notes.example/old.xml", { subscribed: true }),
      candidate("https://notes.example/feed.xml"),
      candidate("https://notes.example/comments.xml"),
    ] });
    vi.mocked(api.addFeed).mockResolvedValueOnce({ id: 7, notice: { code: "fetching", params: {} } })
      .mockResolvedValueOnce({ id: 8, notice: { code: "fetching", params: {} } });
    vi.mocked(api.createFolder).mockResolvedValue(9);
    vi.mocked(api.moveTreeItems).mockResolvedValue([]);
    const { host, onDone, onComplete, onChanged } = mount();
    await find(host, "notes.example");
    expect(api.discoverFeeds).toHaveBeenCalledWith(expect.any(String), "https://notes.example");
    const [old, first, second] = boxes(host);
    expect(old.disabled && old.checked).toBe(true);
    expect(first.checked).toBe(true);
    expect(second.checked).toBe(false);
    act(() => second.click());
    const subscribe = host.querySelector<HTMLButtonElement>("[data-testid=add-feed-subscribe]")!;
    expect(subscribe.textContent).toBe(label("addFeed.subscribeMany", { count: 2 }));
    act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="${label("addFeed.folder.aria")}"]`)!.click());
    const create = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitemradio"]')].at(-1)!;
    act(() => create.click());
    const folderInput = host.querySelector<HTMLInputElement>(".add-feed-folder-name")!;
    type(folderInput, "Engineering");
    act(() => {
      folderInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await harness.flush();
    expect(vi.mocked(api.addFeed).mock.calls.map(([url]) => url)).toEqual(["https://notes.example/feed.xml", "https://notes.example/comments.xml"]);
    expect(api.createFolder).toHaveBeenCalledWith("Engineering");
    expect(api.moveTreeItems).toHaveBeenCalledWith(["feed:7", "feed:8"], 9, null);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ folders: expect.any(Array) }));
  });

  it("keeps AddFeedDialog open on partial or folder failure and reuses the created folder on retry", async () => {
    vi.mocked(api.discoverFeeds).mockResolvedValue({ kind: "candidates", candidates: [candidate("https://a.example/rss"), candidate("https://b.example/rss")] });
    vi.mocked(api.addFeed)
      .mockResolvedValueOnce({ id: 7, notice: { code: "fetching", params: {} } })
      .mockRejectedValueOnce({ code: "feed_exists", detail: "already subscribed" })
      .mockResolvedValueOnce({ id: 8, notice: { code: "fetching", params: {} } });
    vi.mocked(api.createFolder).mockResolvedValue(9);
    vi.mocked(api.moveTreeItems).mockResolvedValue([]);
    vi.mocked(api.feeds)
      .mockResolvedValueOnce(structuredClone(TREE))
      .mockResolvedValue({ ...structuredClone(TREE), folders: [...TREE.folders, { id: 9, name: "Engineering", label: "Engineering", indent: 0, position: 1, feeds: [] }] });
    const onClose = vi.fn();
    const onDone = vi.fn();
    const { host } = harness.mount(<QueryClientProvider client={client}>
      <AddFeedDialog rootRef={createRef()} inert={false} active onClose={onClose} onDone={onDone} onChanged={() => {}} />
    </QueryClientProvider>);
    await find(host, "a.example");
    act(() => boxes(host)[1].click());
    act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="${label("addFeed.folder.aria")}"]`)!.click());
    act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitemradio"]')].at(-1)!.click());
    type(host.querySelector<HTMLInputElement>(".add-feed-folder-name")!, "Engineering");
    act(() => host.querySelector<HTMLButtonElement>("[data-testid=add-feed-subscribe]")!.click());
    await harness.flush();

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector(".add-feed-problem")?.querySelectorAll("li")).toHaveLength(1);
    const [done, failed] = boxes(host);
    expect(done.disabled).toBe(true);
    expect(failed.checked && !failed.disabled).toBe(true);
    expect(host.querySelector(".add-feed-folder-name")).toBeNull();

    // 重试剩下的失败源：复用刚建好的文件夹 9，不重复建文件夹，这次全部成功才关闭弹层。
    act(() => host.querySelector<HTMLButtonElement>("[data-testid=add-feed-subscribe]")!.click());
    await harness.flush();
    expect(api.createFolder).toHaveBeenCalledTimes(1);
    expect(api.moveTreeItems).toHaveBeenLastCalledWith(["feed:8"], 9, null);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps AddFeedDialog open when moving into a folder fails, and closes on scrim mousedown", async () => {
    vi.mocked(api.discoverFeeds).mockResolvedValue({ kind: "candidates", candidates: [candidate("https://a.example/rss")] });
    vi.mocked(api.addFeed).mockResolvedValueOnce({ id: 7, notice: { code: "fetching", params: {} } });
    vi.mocked(api.moveTreeItems).mockRejectedValueOnce(new Error("folder missing"));
    const onClose = vi.fn();
    const onDone = vi.fn();
    const { host } = harness.mount(<QueryClientProvider client={client}>
      <AddFeedDialog rootRef={createRef()} inert={false} active onClose={onClose} onDone={onDone} onChanged={() => {}} />
    </QueryClientProvider>);
    await find(host, "a.example");
    act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="${label("addFeed.folder.aria")}"]`)!.click());
    act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitemradio"]')][1].click());
    act(() => host.querySelector<HTMLButtonElement>("[data-testid=add-feed-subscribe]")!.click());
    await harness.flush();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector(".add-feed-problem")).not.toBeNull();

    act(() => {
      host.querySelector(".add-feed-dialog")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      host.querySelector(".settings-dialog-scrim")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("cancels the running search and ignores a late result", async () => {
    const pending = deferred<DiscoverFeedsResult>();
    vi.mocked(api.discoverFeeds).mockReturnValueOnce(pending.promise);
    const { host } = mount();
    await find(host, "slow.example");
    expect(host.querySelector(".add-feed-finding")).not.toBeNull();
    act(() => host.querySelector<HTMLButtonElement>(".add-feed-finding button")!.click());
    expect(api.cancelDiscoverFeeds).toHaveBeenCalledWith(vi.mocked(api.discoverFeeds).mock.calls[0][0]);
    pending.resolve({ kind: "candidates", candidates: [candidate("https://slow.example/rss")] });
    await harness.flush();
    expect(host.querySelector(".add-feed-finding")).toBeNull();
    expect(boxes(host)).toHaveLength(0);
  });

  it("completes initialQuery discovery under StrictMode without self-cancelling", async () => {
    const first = deferred<DiscoverFeedsResult>();
    const second = deferred<DiscoverFeedsResult>();
    vi.mocked(api.discoverFeeds)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { host } = harness.mount(<StrictMode>
      <QueryClientProvider client={client}>
        <AddFeedPanel variant="dialog" initialQuery="given.example/rss" onDone={() => {}} onChanged={() => {}} />
      </QueryClientProvider>
    </StrictMode>);
    await harness.flush();
    expect(api.discoverFeeds).toHaveBeenCalledTimes(2);
    const [firstId] = vi.mocked(api.discoverFeeds).mock.calls[0];
    const [secondId, secondUrl] = vi.mocked(api.discoverFeeds).mock.calls[1];
    expect(secondId).not.toBe(firstId);
    expect(secondUrl).toBe("https://given.example/rss");
    expect(api.cancelDiscoverFeeds).toHaveBeenCalledWith(firstId);
    expect(api.cancelDiscoverFeeds).not.toHaveBeenCalledWith(secondId);
    second.resolve({ kind: "candidates", candidates: [candidate("https://given.example/rss")] });
    await harness.flush();
    expect(host.querySelector(".add-feed-found-head b")).not.toBeNull();
    expect(boxes(host)[0].checked).toBe(true);
  });

  it("reports empty, folderless, and foldered OPML imports cleanly", async () => {
    const { host, onDone, onComplete } = mount();
    const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const pick = async (reply: { imported: number; folders: number; skipped_same_url: number; skipped_invalid: number }) => {
      vi.mocked(api.importOpml).mockResolvedValueOnce(reply);
      const file = Object.assign(new File(["<opml/>"], "feeds.opml", { type: "text/xml" }), { text: async () => "<opml/>" });
      Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
      act(() => { fileInput.dispatchEvent(new Event("change", { bubbles: true })); });
      await harness.flush();
    };
    await pick({ imported: 0, folders: 0, skipped_same_url: 0, skipped_invalid: 0 });
    expect(onDone).toHaveBeenLastCalledWith(label("addFeed.opml.empty"));
    await pick({ imported: 2, folders: 0, skipped_same_url: 0, skipped_invalid: 0 });
    expect(onDone).toHaveBeenLastCalledWith(label("addFeed.opml.done", { count: 2, foldersPart: "" }));
    await pick({ imported: 3, folders: 1, skipped_same_url: 1, skipped_invalid: 0 });
    expect(onDone).toHaveBeenLastCalledWith(label("addFeed.opml.doneSkipped", {
      count: 3, foldersPart: label("addFeed.opml.folders", { count: 1 }), skipped: 1,
    }));
    expect(onComplete).toHaveBeenCalledTimes(3);
  });
});
