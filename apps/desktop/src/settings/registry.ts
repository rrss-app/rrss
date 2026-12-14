/**
 * 设置选项注册表的前端映射：以 `id` 为键维护文案与展示方式。
 * 类型、范围、默认值与生效方式来自后端；生成的 SettingId 在类型检查时核对注册项。
 */
import type { SettingsSchema } from "../bindings";
import { i18n, locale } from "../i18n";
import { INPUT_TIER_BUDGETS, SETTING_SPECS, type SettingId } from "./settingsSchemaData";
export type { SettingId } from "./settingsSchemaData";

/** 预览与测试的独立快照；只覆盖场景当前值，不复制描述符。 */
export function createSettingsSchema(values: Partial<Record<SettingId, string>> = {}): SettingsSchema {
  return {
    specs: structuredClone(SETTING_SPECS),
    values: SETTING_SPECS.map(s => ({ id: s.id, value: values[s.id as SettingId] ?? s.default })),
  };
}

export type RegistryEntry = {
  /** 行标签。 */
  label: string;
  /** 行说明；枚举项自带的说明会接在后面。 */
  hint?: string;
  /** 控件的无障碍名称；缺省用 `label`。 */
  control?: string;
  /**
   * 展示方式：`time` 把「零点起的分钟数」显示成时刻输入框；`minutes` 把秒数按分钟编辑；
   * `multiline` 把文本显示成多行输入框；`wan` 把 token 数按「万 token / 天」编辑（可填小数）；
   * `number` 是不带加减钮的整数输入框，后面跟 `unit`。
   * 只影响展示，保存方式仍看描述符的 `apply`。
   */
  display?: "time" | "minutes" | "multiline" | "wan" | "number";
  /** 输入框后的单位文字（`number` 展示用）。 */
  unit?: string;
  /** 开关两态的文字。 */
  on?: string;
  off?: string;
  /** 枚举各项的文字；后端只登记取值时由这里给（新设置项都这样，展示文案不进后端）。 */
  options?: Record<string, string>;
  optionHints?: Record<string, string>;
};

/** 注册表里记的是「有哪些文案、怎么展示」；文字在语言包的 `registry.<设置 id>.*`，读取时才取。 */
type RegistryShape = {
  hint?: true;
  control?: true;
  display?: RegistryEntry["display"];
  unit?: true;
  on?: true;
  off?: true;
  /** 枚举各项的取值，文字在 `registry.<id>.options.<取值>`。 */
  options?: readonly string[];
  optionHints?: readonly string[];
};

export const REGISTRY = {
  web_javascript: { hint: true },
  web_open_mode: { hint: true, options: ["reader", "web", "browser"] },
  web_original_tip: {},
  web_first_tip: {},
  setup_checklist_hidden: {},
  focus_first_tip: {},
  allow_embedding_model_change: { hint: true },
  feed_icons_enabled: { hint: true },
  feed_fetch_interval_minutes: { hint: true, control: true, display: "number", unit: true },
  feed_fetch_per_host: { hint: true, control: true },
  theme_preference: { options: ["system", "light", "dark"] },
  focus_filter: { options: ["focus", "hide_faded", "all"] },
  focus_columns: {},
  list_scope: { options: ["all", "unread", "starred"] },
  feeds_scope: {},
  feeds_list_scope: { options: ["all", "unread", "starred"] },
  feeds_pinned: {},
  cluster_group_enabled: {},
  interest_boost_enabled: {},
  rank_features_enabled: {},
  rank_source_enabled: {},
  rank_coverage_enabled: {},
  rank_freshness_enabled: {},
  rank_affinity_enabled: {},
  rank_fitted_enabled: {},
  focus_show_details: {},
  hidden_spot_check_rate: {},
  focus_rerank_enabled: {},
  focus_hide_noisy: {},
  hide_threshold: {},
  translate_target_lang: {},
  translate_auto_titles: { hint: true },
  translate_auto_body: { hint: true },
  translate_auto_view: { options: ["bilingual", "translated"] },
  translate_auto_max_words: { hint: true, control: true, display: "number", unit: true },
  translate_auto_scope: { hint: true, options: ["all", "en"] },
  translate_window_chars: { hint: true, control: true, display: "number", unit: true },
  developer_tools: {},
  fetch_url_enabled: {},
  ui_debug_mode: { hint: true, on: true, off: true },
  focus_auto_summary: {},
  cluster_auto_summary: {},
  ai_daily_budget_tokens: { hint: true, control: true, display: "wan" },
  ai_embed_daily_budget_tokens: { hint: true, control: true, display: "wan" },
  focus_summary_neutral_limit: { hint: true, control: true },
  ai_input_tier: { hint: true, options: ["low", "medium", "high"], optionHints: ["low", "medium", "high"] },
  digest_generate_minutes: { hint: true, control: true, display: "time" },
  pi_idle_timeout_secs: { hint: true, control: true, display: "minutes" },
  pi_assistant_note: { hint: true, display: "multiline" },
  pi_auto_download: { hint: true, control: true, on: true, off: true },
  chat_auto_title: { hint: true },
  pi_auto_update: { hint: true, control: true, on: true, off: true },
  close_action: { hint: true, options: ["ask", "tray", "quit"] },
  app_update_check: { hint: true, control: true, on: true, off: true },
  ui_language: { options: ["system", "zh-CN", "en"] },
  ai_output_language: { hint: true, options: ["ui", "zh-CN", "en"] },
  pi_cache_warming: { hint: true, options: ["off", "streaming", "idle"], optionHints: ["streaming", "idle"] },
} satisfies Record<SettingId, RegistryShape>;

/** 语言包里按设置 id 拼出的可选文案键，类型系统只核对必有的 `label`。 */
const text = (id: string, field: string): string => i18n.t(`registry.${id}.${field}` as never, { ns: "settingsSystem" });

/** 在调用时按当前语言取文案，不在模块加载时求值。 */
export function registryEntry(id: string): RegistryEntry | undefined {
  const shape = (REGISTRY as Record<string, RegistryShape>)[id];
  if (!shape) return undefined;
  return {
    label: i18n.t(`registry.${id as SettingId}.label`, { ns: "settingsSystem" }),
    hint: shape.hint ? text(id, "hint") : undefined,
    control: shape.control ? text(id, "control") : undefined,
    display: shape.display,
    unit: shape.unit ? text(id, "unit") : undefined,
    on: shape.on ? text(id, "on") : undefined,
    off: shape.off ? text(id, "off") : undefined,
    optionHints: shape.optionHints && Object.fromEntries(shape.optionHints.map((value) => [value, optionHint(id, value)])),
    options: shape.options && Object.fromEntries(shape.options.map((value) => [value, optionLabel(id, value)])),
  };
}

/** 选项文字；「AI 输出语言」的「跟随界面」带上当前界面语言的名字（语言名用各自的语言写）。 */
function optionLabel(id: string, value: string): string {
  if (id !== "ai_output_language" || value !== "ui") return text(id, `options.${value}`);
  const current = locale().startsWith("zh") ? "zh-CN" : "en";
  return i18n.t("registry.ai_output_language.options.ui", { ns: "settingsSystem", current: text("ui_language", `options.${current}`) });
}

/** 零点起的分钟数 ↔ `HH:MM`。 */
export function formatMinutes(minutes: number) {
  const clamped = Math.min(23 * 60 + 59, Math.max(0, Math.trunc(minutes)));
  return `${String(Math.floor(clamped / 60)).padStart(2, "0")}:${String(clamped % 60).padStart(2, "0")}`;
}

export function parseMinutes(value: string) {
  const match = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

/** Resolve ids into localized option text at render time. */
export function settingOptions(id: string, options: { id: string }[]) {
  const entry = registryEntry(id);
  return options.map(({ id: value }) => ({ id: value, label: entry?.options?.[value] ?? value, hint: entry?.optionHints?.[value] ?? "" }));
}

function optionHint(id: string, value: string): string {
  if (id !== "ai_input_tier") return text(id, `optionHints.${value}`);
  const budget = INPUT_TIER_BUDGETS[value as keyof typeof INPUT_TIER_BUDGETS];
  if (!budget) return "";
  const number = (n: number) => new Intl.NumberFormat(locale(), { useGrouping: false, maximumFractionDigits: 1 }).format(n);
  const chars = (n: number) => i18n.t(n >= 10_000 && n % 10_000 === 0 ? "inputTier.wanChars" : "inputTier.chars", { ns: "settingsSystem", value: number(n >= 10_000 && n % 10_000 === 0 ? n / 10_000 : n) });
  const tokens = Math.floor(budget.summary_chars * 3 / 4);
  return i18n.t("inputTier.hint", { ns: "settingsSystem", lead: text(id, `optionHints.${value}`), summary: chars(budget.summary_chars), digest: chars(budget.digest_chars), tokens: tokens >= 1000 ? `${number(Math.floor((tokens + 50) / 100) / 10)}k` : number(tokens) });
}
