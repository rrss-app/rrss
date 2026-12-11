import { forwardRef, useMemo, useSyncExternalStore, type ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { ReaderHost, type ReaderHostHandle } from "../features/reader";
import { FocusScreen, useFocusRanking, type FocusSession } from "../features/focus";
import { scopeTitle, scopeUnread, type FeedsSession } from "../features/feeds";
import { CommandPalette } from "../features/search";
import { useTranslation } from "../i18n";
import type { FeedView } from "../lib/api";
import { feedQueryOptions } from "../lib/feedQuery";
import { flattenFeeds } from "../lib/focusUtils";
import { SettingsPanel } from "../settings/SettingsPanel";

/** 阅读器的上下篇跟随打开它的列表：主焦点、栏目或订阅时间线。 */
export type ReaderList = "focus" | "column" | "feeds";

const EMPTY_FEEDS: FeedView[] = [];
const noFeeds = () => EMPTY_FEEDS;

/** 跨域适配只在使用者处订阅快照，根壳不复制文章列表；阅读器关闭时不因后台刷源重渲染。 */
export const FocusReader = forwardRef<ReaderHostHandle, Omit<ComponentProps<typeof ReaderHost>, "nav" | "listVia" | "listTitle" | "onReadChange" | "onToggleStar" | "onRate" | "onDislike"> & { focus: FocusSession; column: FocusSession; feeds: FeedsSession; list: ReaderList; columnName: string; onRateArticle: ComponentProps<typeof ReaderHost>["onRate"]; onDislikeArticle: ComponentProps<typeof ReaderHost>["onDislike"] }>(function FocusReader({ focus, column, feeds, list, columnName, onRateArticle, onDislikeArticle, ...props }, ref) {
  const { t } = useTranslation("focus");
  const active = props.open;
  useSyncExternalStore(focus.subscribe, () => (active && list === "focus" ? focus.getSnapshot() : null));
  useSyncExternalStore(column.subscribe, () => (active && list === "column" ? column.getSnapshot() : null));
  const feedsState = useSyncExternalStore(feeds.subscribe, () => (active && list === "feeds" ? feeds.getSnapshot() : null));
  const feedsScope = feedsState?.scope ?? "";
  const feedsTitle = useQuery({
    ...feedQueryOptions(),
    enabled: active && list === "feeds",
    select: (tree) => scopeTitle(tree, feedsScope).name,
  }).data ?? "";
  const source = list === "column" ? column : focus;
  const feedsNav = () => { const s = feeds.getSnapshot(); return { articles: s.articles, hasMore: s.hasMore, loadingMore: s.loadingMore, scope: s.listScope, revision: s.revision }; };
  const nav = list === "feeds"
    ? { ...feedsNav(), loadMore: feeds.loadMore, setScope: feeds.setListScope, getCurrent: feedsNav }
    : { ...source.getNavigation(), loadMore: source.loadMore, setScope: source.setListScope, setExpanded: source.setExpanded, setCurrent: source.readerAt, getCurrent: source.getNavigation };
  // 已读与收藏在打开它的列表里回写，另一个焦点列表只改本地行，下次读取时自然一致。
  const setRead = (id: number, read: boolean) => { focus.setRead(id, read); column.setRead(id, read); void feeds.setRead(id, read); };
  const toggleStar = async (id: number, starred: boolean) => {
    const ok = await source.toggleStar(id, starred);
    if (ok) { feeds.setStarred(id, !starred); (source === focus ? column : focus).setStarred(id, !starred); }
    return ok;
  };
  const listVia = list === "feeds" ? "feeds" : list === "column" ? "focus_column" : "focus";
  const listTitle = list === "feeds" ? feedsTitle : list === "column" ? columnName || t("reader.columnFallback") : t("reader.focusTitle");
  return <ReaderHost {...props} ref={ref} nav={nav} listVia={listVia} listTitle={listTitle}
    onReadChange={setRead} onToggleStar={toggleStar}
    onRate={onRateArticle} onDislike={onDislikeArticle} />;
});

/** 栏目页：刊头的篇数用订阅树的文件夹未读数，只订阅该栏目的未读标量，避免随订阅页翻页或计数无关变化重绘。 */
export function FocusColumnScreen({ feeds, scope, name, ...props }: Omit<ComponentProps<typeof FocusScreen>, "column" | "surface"> & { feeds: FeedsSession; scope: string; name: string }) {
  const unread = useSyncExternalStore(feeds.subscribe, () => {
    const counts = feeds.getSnapshot().counts;
    return counts ? scopeUnread(counts, scope) : undefined;
  });
  const heading = useMemo(() => ({ scope, name, unread }), [scope, name, unread]);
  return <FocusScreen {...props} surface="focus_column" column={heading} />;
}

/** 搜索浮层的来源筛选直读订阅树查询缓存，只在打开或保活期间取值，关闭时树变化不重渲染。`focus` 只为兼容根壳现有传参。 */
export function FocusCommandPalette({ focus: _focus, ...props }: Omit<ComponentProps<typeof CommandPalette>, "feeds"> & { focus?: FocusSession }) {
  const alive = !!(props.open || props.keepAlive);
  const feeds = useQuery({ ...feedQueryOptions(), enabled: alive, select: alive ? flattenFeeds : noFeeds }).data ?? EMPTY_FEEDS;
  return <CommandPalette {...props} feeds={feeds} />;
}

export function FocusSettings({ focus, ...props }: Omit<ComponentProps<typeof SettingsPanel>, "ranking" | "onRanking" | "onChanged"> & { focus: FocusSession }) {
  const ranking = useFocusRanking(focus);
  return <SettingsPanel {...props} ranking={ranking} onRanking={focus.setRanking} 
    onChanged={(tree) => void (tree ? focus.feedsChanged(tree) : focus.reload())} />;
}
