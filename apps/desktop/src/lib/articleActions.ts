import { i18n } from "../i18n";
import { api } from "./api";
import { articleState, type ArticleState } from "./articleState";
import { formatNotice } from "./notice";
import { trackEvent } from "./signals";

/**
 * 收藏或取消收藏一篇（焦点卡片与阅读器共用）：经文章状态写入，成功后记信号并提示；返回是否成功。
 * 各列表与阅读器随文章状态更新，列表的视图副作用（收藏范围重读等）在各自的订阅回调里。
 */
export async function starArticle(id: number, starred: boolean, notify: (notice: { message: string }) => void, store: ArticleState = articleState) {
  try {
    await store.write(id, { starred }, () => api.starArticle(id, starred));
  } catch (err) {
    notify({ message: formatNotice(i18n.t("session.starFailed", { ns: "focus" }), err) });
    return false;
  }
  trackEvent(id, starred ? "star" : "unstar");
  notify({ message: i18n.t(starred ? "session.starred" : "session.unstarred", { ns: "focus" }) });
  return true;
}
