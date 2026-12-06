import type { CSSProperties, Ref } from "react";
import type { FeedTree } from "../../lib/api";
import { Icon } from "../../components/Icon";
import { useTranslation } from "../../i18n";
import { AddFeedPanel } from "./AddFeedPanel";

/** 订阅栏「添加订阅…」与「设置 → 订阅」打开的弹层：与空焦点页是同一个面板。叠层与焦点由根壳管理。 */
export function AddFeedDialog({ rootRef, style, inert, active, initialQuery, onClose, onDone, onChanged, onNetworkSettings }: {
  rootRef: Ref<HTMLDivElement>;
  style?: CSSProperties;
  inert: boolean;
  /** 是最上层：`aria-modal` 只给最上层。 */
  active: boolean;
  initialQuery?: string;
  onClose: () => void;
  onDone: (message: string) => void;
  onChanged: (tree?: FeedTree) => void;
  onNetworkSettings?: () => void;
}) {
  const { t } = useTranslation("feeds");
  return <div className="settings-dialog-scrim" style={style} inert={inert}
    onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={rootRef} className="panel settings-dialog add-feed-dialog" role="dialog" aria-modal={active} aria-labelledby="add-feed-title">
      <div className="add-feed-dialog-head">
        <h3 id="add-feed-title">{t("addFeed.title")}</h3>
        <button type="button" className="icon-btn" aria-label={t("addFeed.close")} data-add-feed-close onClick={onClose}><Icon name="close" size={16} /></button>
      </div>
      <div className="add-feed-dialog-body">
        <AddFeedPanel variant="dialog" initialQuery={initialQuery} onDone={onDone} onComplete={onClose} onChanged={onChanged} onNetworkSettings={onNetworkSettings} />
      </div>
    </div>
  </div>;
}
