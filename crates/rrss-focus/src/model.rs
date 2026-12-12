//! 焦点排序模型：只读加载与学习，排序作业与回放共用。

use crate::{
    affinity,
    combine::{self, Input, Switches},
    coverage, evidence,
    features::Profile,
    freshness,
    labels::{self, LabelExposure},
    source,
};
use rrss_core::{
    Result,
    features::{FeatureChip, extract_features_with_bigrams},
    signals::{ArticleEvent, EventKind, load_events, rows},
};

use rusqlite::Connection;
use std::collections::{BTreeMap, BTreeSet};

struct Article {
    title: String,
    feed: i64,
    chips: Vec<FeatureChip>,
    published: Option<i64>,
    cluster: Option<i64>,
    created: i64,
}

pub struct Model {
    affinity: affinity::Profile,
    recent_affinity: affinity::Profile,
    affinity_epoch: String,
    vectors: BTreeMap<i64, Vec<f32>>,
    articles: BTreeMap<i64, Article>,
    features: Profile,
    sources: BTreeMap<i64, f64>,
    fitted: Option<super::read_model::Fit<5>>,
    fitted_before: i64,
    /// Recently subscribed feeds (created within `SUBSCRIPTION_WINDOW` of `fitted_before`).
    subscribed: BTreeMap<i64, i64>,
    half_lives: BTreeMap<i64, i64>,
    /// Freshness policy and, under `Shelf`, per-feed shelf life and quiet feeds.
    policy: freshness::Policy,
    windows: BTreeMap<i64, i64>,
    exempt: BTreeSet<i64>,
    cluster_feeds: BTreeMap<i64, Vec<i64>>,
}

// Bind one sorted set per query. Keep separate SQL for a full scan so the
// scoped form can seek by primary key without an OR on the scope parameter.
fn id_json(ids: Option<&BTreeSet<i64>>) -> Result<Option<String>> {
    ids.map(serde_json::to_string)
        .transpose()
        .map_err(|e| rrss_core::Error::Parse(e.to_string()))
}

fn load_articles(
    conn: &Connection,
    before: i64,
    ids: Option<&BTreeSet<i64>>,
) -> Result<BTreeMap<i64, Article>> {
    #[cfg(feature = "rank-perf")]
    let _feature_timer = crate::perf::timer(|s| &mut s.feature_ns);
    let ids = id_json(ids)?;
    let mut sql = String::from("SELECT id,feed_id,author,COALESCE(title,''),canonical_url,published_at,cluster_id,created_at
        FROM articles WHERE expires_at IS NULL AND created_at<?2");
    if ids.is_some() {
        sql.push_str(" AND id IN (SELECT value FROM json_each(?1))");
    }
    let mut stmt = conn.prepare(&sql)?;
    // Bulk construction keeps the full-library tree densely packed.
    let mut articles: BTreeMap<_, _> = stmt
        .query_map(rusqlite::params![ids, before], read_article)?
        .filter_map(std::result::Result::ok)
        .collect::<Vec<_>>()
        .into_iter()
        .collect();
    let sql = if ids.is_some() {
        "SELECT article_id,tag FROM article_tags WHERE article_id IN (SELECT value FROM json_each(?1))
         ORDER BY article_id,tag"
    } else {
        "SELECT t.article_id,t.tag FROM article_tags t JOIN articles a ON a.id=t.article_id
         WHERE a.expires_at IS NULL AND a.created_at<?2 ORDER BY t.article_id,t.tag"
    };
    let mut stmt = conn.prepare(sql)?;
    let mut tags = if ids.is_some() {
        stmt.query([&ids])?
    } else {
        stmt.query(rusqlite::params![ids, before])?
    };
    while let Some(row) = tags.next()? {
        if let (Ok(id), Ok(tag)) = (row.get::<_, i64>(0), row.get::<_, String>(1))
            && let Some(article) = articles.get_mut(&id)
        {
            #[cfg(feature = "rank-perf")]
            crate::perf::record(|s| {
                s.tags += 1;
                s.extraction_calls += 1;
            });
            article.chips.extend(extract_features_with_bigrams(
                None,
                &[tag],
                "",
                None,
                None,
                true,
            ));
        }
    }
    Ok(articles)
}

fn read_article(r: &rusqlite::Row<'_>) -> rusqlite::Result<(i64, Article)> {
    let author: Option<&str> = r.get_ref(2)?.as_str_or_null()?;
    let title: String = r.get(3)?;
    let url: Option<&str> = r.get_ref(4)?.as_str_or_null()?;
    #[cfg(feature = "rank-perf")]
    crate::perf::record(|s| {
        s.articles += 1;
        s.extraction_calls += 1;
    });
    Ok((
        r.get(0)?,
        Article {
            feed: r.get(1)?,
            chips: extract_features_with_bigrams(author, &[], &title, url, None, true),
            title,
            published: r.get(5)?,
            cluster: r.get(6)?,
            created: r.get(7)?,
        },
    ))
}

fn load_cluster_feeds(
    conn: &Connection,
    before: i64,
    clusters: Option<&BTreeSet<i64>>,
) -> Result<BTreeMap<i64, Vec<i64>>> {
    let mut feeds = BTreeMap::<i64, Vec<i64>>::new();
    if clusters.is_some_and(BTreeSet::is_empty) {
        return Ok(feeds);
    }
    let mut sql = String::from(
        "SELECT cluster_id,feed_id FROM articles WHERE expires_at IS NULL AND cluster_id IS NOT NULL AND created_at<?2",
    );
    if clusters.is_some() {
        sql.push_str(" AND cluster_id IN (SELECT value FROM json_each(?1))");
    }
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(rusqlite::params![id_json(clusters)?, before])?;
    while let Some(row) = rows.next()? {
        if let (Ok(cluster), Ok(feed)) = (row.get::<_, i64>(0), row.get::<_, i64>(1)) {
            feeds.entry(cluster).or_default().push(feed);
        }
    }
    Ok(feeds)
}

fn load_vectors(
    conn: &Connection,
    enabled: bool,
    ids: Option<&[i64]>,
) -> Result<BTreeMap<i64, Vec<f32>>> {
    if !enabled {
        return Ok(BTreeMap::new());
    }
    #[cfg(feature = "rank-perf")]
    let _timer = crate::perf::timer(|s| &mut s.vector_ns);
    let vectors = rrss_core::rag::normalized_title_vectors(conn, ids)?;
    #[cfg(feature = "rank-perf")]
    crate::perf::record(|s| s.vectors += vectors.len());
    Ok(vectors)
}

impl Model {
    pub fn load(conn: &Connection, before: i64) -> Result<Self> {
        Self::load_with_affinity(conn, before, true, None)
    }

    pub(crate) fn load_with_affinity(
        conn: &Connection,
        before: i64,
        enabled: bool,
        scope: Option<&[i64]>,
    ) -> Result<Self> {
        Self::load_with_fitted(
            conn,
            before,
            enabled,
            scope,
            super::store::fitted_enabled(conn)?,
        )
    }

    pub(super) fn load_with_fitted(
        conn: &Connection,
        before: i64,
        enabled: bool,
        scope: Option<&[i64]>,
        fitted_enabled: bool,
    ) -> Result<Self> {
        Self::load_cached(conn, before, enabled, scope, fitted_enabled, None)
    }

    pub(super) fn load_cached(
        conn: &Connection,
        before: i64,
        enabled: bool,
        scope: Option<&[i64]>,
        fitted_enabled: bool,
        cache: Option<&mut affinity::ClusterCache>,
    ) -> Result<Self> {
        // From the requested model, not the stored setting: a switch computes its
        // scores before it writes the setting. Too little data falls back to the
        // exact manual model; the Focus pool still applies the shelf life.
        let policy = freshness::policy(fitted_enabled);
        let start = if fitted_enabled {
            i64::MIN
        } else {
            before.saturating_sub(rrss_core::signals::RETENTION_MS)
        };
        let sessions = rrss_core::signals::load_session_summaries(conn, start, before)?;
        // Source opportunities only come from the global ranked Focus stream.
        let exposures = rows(
            conn,
            "SELECT e.id,e.article_id,e.position,e.shown_at,a.feed_id FROM exposures e
             JOIN articles a ON a.id=e.article_id WHERE a.expires_at IS NULL
             AND e.shown_at>=?1 AND e.shown_at<?2 AND e.surface='focus' ORDER BY e.shown_at,e.id",
            start,
            before,
            |r| {
                Ok((
                    LabelExposure {
                        id: r.get(0)?,
                        article_id: r.get(1)?,
                        position: r.get(2)?,
                        shown_at: r.get(3)?,
                    },
                    r.get(4)?,
                ))
            },
        )?;
        let events = load_events(conn, start, before)?;
        let legacy_sql = format!("SELECT f.article_id,f.kind,f.created_at FROM feedback f JOIN articles a ON a.id=f.article_id
             WHERE a.expires_at IS NULL AND f.created_at>=?1 AND f.created_at<?2
             {}", if fitted_enabled { "" } else {
                "AND NOT EXISTS (SELECT 1 FROM article_events e WHERE e.article_id=f.article_id
                 AND e.kind IN ('up','down','star','unstar','cite','ask') AND e.at<?2)"
             });
        let legacy = rows(conn, &legacy_sql, start, before, |r| {
            Ok(ArticleEvent {
                article_id: r.get(0)?,
                kind: r.get(1)?,
                exposure_id: None,
                at: r.get(2)?,
            })
        })?;
        let mut training_events = legacy;
        training_events.extend(events.iter().cloned());
        let mut votes = labels::evidence(&training_events, &sessions, &[], 0);
        if fitted_enabled {
            fitted::add_skips(&mut votes, &exposures, &sessions, &training_events);
        }
        // Do not infer entry point from the frontend's launch-wide exposure map.
        // Old sessions without a valid link remain useful for topic learning only.
        let contexts: BTreeMap<(i64, i64), Option<i64>> = rows(conn,
            "SELECT r.article_id,r.opened_at,CASE WHEN r.via='focus' AND e.surface='focus'
                 AND e.shown_at<=r.opened_at AND r.opened_at-e.shown_at<=86400000
                 THEN e.id ELSE NULL END
             FROM read_sessions r LEFT JOIN exposures e ON e.id=r.exposure_id AND e.article_id=r.article_id
             WHERE r.opened_at>=?1 AND r.opened_at<?2 ORDER BY r.opened_at,r.id",
            start, before, |r| Ok(((r.get(0)?, r.get(1)?), r.get(2)?)))?.into_iter().collect();
        let attributed = |article, at| {
            contexts
                .range((article, i64::MIN)..=(article, at))
                .next_back()
                .filter(|((_, opened), _)| at.saturating_sub(*opened) <= evidence::DAY_MS)
                .and_then(|(_, id)| *id)
        };
        let source_sessions: Vec<_> = sessions
            .iter()
            .filter(|s| {
                contexts
                    .get(&(s.article_id, s.opened_at))
                    .copied()
                    .flatten()
                    .is_some()
            })
            .cloned()
            .collect();
        // Resolve explicit state over the complete event sequence. Unstar/down
        // from another entry point must revoke an earlier attributable reward.
        let source_events: Vec<_> = events
            .iter()
            .filter(|e| {
                e.kind != EventKind::OpenOriginal
                    || (e.exposure_id.is_some() && attributed(e.article_id, e.at) == e.exposure_id)
            })
            .cloned()
            .collect();
        let source_votes = labels::evidence(&source_events, &source_sessions, &[], 0);
        let wanted = scope.map(|ids| {
            ids.iter()
                .copied()
                .chain(votes.iter().map(|v| v.article_id))
                .chain(
                    exposures
                        .iter()
                        .filter(|_| fitted_enabled)
                        .map(|(e, _)| e.article_id),
                )
                .chain(
                    sessions
                        .iter()
                        .filter(|_| fitted_enabled)
                        .map(|s| s.article_id),
                )
                .chain(
                    training_events
                        .iter()
                        .filter(|_| fitted_enabled)
                        .map(|e| e.article_id),
                )
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect::<Vec<_>>()
        });
        // A manual profile needs every vote, including source-only evidence.
        // Fitted training and shelf rates also depend on publication history.
        let scoped = !fitted_enabled && policy == freshness::Policy::Legacy && scope.is_some();
        let feature_ids = wanted.as_ref().filter(|_| scoped).map(|ids| {
            ids.iter()
                .copied()
                .chain(source_votes.iter().map(|v| v.article_id))
                .collect::<BTreeSet<_>>()
        });
        let articles = load_articles(conn, before, feature_ids.as_ref())?;
        let vectors = load_vectors(conn, enabled, wanted.as_deref())?;
        #[cfg(feature = "rank-perf")]
        let training_timer = crate::perf::timer(|s| &mut s.training_ns);
        let (fitted, subscribed) = if fitted_enabled {
            let subscribed: BTreeMap<i64, i64> = rows(
                conn,
                "SELECT id,created_at FROM feeds WHERE created_at>=?1 AND created_at<?2",
                before - fitted::SUBSCRIPTION_WINDOW,
                before,
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?
            .into_iter()
            .collect();
            let fit = fitted::train(
                &articles,
                &vectors,
                &exposures,
                &sessions,
                &training_events,
                &subscribed,
                before,
                policy,
            );
            #[cfg(feature = "rank-perf")]
            crate::perf::record(|s| {
                if fit.is_some() {
                    s.fits += 1
                } else {
                    s.fallbacks += 1
                }
            });
            if fit.is_none() {
                #[cfg(feature = "rank-perf")]
                drop(training_timer);
                // Release the full training set before building the manual fallback.
                drop((articles, vectors));
                return Self::load_with_fitted(conn, before, enabled, scope, false);
            }
            (fit, subscribed)
        } else {
            (None, BTreeMap::new())
        };
        let (feature_profile, affinity, recent_affinity) =
            fitted::profiles(&articles, &vectors, &votes, before, cache);
        #[cfg(feature = "rank-perf")]
        drop(training_timer);
        let space_id = if enabled && !vectors.is_empty() {
            rrss_core::vector_space::active(conn)?.map(|space| space.id)
        } else {
            None
        };
        let focus_exposure_ids: BTreeSet<i64> = exposures.iter().map(|(e, _)| e.id).collect();
        let source_feedback: Vec<_> = source_votes
            .iter()
            .filter_map(|v| {
                let exposure_id = if v.explicit {
                    let id = v.exposure_id?;
                    let matched = attributed(v.article_id, v.at) == Some(id)
                        || (v.weight < 0.0 && focus_exposure_ids.contains(&id));
                    matched.then_some(id)?
                } else {
                    attributed(v.article_id, v.at)?
                };
                Some(source::Feedback {
                    evidence: *v,
                    exposure_id,
                    features: &articles.get(&v.article_id)?.chips,
                })
            })
            .collect();
        let sources = source::learn(&exposures, &source_feedback, before);
        // Include every member of each candidate cluster, even if its text
        // was not needed for training. Repeated feed IDs are intentional.
        let clusters = scope.filter(|_| scoped).map(|ids| {
            ids.iter()
                .filter_map(|id| articles.get(id)?.cluster)
                .collect::<BTreeSet<_>>()
        });
        let cluster_feeds = load_cluster_feeds(conn, before, clusters.as_ref())?;
        // Per-feed publishing rhythm, a fitted-only feature.
        let half_lives = if fitted_enabled {
            fitted::intervals(&articles, before)
        } else {
            BTreeMap::new()
        };
        let (windows, exempt) = if matches!(policy, freshness::Policy::Shelf { .. }) {
            let rates = freshness::rates(
                articles.values().map(|a| {
                    (
                        a.feed,
                        a.published
                            .filter(|p| *p > 0)
                            .map_or(a.created, |p| p.min(a.created)),
                    )
                }),
                before,
            );
            (
                rates
                    .iter()
                    .map(|(f, r)| (*f, freshness::window_for_rate(*r)))
                    .collect(),
                rates
                    .iter()
                    .filter(|(_, r)| freshness::exempt(**r))
                    .map(|(f, _)| *f)
                    .collect(),
            )
        } else {
            (BTreeMap::new(), BTreeSet::new())
        };
        Ok(Self {
            policy,
            windows,
            exempt,
            affinity_epoch: affinity.signature(space_id),
            affinity,
            recent_affinity,
            features: feature_profile,
            fitted,
            fitted_before: before,
            subscribed,
            vectors,
            sources,
            half_lives,
            cluster_feeds,
            articles,
        })
    }

    #[cfg(test)]
    pub(crate) fn article_boost(
        &self,
        id: i64,
        at: i64,
        switches: Switches,
    ) -> Option<combine::Boost> {
        self.article_rank(id, at, switches).map(|(boost, _)| boost)
    }

    pub(crate) fn article_rank(
        &self,
        id: i64,
        at: i64,
        switches: Switches,
    ) -> Option<(combine::Boost, Option<super::topics::Evidence>)> {
        let article = self.articles.get(&id)?;
        Some(self.rank_loaded(id, article, at, switches))
    }

    fn rank_loaded(
        &self,
        id: i64,
        article: &Article,
        at: i64,
        switches: Switches,
    ) -> (combine::Boost, Option<super::topics::Evidence>) {
        #[cfg(feature = "rank-perf")]
        let _timer = crate::perf::timer(|s| &mut s.scoring_ns);
        self.boost_record(
            (id, article.feed),
            &article.chips,
            article.cluster,
            article.published,
            at,
            switches,
        )
    }

    // Full refreshes start with the training dependencies only. Keep all
    // representative titles alive for explanations across batch boundaries.
    // Fitted and shelf models already own the full publication history.
    pub(super) fn score_library(
        mut self,
        conn: &Connection,
        max: i64,
        on: Switches,
        now: i64,
        mut visit: impl FnMut(i64, combine::Boost, Option<super::topics::Evidence>) -> Result<()>,
    ) -> Result<()> {
        const BATCH: usize = 1600;
        let before = self.fitted_before;
        let scoped = self.fitted.is_none() && self.policy == freshness::Policy::Legacy;
        let mut stmt = conn.prepare(
            "SELECT id FROM articles WHERE expires_at IS NULL
            AND created_at<?1 AND id<=?2 ORDER BY id",
        )?;
        let mut rows = stmt.query([before, max])?;
        let mut ids = Vec::with_capacity(BATCH);
        // The learned profiles own their centers. Scoring only needs the
        // current candidates' vectors, even with the fitted scorer.
        self.vectors.clear();
        if scoped {
            // A cluster may span many batches. Read the narrow membership
            // projection once to avoid rescanning a large cluster per batch.
            self.cluster_feeds = load_cluster_feeds(conn, before, None)?;
        }
        loop {
            ids.clear();
            while ids.len() < BATCH {
                let Some(row) = rows.next()? else {
                    break;
                };
                ids.push(row.get::<_, i64>(0)?);
            }
            if ids.is_empty() {
                break;
            }
            let mut batch = BTreeMap::new();
            if scoped {
                let missing = ids
                    .iter()
                    .copied()
                    .filter(|id| !self.articles.contains_key(id))
                    .collect();
                batch = load_articles(conn, before, Some(&missing))?;
            }
            self.vectors = load_vectors(conn, on.affinity, Some(&ids))?;
            for id in &ids {
                if let Some(article) = batch.get(id).or_else(|| self.articles.get(id)) {
                    let (boost, topics) = self.rank_loaded(*id, article, now, on);
                    visit(*id, boost, topics)?;
                }
            }
            self.vectors.clear();
            if ids.len() < BATCH {
                break;
            }
        }
        Ok(())
    }

    /// Evaluation only: unrounded points per component in switch order
    /// (features, source, coverage, freshness, affinity) from the model a full
    /// rebuild at `now` loads with `fitted` requested; `true` when a fit was used.
    #[cfg(feature = "evaluation-clock")]
    pub fn evaluation_points(
        conn: &Connection,
        now: i64,
        fitted: bool,
        ids: &[i64],
    ) -> Result<(bool, BTreeMap<i64, [f64; 5]>)> {
        let on = crate::store::switches(conn)?;
        let model = Self::load_with_fitted(conn, now.saturating_add(1), on.affinity, None, fitted)?;
        let only = |k: usize| Switches {
            features: on.features && k == 0,
            source: on.source && k == 1,
            coverage: on.coverage && k == 2,
            freshness: on.freshness && k == 3,
            affinity: on.affinity && k == 4,
        };
        let points = ids
            .iter()
            .filter(|id| model.articles.contains_key(id))
            .map(|&id| {
                let part = |k| {
                    model
                        .article_rank(id, now, only(k))
                        .map_or(0.0, |(b, _)| b.raw_score)
                };
                (id, std::array::from_fn(part))
            })
            .collect();
        Ok((model.fitted.is_some(), points))
    }

    fn boost_record(
        &self,
        identity: (i64, i64),
        chips: &[FeatureChip],
        cluster: Option<i64>,
        published: Option<i64>,
        at: i64,
        switches: Switches,
    ) -> (combine::Boost, Option<super::topics::Evidence>) {
        let (id, feed) = identity;
        let (affinity, representative, semantic) = self
            .vectors
            .get(&id)
            .filter(|_| switches.affinity)
            .map(|v| {
                let long = self.affinity.score(v);
                let recent = self.recent_affinity.score(v);
                (
                    affinity::combined_score(long.0, recent.0),
                    long.1.or(recent.1),
                    long.1
                        .and_then(|id| self.affinity.semantic_representative(id))
                        .filter(|_| {
                            long.0
                                * self
                                    .fitted
                                    .as_ref()
                                    .map_or(combine::AFFINITY_WEIGHT, |f| f.report.beta[1])
                                >= super::topics::MIN_SUPPORT
                        }),
                )
            })
            .unwrap_or_default();
        let title = representative
            .and_then(|id| self.articles.get(&id))
            .map(|a| a.title.as_str());
        let features = self.features.weighted_for_feed(feed, chips);
        let feeds = cluster.and_then(|c| self.cluster_feeds.get(&c));
        let back_catalog = self.subscribed.get(&feed).is_some_and(|&sub_at| {
            sub_at > 0
                && published.is_some_and(|p| sub_at.saturating_sub(p) > fitted::SUBSCRIPTION_WINDOW)
        });
        // Shelf life: quiet feeds never age for posts published around or after
        // subscription; historical back-catalog imported on day 1 still ages.
        let shelf = match self.policy {
            freshness::Policy::Shelf { quadratic }
                if !self.exempt.contains(&feed) || back_catalog =>
            {
                Some((
                    self.windows
                        .get(&feed)
                        .copied()
                        .unwrap_or(30 * evidence::DAY_MS),
                    quadratic,
                ))
            }
            _ => None,
        };
        let shelf_on = matches!(self.policy, freshness::Policy::Shelf { .. });
        let input = Input {
            affinity: (affinity, title),
            features: &features,
            source: self.sources.get(&feed).copied().unwrap_or(0.0),
            coverage: coverage::score(feeds.map(Vec::as_slice).unwrap_or(&[])),
            freshness: match shelf {
                Some((window, quadratic)) => {
                    freshness::shelf_cost(published, at, window, quadratic)
                }
                None if shelf_on => 0.0,
                None => freshness::penalty(published, at, fitted::ABSOLUTE_HALF_LIFE),
            },
        };
        let mut topic_contributions = None;
        let contributions = self.fitted.as_ref().map(|fit| {
            let interval = self
                .half_lives
                .get(&feed)
                .copied()
                .unwrap_or(14 * evidence::DAY_MS);
            let published = published.or_else(|| self.articles.get(&id).map(|a| a.created));
            let lexical_score = self.features.bounded_score(chips);
            let same_feed_dislike = self.features.same_feed_dislike_penalty(feed, chips);
            let raw = if shelf_on {
                [
                    lexical_score,
                    affinity,
                    shelf.map_or(0.0, |(window, quadratic)| {
                        -freshness::shelf_cost(published, self.fitted_before, window, quadratic)
                    }),
                    input.coverage.1,
                    0.0,
                ]
            } else {
                [
                    lexical_score,
                    affinity,
                    freshness::value(published, self.fitted_before, interval),
                    input.coverage.1,
                    freshness::value(published, self.fitted_before, fitted::ABSOLUTE_HALF_LIFE),
                ]
            };
            let (mut c, mut source) = fit.contributions(feed, raw);
            // Apply explicit same-feed lexical dislikes with at least 0.5x strength
            // so noisy/small fitted beta[0] cannot mute explicit thumbs-down.
            if same_feed_dislike < 0.0 {
                c[0] += same_feed_dislike * fit.report.beta[0].max(0.5);
            }
            // Do not grant the new-subscription discovery prior to old back-catalog
            // archive posts imported on day 1 (published > SUBSCRIPTION_WINDOW ago).
            if let Some(&sub_at) = self.subscribed.get(&feed) {
                if published.is_some_and(|p| {
                    self.fitted_before.saturating_sub(p) > fitted::SUBSCRIPTION_WINDOW
                }) {
                    source -= fitted::subscription_prior(sub_at, self.fitted_before);
                }
            }
            // Do not let daily random exploration draws launch pre-subscription
            // historical back-catalog posts to the top of Focus.
            let draw = fitted::source_draw(fit, feed, at);
            let source = source + if back_catalog { draw.min(0.0) } else { draw };
            topic_contributions = Some((c[0], c[1]));
            [c[0], source, c[3], c[2] + c[4], c[1]]
        });
        let boost = combine::with_contributions(input, switches, contributions);
        let mut evidence = super::topics::Evidence {
            raw_score: boost.raw_score,
            features: if switches.features {
                features
                    .iter()
                    .map(|(_, w)| w)
                    .sum::<f64>()
                    .clamp(-combine::MAX_FEATURE_SCORE, combine::MAX_FEATURE_SCORE)
            } else {
                0.0
            },
            affinity: affinity * combine::AFFINITY_WEIGHT,
            lexical: if switches.features {
                self.features.reliable_keys(&features)
            } else {
                Vec::new()
            },
            semantic: semantic.map(|id| (self.affinity_epoch.clone(), id)),
        };
        if let Some((lexical, vector)) = topic_contributions {
            evidence.features = if switches.features { lexical } else { 0.0 };
            evidence.affinity = if switches.affinity { vector } else { 0.0 };
            let slope = self.fitted.as_ref().unwrap().report.beta[0];
            evidence.lexical.retain_mut(|(_, weight)| {
                *weight *= slope;
                *weight > 0.0
            });
        }
        let evidence = evidence
            .allocation(switches, true)
            .eligible()
            .then_some(evidence);
        (boost, evidence)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rrss_core::signals::Surface;

    fn affinity_article(
        conn: &Connection,
        id: i64,
        title: &str,
        space: (&str, i64),
        vector: &[f32],
        feedback: Option<&str>,
    ) {
        let article_sql = "INSERT INTO articles(id,feed_id,title,created_at) VALUES(?1,1,?2,0)";
        conn.execute(article_sql, rusqlite::params![id, title])
            .unwrap();
        conn.execute(
            "INSERT INTO chunks(article_id,ordinal,kind,text,embedding,model,space_id)
            VALUES(?1,0,'title_summary','',?2,?3,?4)",
            rusqlite::params![id, rrss_core::rag::f32s_to_le(vector), space.0, space.1],
        )
        .unwrap();
        if let Some(kind) = feedback {
            let feedback_sql = "INSERT INTO feedback(article_id,kind,created_at) VALUES(?1,?2,1)";
            conn.execute(feedback_sql, rusqlite::params![id, kind])
                .unwrap();
        }
    }

    #[test]
    fn batched_scores_match_eager_model_across_boundaries_and_fitted_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let conn = rrss_core::db::open_at(&dir.path().join("batched.db")).unwrap();
        let tx = rrss_core::db::write_transaction(&conn).unwrap();
        tx.execute_batch("INSERT INTO feeds(id,url,created_at) VALUES(1,'https://one.example/feed',0),(2,'https://two.example/feed',0);
            INSERT INTO vector_spaces(id,base_url,model,dims,prefix_version,normalized,state,created_at)
            VALUES(1,'','fixture',2,1,0,'active',0);").unwrap();
        for id in 1..=3210 {
            affinity_article(
                &tx,
                id,
                &format!("Wind energy report {id}"),
                ("fixture", 1),
                if id % 3 == 0 { &[1., 0.] } else { &[0., 1.] },
                (id <= 100 || id == 3208).then_some(if id % 5 == 0 { "down" } else { "up" }),
            );
        }
        tx.execute_batch(
            "UPDATE articles SET cluster_id=7 WHERE id IN (1,1601,3208);
          UPDATE articles SET expires_at=5 WHERE id=3;
          UPDATE articles SET created_at=11 WHERE id=3209;
          INSERT INTO article_tags(article_id,tag) VALUES(1,'wave'),(1601,'solar'),(3208,'wave');
          DELETE FROM chunks WHERE article_id IN (2,1602,3210);",
        )
        .unwrap();
        tx.commit().unwrap();
        for (fitted, two_feeds) in [(false, false), (true, false), (true, true)] {
            if two_feeds {
                conn.execute("UPDATE articles SET feed_id=2 WHERE id%2=0", [])
                    .unwrap();
            }
            let eager = Model::load_with_fitted(&conn, 11, true, None, fitted).unwrap();
            assert_eq!(eager.fitted.is_some(), two_feeds);
            let scoped = Model::load_with_fitted(&conn, 11, true, Some(&[]), fitted).unwrap();
            assert_eq!(scoped.fitted.is_some(), two_feeds);
            let mut seen = Vec::new();
            scoped
                .score_library(&conn, 3210, Switches::ALL, 10, |id, boost, topics| {
                    let (expected, evidence) = eager.article_rank(id, 10, Switches::ALL).unwrap();
                    assert_eq!(
                        boost.raw_score.to_bits(),
                        expected.raw_score.to_bits(),
                        "article {id}"
                    );
                    assert_eq!(boost.score, expected.score, "article {id}");
                    assert_eq!(
                        crate::cache::encode(&boost.reasons, topics)?,
                        crate::cache::encode(&expected.reasons, evidence)?,
                        "article {id}"
                    );
                    seen.push(id);
                    Ok(())
                })
                .unwrap();
            assert_eq!(seen, eager.articles.keys().copied().collect::<Vec<_>>());
        }
    }

    #[test]
    fn default_learning_score_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let conn = rrss_core::db::open_at(&dir.path().join("snapshot.db")).unwrap();
        conn.execute_batch("INSERT INTO feeds(id,url,created_at) VALUES(1,'https://snapshot.example/rss',0);
            INSERT INTO vector_spaces(id,base_url,model,dims,prefix_version,normalized,state,created_at)
            VALUES(1,'','fixture',2,1,0,'active',0);").unwrap();
        for id in 1..=12 {
            affinity_article(
                &conn,
                id,
                if id <= 10 {
                    "orbital mechanics"
                } else {
                    "harbor sailing"
                },
                ("fixture", 1),
                if id <= 10 { &[1.0, 0.0] } else { &[0.0, 1.0] },
                (id <= 10).then_some(if id <= 8 { "up" } else { "down" }),
            );
        }
        conn.execute("UPDATE articles SET published_at=0", [])
            .unwrap();
        let model = Model::load(&conn, evidence::DAY_MS).unwrap();
        let snapshot: Vec<_> = [1, 9, 11]
            .into_iter()
            .map(|id| {
                let boost = model
                    .article_boost(id, evidence::DAY_MS, Switches::ALL)
                    .unwrap();
                (id, boost.score, boost.raw_score.to_bits())
            })
            .collect();
        assert_eq!(
            snapshot,
            vec![
                (1, 3, 4614801218869968552),
                (9, 3, 4614801218869968552),
                (11, 0, 13824476378647119628),
            ]
        );
    }

    #[test]
    fn scoped_vectors_and_incremental_ranks_match_full_rebuild() {
        use crate::store;
        use rrss_core::db;
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open_at(&dir.path().join("scoped-rank.db")).unwrap();
        conn.execute_batch("INSERT INTO feeds(id,url,created_at) VALUES(1,'https://rank.invalid',0);
            INSERT INTO vector_spaces(id,base_url,model,dims,prefix_version,normalized,state,created_at)
            VALUES(1,'','fixture',2,1,0,'active',0);").unwrap();
        for id in 1..=600 {
            affinity_article(
                &conn,
                id,
                &format!("Article {id}"),
                ("fixture", 1),
                if id % 2 == 0 {
                    &[1.0, 0.0]
                } else {
                    &[0.0, 1.0]
                },
                (id <= 20).then_some(if id <= 15 { "up" } else { "down" }),
            );
        }
        // 跨两批且候选与反馈有重叠；无关的有向量文章不能读入。
        let ids: Vec<_> = (101..=550).chain([1]).collect();
        let scoped = Model::load_with_affinity(&conn, 3, true, Some(&ids)).unwrap();
        let expected: BTreeSet<_> = (1..=20).chain(ids.iter().copied()).collect();
        assert_eq!(
            scoped.vectors.keys().copied().collect::<BTreeSet<_>>(),
            expected
        );
        assert_eq!(
            scoped.articles.keys().copied().collect::<BTreeSet<_>>(),
            expected
        );
        assert_eq!(Model::load(&conn, 3).unwrap().vectors.len(), 600);
        assert_eq!(
            Model::load_with_affinity(&conn, 3, true, Some(&[]))
                .unwrap()
                .vectors
                .len(),
            20
        );
        let ranks = || {
            conn.prepare(
                "SELECT article_id,boost,reasons_json FROM article_rank ORDER BY article_id",
            )
            .unwrap()
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
        };
        assert_eq!(store::rebuild(&conn, 2).unwrap(), 600);
        let full = ranks();
        conn.execute("UPDATE article_rank SET boost=999,reasons_json='[]' WHERE article_id BETWEEN 101 AND 550 OR article_id=1",[]).unwrap();
        assert_eq!(store::update(&conn, &ids, 2).unwrap(), 451);
        assert_eq!(ranks(), full);
        // 版本升级的 update 会改为整表重建，也必须加载所有候选向量。
        conn.execute(
            "UPDATE article_rank SET algo_version=0 WHERE article_id=101",
            [],
        )
        .unwrap();
        assert_eq!(store::update(&conn, &[101], 2).unwrap(), 600);
        assert_eq!(ranks(), full);
    }

    #[test]
    fn affinity_requires_active_title_summary_vectors_and_never_crosses_spaces() {
        let dir = tempfile::tempdir().unwrap();
        let conn = rrss_core::db::open_at(&dir.path().join("affinity.db")).unwrap();
        conn.execute_batch("INSERT INTO feeds(id,url,created_at) VALUES(1,'https://affinity.invalid',0);
            INSERT INTO vector_spaces(id,base_url,model,dims,prefix_version,normalized,state,created_at)
            VALUES(1,'','a',2,1,0,'retired',0),(2,'','b',2,1,0,'retired',0);").unwrap();
        for id in 1..=11 {
            affinity_article(
                &conn,
                id,
                "liked",
                ("a", if id <= 10 { 1 } else { 2 }),
                &[1.0, 0.0],
                (id <= 10).then_some("up"),
            );
        }
        let only_affinity = Switches {
            features: false,
            source: false,
            coverage: false,
            freshness: false,
            affinity: true,
        };
        let boost = |id| {
            Model::load(&conn, 2)
                .unwrap()
                .article_boost(id, 2, only_affinity)
                .unwrap()
        };
        assert_eq!(boost(11).score, 0); // 没有生效空间。
        conn.execute("UPDATE vector_spaces SET state='active' WHERE id=1", [])
            .unwrap();
        assert_eq!(boost(11).score, 0); // 同维度但不同空间。
        assert_eq!(boost(1).score, 2);
        conn.execute("UPDATE chunks SET kind='body' WHERE article_id<=10", [])
            .unwrap();
        assert_eq!(boost(1).score, 0); // 不回退到正文段。
        conn.execute(
            "UPDATE chunks SET kind='title_summary',space_id=1 WHERE article_id=11",
            [],
        )
        .unwrap();
        assert_eq!(boost(11).score, 0); // 只有候选向量，历史正反馈不足。
    }

    #[test]
    fn scoped_text_keeps_training_tags_and_all_eligible_cluster_members() {
        let dir = tempfile::tempdir().unwrap();
        let conn = rrss_core::db::open_at(&dir.path().join("scope.db")).unwrap();
        conn.execute_batch("INSERT INTO feeds(id,url,created_at) VALUES
            (1,'https://one.example/feed',0),(2,'https://two.example/feed',0),(3,'https://three.example/feed',0);
            INSERT INTO articles(id,feed_id,title,cluster_id,created_at,expires_at) VALUES
            (1,1,'shared topic',8,1,NULL),(2,2,'member',8,1,NULL),(3,2,'member',8,1,NULL),
            (4,3,'temporary',8,1,40),(5,3,'future',8,10,NULL),(6,1,'shared topic',9,1,NULL),
            (7,1,'revoked',9,1,NULL),(8,1,'unrelated',10,1,NULL);
            INSERT INTO article_tags(article_id,tag) VALUES(1,'topic'),(1,' topic'),(1,'shared'),(6,'shared');
            INSERT INTO article_events(article_id,kind,at) VALUES(6,'up',2),(7,'star',2),(7,'unstar',3),(8,'down',10);
            INSERT INTO exposures(article_id,surface,position,score,interest_boost,rank_score,variant,session_id,shown_at)
                VALUES(8,'focus',0,0,0,0,'baseline','sample',4);").unwrap();
        let full = Model::load_with_affinity(&conn, 10, false, None).unwrap();
        let targets = [1, 1, 4, 5, 999];
        let scoped = Model::load_with_affinity(&conn, 10, false, Some(&targets)).unwrap();
        assert_eq!(scoped.articles.keys().copied().collect::<Vec<_>>(), [1, 6]);
        assert_eq!(scoped.articles[&1].chips, full.articles[&1].chips);
        assert_eq!(scoped.articles[&6].chips, full.articles[&6].chips);
        assert_eq!(scoped.sources, full.sources);
        assert_eq!(scoped.cluster_feeds[&8], full.cluster_feeds[&8]);
        assert_eq!(scoped.cluster_feeds[&8].len(), 3);
        assert_eq!(scoped.cluster_feeds.len(), 1);
        let score = |m: &Model| {
            let (boost, topics) = m.article_rank(1, 9, Switches::ALL).unwrap();
            (
                boost.score,
                boost.raw_score.to_bits(),
                crate::cache::encode(&boost.reasons, topics).unwrap(),
            )
        };
        assert_eq!(score(&scoped), score(&full));
        let fallback = Model::load_with_fitted(&conn, 10, false, Some(&targets), true).unwrap();
        assert!(fallback.fitted.is_none());
        assert_eq!(score(&fallback), score(&full));
        crate::tuning::with(
            crate::Tuning {
                freshness: Some(freshness::Policy::Shelf { quadratic: true }),
                ..crate::Tuning::DEFAULT
            },
            || {
                let shelf = Model::load_with_affinity(&conn, 10, false, Some(&targets)).unwrap();
                assert_eq!(shelf.articles.len(), full.articles.len());
            },
        );
    }

    #[test]
    fn loads_tags_in_bulk_and_learns_before_cutoff_only() {
        let dir = tempfile::tempdir().unwrap();
        let conn = rrss_core::db::open_at(&dir.path().join("rank.db")).unwrap();
        conn.execute(
            "INSERT INTO feeds(id,url,created_at) VALUES(1,'https://rank.invalid/feed',0)",
            [],
        )
        .unwrap();
        for id in 1..=10 {
            conn.execute(
                "INSERT INTO articles(id,feed_id,title,created_at) VALUES(?1,1,'',0)",
                [id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO article_tags(article_id,tag) VALUES(?1,'Rust'),(?1,'systems')",
                [id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO feedback(article_id,kind,created_at) VALUES(?1,'up',1)",
                [id],
            )
            .unwrap();
        }
        let chips = extract_features_with_bigrams(
            None,
            &["Rust".into(), "systems".into()],
            "",
            None,
            None,
            true,
        );
        let model = Model::load(&conn, 2).unwrap();
        assert_eq!(
            model
                .boost_record((1, 1), &chips, None, None, 2, Switches::ALL)
                .0
                .score,
            4
        );
        let future = Model::load(&conn, 1).unwrap();
        assert_eq!(
            future
                .boost_record((1, 1), &chips, None, None, 1, Switches::ALL)
                .0
                .score,
            0
        );
        conn.execute_batch(
            "DELETE FROM feedback;
             INSERT INTO read_sessions(article_id,opened_at,active_ms,idle_ms,read_chars,skimmed_chars,total_chars,
                 max_block,reached_end,translated,ended_by,via)
             SELECT id,1,CASE WHEN id<=5 THEN 200000 ELSE 1000 END,0,
                 CASE WHEN id<=5 THEN 900 ELSE 0 END,0,1000,0,1,0,'back','focus' FROM articles;
             INSERT INTO article_events(article_id,kind,at) VALUES(5,'down',1);",
        )
        .unwrap();
        let weighted = Model::load(&conn, 2).unwrap().features.weighted(&chips);
        // The one-day implicit burst remains recent only. The explicit down
        // stays independent, so it can outweigh the bounded short-term reading.
        assert_eq!(weighted.len(), 2);
        assert!(weighted.iter().all(|(_, weight)| *weight < 0.0));
    }

    #[test]
    fn feeds_exposures_do_not_change_source_preference() {
        let dir = tempfile::tempdir().unwrap();
        let conn = rrss_core::db::open_at(&dir.path().join("feeds-source.db")).unwrap();
        conn.execute(
            "INSERT INTO feeds(id,url,created_at) VALUES(1,'https://src.example/rss',0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(id,feed_id,title,created_at) VALUES(1,1,'a',0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO exposures(article_id,surface,position,score,interest_boost,rank_score,variant,session_id,shown_at)
             VALUES(1,?1,0,0,0,0,'baseline','focus',1)",
            [Surface::Focus.as_str()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO article_events(article_id,kind,at) VALUES(1,'open',1)",
            [],
        )
        .unwrap();
        let baseline = Model::load(&conn, 3).unwrap().sources;
        assert!(baseline.contains_key(&1));
        for session in ["f1", "f2", "f3", "f4"] {
            conn.execute(
                "INSERT INTO exposures(article_id,surface,position,score,interest_boost,rank_score,variant,session_id,shown_at)
                 VALUES(1,?1,0,0,0,0,'time',?2,2)",
                rusqlite::params![Surface::Feeds.as_str(), session],
            )
            .unwrap();
        }
        assert_eq!(Model::load(&conn, 3).unwrap().sources, baseline);
        for session in ["c1", "c2", "c3", "c4"] {
            conn.execute(
                "INSERT INTO exposures(article_id,surface,position,score,interest_boost,rank_score,variant,session_id,shown_at)
                 VALUES(1,?1,0,0,0,0,'baseline',?2,2)",
                rusqlite::params![Surface::FocusColumn.as_str(), session],
            )
            .unwrap();
        }
        assert_eq!(Model::load(&conn, 3).unwrap().sources, baseline);
    }
}

#[cfg(test)]
#[path = "learning_tests.rs"]
mod learning_tests;

#[cfg(test)]
#[path = "behavioral_eval_tests.rs"]
mod behavioral_eval_tests;

#[cfg(test)]
#[path = "fitted_tests.rs"]
mod fitted_tests;

#[path = "model_fitted.rs"]
mod fitted;
pub(crate) use fitted::{LAMBDA, SOURCE_DRAW};
