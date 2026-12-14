import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Icon } from "./Icon";
import { BrandMark } from "./BrandMark";
import { useTranslation } from "../i18n";
import { api } from "../lib/api";

/** 第三方许可声明：发布构建才嵌入，读不到时显示说明。 */
type Notices = { state: "loading" } | { state: "ready"; text: string } | { state: "missing" };

/** `version`：版本与检查更新一行，由根壳提供；`children`：页脚前的附加入口。 */
export function AboutOverlay({ onClose, style, version, children }: { onClose: () => void; style?: CSSProperties; version?: ReactNode; children?: ReactNode }) {
  const { t } = useTranslation("shell");
  const [notices, setNotices] = useState<Notices | null>(null);
  const request = useRef(0);

  const showNotices = () => {
    const id = ++request.current;
    setNotices({ state: "loading" });
    const settle = (next: Notices) => { if (request.current === id) setNotices(next); };
    api.thirdPartyNotices().then(
      (text) => settle(text ? { state: "ready", text } : { state: "missing" }),
      () => settle({ state: "missing" }),
    );
  };
  const back = () => { request.current++; setNotices(null); };

  return (
    <div className="overlay center" style={style}>
      <button type="button" className="overlay-dismiss" aria-label={t("about.close")} onClick={onClose} />
      <div className={`panel about-panel${notices?.state === "ready" ? " notices" : ""}`} role="dialog" aria-modal="true" aria-labelledby="about-title">
        {notices ? (
          <>
            <h2 id="about-title">{t("about.notices")}</h2>
            {notices.state === "ready"
              ? <pre className="about-notices" tabIndex={0}>{notices.text}</pre>
              : <p className="muted" role="status">{t(notices.state === "loading" ? "about.noticesLoading" : "about.noticesMissing")}</p>}
            <div className="row about-actions">
              <button type="button" className="btn" onClick={back}>{t("about.back")}</button>
            </div>
          </>
        ) : (
          <>
            <div className="about-brand">
              <BrandMark />
              <div>
                <h2 id="about-title">RRSS</h2>
                <p className="muted">{t("about.tagline")}</p>
              </div>
            </div>
            <p>{t("about.intro")}</p>
            <ul className="about-facts">
              <li><Icon name="bookmark" size={14} />{t("about.factLocal")}</li>
              <li><Icon name="cpu" size={14} />{t("about.factModels")}</li>
              <li><Icon name="keyboard" size={14} />{t("about.factKeys")}</li>
            </ul>
            <p className="muted about-license">{t("about.license")}</p>
            {version}
            {children}
            <div className="row about-actions">
              <button type="button" className="link-btn about-notices-link" onClick={showNotices}>{t("about.notices")}</button>
              <button type="button" className="btn" onClick={onClose}>
                {t("about.close")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
