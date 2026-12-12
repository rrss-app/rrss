//! Fitted read prediction; weekly profiles never observe a sample's own outcome.
use super::*;
use crate::{evidence::DAY_MS, labels::Evidence, read_model};
use rrss_core::signals::engagement::SessionSummary;

const WINDOW_MS: i64 = 60 * DAY_MS;
/// Selected positives without a Focus showing receive half weight.
pub(super) const SIDEBAR_WEIGHT: f64 = 0.5;
const SKIP_WEIGHT: f64 = -0.15;
const MIN_HALF_LIFE: i64 = 3_600_000;
const MAX_HALF_LIFE: i64 = 14 * DAY_MS;
pub(super) const ABSOLUTE_HALF_LIFE: i64 = 3 * DAY_MS;

pub(crate) const LAMBDA: f64 = 1.0;
/// Daily source draw in standard deviations, and the cap on that deviation:
/// sources whose effects differ by less than their uncertainty take turns from
/// day to day without letting extreme normal draws or brand-new feeds hijack top 10.
pub(crate) const SOURCE_DRAW: (f64, f64) = (1.0, 0.4);
const DRAW_Z_CAP: f64 = 2.5;
const MAX_DRAW: f64 = 0.65;

/// Fixed per feed and UTC day, like the daily exploration trial, so one day's
/// pages and cache refreshes agree.
pub(super) fn source_draw(fit: &read_model::Fit<5>, feed: i64, at: i64) -> f64 {
    let (scale, cap) = crate::tuning::current().source_draw;
    if scale == 0.0 {
        return 0.0;
    }
    let sd = fit.source_sd.get(&feed).copied().unwrap_or(0.0).min(cap);
    let z = read_model::daily_normal(feed, at.div_euclid(DAY_MS)).clamp(-DRAW_Z_CAP, DRAW_Z_CAP);
    (scale * sd * z).clamp(-MAX_DRAW, MAX_DRAW)
}

/// Subscribing is an explicit choice: a new feed starts slightly positive (log
/// odds), fading to neutral over the window; its own Focus outcomes move it either way.
pub(super) const SUBSCRIPTION_PRIOR: f64 = 0.8;
pub(super) const SUBSCRIPTION_WINDOW: i64 = 21 * DAY_MS;
/// Explicit thumbs-down shifts that feed's source prior center downward (capped)
/// without distorting feature slopes with pre-dislike weekly lexical scores.
const DISLIKE_PRIOR_STEP: f64 = 0.35;
const DISLIKE_PRIOR_MAX: f64 = 1.5;
const HAND_PRIOR: [f64; 5] = [
    combine::WEIGHTS[0],
    combine::WEIGHTS[4],
    -combine::WEIGHTS[3],
    combine::WEIGHTS[2],
    -combine::WEIGHTS[3],
];

pub(super) fn subscription_prior(subscribed_at: i64, before: i64) -> f64 {
    let left = 1.0 - (before - subscribed_at) as f64 / SUBSCRIPTION_WINDOW as f64;
    SUBSCRIPTION_PRIOR * left.clamp(0.0, 1.0)
}

pub(super) fn profiles(
    articles: &BTreeMap<i64, Article>,
    vectors: &BTreeMap<i64, Vec<f32>>,
    votes: &[labels::Evidence],
    before: i64,
    cache: Option<&mut affinity::ClusterCache>,
) -> (Profile, affinity::Profile, affinity::Profile) {
    let weighted = evidence::weight(
        &votes
            .iter()
            .filter_map(|v| articles.get(&v.article_id).map(|a| (*v, a.feed)))
            .collect::<Vec<_>>(),
        before,
    );
    let feedback: Vec<_> = weighted
        .iter()
        .map(|v| {
            let a = &articles[&v.article_id];
            (a.chips.as_slice(), Some(a.feed), *v)
        })
        .collect();
    let vector_weights: Vec<_> = weighted
        .iter()
        .filter(|v| vectors.contains_key(&v.article_id))
        .copied()
        .collect();
    let vector_profile = |recent, slot: Option<&mut affinity::ClusterPair>| {
        let feedback: Vec<_> = vector_weights
            .iter()
            .map(|v| affinity::Feedback {
                id: v.article_id,
                vector: &vectors[&v.article_id],
                weight: if recent { v.recent } else { v.long },
            })
            .collect();
        affinity::Profile::learn_cached(&feedback, &vector_weights, recent, slot)
    };
    let (long, recent) = match cache {
        Some(cache) => (Some(&mut cache.long), Some(&mut cache.recent)),
        None => (None, None),
    };
    (
        Profile::learn_weighted_with_feeds(&feedback),
        vector_profile(false, long),
        vector_profile(true, recent),
    )
}

pub(super) fn intervals(articles: &BTreeMap<i64, Article>, before: i64) -> BTreeMap<i64, i64> {
    let mut published = BTreeMap::<i64, Vec<i64>>::new();
    for a in articles.values().filter(|a| a.created < before) {
        if let Some(p) = a
            .published
            .filter(|p| *p < before && *p >= before - WINDOW_MS)
        {
            published.entry(a.feed).or_default().push(p);
        }
    }
    published
        .iter()
        .map(|(feed, times)| (*feed, interval_half_life(times)))
        .collect()
}

pub(super) fn train(
    articles: &BTreeMap<i64, Article>,
    vectors: &BTreeMap<i64, Vec<f32>>,
    exposures: &[(LabelExposure, i64)],
    sessions: &[SessionSummary],
    events: &[ArticleEvent],
    subscribed: &BTreeMap<i64, i64>,
    before: i64,
    policy: freshness::Policy,
) -> Option<read_model::Fit<5>> {
    let votes = labels::evidence(events, sessions, &[], 0);
    // Sessions supply eligibility/time even when explicit state revokes a read.
    // evidence() already removes implicit votes for explicitly labelled articles.
    let mut eligibility: Vec<_> = sessions
        .iter()
        .map(|s| labels::Evidence {
            article_id: s.article_id,
            at: s.opened_at,
            weight: 0.0,
            explicit: false,
            exposure_id: None,
        })
        .collect();
    eligibility.extend(
        votes
            .into_iter()
            .filter(|v| v.weight > 0.0 || (v.explicit && v.weight < 0.0)),
    );
    eligibility.sort_by_key(|v| v.at);
    let eligibility: Vec<_> = eligibility
        .iter()
        .filter_map(|v| articles.get(&v.article_id).map(|a| (*v, a.feed)))
        .collect();
    let mut ops = opportunities(exposures, &eligibility, before);
    ops.retain(|o| articles.contains_key(&o.article));
    let positives = ops.iter().filter(|o| o.reward > 0.0).count();
    if positives < 50 || ops.iter().map(|o| o.feed).collect::<BTreeSet<_>>().len() < 2 {
        return None;
    }
    let mut weeks = BTreeMap::new();
    for o in &ops {
        let week = o.at.div_euclid(7 * evidence::DAY_MS) * 7 * evidence::DAY_MS;
        weeks.entry(week).or_insert_with(|| {
            let events: Vec<_> = events.iter().filter(|e| e.at < week).cloned().collect();
            let sessions: Vec<_> = sessions
                .iter()
                .filter(|s| s.opened_at < week)
                .cloned()
                .collect();
            let mut votes = labels::evidence(&events, &sessions, &[], 0);
            let sources = source_prior(&opportunities(
                exposures,
                &votes
                    .iter()
                    .filter_map(|v| articles.get(&v.article_id).map(|a| (*v, a.feed)))
                    .collect::<Vec<_>>(),
                week,
            ));
            let exposures: Vec<_> = exposures
                .iter()
                .filter(|(e, _)| e.shown_at < week)
                .cloned()
                .collect();
            add_skips(&mut votes, &exposures, &sessions, &events);
            let p = profiles(articles, vectors, &votes, week, None);
            (p, sources)
        });
    }
    let mut publications = BTreeMap::<i64, Vec<(i64, i64)>>::new();
    // Count only cluster members already ingested at the opportunity time.
    let mut clusters = BTreeMap::<i64, BTreeMap<i64, i64>>::new();
    for a in articles.values() {
        if let Some(p) = a.published {
            publications.entry(a.feed).or_default().push((a.created, p));
        }
        if let Some(c) = a.cluster {
            clusters
                .entry(c)
                .or_default()
                .entry(a.feed)
                .and_modify(|t| *t = (*t).min(a.created))
                .or_insert(a.created);
        }
    }
    let mut hand_scores = Vec::with_capacity(ops.len());
    let samples: Vec<_> = ops
        .iter()
        .zip(weights(&ops))
        .map(|(o, weight)| {
            let a = &articles[&o.article];
            let week_index = o.at.div_euclid(7 * evidence::DAY_MS);
            let ((lexical, long, recent), sources) = &weeks[&(week_index * 7 * evidence::DAY_MS)];
            let vector = vectors.get(&o.article);
            let times: Vec<_> = publications
                .get(&a.feed)
                .into_iter()
                .flatten()
                .filter(|(created, p)| *created <= o.at && *p < o.at && *p >= o.at - WINDOW_MS)
                .map(|(_, p)| *p)
                .collect();
            let interval = interval_half_life(&times);
            // Shelf life from the rate observable at the sample time (the
            // training lookback is 60 days, within the 28–90 day rate span).
            let shelf = match policy {
                freshness::Policy::Shelf { quadratic } => {
                    let rate =
                        freshness::per_day(times.len(), times.iter().min().map_or(0, |m| o.at - m));
                    Some(
                        (!freshness::exempt(rate))
                            .then(|| (freshness::window_for_rate(rate), quadratic)),
                    )
                }
                freshness::Policy::Legacy => None,
            };
            let published = Some(a.published.unwrap_or(a.created));
            let count = a
                .cluster
                .and_then(|c| clusters.get(&c))
                .map(|feeds| feeds.values().filter(|t| **t <= o.at).count())
                .unwrap_or(1);
            let sample = read_model::Sample {
                feed: o.feed,
                position: o.position,
                period: Some(week_index),
                label: o.reward,
                weight: weight
                    * if o.position.is_none() && o.reward > 0.0 {
                        SIDEBAR_WEIGHT
                    } else {
                        1.0
                    },
                features: [
                    lexical.bounded_score(&a.chips),
                    vector
                        .map(|v| affinity::combined_score(long.score(v).0, recent.score(v).0))
                        .unwrap_or(0.0),
                    match shelf {
                        Some(Some((window, quadratic))) => {
                            -freshness::shelf_cost(published, o.at, window, quadratic)
                        }
                        Some(None) => 0.0,
                        None => freshness::value(published, o.at, interval),
                    },
                    (count.max(1) as f64).ln(),
                    if shelf.is_some() {
                        0.0
                    } else {
                        freshness::value(published, o.at, ABSOLUTE_HALF_LIFE)
                    },
                ],
            };
            // Same manual combiner, with profiles/source evidence preceding the
            // sample's week. Never calibrate against an outcome's own score.
            hand_scores.push(
                combine::combine(
                    Input {
                        features: &lexical.weighted(&a.chips),
                        source: sources.get(&o.feed).copied().unwrap_or(0.0),
                        coverage: (count, sample.features[3]),
                        freshness: if shelf.is_some() {
                            -sample.features[2]
                        } else {
                            1.0 - sample.features[4]
                        },
                        affinity: (sample.features[1], None),
                    },
                    Switches::ALL,
                )
                .raw_score,
            );
            sample
        })
        .collect();
    // Calibrate point scale on Focus-exposed samples only so positive-only sidebar
    // reads (position = None) do not induce selection bias that crushes `k`.
    let (focus_samples, focus_scores): (Vec<_>, Vec<_>) = samples
        .iter()
        .zip(&hand_scores)
        .filter(|(s, _)| s.position.is_some())
        .map(|(s, &h)| (s.clone(), h))
        .unzip();
    let k = if focus_samples.len() >= 50 {
        read_model::point_scale(&focus_samples, &focus_scores)
    } else {
        read_model::point_scale(&samples, &hand_scores)
    };
    let mut source_prior: BTreeMap<i64, f64> = subscribed
        .iter()
        .map(|(&feed, &at)| (feed, subscription_prior(at, before)))
        .filter(|(_, center)| *center > 0.0)
        .collect();
    let mut feed_downs = BTreeMap::<i64, f64>::new();
    for o in &ops {
        if o.explicit_down {
            let age = before.saturating_sub(o.at);
            let decay = 2_f64.powf(-age as f64 / evidence::LONG_HALF_LIFE_MS as f64);
            *feed_downs.entry(o.feed).or_default() += decay;
        }
    }
    for (feed, downs) in feed_downs {
        let shift = (downs * DISLIKE_PRIOR_STEP).min(DISLIKE_PRIOR_MAX);
        *source_prior.entry(feed).or_insert(0.0) -= shift;
    }
    // Raw-unit slopes: convert hand points to log odds without SD scaling.
    let mut fit = read_model::fit(
        &samples,
        read_model::Penalty {
            beta: LAMBDA,
            source: crate::tuning::current().source_penalty,
            prior: HAND_PRIOR.map(|w| k * w),
            source_prior,
        },
    )?;
    // Directional features (lexical, affinity, freshness, coverage) must never
    // flip negative and turn dislikes or staleness into positive bonuses.
    for b in &mut fit.report.beta {
        if *b < 0.0 {
            *b = 0.0;
        }
    }
    Some(fit)
}

/// Median gap between consecutive publications in the window.
fn interval_half_life(times: &[i64]) -> i64 {
    let mut t = times.to_vec();
    t.sort_unstable();
    let mut gaps: Vec<i64> = t.windows(2).map(|w| w[1] - w[0]).collect();
    let hl = if gaps.len() < 2 {
        MAX_HALF_LIFE
    } else {
        gaps.sort_unstable();
        gaps[gaps.len() / 2]
    };
    hl.clamp(MIN_HALF_LIFE, MAX_HALF_LIFE)
}

#[derive(Debug, Clone)]
struct Opportunity {
    feed: i64,
    article: i64,
    day: i64,
    at: i64,
    position: Option<u8>,
    reward: f64,
    positive_day: Option<i64>,
    explicit_down: bool,
}

/// One opportunity per article: shown in Focus, or read from any entry point.
/// A later read of an earlier-shown article is a success, not a failed showing.
fn opportunities(
    exposures: &[(LabelExposure, i64)],
    votes: &[(Evidence, i64)],
    now: i64,
) -> Vec<Opportunity> {
    let start = now - WINDOW_MS;
    let mut map = BTreeMap::<i64, Opportunity>::new();
    for (e, feed) in exposures
        .iter()
        .filter(|(e, _)| e.shown_at >= start && e.shown_at < now)
    {
        let day = e.shown_at.div_euclid(DAY_MS);
        let o = map.entry(e.article_id).or_insert(Opportunity {
            feed: *feed,
            article: e.article_id,
            day,
            at: e.shown_at,
            position: Some(position_dummy(e.position)),
            reward: 0.0,
            positive_day: None,
            explicit_down: false,
        });
        o.day = o.day.min(day);
    }
    for (v, feed) in votes.iter().filter(|(v, _)| v.at >= start && v.at < now) {
        let is_down = v.explicit && v.weight < 0.0;
        let reward = if v.explicit {
            v.weight.clamp(0.0, 1.0)
        } else if v.weight > 1.0 {
            1.0
        } else if v.weight > 0.0 {
            0.75
        } else {
            0.0
        };
        let day = v.at.div_euclid(DAY_MS);
        let o = map.entry(v.article_id).or_insert(Opportunity {
            feed: *feed,
            article: v.article_id,
            day,
            at: v.at,
            position: None,
            reward: 0.0,
            positive_day: None,
            explicit_down: false,
        });
        if is_down {
            o.reward = 0.0;
            o.positive_day = None;
            o.explicit_down = true;
        } else if reward > o.reward {
            o.reward = reward;
            o.positive_day = Some(day);
            o.explicit_down = false;
        }
    }
    map.into_values().collect()
}

/// Same per-source/day opportunity budget as the production source model.
fn weights(ops: &[Opportunity]) -> Vec<f64> {
    let mut n = BTreeMap::<(i64, i64), f64>::new();
    for o in ops {
        *n.entry((o.feed, o.day)).or_default() += 1.0;
    }
    ops.iter()
        .map(|o| (3.0 / n[&(o.feed, o.day)]).min(1.0))
        .collect()
}

/// Fixed hand-scored source prior for point calibration.
/// This is not an alternative fitted source model.
fn source_prior(ops: &[Opportunity]) -> BTreeMap<i64, f64> {
    let prior = source::PRIOR_EXPOSURES;
    let w = weights(ops);
    let mut c = BTreeMap::<i64, (f64, f64)>::new();
    for (o, w) in ops.iter().zip(&w) {
        let e = c.entry(o.feed).or_default();
        e.0 += w;
        e.1 += w * o.reward;
    }
    let (n, s) = c.values().fold((0.0, 0.0), |(n, s), c| (n + c.0, s + c.1));
    if n == 0.0 {
        return BTreeMap::new();
    }
    let mut days = BTreeMap::<i64, BTreeSet<i64>>::new();
    for o in ops {
        if let Some(day) = o.positive_day {
            days.entry(o.feed).or_default().insert(day);
        }
    }
    let mean = ((s + 2.0) / (n + 4.0)).clamp(0.25, 0.5);
    let lo = |p: f64| (p / (1.0 - p)).ln();
    c.into_iter()
        .map(|(f, (n, s))| {
            let raw = lo((s + prior * mean) / (n + prior)) - lo(mean);
            let enough = days.get(&f).is_some_and(|d| d.len() >= 3);
            (
                f,
                if raw > 0.0 && !enough {
                    0.0
                } else {
                    raw.clamp(-0.5, 0.5)
                },
            )
        })
        .collect()
}

/// Training position bucket (see `read_model::Sample::position`): the top
/// three apart from the rest of the first ten, whose reads differ too much to
/// share one correction.
fn position_dummy(position: i64) -> u8 {
    if !crate::tuning::current().fine_positions {
        return position_bucket(position);
    }
    match position {
        ..3 => 0,
        3..10 => 1,
        10..30 => 2,
        _ => 3,
    }
}

fn position_bucket(position: i64) -> u8 {
    if position < 10 {
        0
    } else if position < 30 {
        1
    } else {
        2
    }
}

/// Recompute at each cutoff: future sessions/events must not erase past skips.
pub(super) fn add_skips(
    votes: &mut Vec<Evidence>,
    exposures: &[(LabelExposure, i64)],
    sessions: &[SessionSummary],
    events: &[rrss_core::signals::ArticleEvent],
) {
    let touched: BTreeSet<_> = sessions
        .iter()
        .map(|s| s.article_id)
        .chain(events.iter().map(|e| e.article_id))
        .collect();
    let mut seen = BTreeSet::new();
    for (e, _) in exposures {
        if !touched.contains(&e.article_id) && seen.insert(e.article_id) {
            let weight = SKIP_WEIGHT * [1.0, 0.5, 0.0][position_bucket(e.position) as usize];
            if weight != 0.0 {
                votes.push(Evidence {
                    article_id: e.article_id,
                    weight,
                    at: e.shown_at + 1,
                    explicit: false,
                    exposure_id: Some(e.id),
                });
            }
        }
    }
}
