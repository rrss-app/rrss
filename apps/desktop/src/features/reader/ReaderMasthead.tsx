import { useMemo } from "react";
import type { ArticleView, ReaderView } from "../../lib/api";
import { openOriginal } from "../../lib/signals";
import { useTranslation } from "../../i18n";
import { readingMinutes } from "../../lib/readingTime";
import { SourceAvatar } from "../../components/ArticleCard";
import { RelativeTime } from "../../components/RelativeTime";
import { Icon } from "../../components/Icon";
import { punctuate } from "../../components/punctuate";

export function ReaderMasthead({ reader, article, title, originalTitle, titleTranslation, web = false, onSource, sourceOpen }: { reader: ReaderView; article?: ArticleView; title: string; originalTitle?: string; /** 原文视图下显示的标题译文（标题自动翻译）。 */ titleTranslation?: string; web?: boolean; onSource?: () => void; sourceOpen?: boolean }) {
  const { t } = useTranslation("reader");
  const parts = reader.meta.split(" · ");
  const source = reader.feed_title || article?.feed_title || parts[0];
  const badge = <><SourceAvatar title={source} size={18} iconHref={article?.feed_icon_href || reader.feed_icon_href} /><span>{source}</span></>;
  // ReaderView 的历史 meta 是本地 YYYY-MM-DD HH:mm；列表入口优先用结构化时间。
  const fallbackTime = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(parts[1] ?? "") ? new Date(parts[1].replace(" ", "T")).getTime() : NaN;
  const published = article?.published_at ?? (Number.isFinite(fallbackTime) ? fallbackTime : null);
  const minutes = useMemo(() => readingMinutes(reader.document), [reader.document]);
  let domain = "";
  try { domain = new URL(reader.url).hostname; } catch { /* 没有原文地址时不造域名。 */ }
  return <>
    {source && !web ? onSource ? <button type="button" className="reader-source" aria-expanded={!!sourceOpen} onClick={onSource}>{badge}<Icon name="chevronRight" size={12} /></button> : <div className="reader-source">{badge}</div> : null}
    <h1 className="reader-title">{punctuate(title)}</h1>
    {originalTitle ? <p className="reader-original-title">{punctuate(originalTitle)}</p> : titleTranslation ? <p className="reader-original-title" title={t("autoTranslate.titleTranslation")}>{punctuate(titleTranslation)}</p> : null}
    <div className="reader-meta-bar">
      {[
        published != null ? <RelativeTime key="time" ms={published} /> : parts[1] ? <span key="time">{parts[1]}</span> : null,
        minutes && !web ? <span key="length">{t("masthead.minutes", { count: minutes })}</span> : null,
        domain && !web ? <a key="domain" href={reader.url} onClick={event => { event.preventDefault(); void openOriginal(reader.id, reader.url); }}>{domain}</a> : null,
      ].filter(Boolean).flatMap((item, index) => index ? [<span key={`sep-${index}`} className="reader-meta-sep" aria-hidden="true">·</span>, item] : [item])}
    </div>
  </>;
}
