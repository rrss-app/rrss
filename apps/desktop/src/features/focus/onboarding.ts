import { useState } from "react";
import type { FeedTree, FeedView, PresetView, ProviderView } from "../../lib/api";
import { MANUAL_FEED_URL } from "../../lib/feedNames";

/** 订阅：手动收录的网页文章挂在一个内部源上，不算订阅。 */
export function subscriptions(tree: FeedTree | undefined): FeedView[] {
  if (!tree) return [];
  return [...tree.uncategorized, ...tree.folders.flatMap((folder) => folder.feeds)].filter((feed) => feed.url !== MANUAL_FEED_URL);
}

/** 是否有手动收录的网页文章：哪怕没有 RSS 订阅，也不能因此切去空库欢迎页把顶栏藏掉。 */
export function hasSavedPages(tree: FeedTree | undefined): boolean {
  if (!tree) return false;
  return [...tree.uncategorized, ...tree.folders.flatMap((folder) => folder.feeds)]
    .some((feed) => feed.url === MANUAL_FEED_URL && !feed.empty);
}

/** 还没抓完第一次：从没抓到过、没有失败记录、也没被站点限流延期。失败与限流不卡住横幅，照常在订阅栏提示。 */
export const firstFetchPending = (feed: FeedView) =>
  feed.last_fetched_at === null && feed.error === null && feed.limited_until === null;

const NONE: readonly number[] = [];

/**
 * 这一轮首次抓取的源：只要还有没抓完的源，就把它们并进这一轮（中途再订阅的也算），退订的移出；
 * 全部抓完后清空，下一次订阅重新计数。总数只算这一轮的源，已有的源不进分母。
 */
export function firstFetchBatch(previous: readonly number[], feeds: FeedView[]): readonly number[] {
  const pending = feeds.filter(firstFetchPending).map((feed) => feed.id);
  if (!pending.length) return NONE;
  const live = new Set(feeds.map((feed) => feed.id));
  const next = [...new Set([...previous.filter((id) => live.has(id)), ...pending])];
  return next.length === previous.length && next.every((id, index) => id === previous[index]) ? previous : next;
}

export type FirstFetch = { done: number; total: number };

export function firstFetchProgress(batch: readonly number[], feeds: FeedView[]): FirstFetch | null {
  if (!batch.length) return null;
  const pending = new Set(feeds.filter(firstFetchPending).map((feed) => feed.id));
  return { done: batch.filter((id) => !pending.has(id)).length, total: batch.length };
}

/** 首次抓取进度：由订阅列表推出，不另存状态。离线暂停抓取时不显示转圈横幅。 */
export function useFirstFetch(feeds: FeedView[], paused = false): FirstFetch | null {
  const [batch, setBatch] = useState(NONE);
  const next = firstFetchBatch(batch, feeds);
  // 渲染时就推进这一轮的成员，进度和列表在同一次提交里更新。
  if (next !== batch) setBatch(next);
  return paused ? null : firstFetchProgress(next, feeds);
}

export type SetupItemId = "feeds" | "presets" | "model";
export type SetupItem = { id: SetupItemId; done: boolean };

/**
 * 起步清单三项，都可跳过、不分先后；完成状态全部从现有数据推出，不另存「已完成」。
 * 还没读到的数据按未完成算，读到后再打勾。
 */
export function setupItems({ feeds, presets, providers }: { feeds: number; presets?: PresetView[]; providers?: ProviderView[] }): SetupItem[] {
  return [
    { id: "feeds", done: feeds > 0 },
    { id: "presets", done: !!presets?.some((preset) => preset.installed) },
    { id: "model", done: !!providers?.length },
  ];
}
