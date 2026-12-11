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
import { SettingsPanel, type SettingsTabId } from "../settings/SettingsPanel";
import type { ShellIntents } from "./shellIntents";

/** 阅读器的上下篇跟随打开它的列表：主焦点、栏目或订阅时间线。 */
export type ReaderList = "focus" | "column" | "feeds";

const EMPTY_FEEDS: FeedView[] = [];
const noFeeds = () => EMPTY_FEEDS;

/** 跨域适配只在使用者处订阅快照，根壳不复制文章列表；阅读器关闭时不因后台刷源重渲染。 */
/** 已读、收藏与评分由阅读器直接经文章状态写入，各列表在自己的订阅回调里更新；这里只给上下篇上下文与标题。 */
export const FocusReader = forwardRef<ReaderHostHandle, Omit<ComponentProps<typeof ReaderHost>, "nav" | "listVia" | "listTitle"> & { focus: FocusSession; column: FocusSession; feeds: FeedsSession; list: ReaderList; columnName: string }>(function FocusReader({ focus, column, feeds, list, columnName, ...props }, ref) {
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
  const listVia = list === "feeds" ? "feeds" : list === "column" ? "focus_column" : "focus";
  const listTitle = list === "feeds" ? feedsTitle : list === "column" ? columnName || t("reader.columnFallback") : t("reader.focusTitle");
  return <ReaderHost {...props} ref={ref} nav={nav} listVia={listVia} listTitle={listTitle} />;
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

type SeededProps = "tab" | "onTab" | "siteRuleSeed" | "onSiteRuleSeedUsed" | "connectSeed" | "onConnectSeedUsed" | "anchorSeed" | "onAnchorSeedUsed";

/**
 * 设置叠层：排序开关取焦点会话；页签与种子（站点规则、添加连接、锚点）自己从跨功能意图读取并用掉。
 * `onTab` 只在换到别的页签时调用，由根壳套上离开守卫后再经 `intents.switchSettingsTab` 切换。
 */
export function FocusSettings({ focus, intents, onTab, ...props }: Omit<ComponentProps<typeof SettingsPanel>, "ranking" | "onRanking" | "onChanged" | SeededProps> & {
  focus: FocusSession; intents: ShellIntents; onTab: (tab: SettingsTabId) => void;
}) {
  const ranking = useFocusRanking(focus);
  const seed = useSyncExternalStore(intents.subscribe, () => intents.getSnapshot().settings);
  return <SettingsPanel {...props} ranking={ranking} onRanking={focus.setRanking}
    onChanged={(tree) => void (tree ? focus.feedsChanged(tree) : focus.reload())}
    tab={seed.tab} onTab={(next) => { if (next !== seed.tab) onTab(next); }}
    siteRuleSeed={seed.siteRule} onSiteRuleSeedUsed={intents.consumeSiteRule}
    connectSeed={seed.connect} onConnectSeedUsed={intents.consumeConnect}
    anchorSeed={seed.anchor} onAnchorSeedUsed={intents.consumeAnchor} />;
}
