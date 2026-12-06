//! 自动翻译：列表标题的按需批量翻译、文章卡片标注与阅读页判定。约定见翻译规格「自动翻译」。
//! 标题译文只用于显示，不改规则、兴趣、嵌入与全文索引；日志不记标题原文和译文。

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::time::Duration;

use rrss_core::articles::ROW_CARD;
use rrss_core::translations::{self, FeedAuto};
use rrss_render::TranslateUnit;
use rusqlite::Connection;

use super::{Config, TranslateBackend, spawn_db, validate_units, window};
use crate::views::{
    ArticleView, AutoBodyState, AutoTranslateView, TitleTranslationView, TitleTranslations,
    TranslationCommandError, TranslationFailure,
};

/// 一次最多翻的标题数；前端按这个分批。由 export_ts 导出前端常量。
pub const MAX_TITLES: usize = 20;
/// 单窗期限：超时后若整批期限未到就对半拆窗，避免无全局超时的 HTTP / DeepL 耗死整批。
const WINDOW_TIMEOUT: Duration = Duration::from_secs(30);
/// 一批标题的总期限（含拆窗重试）；到期没轮到的留给前端稍后重试。
const BATCH_TIMEOUT: Duration = Duration::from_secs(90);
/// 存下的译文标题上限（字符）；超出说明服务答非所问，丢掉。
const MAX_TITLE_CHARS: usize = 400;

pub const PAUSED_DISABLED: &str = "disabled";
pub const PAUSED_UNCONFIGURED: &str = "unconfigured";
pub const PAUSED_BUDGET: &str = "budget";
/// 服务拒绝（认证、额度、限流、配置）：中途停下，前端暂停后再试。
pub const PAUSED_SERVICE: &str = "service";

/// 当前设置下哪些文章自动翻译。每次查询现读，不缓存。
pub(crate) struct Policy {
    enabled: bool,
    config: Option<Config>,
    lang: String,
    titles: bool,
    body: bool,
    view: String,
    max_words: i64,
    english_only: bool,
    feeds: HashMap<i64, FeedAuto>,
}

impl Policy {
    pub(crate) fn read(conn: &Connection) -> rrss_core::Result<Self> {
        use crate::settings_schema::current;
        let enabled = translations::is_enabled(conn)?;
        let config = if enabled {
            Config::optional(conn)?.filter(usable)
        } else {
            None
        };
        Ok(Self {
            enabled,
            config,
            lang: crate::ui_language::translate_target(conn)?,
            titles: current(conn, translations::AUTO_TITLES_KEY)? == "1",
            body: current(conn, translations::AUTO_BODY_KEY)? == "1",
            view: current(conn, translations::AUTO_VIEW_KEY)?,
            max_words: current(conn, translations::AUTO_MAX_WORDS_KEY)?
                .parse()
                .unwrap_or(6000),
            english_only: current(conn, translations::AUTO_SCOPE_KEY)? == "en",
            feeds: translations::feed_autos(conn)?,
        })
    }

    fn feed(&self, feed_id: i64) -> FeedAuto {
        self.feeds
            .get(&feed_id)
            .copied()
            .unwrap_or(FeedAuto::Follow)
    }

    /// 标题自动翻译对这个源生效：总开关开着、服务可用、全局或按源打开。
    fn titles_for(&self, feed_id: i64) -> bool {
        self.config.is_some() && self.feed(feed_id).applies(self.titles)
    }

    /// 正文自动翻译对这个源生效（服务不可用时阅读页仍要说明原因）。
    fn body_for(&self, feed_id: i64) -> bool {
        self.enabled && self.feed(feed_id).applies(self.body)
    }

    /// 没有任何源会翻标题时跳过整页的逐条判断。
    fn any_titles(&self) -> bool {
        self.config.is_some()
            && (self.titles || self.feeds.values().any(|auto| *auto == FeedAuto::Always))
    }

    fn uses_budget(&self) -> bool {
        self.config
            .as_ref()
            .is_some_and(|config| config.backend == TranslateBackend::Complete)
    }
}

/// DeepL 官方没有 Key 时等同未配置；其余后端在读配置时已校验地址。
fn usable(config: &Config) -> bool {
    !matches!(&config.backend, TranslateBackend::DeepL { api_key, .. }
        if api_key.as_deref().is_none_or(|key| key.trim().is_empty()))
}

/// 生成预算用完时不自动发请求；手动翻译不经过这里。
fn budget_exhausted(conn: &Connection) -> rrss_core::Result<bool> {
    match rrss_core::ai_store::ensure_auto_job_budget(
        conn,
        rrss_core::ai_store::BudgetKind::Generation,
    ) {
        Ok(()) => Ok(false),
        Err(rrss_core::Error::DailyBudgetExhausted) => Ok(true),
        Err(error) => Err(error),
    }
}

struct ResolvedArticle {
    title: String,
    foreign: Option<String>,
}

/// Shared by annotation and request preparation; safe inside a read snapshot.
fn resolve_article_langs(
    conn: &Connection,
    ids: &[i64],
    policy: &Policy,
) -> rrss_core::Result<HashMap<i64, ResolvedArticle>> {
    let rows = translations::article_languages(conn, ids)?;
    let feeds: Vec<_> = rows
        .iter()
        .filter(|row| row.lang.is_none() && policy.titles_for(row.feed_id))
        .map(|row| row.feed_id)
        .collect();
    let priors = translations::feed_language_priors(conn, &feeds)?;
    let mut resolved = HashMap::new();
    for row in rows {
        if !policy.titles_for(row.feed_id) {
            continue;
        }
        let detected = row.lang.or_else(|| {
            let prose = if let Some(text) = row.fulltext_preview.filter(|s| !s.is_empty()) {
                rrss_render::markdown_prose_preview(&text, 2000)
            } else {
                rrss_render::html_prose_preview(
                    row.html_preview.as_deref().unwrap_or_default(),
                    2000,
                )
            };
            rrss_render::detect_article_lang(
                &row.title,
                &prose,
                priors.get(&row.feed_id).map(String::as_str),
            )
        });
        let foreign = detected
            .as_deref()
            .and_then(|lang| {
                rrss_render::foreign_lang_code(lang, &policy.lang, policy.english_only)
            })
            .map(str::to_owned);
        resolved.insert(
            row.id,
            ResolvedArticle {
                title: row.title,
                foreign,
            },
        );
    }
    Ok(resolved)
}

/// 给列表的文章卡片标上外文语言码、已有的标题译文和正文译文状态。
pub fn annotate(conn: &Connection, articles: &mut [ArticleView]) -> rrss_core::Result<()> {
    let policy = Policy::read(conn)?;
    if !policy.any_titles() {
        return Ok(());
    }
    let ids: Vec<_> = articles
        .iter()
        .filter(|a| a.row_kind == ROW_CARD && policy.titles_for(a.feed_id))
        .map(|a| a.id)
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let resolved = resolve_article_langs(conn, &ids, &policy)?;
    let mut foreign = Vec::new();
    for article in articles.iter_mut() {
        if article.row_kind != ROW_CARD {
            continue;
        }
        if let Some(lang) = resolved
            .get(&article.id)
            .and_then(|row| row.foreign.as_ref())
        {
            article.title_lang = Some(lang.clone());
            foreign.push(article.id);
        }
    }
    if foreign.is_empty() {
        return Ok(());
    }
    let titles = translations::title_translations(conn, &foreign, &policy.lang)?;
    let engine = policy.config.as_ref().map(|config| config.backend.id());
    let bodies = match engine {
        Some(engine) => translations::body_translated(conn, &foreign, &policy.lang, engine)?,
        None => Default::default(),
    };
    for article in articles.iter_mut().filter(|a| a.title_lang.is_some()) {
        article.title_translation = titles.get(&article.id).cloned();
        article.body_translated = Some(bodies.contains(&article.id));
    }
    Ok(())
}

enum Prepared {
    /// 不发请求；已存的译文照样带回。
    Paused(&'static str, Vec<(i64, String)>),
    Ready {
        config: Config,
        lang: String,
        items: Vec<(i64, String)>,
        stored: Vec<(i64, String)>,
    },
}

fn prepare(conn: &Connection, ids: &[i64]) -> rrss_core::Result<Prepared> {
    let policy = Policy::read(conn)?;
    if !policy.enabled {
        return Ok(Prepared::Paused(PAUSED_DISABLED, Vec::new()));
    }
    let Some(config) = policy.config.clone() else {
        return Ok(Prepared::Paused(PAUSED_UNCONFIGURED, Vec::new()));
    };
    let mut existing = translations::title_translations(conn, ids, &policy.lang)?;
    let missing: Vec<_> = ids
        .iter()
        .copied()
        .filter(|id| !existing.contains_key(id))
        .collect();
    let mut resolved = if missing.is_empty() {
        HashMap::new()
    } else {
        resolve_article_langs(conn, &missing, &policy)?
    };
    let mut items = Vec::new();
    let mut stored = Vec::new();
    for &id in ids {
        if let Some(title) = existing.remove(&id) {
            stored.push((id, title));
            continue;
        }
        if let Some(row) = resolved.remove(&id)
            && row.foreign.is_some()
        {
            items.push((id, row.title));
        }
    }
    if !items.is_empty() && policy.uses_budget() && budget_exhausted(conn)? {
        return Ok(Prepared::Paused(PAUSED_BUDGET, stored));
    }
    Ok(Prepared::Ready {
        config,
        lang: policy.lang,
        items,
        stored,
    })
}

fn clean_title(raw: &str) -> Option<String> {
    let title = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    (!title.is_empty() && title.chars().count() <= MAX_TITLE_CHARS).then_some(title)
}

/// 从一窗输出里挑出可信的标题译文：未请求的编号丢弃，重复编号两份都不采信，
/// 多条窗里末尾粘入 `}, {` 的或经清洗为空 / 超长的也丢弃。
fn valid_titles(window: &[TranslateUnit], out: &[TranslateUnit]) -> HashMap<u32, String> {
    let sources: HashMap<u32, &str> = window
        .iter()
        .map(|unit| (unit.i, unit.t.as_str()))
        .collect();
    let mut seen: HashMap<u32, Option<&str>> = HashMap::new();
    for unit in out {
        if !sources.contains_key(&unit.i) {
            continue;
        }
        seen.entry(unit.i)
            .and_modify(|slot| *slot = None)
            .or_insert(Some(unit.t.as_str()));
    }
    let multi = window.len() > 1;
    let mut done = HashMap::new();
    for (id, raw) in seen {
        let Some(raw) = raw else {
            continue;
        };
        if multi && window::has_json_boundary_leak(sources[&id], raw) {
            continue;
        }
        if let Some(title) = clean_title(raw) {
            done.insert(id, title);
        }
    }
    done
}

/// 翻译一批列表标题并存下，连同已存的译文一起返回。只处理当前确实生效的外文标题，其余忽略。
/// 一窗出错不连累整批：能用的译文照收，缺的和出错的窗拆小再试，仍不行的列进 `failed` 让前端稍后重试。
pub async fn translate_titles(
    path: &Path,
    client: &reqwest::Client,
    ids: Vec<i64>,
) -> Result<TitleTranslations, TranslationCommandError> {
    let mut ids = ids;
    ids.sort_unstable();
    ids.dedup();
    ids.truncate(MAX_TITLES);
    let prepared = spawn_db(path.to_owned(), move |conn| prepare(conn, &ids))
        .await
        .map_err(|err| TranslationCommandError::from(window::classify(&err)))?;
    let views = |titles: Vec<(i64, String)>| -> Vec<TitleTranslationView> {
        titles
            .into_iter()
            .map(|(id, title)| TitleTranslationView { id, title })
            .collect()
    };
    let (config, lang, items, stored) = match prepared {
        Prepared::Paused(reason, stored) => {
            return Ok(TitleTranslations {
                titles: views(stored),
                paused: Some(reason.into()),
                failed: Vec::new(),
            });
        }
        Prepared::Ready {
            config,
            lang,
            items,
            stored,
        } => (config, lang, items, stored),
    };
    if items.is_empty() {
        return Ok(TitleTranslations {
            titles: views(stored),
            paused: None,
            failed: Vec::new(),
        });
    }
    let run = run_windows(&config, path, client, &items).await;
    let engine = config.backend.id();
    if !run.titles.is_empty() {
        let saved = run.titles.clone();
        spawn_db(path.to_owned(), move |conn| {
            translations::put_title_translations(conn, &lang, engine, &saved)
        })
        .await
        .map_err(|err| TranslationCommandError::from(window::classify(&err)))?;
    }
    if run.failed.is_empty() && run.paused.is_none() {
        tracing::debug!(
            backend = engine,
            requested = items.len(),
            translated = run.titles.len(),
            "translated list titles"
        );
    } else {
        tracing::warn!(
            backend = engine,
            requested = items.len(),
            translated = run.titles.len(),
            failed = run.failed.len(),
            error_kind = ?run.failure,
            paused = ?run.paused,
            "list title translation incomplete"
        );
    }
    Ok(TitleTranslations {
        titles: views(stored.into_iter().chain(run.titles).collect()),
        paused: run.paused.map(Into::into),
        failed: run.failed,
    })
}

/// 一批标题逐窗翻译的结果；`failed` 与 `titles` 不重叠，停下时没轮到的两边都不在。
#[derive(Debug, Default)]
struct Run {
    titles: Vec<(i64, String)>,
    failed: Vec<i64>,
    paused: Option<&'static str>,
    /// 最近一次窗级失败的类别，只进日志。
    failure: Option<TranslationFailure>,
}

/// 按窗翻译：先按服务正常的窗口切分，窗级失败时
/// - 输出缺条或不成形、超时：拆成两半重试，单条仍失败才算失败；
/// - 认证、额度、限流、配置：停下，报 `service` 暂停；
/// - 网络等其他：这一窗与剩下的都算失败，留给前端稍后重试。
///
/// 单窗与整批各有期限，到期后剩下的也算失败。用大模型时每发一窗前查一次生成预算。
async fn run_windows(
    config: &Config,
    path: &Path,
    client: &reqwest::Client,
    items: &[(i64, String)],
) -> Run {
    run_windows_with_timeouts(config, path, client, items, WINDOW_TIMEOUT, BATCH_TIMEOUT).await
}

async fn run_windows_with_timeouts(
    config: &Config,
    path: &Path,
    client: &reqwest::Client,
    items: &[(i64, String)],
    window_timeout: Duration,
    batch_timeout: Duration,
) -> Run {
    let units: Vec<TranslateUnit> = items
        .iter()
        .enumerate()
        .map(|(i, (_, title))| TranslateUnit {
            i: i as u32,
            t: title.clone(),
        })
        .collect();
    let mut queue: VecDeque<Vec<TranslateUnit>> =
        if matches!(config.backend, TranslateBackend::DeepLx { .. }) {
            units.iter().map(|unit| vec![unit.clone()]).collect()
        } else {
            super::chunk_units(&units, config.chunk_chars).into()
        };
    let id_of = |unit: &TranslateUnit| items[unit.i as usize].0;
    let uses_budget = config.backend == TranslateBackend::Complete;
    let deadline = tokio::time::Instant::now() + batch_timeout;
    let mut run = Run::default();
    let mut first = true;
    while let Some(window) = queue.pop_front() {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            run.failure = Some(TranslationFailure::Timeout);
            run.failed.extend(window.iter().map(id_of));
            run.failed
                .extend(queue.drain(..).flatten().map(|unit| id_of(&unit)));
            break;
        }
        if !first && uses_budget {
            let path = path.to_owned();
            if spawn_db(path, budget_exhausted).await.unwrap_or(true) {
                run.paused = Some(PAUSED_BUDGET);
                break;
            }
        }
        first = false;
        let window_deadline = (tokio::time::Instant::now() + window_timeout).min(deadline);
        let result = match tokio::time::timeout_at(
            window_deadline,
            translate_window(config, path, client, &window),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err(TranslationFailure::Timeout),
        };
        let failure = match result {
            Ok(out) => {
                let mut done = valid_titles(&window, &out);
                let missing: Vec<_> = window
                    .iter()
                    .filter(|unit| !done.contains_key(&unit.i))
                    .cloned()
                    .collect();
                for unit in &window {
                    if let Some(title) = done.remove(&unit.i) {
                        run.titles.push((id_of(unit), title));
                    }
                }
                if missing.is_empty() {
                    continue;
                }
                if missing.len() < window.len() {
                    // 有进展：缺的单独再发一窗，不连累已收下的。
                    queue.push_front(missing);
                    continue;
                }
                TranslationFailure::InvalidOutput
            }
            Err(failure) => failure,
        };
        run.failure = Some(failure);
        if failure.stops_job() {
            run.paused = Some(PAUSED_SERVICE);
            queue.clear();
            break;
        }
        if failure.splittable() && tokio::time::Instant::now() < deadline {
            if window.len() > 1 {
                let (left, right) = window.split_at(window.len() / 2);
                queue.push_front(right.to_vec());
                queue.push_front(left.to_vec());
            } else {
                run.failed.extend(window.iter().map(id_of));
            }
            continue;
        }
        run.failed.extend(window.iter().map(id_of));
        run.failed
            .extend(queue.drain(..).flatten().map(|unit| id_of(&unit)));
    }
    if run.paused.is_some() {
        // 停在中途：没轮到的不算失败，前端恢复后会重新登记。
        run.failed.clear();
    }
    run
}

/// 发一窗。大模型的输出逐条校验：缺条、越界、重复或超长只丢那几条，整窗全部合法才写缓存。
async fn translate_window(
    config: &Config,
    path: &Path,
    client: &reqwest::Client,
    window: &[TranslateUnit],
) -> Result<Vec<TranslateUnit>, TranslationFailure> {
    let out = if config.backend == TranslateBackend::Complete {
        super::complete_window(path, client, config, window, false, |value| {
            let (translated, stray) = super::remap_units(window, super::parse_units(value)?);
            let complete = !stray
                && validate_units(window, &translated).is_ok()
                && valid_titles(window, &translated).len() == window.len();
            Ok((translated, complete))
        })
        .await
    } else {
        super::non_complete_window(path, client, config, window).await
    };
    out.map_err(|err| window::classify(&err))
}

/// 阅读页的自动翻译判定。标题或正文自动翻译对这篇生效、且是外文时才有值。
pub(crate) fn reader_auto(
    conn: &Connection,
    article: &rrss_core::ArticleRow,
    doc: &rrss_render::Document,
    cached: bool,
) -> rrss_core::Result<Option<AutoTranslateView>> {
    let policy = Policy::read(conn)?;
    let titles = policy.titles_for(article.feed_id);
    let body = policy.body_for(article.feed_id);
    if !policy.enabled || !(titles || body) {
        return Ok(None);
    }
    // The stored article language retains entry-specific evidence when prose is
    // short; new, stronger body evidence still overrides it in the detector.
    let feed_prior = if article.lang.is_none() {
        translations::feed_language_priors(conn, &[article.feed_id])?.remove(&article.feed_id)
    } else {
        None
    };
    let prior = article.lang.as_deref().or(feed_prior.as_deref());
    let prose = rrss_render::document_prose_preview(doc, 2000);
    let detected = if prose.trim().is_empty() && article.lang.is_some() {
        article.lang.clone()
    } else {
        rrss_render::detect_article_lang(&article.title, &prose, prior)
    };
    let Some(lang) = detected
        .as_deref()
        .and_then(|lang| rrss_render::foreign_lang_code(lang, &policy.lang, policy.english_only))
    else {
        return Ok(None);
    };
    let plain = rrss_render::units_plain(&rrss_render::extract_units(&article.title, doc));
    let words = i64::try_from(rrss_render::word_count(&plain)).unwrap_or(i64::MAX);
    let state = if !body {
        AutoBodyState::Off
    } else if policy.config.is_none() {
        AutoBodyState::Unconfigured
    } else if cached {
        AutoBodyState::Cached
    } else if words > policy.max_words {
        AutoBodyState::TooLong
    } else if policy.uses_budget() && budget_exhausted(conn)? {
        AutoBodyState::Budget
    } else {
        AutoBodyState::Start
    };
    let title =
        translations::title_translations(conn, &[article.id], &policy.lang)?.remove(&article.id);
    Ok(Some(AutoTranslateView {
        lang: lang.into(),
        title,
        body: state,
        words,
        max_words: policy.max_words,
        view: policy.view,
    }))
}

#[cfg(test)]
mod tests;
