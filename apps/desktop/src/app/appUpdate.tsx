import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { AppUpdateView } from "../bindings";
import { api, onAppUpdate, openExternal } from "../lib/api";
import { formatError } from "../lib/errors";
import { i18n, useTranslation } from "../i18n";
import type { FocusNotice } from "../features/focus";

/**
 * 应用新版本：启动时读上次检查的结果（不联网），每次自动检查成功后由宿主推送；
 * 「关于」里可手动检查。只提示并打开发布页，不下载、不替换程序。
 */
export type AppUpdate = {
  view: AppUpdateView | null;
  checking: boolean;
  /** 最近一次手动检查失败的原因（已格式化）。 */
  error: string | null;
  check: () => void;
  open: () => void;
  skip: () => void;
};

/** 有新版本且用户没跳过：侧栏「关于」挂小圆点。 */
export const updateDot = (view: AppUpdateView | null) => !!view?.available && !view.skipped;

export function useAppUpdate(setToast: Dispatch<SetStateAction<FocusNotice | null>>): AppUpdate {
  const [view, setView] = useState<AppUpdateView | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const mounted = useRef(true);
  const updateNotice = useRef<FocusNotice | null>(null);

  const clearNotice = useCallback(() => {
    const previous = updateNotice.current;
    updateNotice.current = null;
    // 全局提示也供其他功能使用，只撤下本次更新自己的提示。
    if (previous) setToast((current) => current === previous ? null : current);
  }, [setToast]);

  const skipVersion = useCallback((version: string) => {
    api.skipAppUpdate(version).then((next) => {
      if (!mounted.current) return;
      setView(next);
      if (!updateDot(next)) clearNotice();
    }, (failure: unknown) => {
      if (!mounted.current) return;
      const notice = { message: i18n.t("update.skipFailed", { ns: "shell", reason: formatError(failure) }) };
      updateNotice.current = notice;
      setToast(notice);
    });
  }, [clearNotice, setToast]);

  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    // 推送比启动读取先到时以推送为准。
    api.appUpdateStatus().then((stored) => { if (!disposed && stored) setView((current) => current ?? stored); }).catch(() => {});
    const unlisten = onAppUpdate((found) => {
      if (disposed) return;
      setError(null);
      setView(found);
      if (!found.latest || !updateDot(found)) {
        clearNotice();
        return;
      }
      const version = found.latest;
      const notice: FocusNotice = {
        message: i18n.t("update.available", { ns: "shell", version }),
        holdMs: 12_000,
        actionLabel: i18n.t("update.view", { ns: "shell" }),
        onAction: () => { void openExternal(found.url); setToast(null); },
        secondaryLabel: i18n.t("update.skip", { ns: "shell" }),
        onSecondary: () => skipVersion(version),
      };
      updateNotice.current = notice;
      setToast(notice);
    }).catch(() => () => {});
    return () => { disposed = true; mounted.current = false; void unlisten.then((stop) => stop()); };
  }, [clearNotice, setToast, skipVersion]);

  const check = useCallback(() => {
    const id = ++request.current;
    setChecking(true);
    setError(null);
    api.checkAppUpdate().then(
      (next) => {
        if (!mounted.current || request.current !== id) return;
        setView(next);
        clearNotice();
      },
      (failure: unknown) => { if (mounted.current && request.current === id) setError(formatError(failure)); },
    ).finally(() => { if (mounted.current && request.current === id) setChecking(false); });
  }, [clearNotice]);

  const open = useCallback(() => { if (view) void openExternal(view.url); }, [view]);
  const skip = useCallback(() => { if (view?.latest) skipVersion(view.latest); }, [view, skipVersion]);

  return { view, checking, error, check, open, skip };
}

/** 「关于」里的版本行：当前版本、检查更新与结果。没有宿主（浏览器预览）时不显示。 */
export function AppUpdateRow({ update }: { update: AppUpdate }) {
  const { t } = useTranslation("shell");
  const { view, checking, error } = update;
  if (!view) return null;
  const available = view.available && !checking && !error;
  let status: string | null = null;
  if (checking) status = t("about.checking");
  else if (error) status = t("about.checkFailed", { reason: error });
  else if (view.available && view.latest) status = t("about.available", { version: view.latest });
  else if (view.checked_at) status = t("about.upToDate");
  return (
    <div className="about-version" data-available={available ? "" : undefined}>
      <span>{t("about.version", { version: view.current })}</span>
      {status ? <span className="about-version-status" role="status">{status}</span> : null}
      <span className="about-version-actions">
        {available ? (
          <>
            <button type="button" className="link-btn about-version-check" onClick={update.check}>{t("about.checkUpdate")}</button>
            {!view.skipped ? <button type="button" className="link-btn about-version-skip" onClick={update.skip}>{t("update.skip")}</button> : null}
            <button type="button" className="btn sm primary about-version-action" onClick={update.open}>{t("about.download")}</button>
          </>
        ) : (
          <button type="button" className="link-btn about-version-action" onClick={update.check} disabled={checking}>{t("about.checkUpdate")}</button>
        )}
      </span>
    </div>
  );
}
