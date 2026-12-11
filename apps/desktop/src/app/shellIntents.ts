import type { FeedView } from "../lib/api";
import type { Ask, AskOptions, SettingsTabId } from "../settings/SettingsPanel";
import type { SiteRuleSeed } from "../settings/SiteRuleDialog";

/** 跨功能意图打开的叠层。 */
export type IntentOverlay = "settings" | "add-feed" | "feed-edit" | "confirm";

/**
 * 打开设置时带的种子：`tab` 切到某页签；`anchor` 切过去后滚到那个分组（如源发现「网络设置」）；
 * `connect` 模型页打开后直接弹「添加连接」（起步清单「连接模型」）；`siteRule` 网页阅读页直接编辑这条站点规则。
 * 没给的字段保持原值，不清掉别的种子。
 */
export type SettingsSeed = { tab?: SettingsTabId; anchor?: string; connect?: true; siteRule?: SiteRuleSeed };
export type SettingsIntent = Readonly<{ tab: SettingsTabId; anchor?: string; connect: boolean; siteRule?: SiteRuleSeed }>;
export type ConfirmIntent = Readonly<{ title: string; message: string; onOk: () => void } & AskOptions>;

export type ShellIntentState = Readonly<{
  settings: SettingsIntent;
  /** 添加订阅弹层打开就查找的地址（从设置页地址框带过来）。 */
  addFeed: string;
  feedEdit: FeedView | null;
  confirm: ConfirmIntent | null;
  /** 从「关于」重新显示起步清单的次数：焦点页据此重新展开清单。 */
  checklist: number;
}>;

export const initialShellIntents: ShellIntentState = {
  settings: { tab: "subscribe", connect: false },
  addFeed: "",
  feedEdit: null,
  confirm: null,
  checklist: 0,
};

type Seed = "siteRule" | "connect" | "anchor";
const EMPTY: Record<Seed, Partial<SettingsIntent>> = { siteRule: { siteRule: undefined }, connect: { connect: false }, anchor: { anchor: undefined } };

function withSettings(state: ShellIntentState, next: Partial<SettingsIntent>): ShellIntentState {
  const settings = state.settings;
  for (const key of Object.keys(next) as (keyof SettingsIntent)[]) {
    if (next[key] !== settings[key]) return { ...state, settings: { ...settings, ...next } };
  }
  return state;
}

/** 设置种子：只写给出的字段。 */
export function seedSettings(state: ShellIntentState, seed: SettingsSeed): ShellIntentState {
  return withSettings(state, {
    ...(seed.tab ? { tab: seed.tab } : {}),
    ...(seed.anchor ? { anchor: seed.anchor } : {}),
    ...(seed.connect ? { connect: true } : {}),
    ...(seed.siteRule ? { siteRule: seed.siteRule } : {}),
  });
}

/** 设置里切页签（已过离开守卫）：「添加连接」种子只对打开时的模型页有效。 */
export const switchSettingsTab = (state: ShellIntentState, tab: SettingsTabId) => withSettings(state, { tab, connect: false });

/** 叠层用掉了种子。 */
export const consumeSeed = (state: ShellIntentState, seed: Seed) => withSettings(state, EMPTY[seed]);

/** 叠层关闭后清掉只对这次打开有效的种子；页签与站点规则种子留着（后者由网页阅读页用掉）。 */
export function clearOnClose(state: ShellIntentState, overlay: string): ShellIntentState {
  if (overlay === "settings") return withSettings(state, { connect: false, anchor: undefined });
  if (overlay === "feed-edit" && state.feedEdit) return { ...state, feedEdit: null };
  return state;
}

/**
 * 跨功能意图的类型化入口：写好种子再打开对应叠层，叠层自己读取种子、用掉后清除。
 * 根壳不为每条跳转各持一份 state；新增一条带参数的跳转只在这里加种子字段和入口。
 * `open` 是叠层栈的打开（已在栈里时不重复入栈）。
 */
export function createShellIntents(open: (overlay: IntentOverlay) => void) {
  let state = initialShellIntents;
  const listeners = new Set<() => void>();
  const set = (next: ShellIntentState) => {
    if (next === state) return;
    state = next;
    listeners.forEach((listener) => listener());
  };
  const ask: Ask = (title, message, onOk, options) => {
    set({ ...state, confirm: { title, message, onOk, ...options } });
    open("confirm");
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => state,
    /** 打开设置，可带页签、锚点、「添加连接」或站点规则种子；设置已开着时只换种子。 */
    openSettings(seed: SettingsSeed = {}) {
      set(seedSettings(state, seed));
      open("settings");
    },
    switchSettingsTab: (tab: SettingsTabId) => set(switchSettingsTab(state, tab)),
    consumeSiteRule: () => set(consumeSeed(state, "siteRule")),
    consumeConnect: () => set(consumeSeed(state, "connect")),
    consumeAnchor: () => set(consumeSeed(state, "anchor")),
    /** 打开添加订阅弹层；带地址时打开就查找。 */
    openAddFeed(url = "") {
      set(state.addFeed === url ? state : { ...state, addFeed: url });
      open("add-feed");
    },
    openFeedEdit(feed: FeedView) {
      set({ ...state, feedEdit: feed });
      open("feed-edit");
    },
    /** 通用确认框，签名同 `Ask`。 */
    ask,
    /** 通知焦点页重新展开起步清单。 */
    reopenChecklist: () => set({ ...state, checklist: state.checklist + 1 }),
    /** 叠层栈的 `onClosed`：清掉只对这次打开有效的种子。 */
    closed: (overlay: string) => set(clearOnClose(state, overlay)),
  };
}

export type ShellIntents = ReturnType<typeof createShellIntents>;
