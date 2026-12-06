import { useCallback, useEffect, useRef, useState } from "react";
import { api, discoverError, type AddFeedNotice, type DiscoveredFeed, type DiscoverFeedsError } from "../../lib/api";
import { formatError } from "../../lib/errors";
import { i18n } from "../../i18n";

/** 查找结束时的说明码：后端的三种错误、RSSHub 提示，或宿主出错（`failed`，带原错误）。 */
export type DiscoverOutcome = DiscoverFeedsError["kind"] | "rsshub_available" | "failed";

export type DiscoveryState =
  | { phase: "idle" }
  | { phase: "searching"; host: string; url: string }
  | { phase: "cancelled" }
  | { phase: "found"; host: string; url: string; direct: boolean; candidates: DiscoveredFeed[] }
  | { phase: "outcome"; host: string; url: string; code: DiscoverOutcome; error?: unknown };

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const newRequestId = () => `add-feed-${Math.random().toString(36).slice(2)}`;

/** 没写协议时补 https://，与后端源发现一致；写了非 http(s) 协议的保留原样由后端拒绝。 */
export function discoverUrl(input: string): string {
  const raw = input.trim();
  if (!raw || HAS_SCHEME.test(raw)) return raw;
  const authority = raw.split(/[/?#]/, 1)[0] ?? "";
  const colon = authority.indexOf(":");
  if (colon >= 0) {
    const port = authority.slice(colon + 1);
    if (!port || !/^\d+$/.test(port)) return raw;
  }
  return `https://${raw}`;
}

/** 输入里的主机名，去掉开头的 `www.`；没写协议时按 https 解析。解析不了就原样返回。 */
export function discoverHost(input: string): string {
  const raw = input.trim();
  try {
    return new URL(discoverUrl(raw)).hostname.replace(/^www\./i, "");
  } catch {
    return raw;
  }
}

const sameAddress = (a: string, b: string) => {
  const key = (url: string) => url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "").toLowerCase();
  return key(a) === key(b);
};

/** 只有一个候选、且就是输入的地址：输入本身就是 feed。 */
export function isDirectFeed(input: string, candidates: DiscoveredFeed[]): boolean {
  return candidates.length === 1 && sameAddress(input, candidates[0].url);
}

/**
 * 一个面板一个查找：同一 `request_id` 的新查找替换在途的那次，迟到的旧结果按票据丢弃。
 * 卸载时取消在途查找，后端不再继续访问那个站点。
 */
export function useFeedDiscovery() {
  const requestId = useRef(newRequestId());
  const ticket = useRef(0);
  const inFlight = useRef(false);
  const [state, setState] = useState<DiscoveryState>({ phase: "idle" });
  useEffect(() => () => {
    if (inFlight.current) {
      ++ticket.current;
      inFlight.current = false;
      const staleId = requestId.current;
      // 卸载清理后换新 ID，StrictMode 重挂立刻发起的新查找不会被旧 cancel 误取消。
      requestId.current = newRequestId();
      void api.cancelDiscoverFeeds(staleId).catch(() => {});
    }
  }, []);
  const start = useCallback(async (input: string) => {
    const url = discoverUrl(input);
    if (!url) return;
    const mine = ++ticket.current;
    const host = discoverHost(url);
    inFlight.current = true;
    setState({ phase: "searching", host, url });
    let next: DiscoveryState;
    try {
      const result = await api.discoverFeeds(requestId.current, url);
      if (result.kind === "cancelled") next = { phase: "cancelled" };
      else if (result.kind === "rsshub_available") next = { phase: "outcome", host, url, code: "rsshub_available" };
      else if (!result.candidates.length) next = { phase: "outcome", host, url, code: "no_feed" };
      else next = { phase: "found", host, url, direct: isDirectFeed(url, result.candidates), candidates: result.candidates };
    } catch (error) {
      const code = discoverError(error);
      next = code ? { phase: "outcome", host, url, code } : { phase: "outcome", host, url, code: "failed", error };
    }
    if (mine !== ticket.current) return;
    inFlight.current = false;
    setState(next);
  }, []);
  const cancel = useCallback(() => {
    ++ticket.current;
    inFlight.current = false;
    setState({ phase: "cancelled" });
    void api.cancelDiscoverFeeds(requestId.current).catch(() => {});
  }, []);
  const reset = useCallback(() => {
    if (inFlight.current) cancel();
    setState({ phase: "idle" });
  }, [cancel]);
  return { state, start, cancel, reset };
}

export type FolderTarget = { kind: "none" } | { kind: "existing"; id: number } | { kind: "new"; name: string };
export type SubscribeItem = { url: string; title: string };
export type SubscribeReport = {
  added: Array<SubscribeItem & { notice: AddFeedNotice }>;
  failed: Array<SubscribeItem & { error: unknown }>;
  /** 这次新建的文件夹 ID：部分失败重试时复用，不再重复建同名文件夹。 */
  createdFolderId: number | null;
  /** 订阅成功但没能放进文件夹。 */
  folderError: unknown;
};

/**
 * 沿用现有命令组合：逐个 `add_feed`（各自立刻排进首次抓取），成功的再一起移进文件夹。
 * 一个失败不影响其余；文件夹失败时订阅照常保留。订阅树写入一次一条，调用方放进订阅写入通道里串行。
 */
export async function subscribeFeeds(items: SubscribeItem[], folder: FolderTarget): Promise<SubscribeReport> {
  const added: SubscribeReport["added"] = [];
  const failed: SubscribeReport["failed"] = [];
  const ids: number[] = [];
  for (const item of items) {
    try {
      const result = await api.addFeed(item.url);
      added.push({ ...item, notice: result.notice });
      ids.push(result.id);
    } catch (error) {
      failed.push({ ...item, error });
    }
  }
  let createdFolderId: number | null = null;
  let folderError: unknown = null;
  if (ids.length && folder.kind !== "none") {
    try {
      const target = folder.kind === "existing" ? folder.id : (createdFolderId = await api.createFolder(folder.name));
      await api.moveTreeItems(ids.map((id) => `feed:${id}`), target, null);
    } catch (error) {
      folderError = error;
    }
  }
  return { added, failed, createdFolderId, folderError };
}

/** 订阅后的提示：第一个源的名字加数量，抓取安排取第一条不是「正在抓取」的说明。 */
export function subscribedMessage(report: SubscribeReport): string {
  const first = report.added[0];
  if (!first) return "";
  const notice = report.added.find((item) => item.notice.code !== "fetching")?.notice ?? first.notice;
  const reason = notice.code === "deferred" || notice.code === "not_scheduled" ? formatError(notice.params.error) : "";
  const count = report.added.length;
  return count > 1
    ? i18n.t(`addFeed.done.${notice.code}Many`, { ns: "feeds", title: first.title, count, reason })
    : i18n.t(`addFeed.done.${notice.code}`, { ns: "feeds", title: first.title, reason });
}

/** 候选显示的名字：feed 标题，没有时用地址的主机名。 */
export const candidateTitle = (feed: DiscoveredFeed) => feed.title?.trim() || discoverHost(feed.url);
