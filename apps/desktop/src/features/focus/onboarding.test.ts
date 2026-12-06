import { describe, expect, it } from "vitest";
import type { FeedTree, FeedView, PresetView, ProviderView } from "../../lib/api";
import { MANUAL_FEED_URL } from "../../lib/feedNames";
import { firstFetchBatch, firstFetchProgress, hasSavedPages, setupItems, subscriptions } from "./onboarding";

const feed = (id: number, patch: Partial<FeedView> = {}): FeedView => ({
  id, title: `Feed ${id}`, url: `https://feed${id}.example/rss`, icon_href: "", error: null, noisy: false, folder_id: 0,
  retention_days: null, interval_minutes: null, last_fetched_at: null, next_fetch_at: null, limited_until: null,
  health: null, position: id, empty: false, ...patch,
});
const fetched = (id: number) => feed(id, { last_fetched_at: 1 });
const failed = (id: number) => feed(id, { error: { code: "feed_timeout", detail: "timed out" } as FeedView["error"] });
const limited = (id: number) => feed(id, { limited_until: Date.now() + 60_000 });

describe("first fetch progress", () => {
  it("counts only this round of never-fetched feeds and treats failures and rate limits as done", () => {
    const start = [fetched(1), feed(2), feed(3), limited(5)];
    const batch = firstFetchBatch([], start);
    expect(batch).toEqual([2, 3]);
    expect(firstFetchProgress(batch, start)).toEqual({ done: 0, total: 2 });
    const later = [fetched(1), limited(2), failed(3), feed(4)];
    const next = firstFetchBatch(batch, later);
    expect(next).toEqual([2, 3, 4]);
    expect(firstFetchProgress(next, later)).toEqual({ done: 2, total: 3 });
  });

  it("drops unsubscribed feeds, keeps the same array while nothing changes and ends when all are done", () => {
    const batch = firstFetchBatch([], [feed(1), feed(2)]);
    expect(firstFetchBatch(batch, [feed(1), feed(2)])).toBe(batch);
    expect(firstFetchBatch(batch, [feed(2)])).toEqual([2]);
    const done = firstFetchBatch(batch, [fetched(1), fetched(2)]);
    expect(done).toEqual([]);
    expect(firstFetchProgress(done, [fetched(1), fetched(2)])).toBeNull();
  });
});

describe("setup checklist", () => {
  const preset = (installed: boolean): PresetView => ({ id: "ads", name: "", description: "", rule_count: 1, enabled_count: installed ? 1 : 0, installed, polarity: "dislike" });
  it("derives every item from existing data", () => {
    expect(setupItems({ feeds: 0 }).map((item) => item.done)).toEqual([false, false, false]);
    expect(setupItems({ feeds: 2, presets: [preset(false), preset(true)], providers: [{} as ProviderView] }).map((item) => item.done)).toEqual([true, true, true]);
    expect(setupItems({ feeds: 1, presets: [preset(false)], providers: [] }).map((item) => item.done)).toEqual([true, false, false]);
  });

  it("does not count the manual collection feed as a subscription and detects saved pages separately", () => {
    const emptyManual: FeedTree = {
      folders: [{ id: 1, name: "F", label: "F", indent: 0, position: 0, feeds: [feed(2)] }],
      uncategorized: [feed(1, { url: MANUAL_FEED_URL, empty: true })],
      folder_combo: [],
    };
    const nonEmptyManual: FeedTree = {
      folders: [],
      uncategorized: [feed(1, { url: MANUAL_FEED_URL, empty: false })],
      folder_combo: [],
    };
    expect(subscriptions(emptyManual).map((item) => item.id)).toEqual([2]);
    expect(subscriptions(undefined)).toEqual([]);
    expect(hasSavedPages(emptyManual)).toBe(false);
    expect(hasSavedPages(nonEmptyManual)).toBe(true);
    expect(hasSavedPages(undefined)).toBe(false);
  });
});
