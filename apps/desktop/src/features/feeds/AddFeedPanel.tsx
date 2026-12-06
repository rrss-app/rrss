import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, openExternal, type DiscoveredFeed, type FeedTree } from "../../lib/api";
import { feedKeys, feedQueryOptions } from "../../lib/feedQuery";
import { formatError } from "../../lib/errors";
import { formatPublished } from "../../lib/time";
import { Icon, type IconName } from "../../components/Icon";
import { SourceAvatar } from "../../components/ArticleCard";
import { MenuSelect } from "../../components/MenuSelect";
import { settingsChanged, useSettingsWrite } from "../../settings/editState";
import { Trans, useTranslation } from "../../i18n";
import {
  candidateTitle, subscribeFeeds, subscribedMessage, useFeedDiscovery,
  type DiscoverOutcome, type FolderTarget, type SubscribeReport,
} from "./addFeed";

/** RSSHub 结果的「打开路由文档」：只在用户点了以后用系统浏览器打开。 */
const RSSHUB_ROUTES = "https://docs.rsshub.app/routes/";
const NEW_FOLDER = "new";
const FEED_TYPE: Record<DiscoveredFeed["feed_type"], string> = { rss: "RSS", atom: "Atom", json: "JSON Feed" };

type Write = () => Promise<{ message: string; report?: SubscribeReport }>;

/**
 * 添加订阅面板：空焦点页就地显示（`page`，大号输入框），订阅栏「添加订阅…」与「设置 → 订阅」打开同一面板的弹层（`dialog`）。
 * 一个输入框接受网站、文章或 feed 地址，走源发现；候选勾选后逐个订阅，可顺手放进文件夹。OPML 选文件后直接导入。
 * 订阅前只有源发现访问用户输入的站点，面板不预取、不推荐任何站点。
 */
export function AddFeedPanel({ variant, initialQuery = "", onDone, onComplete, onChanged, onNetworkSettings }: {
  variant: "page" | "dialog";
  /** 设置页地址框里已有的地址：带进弹层，打开就查找。 */
  initialQuery?: string;
  /** 订阅或导入产生提示：外层显示 toast（部分失败时也通知已成功的项）。 */
  onDone: (message: string) => void;
  /** 整次订阅或导入没有遗留失败：外层弹层随之关闭。 */
  onComplete?: () => void;
  /** 订阅树变了：拿到新树后交给焦点与订阅视图。 */
  onChanged: (tree?: FeedTree) => void;
  /** 「页面打不开」的「网络设置」。 */
  onNetworkSettings?: () => void;
}) {
  const { t } = useTranslation("feeds");
  const client = useQueryClient();
  const tree = useQuery(feedQueryOptions()).data;
  const discovery = useFeedDiscovery();
  const { state } = discovery;
  const [query, setQuery] = useState(initialQuery);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [justAdded, setJustAdded] = useState<ReadonlySet<string>>(new Set());
  const [folder, setFolder] = useState("");
  const [folderName, setFolderName] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const opml = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const { writing, run } = useSettingsWrite({
    mutationKey: feedKeys.write,
    mutationFn: async (write: Write) => {
      await client.cancelQueries({ queryKey: feedKeys.tree, exact: true });
      const result = await write();
      await settingsChanged(client);
      // 回读失败时仍让依赖方自己重读，不传播旧树。
      const fresh = await client.fetchQuery(feedQueryOptions()).catch(() => undefined);
      changed.current(fresh);
      return result;
    },
  });

  const { start } = discovery;
  const autoStarted = useRef<string | null>(null);
  useEffect(() => {
    const trimmed = initialQuery.trim();
    if (!trimmed || autoStarted.current === trimmed) return;
    autoStarted.current = trimmed;
    void start(trimmed);
    return () => {
      if (autoStarted.current === trimmed) autoStarted.current = null;
    };
  }, [initialQuery, start]);

  const startSearch = (target: string) => {
    if (!target.trim()) { input.current?.focus(); return; }
    setProblem(null);
    setJustAdded(new Set());
    setSelected(new Set());
    void discovery.start(target);
  };
  const find = (event?: FormEvent) => {
    event?.preventDefault();
    startSearch(query);
  };
  // 候选到了：默认勾第一个没订阅的。
  const found = state.phase === "found" ? state.candidates : null;
  useEffect(() => {
    if (!found) return;
    const first = found.find((feed) => !feed.subscribed);
    setSelected(first ? new Set([first.url]) : new Set());
  }, [found]);

  const subscribed = (feed: DiscoveredFeed) => feed.subscribed || justAdded.has(feed.url);
  const folderTarget = (): FolderTarget => folder === NEW_FOLDER
    ? { kind: "new", name: folderName.trim() || t("addFeed.folder.defaultName") }
    : folder ? { kind: "existing", id: Number(folder) } : { kind: "none" };
  const subscribe = async () => {
    if (!found) return;
    const items = found.filter((feed) => selected.has(feed.url) && !subscribed(feed)).map((feed) => ({ url: feed.url, title: candidateTitle(feed) }));
    if (!items.length) return;
    const target = folderTarget();
    setProblem(null);
    const outcome = await run(async () => {
      const report = await subscribeFeeds(items, target);
      return { report, message: subscribedMessage(report) };
    });
    if (outcome.status !== "done") {
      if (outcome.status === "failed" && outcome.mounted) setProblem({ failed: [], folderError: null, error: formatError(outcome.error) });
      return;
    }
    const { report, message } = outcome.data;
    if (!report) return;
    if (!report.failed.length && !report.folderError) { onDone(message); onComplete?.(); return; }
    // 部分失败或文件夹失败：成功的照常提示，面板留着展示原因并允许重试；已新建的文件夹直接切过去，避免重试建重名目录。
    if (message) onDone(message);
    if (!outcome.mounted) return;
    if (report.createdFolderId != null) {
      setFolder(String(report.createdFolderId));
      setFolderName("");
    }
    setJustAdded((old) => new Set([...old, ...report.added.map((item) => item.url)]));
    setSelected(new Set(report.failed.map((item) => item.url)));
    setProblem({ failed: report.failed, folderError: report.folderError });
  };
  const importOpml = async (file: File) => {
    setProblem(null);
    const outcome = await run(async () => {
      const result = await api.importOpml(await file.text());
      if (!result.imported) {
        return { message: result.skipped_same_url ? t("addFeed.opml.nothing", { skipped: result.skipped_same_url }) : t("addFeed.opml.empty") };
      }
      const foldersPart = result.folders ? t("addFeed.opml.folders", { count: result.folders }) : "";
      const key = result.skipped_same_url ? "addFeed.opml.doneSkipped" : "addFeed.opml.done";
      return { message: t(key, { count: result.imported, foldersPart, skipped: result.skipped_same_url }) };
    });
    if (outcome.status === "done") { onDone(outcome.data.message); onComplete?.(); }
    else if (outcome.status === "failed" && outcome.mounted) setProblem({ failed: [], folderError: null, error: t("addFeed.opml.failed", { reason: formatError(outcome.error) }) });
  };

  const searching = state.phase === "searching";
  const folders = tree?.folders ?? [];
  const fresh = found?.filter((feed) => !subscribed(feed)) ?? [];
  const count = fresh.filter((feed) => selected.has(feed.url)).length;
  return <div className="add-feed" data-variant={variant}>
    <form className="add-feed-finder" onSubmit={find}>
      <label className="add-feed-field">
        <Icon name="rss" size={variant === "page" ? 18 : 15} />
        <input ref={input} type="text" inputMode="url" spellCheck={false} autoComplete="off" value={query} disabled={writing}
          aria-label={t("addFeed.urlAria")} placeholder={t("addFeed.urlPlaceholder")} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <button type="submit" className="btn primary" disabled={searching || writing}>{t("addFeed.find")}</button>
    </form>
    <p className="add-feed-alt">
      <span>{t("addFeed.opml.lead")}</span>
      <button type="button" className="link-btn" disabled={writing} onClick={() => opml.current?.click()}>{t("addFeed.opml.import")}</button>
      <input ref={opml} type="file" accept=".opml,.xml,text/xml" hidden onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) void importOpml(file);
      }} />
    </p>
    {problem ? <ProblemNote problem={problem} /> : null}
    {state.phase === "idle" ? <p className="add-feed-fine"><Icon name="lock" size={13} />{t("addFeed.privacy")}</p> : null}
    {state.phase === "cancelled" ? <p className="add-feed-fine" role="status">{t("addFeed.cancelled")}</p> : null}
    {state.phase === "searching" ? <div className="add-feed-finding" role="status" aria-live="polite">
      <Icon name="spinner" size={15} className="spin" />
      <span><Trans t={t} i18nKey="addFeed.searching" values={{ host: state.host }} components={{ b: <b /> }} /></span>
      <button type="button" className="link-btn" onClick={discovery.cancel}>{t("addFeed.cancel")}</button>
    </div> : null}
    {state.phase === "outcome" ? <Outcome code={state.code} error={state.error} onRetry={() => startSearch(state.url)} onNetworkSettings={onNetworkSettings}
      onOpenSite={() => void openExternal(state.url)} /> : null}
    {state.phase === "found" ? <div className="add-feed-found">
      <div className="add-feed-found-head">
        {state.direct ? <><b>{t("addFeed.found.direct")}</b><small>{t("addFeed.found.directHint")}</small></>
          : <><span><Trans t={t} i18nKey="addFeed.found.count" values={{ host: state.host, count: state.candidates.length }} components={{ b: <b /> }} /></span>
            {state.candidates.length > 1 ? <small>{t("addFeed.found.firstHint")}</small> : null}</>}
      </div>
      <ul className="add-feed-cands" aria-label={t("addFeed.found.listAria")}>
        {state.candidates.map((feed) => <Candidate key={feed.url} feed={feed} subscribed={subscribed(feed)} checked={selected.has(feed.url)} disabled={writing}
          onToggle={(on) => setSelected((old) => { const next = new Set(old); if (on) next.add(feed.url); else next.delete(feed.url); return next; })} />)}
      </ul>
      {fresh.length ? <div className="add-feed-actions">
        <label className="add-feed-folder"><span>{t("addFeed.folder.label")}</span>
          <MenuSelect label={t("addFeed.folder.aria")} value={folder} disabled={writing} onChange={setFolder} options={[
            { value: "", label: t("addFeed.folder.none") },
            ...folders.map((item) => ({ value: String(item.id), label: item.label })),
            { value: NEW_FOLDER, label: t("addFeed.folder.new") },
          ]} />
        </label>
        {folder === NEW_FOLDER ? <input className="add-feed-folder-name" value={folderName} disabled={writing} autoFocus
          aria-label={t("addFeed.folder.nameAria")} placeholder={t("addFeed.folder.namePlaceholder")}
          onChange={(event) => setFolderName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && count && !writing) {
              event.preventDefault();
              void subscribe();
            }
          }} /> : null}
        <span className="add-feed-spacer" />
        <button type="button" className="btn primary" data-testid="add-feed-subscribe" disabled={!count || writing} aria-busy={writing} onClick={() => void subscribe()}>
          {count > 1 ? t("addFeed.subscribeMany", { count }) : t("addFeed.subscribe")}</button>
      </div> : <p className="add-feed-fine">{t("addFeed.found.allSubscribed")}</p>}
    </div> : null}
  </div>;
}

function Candidate({ feed, subscribed, checked, disabled, onToggle }: {
  feed: DiscoveredFeed; subscribed: boolean; checked: boolean; disabled: boolean; onToggle: (on: boolean) => void;
}) {
  const { t } = useTranslation("feeds");
  const title = candidateTitle(feed);
  const updated = formatPublished(feed.updated_at);
  const meta = [feed.url.replace(/^https?:\/\//i, ""), updated ? t("addFeed.found.updated", { time: updated }) : "", t("addFeed.found.entries", { count: feed.entry_count })].filter(Boolean);
  return <li>
    <label className="add-feed-cand" data-subscribed={subscribed || undefined}>
      <input type="checkbox" checked={subscribed || checked} disabled={subscribed || disabled} onChange={(event) => onToggle(event.target.checked)} />
      <SourceAvatar title={title} size={30} iconHref="" />
      <span className="add-feed-cand-body">
        <span className="add-feed-cand-title">{title}<span className="add-feed-kind">{FEED_TYPE[feed.feed_type]}</span>
          {subscribed ? <span className="add-feed-subscribed"><Icon name="check" size={12} />{t("addFeed.found.subscribed")}</span> : null}</span>
        <span className="add-feed-cand-meta">{meta.join(" · ")}</span>
        {!subscribed && feed.sample_titles.length ? <span className="add-feed-samples">
          {feed.sample_titles.slice(0, 2).map((sample, index) => <span key={index}>{sample}</span>)}</span> : null}
      </span>
    </label>
  </li>;
}

const OUTCOME: Record<DiscoverOutcome, { tone: "info" | "warn"; icon: IconName }> = {
  page_unavailable: { tone: "warn", icon: "globe" },
  site_protection: { tone: "warn", icon: "lock" },
  no_feed: { tone: "info", icon: "info" },
  rsshub_available: { tone: "info", icon: "layers" },
  failed: { tone: "warn", icon: "warning" },
};

/** 结果码的说明与操作都由前端生成。 */
function Outcome({ code, error, onRetry, onNetworkSettings, onOpenSite }: {
  code: DiscoverOutcome; error?: unknown; onRetry: () => void; onNetworkSettings?: () => void; onOpenSite: () => void;
}) {
  const { t } = useTranslation("feeds");
  const look = OUTCOME[code];
  return <div className="add-feed-note" data-tone={look.tone} data-outcome={code} role="alert">
    <span className="add-feed-note-icon"><Icon name={look.icon} size={18} /></span>
    <div className="add-feed-note-text">
      <strong>{t(`addFeed.outcome.${code}.title`)}</strong>
      <p>{code === "failed" ? formatError(error) : t(`addFeed.outcome.${code}.body`)}</p>
      <div className="add-feed-note-actions">
        {code === "page_unavailable" || code === "failed" ? <button type="button" className="link-btn" onClick={onRetry}>{t("addFeed.outcome.retry")}</button> : null}
        {code === "page_unavailable" && onNetworkSettings ? <button type="button" className="link-btn" onClick={onNetworkSettings}>{t("addFeed.outcome.networkSettings")}</button> : null}
        {code === "site_protection" ? <button type="button" className="link-btn" onClick={onOpenSite}>{t("addFeed.outcome.openInBrowser")}</button> : null}
        {code === "rsshub_available" ? <button type="button" className="link-btn" onClick={() => void openExternal(RSSHUB_ROUTES)}>{t("addFeed.outcome.rsshubDocs")}</button> : null}
      </div>
    </div>
  </div>;
}

/** 订阅后留在面板里的失败：逐条的订阅失败、没能放进文件夹，或整次写入 / 导入失败。 */
type Problem = { failed: SubscribeReport["failed"]; folderError: unknown; error?: string };

function ProblemNote({ problem }: { problem: Problem }) {
  const { t } = useTranslation("feeds");
  return <div className="add-feed-problem" role="alert">
    {problem.error ? <p><Icon name="warning" size={14} />{problem.error}</p> : null}
    {problem.failed.length ? <>
      <p><Icon name="warning" size={14} />{t("addFeed.failed.title", { count: problem.failed.length })}</p>
      <ul>{problem.failed.map((item) => <li key={item.url}><b>{item.title}</b> — {formatError(item.error)}</li>)}</ul>
    </> : null}
    {problem.folderError ? <p><Icon name="warning" size={14} />{t("addFeed.failed.folder", { reason: formatError(problem.folderError) })}</p> : null}
  </div>;
}
