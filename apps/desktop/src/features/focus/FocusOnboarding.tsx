import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type FeedTree, type PresetView } from "../../lib/api";
import { feedQueryOptions } from "../../lib/feedQuery";
import { formatNotice } from "../../lib/notice";
import { Icon } from "../../components/Icon";
import { AddFeedPanel } from "../feeds";
import { aiQueryOptions } from "../../settings/aiQuery";
import { rulesKeys, rulesQueryOptions } from "../../settings/rulesQuery";
import { settingsMutationOptions, settingsSchemaOptions } from "../../settings/settingsQuery";
import { settingsChanged, useSettingsWrite } from "../../settings/editState";
import { useTranslation } from "../../i18n";
import { setupItems, subscriptions, type FirstFetch, type SetupItem } from "./onboarding";
import type { FocusNotice } from "./focusSession";

/** 起步清单的隐藏与第一次的焦点提示：两个一次性设置，经设置注册表读写。 */
export function useOnboardingSettings(notify?: (notice: FocusNotice) => void) {
  const { t } = useTranslation("focus");
  const client = useQueryClient();
  const schema = useQuery(settingsSchemaOptions());
  const { writing, run } = useSettingsWrite(settingsMutationOptions(client));
  const value = (id: string) => schema.data?.values.find((item) => item.id === id)?.value;
  const write = async (id: "setup_checklist_hidden" | "focus_first_tip", next: string) => {
    const result = await run([{ id, value: next }]);
    const error = result.status === "failed" ? result.error : result.status === "done" ? result.data.failure?.error : undefined;
    if (error !== undefined) notify?.({ message: formatNotice(t("onboarding.saveFailed"), error) });
    return error === undefined && result.status === "done";
  };
  return {
    loaded: schema.isSuccess,
    checklistHidden: value("setup_checklist_hidden") === "1",
    firstTip: value("focus_first_tip") === "1",
    writing,
    hideChecklist: async () => {
      if (await write("setup_checklist_hidden", "1")) notify?.({ message: t("onboarding.checklist.hidden") });
    },
    showChecklist: () => write("setup_checklist_hidden", "0"),
    dismissFirstTip: () => write("focus_first_tip", "0"),
  };
}

/** 起步清单三项的完成状态：订阅数、规则预设与模型连接，都从已有快照推出。清单隐藏后不再读取。 */
function useSetupItems(feeds: number, enabled = true) {
  const rules = useQuery({ ...rulesQueryOptions("all"), enabled });
  const ai = useQuery({ ...aiQueryOptions(), enabled });
  return {
    ready: rules.isSuccess && ai.isSuccess,
    items: setupItems({ feeds, presets: rules.data?.presets, providers: ai.data?.providers }),
    presets: rules.data?.presets,
  };
}

type ChecklistProps = {
  feeds: number;
  onHide: () => void;
  onConnectModel: () => void;
  onManageModels: () => void;
  onRulesChanged: () => void;
  notify: (notice: FocusNotice) => void;
};

/**
 * 起步清单：空库时在添加订阅面板下面（`page`），加了订阅后从横幅展开（`inline`，带「收起」）。
 * 不分先后、都能跳过；「不再显示」写设置，之后可在「关于」里重开。
 */
export function SetupChecklist({ variant, onCollapse, onAddFeed, feeds, onHide, onConnectModel, onManageModels, onRulesChanged, notify }: ChecklistProps & {
  variant: "page" | "inline";
  onCollapse?: () => void;
  /** 空库时「添加订阅」一项的「在上面添加」：把焦点交给上面的输入框。 */
  onAddFeed?: () => void;
}) {
  const { t } = useTranslation("focus");
  const { items, presets } = useSetupItems(feeds);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const left = items.filter((item) => !item.done).length;
  const detail = (item: SetupItem) => {
    if (item.id === "feeds") return item.done ? t("onboarding.checklist.feeds.done", { count: feeds }) : t("onboarding.checklist.feeds.todo");
    if (item.id === "presets") {
      const on = presets?.filter((preset) => preset.installed).map((preset) => presetName(preset)) ?? [];
      return item.done ? t("onboarding.checklist.presets.done", { names: on.join(t("onboarding.checklist.separator")) }) : t("onboarding.checklist.presets.todo");
    }
    return item.done ? t("onboarding.checklist.model.done") : t("onboarding.checklist.model.todo");
  };
  const presetName = (preset: PresetView) => t(`rules.presets.items.${preset.id}.name` as never, { ns: "settingsContent", defaultValue: preset.name });
  const action = (item: SetupItem): ReactNode => {
    if (item.id === "feeds") return item.done || !onAddFeed ? null
      : <button type="button" className="link-btn" onClick={onAddFeed}>{t("onboarding.checklist.feeds.action")}</button>;
    if (item.id === "presets") return <button type="button" className="link-btn" aria-expanded={presetsOpen} onClick={() => setPresetsOpen(!presetsOpen)}>
      {presetsOpen ? t("onboarding.checklist.presets.collapse") : item.done ? t("onboarding.checklist.presets.adjust") : t("onboarding.checklist.presets.action")}</button>;
    return <button type="button" className="link-btn" onClick={item.done ? onManageModels : onConnectModel}>
      {item.done ? t("onboarding.checklist.model.manage") : t("onboarding.checklist.model.action")}</button>;
  };
  return <section className="setup-checklist" data-variant={variant} aria-labelledby={`setup-checklist-${variant}`} data-testid="setup-checklist">
    <div className="setup-checklist-head">
      <h3 id={`setup-checklist-${variant}`}>{t("onboarding.checklist.title")}</h3>
      <span className="setup-checklist-state">{left ? t("onboarding.checklist.progress", { done: items.length - left, total: items.length }) : t("onboarding.checklist.allDone")}</span>
      <span className="setup-checklist-spacer" />
      {onCollapse ? <button type="button" className="link-btn quiet" onClick={onCollapse}>{t("onboarding.checklist.collapse")}</button> : null}
      <button type="button" className="link-btn quiet" data-testid="setup-checklist-hide" onClick={onHide}>{t("onboarding.checklist.hide")}</button>
    </div>
    <ul className="setup-checklist-list">
      {items.map((item) => <li key={item.id} className="setup-item" data-item={item.id} data-done={item.done || undefined}>
        <span className="setup-mark" role="img" aria-label={item.done ? t("onboarding.checklist.doneLabel") : t("onboarding.checklist.todoLabel")}><Icon name="check" size={11} /></span>
        <strong>{t(`onboarding.checklist.${item.id}.title`)}</strong>
        <span className="setup-item-detail">{detail(item)}</span>
        <span className="setup-item-action">{action(item)}</span>
        {item.id === "presets" && presetsOpen ? <div className="setup-item-more">
          <PresetSwitches presets={presets ?? []} onRulesChanged={onRulesChanged} notify={notify} presetName={presetName} />
        </div> : null}
      </li>)}
    </ul>
  </section>;
}

/** 内置预设的开关，分「少看」与「多看」两组；开关就是启用 / 移除整套预设，不需要模型。 */
function PresetSwitches({ presets, onRulesChanged, notify, presetName }: {
  presets: PresetView[]; onRulesChanged: () => void; notify: (notice: FocusNotice) => void; presetName: (preset: PresetView) => string;
}) {
  const { t } = useTranslation("focus");
  const client = useQueryClient();
  const changed = useRef(onRulesChanged);
  changed.current = onRulesChanged;
  const { writing, run } = useSettingsWrite({
    mutationKey: rulesKeys.write,
    mutationFn: async (work: () => Promise<unknown>) => {
      await client.cancelQueries({ queryKey: rulesKeys.pages });
      await work();
      await settingsChanged(client);
      await client.fetchQuery(rulesQueryOptions("all")).catch(() => undefined);
      changed.current();
    },
  });
  const toggle = async (preset: PresetView) => {
    const result = await run(() => preset.installed ? api.removePreset(preset.id) : api.applyPreset(preset.id));
    if (result.status === "failed") notify({ message: formatNotice(t("onboarding.checklist.presets.failed"), result.error) });
  };
  const group = (polarity: PresetView["polarity"]) => {
    const list = presets.filter((preset) => preset.polarity === polarity);
    return list.length ? <div className="setup-presets-group" role="group" aria-labelledby={`setup-presets-${polarity}`}>
      <h4 id={`setup-presets-${polarity}`}>{t(`onboarding.checklist.presets.${polarity}`)}</h4>
      {list.map((preset) => <div key={preset.id} className="setup-preset">
        <div className="setup-preset-label"><b>{presetName(preset)}</b>
          <small>{t(`rules.presets.items.${preset.id}.description` as never, { ns: "settingsContent", defaultValue: preset.description })}</small></div>
        <button type="button" className="switch" role="switch" aria-checked={preset.installed} aria-label={presetName(preset)} disabled={writing}
          aria-busy={writing} onClick={() => void toggle(preset)} />
      </div>)}
    </div> : null;
  };
  return <div className="setup-presets">
    {group("dislike")}
    {group("like")}
    <p className="setup-fine">{t("onboarding.checklist.presets.note")}</p>
  </div>;
}

/**
 * 空库版面：刊头之下就是加订阅的地方，再往下是起步清单和界面语言。不用卡片框，层次靠字号、衬线与细线分隔。
 */
export function FocusWelcome({ checklist, onChanged, onNetworkSettings, notify, languageLine, ...props }: Omit<ChecklistProps, "feeds" | "onHide"> & {
  checklist: ReturnType<typeof useOnboardingSettings>;
  onChanged: (tree?: FeedTree) => void;
  onNetworkSettings?: () => void;
  languageLine?: ReactNode;
}) {
  const { t } = useTranslation("focus");
  const root = useRef<HTMLDivElement>(null);
  return <div className="focus-welcome" ref={root} data-testid="focus-welcome">
    <section className="focus-welcome-intro" aria-labelledby="focus-welcome-title">
      <div className="focus-welcome-copy">
        <p className="focus-welcome-eyebrow">{t("onboarding.welcome.eyebrow")}</p>
        <h2 id="focus-welcome-title">{t("onboarding.welcome.title")}</h2>
        <p className="focus-welcome-sub">{t("onboarding.welcome.sub")}</p>
      </div>
      <AddFeedPanel variant="page" onChanged={onChanged} onNetworkSettings={onNetworkSettings} onDone={(message) => notify({ message })} />
    </section>
    {checklist.loaded && !checklist.checklistHidden ? <SetupChecklist variant="page" feeds={0} {...props} notify={notify}
      onHide={() => void checklist.hideChecklist()} onAddFeed={() => root.current?.querySelector<HTMLInputElement>(".add-feed-field input")?.focus()} /> : null}
    {languageLine ? <div className="focus-welcome-foot">{languageLine}</div> : null}
  </div>;
}

/**
 * 刊头下的横幅：首次抓取进度、收起的起步清单、第一次出现文章时的提示。
 */
export function FocusLedes({ firstFetch, feeds, articles, checklist, reopenRevision = 0, notify, ...props }: Omit<ChecklistProps, "onHide"> & {
  firstFetch: FirstFetch | null;
  /** 列表里已经有文章：第一次的提示只在这之后出现。 */
  articles: boolean;
  checklist: ReturnType<typeof useOnboardingSettings>;
  /** 从「关于」重新显示起步清单时递增：直接展开清单。 */
  reopenRevision?: number;
}) {
  const { t } = useTranslation("focus");
  const [open, setOpen] = useState(false);
  const lastReopen = useRef(reopenRevision);
  useEffect(() => {
    if (reopenRevision > lastReopen.current) {
      lastReopen.current = reopenRevision;
      setOpen(true);
    }
  }, [reopenRevision]);
  const { ready, items } = useSetupItems(feeds, checklist.loaded && !checklist.checklistHidden);
  const left = items.filter((item) => !item.done);
  // 规则与模型快照还没读完时不先出横幅，避免已完成全部步骤的老用户每次启动都闪一下再跳回。
  const showChecklist = checklist.loaded && !checklist.checklistHidden && (open || (ready && left.length > 0));
  return <>
    {firstFetch ? <div className="focus-lede focus-first-fetch" role="status" data-testid="focus-first-fetch">
      <span className="focus-lede-icon"><Icon name="spinner" size={16} className="spin" /></span>
      <span className="focus-lede-text"><strong>{t("onboarding.firstFetch.title")}</strong>
        <span>{t("onboarding.firstFetch.progress", { done: firstFetch.done, total: firstFetch.total })}</span></span>
      <i className="focus-first-fetch-progress" data-indeterminate={firstFetch.done === 0 ? "" : undefined}
        style={firstFetch.done > 0 ? { width: `${Math.round((firstFetch.done / Math.max(1, firstFetch.total)) * 100)}%` } : undefined} />
    </div> : null}
    {showChecklist && open ? <SetupChecklist variant="inline" feeds={feeds} {...props} notify={notify} onCollapse={() => setOpen(false)}
      onHide={() => { setOpen(false); void checklist.hideChecklist(); }} /> : null}
    {showChecklist && !open ? <div className="focus-lede focus-setup-banner" data-testid="setup-checklist-banner">
      <span className="focus-lede-icon"><Icon name="list" size={18} /></span>
      <span className="focus-lede-text"><strong>{t("onboarding.banner.title", { done: items.length - left.length, total: items.length })}</strong>
        <span>{t("onboarding.banner.left", { items: left.map((item) => t(`onboarding.checklist.${item.id}.title`)).join(t("onboarding.checklist.separator")) })}</span></span>
      <button type="button" className="focus-lede-cta" aria-expanded={false} onClick={() => setOpen(true)}>{t("onboarding.banner.expand")}<Icon name="chevronRight" size={14} /></button>
      <button type="button" className="focus-lede-close" aria-label={t("onboarding.banner.hide")} title={t("onboarding.banner.hideTitle")} onClick={() => void checklist.hideChecklist()}>
        <Icon name="close" size={14} /></button>
    </div> : null}
    {articles && checklist.loaded && checklist.firstTip ? <p className="focus-banner focus-first-tip" role="note" data-testid="focus-first-tip">
      <Icon name="sparkles" size={14} /><span>{t("onboarding.firstTip.text")}</span>
      <button type="button" className="link-btn" disabled={checklist.writing} onClick={() => void checklist.dismissFirstTip()}>{t("onboarding.firstTip.ok")}</button>
    </p> : null}
  </>;
}

/** 「关于」里的「显示起步清单」：隐藏且还有未完成项时可从这里放回焦点页。 */
export function SetupChecklistReopen({ onShown, notify }: { onShown?: () => void; notify?: (notice: FocusNotice) => void }) {
  const { t } = useTranslation("focus");
  const checklist = useOnboardingSettings(notify);
  const tree = useQuery(feedQueryOptions());
  const feedCount = subscriptions(tree.data).length;
  const { ready, items } = useSetupItems(feedCount, tree.isSuccess);
  const allDone = tree.isSuccess && ready && items.every((item) => item.done);
  const note = allDone ? t("onboarding.about.allDone") : checklist.checklistHidden ? t("onboarding.about.hidden") : t("onboarding.about.shown");
  const canShow = checklist.loaded && tree.isSuccess && ready && checklist.checklistHidden && !allDone && !checklist.writing;
  return <div className="about-checklist">
    <div><b>{t("onboarding.about.title")}</b><small>{note}</small></div>
    <button type="button" className="btn sm" disabled={!canShow}
      onClick={() => void checklist.showChecklist().then((ok) => { if (ok) onShown?.(); })}>{t("onboarding.about.show")}</button>
  </div>;
}
