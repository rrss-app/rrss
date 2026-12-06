import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { applyLanguage, i18n, LANGUAGES, PSEUDO_LANGUAGE, resolveLanguage, subscribeUiLanguageChoice, uiLanguageChoice, useTranslation } from "../i18n";
import { api } from "../lib/api";
import { Icon } from "../components/Icon";
import { MenuButton, MenuCheck, MenuSelect } from "../components/MenuSelect";
import { settingsSchemaOptions } from "../settings/settingsQuery";

type Option = "system" | "zh-CN" | "en";
const OPTIONS = ["system", ...LANGUAGES] as Option[];

/**
 * 写设置后再问一次宿主解析结果（跟随系统时由宿主读系统语言），立即切换，不用重启。
 * 选项名用各自的语言写（「简体中文」「English」）。界面调试模式下多一个伪本地化 `en-XA`，只在本次运行生效，不写设置。
 */
function useLanguageChoice() {
  const { t } = useTranslation("settingsSystem");
  const value = useSyncExternalStore(subscribeUiLanguageChoice, uiLanguageChoice, uiLanguageChoice);
  const settings = useQuery(settingsSchemaOptions());
  const debug = settings.data?.values.some((item) => item.id === "ui_debug_mode" && item.value === "1") ?? false;
  const choose = async (next: string) => {
    if (next === PSEUDO_LANGUAGE) { await applyLanguage(PSEUDO_LANGUAGE); return; }
    await api.setSetting("ui_language", next).catch(() => {});
    const host = await api.uiLanguage().catch(() => null);
    await applyLanguage(host?.language ?? resolveLanguage(next, navigator.languages), next);
  };
  const options = OPTIONS.map((id) => ({ value: id as string, label: t(`registry.ui_language.options.${id}`) }));
  if (debug) options.push({ value: PSEUDO_LANGUAGE, label: `${PSEUDO_LANGUAGE} (pseudo)` });
  return { value, options, choose };
}

/**
 * 设置导航底部的界面语言切换，在「外观」下面。只有一种语言时不显示。
 */
export function LanguageSwitch() {
  const { t: shell } = useTranslation("shell");
  const { value, options, choose } = useLanguageChoice();
  if (LANGUAGES.length < 2) return null;
  // 三个选项放不进导航底部的宽度，用下拉菜单而不是分段控件。
  return <div className="settings-theme"><span>{shell("settings.language")}</span>
    <MenuSelect label={shell("settings.language")} value={value} options={options} onChange={(next) => void choose(next)} /></div>;
}

/** 空库版面页底的一行：当前界面语言（跟随系统时写出解析出的语言），「更改」打开与设置导航底部相同的选项。 */
export function LanguageLine() {
  const { t } = useTranslation("focus");
  const { t: shell } = useTranslation("shell");
  const { t: system } = useTranslation("settingsSystem");
  const { value, options, choose } = useLanguageChoice();
  if (LANGUAGES.length < 2) return null;
  const current = (LANGUAGES as readonly string[]).includes(i18n.language) ? i18n.language : value;
  const name = system(`registry.ui_language.options.${current as Option}`, { defaultValue: current });
  return <p className="focus-welcome-lang">
    <Icon name="globe" size={13} />
    <span>{t("onboarding.language.line", { language: value === "system" ? t("onboarding.language.follow", { language: name }) : name })}</span>
    <MenuButton label={shell("settings.language")} className="link-btn" face={t("onboarding.language.change")}>
      {(close) => options.map((option) => <MenuCheck key={option.value} radio checked={option.value === value}
        onSelect={() => { void choose(option.value); close(); }}>{option.label}</MenuCheck>)}
    </MenuButton>
  </p>;
}
