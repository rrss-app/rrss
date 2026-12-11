import { useEffect, useRef } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { api, onFeedUpdated, onSchedulerUpdated, onWindowRestored, type SchedulerSnapshot, type WindowRestored } from "../lib/api";
import { isTauri } from "../lib/preview";
import { i18n } from "../i18n";
import { formatError } from "../lib/errors";
import { feedKeys, feedQueryOptions } from "../lib/feedQuery";
import type { FocusSession, FocusNotice } from "../features/focus";
import type { FeedsSession } from "../features/feeds";

/** 托盘隐藏满一小时后再唤回直接异步采用最新第一页；短于一小时只挂顶部新内容提示，不跳视口。 */
export const LONG_TRAY_RESTORE_MS = 60 * 60_000;

type SyncMode = "background" | "restore-banner" | "restore-adopt";
const SYNC_RANK: Record<SyncMode, number> = {
  background: 1,
  "restore-banner": 2,
  "restore-adopt": 3,
};

/** One subscription in the root; merge bursts and preserve drafts owned by settings. */
export function useFeedUpdates(queries: QueryClient, focus: FocusSession, column: FocusSession,
  feeds: FeedsSession, columnOpen: boolean, notify: (notice: FocusNotice) => void, onPauseChange?: (paused: boolean) => void) {
  const latest = useRef({ columnOpen, notify, onPauseChange });
  latest.current = { columnOpen, notify, onPauseChange };
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let pendingMode: SyncMode | null = null;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten: (() => void) | undefined;
    let unlistenStatus: (() => void) | undefined;
    let unlistenRestored: (() => void) | undefined;
    let statusRun: string | undefined;
    let statusVersion = -1;
    let pause: string | null = null;
    let statusRead = false;
    const statusChanged = (snapshot: SchedulerSnapshot) => {
      if (disposed || snapshot.stopped) return;
      if (statusRun && snapshot.run_id !== statusRun) {
        if (!statusRead) void readStatus(true);
        return;
      }
      if (snapshot.version < statusVersion) return;
      statusRun = snapshot.run_id;
      statusVersion = snapshot.version;
      // Codes identify the pause; the same reason is announced once.
      const reason = snapshot.feed_pause ? snapshot.feed_pause.code : null;
      if (snapshot.feed_pause && reason !== pause) latest.current.notify({ message: formatError(snapshot.feed_pause) });
      if ((reason !== null) !== (pause !== null)) latest.current.onPauseChange?.(reason !== null);
      pause = reason;
    };
    const readStatus = async (restarted = false) => {
      if (statusRead || disposed) return;
      statusRead = true;
      const version = statusVersion;
      try {
        const snapshot = await api.schedulerStatus();
        if (disposed || statusVersion !== version) return;
        if (restarted) { statusRun = undefined; statusVersion = -1; }
        statusChanged(snapshot);
      } catch { /* Feed updates and explicit refresh retain their own recovery. */ }
      finally { statusRead = false; }
    };
    const flush = async () => {
      timer = undefined;
      if (disposed || running || !pendingMode) return;
      if (queries.isMutating({ mutationKey: feedKeys.write })) {
        timer = setTimeout(() => { void flush(); }, 100);
        return;
      }
      const mode = pendingMode;
      pendingMode = null;
      running = true;
      try {
        // Cancel older IPC snapshots before rereading; no settings-wide invalidation. Lists read the tree from this cache.
        await queries.cancelQueries({ queryKey: feedKeys.tree, exact: true });
        await queries.invalidateQueries({ queryKey: feedKeys.tree, exact: true, refetchType: "none" });
        await queries.fetchQuery(feedQueryOptions());
        if (disposed) return;
        if (mode === "restore-adopt") {
          await Promise.all([
            focus.adoptLatest(), feeds.invalidate(),
            latest.current.columnOpen ? column.adoptLatest() : undefined,
          ]);
        } else {
          const autoAdopt = mode === "background";
          // Background data changes keep the focus viewport; short tray restores surface the top banner without jumping.
          await Promise.all([
            focus.backgroundChanged({ autoAdopt }), feeds.invalidate(),
            latest.current.columnOpen ? column.backgroundChanged({ autoAdopt }) : undefined,
          ]);
        }
      } catch {
        if (!disposed) latest.current.notify({ message: i18n.t("updates.readFailed", { ns: "feeds" }) });
      } finally {
        running = false;
        if (!disposed && pendingMode) timer = setTimeout(() => { void flush(); }, 100);
      }
    };
    const queueSync = (mode: SyncMode, immediate = false) => {
      if (disposed) return;
      if (!pendingMode || SYNC_RANK[mode] > SYNC_RANK[pendingMode]) pendingMode = mode;
      if (immediate) {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
        if (!running) void flush();
      } else if (!running && timer === undefined) {
        timer = setTimeout(() => { void flush(); }, 100);
      }
    };
    const changed = () => queueSync("background");
    const restored = (payload: WindowRestored) => {
      if (disposed) return;
      if (payload.dirty_status) void readStatus(false);
      if (payload.hidden_ms >= LONG_TRAY_RESTORE_MS) queueSync("restore-adopt", true);
      else if (payload.dirty_feeds) queueSync("restore-banner", true);
    };
    void onFeedUpdated(changed).then(off => {
      if (disposed) off();
      else { unlisten = off; changed(); }
    }).catch(() => {
      if (!disposed) latest.current.notify({ message: i18n.t("updates.listenFailed", { ns: "feeds" }) });
    });
    void onSchedulerUpdated(statusChanged).then(off => {
      if (disposed) off();
      else { unlistenStatus = off; void readStatus(); }
    }).catch(() => { /* Explicit refresh queries still report the current pause. */ });
    void onWindowRestored(restored).then(off => {
      if (disposed) off();
      else unlistenRestored = off;
    }).catch(() => { /* Preview and component tests without host listeners can ignore. */ });
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      unlisten?.(); unlistenStatus?.(); unlistenRestored?.();
    };
  }, [queries, focus, column, feeds]);
}
