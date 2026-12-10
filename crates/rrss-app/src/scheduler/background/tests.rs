use super::*;
use tokio::sync::{mpsc, oneshot};

#[tokio::test]
async fn job_events_keep_their_category_across_dispatch_and_database_work() {
    use tracing::instrument::WithSubscriber;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("fixture.db");
    let (subscriber, log) = crate::log::subscriber(
        crate::log::Mode::Desktop {
            log_dir: dir.path().join("logs"),
        },
        "rrss=warn",
    );
    async {
        crate::jobs::spawn_db(path.clone(), |_| {
            tracing::warn!(error_kind = "fixture", "standalone job fixture");
            Ok(())
        })
        .await
        .unwrap();
        let (_dirty, requests) = watch::channel(1);
        let (_derived, changes) = watch::channel(0);
        let (stop, stopped) = watch::channel(false);
        let (done, mut completed) = watch::channel(0);
        let (_environment, observed) = watch::channel(Environment::default());
        let task = tokio::spawn(
            coordinate(
                requests,
                stopped,
                changes,
                done,
                observed,
                move |job, _| {
                    let path = path.clone();
                    async move {
                        crate::jobs::spawn_db(path, move |_| {
                            tracing::warn!(
                                job = rrss_core::logsafe::unless_in_span(
                                    "job",
                                    format!("{job:?}").to_lowercase()
                                ),
                                error_kind = "fixture",
                                "scheduled job fixture"
                            );
                            Ok(JobOutcome::noop())
                        })
                        .await
                    }
                },
                |_, _, _| {},
            )
            .with_current_subscriber(),
        );
        tokio::time::timeout(
            Duration::from_secs(10),
            completed.wait_for(|done| *done >= 1),
        )
        .await
        .unwrap()
        .unwrap();
        stop.send_replace(true);
        task.await.unwrap();
    }
    .with_subscriber(subscriber)
    .await;
    log.end();
    let text = std::fs::read_to_string(dir.path().join("logs/rrss.log")).unwrap();
    let standalone = text
        .lines()
        .find(|line| line.contains("standalone job fixture"))
        .unwrap();
    assert_eq!(standalone.matches("job=db").count(), 1, "{standalone}");
    let scheduled = text
        .lines()
        .find(|line| line.contains("scheduled job fixture") && line.contains("housekeeping"))
        .unwrap();
    assert!(scheduled.contains(" job: "), "{scheduled}");
    assert_eq!(
        scheduled.matches("job=housekeeping").count(),
        1,
        "{scheduled}"
    );
}

#[test]
fn budget_log_follows_pause_and_resume_without_repeating() {
    let dir = tempfile::tempdir().unwrap();
    let (subscriber, handle) = crate::log::subscriber(
        crate::log::Mode::Desktop {
            log_dir: dir.path().into(),
        },
        "",
    );
    tracing::subscriber::with_default(subscriber, || {
        let mut pending = Pending::default();
        pending.request(1);
        let before = pending.snapshot();
        let now = tokio::time::Instant::now();
        pending.claim(Job::Summaries, now).unwrap();
        pending.finish(Job::Summaries, Some("budget"), false, now);
        let paused = pending.snapshot();
        log_budget_changes(&before, &paused);
        log_budget_changes(&paused, &pending.snapshot());
        pending.environment(
            Environment {
                budget: 10,
                ..Default::default()
            },
            now,
        );
        log_budget_changes(&paused, &pending.snapshot());
    });
    handle.end();
    let text = std::fs::read_to_string(dir.path().join("rrss.log")).unwrap();
    assert_eq!(text.matches("automatic model job paused").count(), 1);
    assert_eq!(
        text.matches("automatic model budget pause cleared").count(),
        1
    );
}

#[tokio::test(start_paused = true)]
async fn diagnostics_distinguish_budget_pause_from_eligible_wait_and_retry() {
    use tokio::time::Instant;
    let mut pending = Pending::default();
    pending.request(1);
    tokio::time::advance(Duration::from_secs(2)).await;
    let stats = pending.diagnostics().snapshot();
    assert_eq!(stats[0].pending_batches, 1);
    assert_eq!(stats[0].oldest_eligible_wait_ms, 2000);
    assert_eq!(pending.claim(Job::Summaries, Instant::now()), Some(1));
    tokio::time::advance(Duration::from_secs(3)).await;
    pending.finish(Job::Summaries, Some("budget"), false, Instant::now());
    tokio::time::advance(Duration::from_secs(60)).await;
    let stats = pending.diagnostics().snapshot();
    assert_eq!(stats[0].oldest_eligible_wait_ms, 0);
    assert_eq!(stats[0].pauses, 1);
    assert_eq!(stats[0].duration.total_ms, 3000.0);
    pending.environment(
        Environment {
            budget: 10,
            ..Default::default()
        },
        Instant::now(),
    );
    tokio::time::advance(Duration::from_secs(1)).await;
    assert_eq!(
        pending.diagnostics().snapshot()[0].oldest_eligible_wait_ms,
        1000
    );
    pending.claim(Job::Summaries, Instant::now()).unwrap();
    pending.finish(Job::Summaries, Some("job_failed"), false, Instant::now());
    let stats = pending.diagnostics().snapshot();
    assert_eq!(stats[0].failures, 1);
    assert_eq!(
        stats[0].next_attempt_in_ms,
        Some(schedule::CATCH_UP.as_millis() as u64)
    );
    assert_eq!(stats[0].oldest_eligible_wait_ms, 0);
    tokio::time::advance(schedule::CATCH_UP).await;
    pending.claim(Job::Summaries, Instant::now()).unwrap();
    assert_eq!(pending.diagnostics().snapshot()[0].retries, 1);
    tokio::time::advance(Duration::from_secs(2)).await;
    pending.stop(Instant::now());
    let stats = pending.diagnostics().snapshot();
    assert!(
        stats
            .iter()
            .all(|job| job.state == "stopped" && job.running_ms == 0 && job.pending_batches == 0)
    );
    assert_eq!(stats[0].duration.total_ms, 5000.0);
}

struct Started {
    job: Job,
    version: u64,
    release: oneshot::Sender<Result<JobOutcome>>,
}
struct Harness {
    dirty: watch::Sender<u64>,
    environment: watch::Sender<Environment>,
    derived: watch::Sender<u64>,
    stop: watch::Sender<bool>,
    completed: watch::Receiver<u64>,
    starts: mpsc::UnboundedReceiver<Started>,
    updates: mpsc::UnboundedReceiver<(Vec<views::BackgroundJobView>, schedule::Diagnostics, PublishSignal)>,
    task: tokio::task::JoinHandle<()>,
}
impl Harness {
    fn new() -> Self {
        let (dirty, requests) = watch::channel(0);
        let (derived, changes) = watch::channel(0);
        let (stop, stopped) = watch::channel(false);
        let (done, completed) = watch::channel(0);
        let (started, starts) = mpsc::unbounded_channel();
        let (updated, updates) = mpsc::unbounded_channel();
        let (environment, observed) = watch::channel(Environment::default());
        let task = tokio::spawn(coordinate(
            requests,
            stopped,
            changes,
            done,
            observed,
            move |job, version| {
                let started = started.clone();
                async move {
                    let (release, finish) = oneshot::channel();
                    started
                        .send(Started {
                            job,
                            version,
                            release,
                        })
                        .unwrap();
                    finish.await.unwrap()
                }
            },
            move |snapshot, diagnostics, invalidate| {
                updated.send((snapshot, diagnostics, invalidate)).ok();
            },
        ));
        Self {
            dirty,
            environment,
            derived,
            stop,
            completed,
            starts,
            updates,
            task,
        }
    }
    async fn next(&mut self) -> Started {
        tokio::time::timeout(Duration::from_secs(10), self.starts.recv())
            .await
            .unwrap()
            .unwrap()
    }
    async fn stop(self) {
        self.stop.send_replace(true);
        tokio::time::timeout(Duration::from_secs(10), self.task)
            .await
            .unwrap()
            .unwrap();
    }
    async fn update(&mut self) -> (Vec<views::BackgroundJobView>, schedule::Diagnostics, PublishSignal) {
        tokio::time::timeout(Duration::from_secs(10), self.updates.recv())
            .await
            .unwrap()
            .unwrap()
    }
}

#[tokio::test]
async fn unchanged_wakes_refresh_diagnostics_without_invalidating_frontend() {
    let mut h = Harness::new();
    assert!(h.update().await.2.status);
    h.environment.send_replace(Environment::default());
    assert!(!h.update().await.2.any());
    h.dirty.send_replace(0);
    assert!(!h.update().await.2.any());

    h.dirty.send_replace(1);
    let (running, _, signal) = h.update().await;
    assert!(signal.status && !signal.data && running.iter().any(|job| job.state == "running"));
    let start = h.next().await;
    h.environment.send_replace(Environment::default());
    let (same, _, signal) = h.update().await;
    assert_eq!(same, running);
    assert!(!signal.any());
    start.release.send(Ok(JobOutcome::changed(false))).unwrap();
    let (_, _, signal) = h.update().await;
    assert!(
        signal.data,
        "finished work that changed data still invalidates feeds"
    );
    h.stop.send_replace(true);
    let (stopped, _, signal) = h.update().await;
    assert!(signal.status && stopped.iter().all(|job| job.state == "stopped"));
    h.task.await.unwrap();
}

#[tokio::test]
async fn slow_summaries_and_rebuild_do_not_gate_digest_or_local_work() {
    let mut h = Harness::new();
    h.dirty.send_replace(1);
    let mut held = Vec::new();
    let mut finished = Vec::new();
    for _ in 0..JOBS.len() - 1 {
        let start = h.next().await;
        match start.job {
            Job::Summaries | Job::Embeddings | Job::Images => held.push(start.release),
            job => {
                finished.push(job);
                start.release.send(Ok(JobOutcome::noop())).unwrap();
            }
        }
    }
    assert!(finished.contains(&Job::Weekly) && finished.contains(&Job::Interests));
    assert!(!finished.contains(&Job::ClusterSummaries));
    assert_eq!(*h.completed.borrow(), 0);
    for release in held {
        release.send(Ok(JobOutcome::noop())).unwrap();
    }
    let clusters = h.next().await;
    assert_eq!(clusters.job, Job::ClusterSummaries);
    clusters.release.send(Ok(JobOutcome::noop())).unwrap();
    tokio::time::timeout(Duration::from_secs(10), h.completed.wait_for(|v| *v == 1))
        .await
        .unwrap()
        .unwrap();
    h.stop().await;
}

#[tokio::test]
async fn failure_and_panic_consume_latest_request_without_bypassing_cooldown() {
    let mut h = Harness::new();
    h.dirty.send_replace(1);
    let mut first = Vec::new();
    for _ in 0..5 {
        first.push(h.next().await);
    }
    h.dirty.send_replace(3);
    for start in first {
        match start.job {
            Job::Summaries => start
                .release
                .send(Err(anyhow::anyhow!("injected")))
                .unwrap(),
            Job::Clusters => drop(start.release),
            _ => start.release.send(Ok(JobOutcome::noop())).unwrap(),
        }
    }
    loop {
        tokio::select! {
            result = h.completed.wait_for(|v| *v == 3) => { result.unwrap(); break; },
            Some(start) = h.starts.recv() => {
                assert!(!matches!(start.job, Job::Summaries | Job::Clusters));
                assert_ne!(start.version, 2);
                start.release.send(Ok(JobOutcome::noop())).unwrap();
            }
            _ = tokio::time::sleep(Duration::from_secs(10)) => panic!("finite request stuck behind cooldown"),
        }
    }
    h.stop().await;
}

#[tokio::test]
async fn object_changes_only_wake_derived_jobs_and_do_not_lose_changes_during_work() {
    let mut h = Harness::new();
    h.update().await;
    h.derived.send_replace(1);
    let first = h.next().await;
    assert_eq!(first.job, Job::Clusters);
    let (running, _, signal) = h.update().await;
    assert!(signal.status && !signal.data);
    h.derived.send_replace(2);
    h.derived.send_replace(3);
    let (same, diagnostics, signal) = h.update().await;
    assert_eq!(same, running);
    assert!(!signal.any());
    assert!(diagnostics.snapshot()[Job::Clusters as usize].pending_batches > 0);
    first.release.send(Ok(JobOutcome::changed(false))).unwrap();
    let next = h.next().await;
    assert_eq!(next.job, Job::Clusters);
    let (same, _, signal) = h.update().await;
    assert_eq!(same, running);
    assert!(
        signal.data,
        "completed data must be invalidated even when immediately reclaimed"
    );
    next.release.send(Ok(JobOutcome::changed(false))).unwrap();
    let interests = h.next().await;
    assert_eq!(interests.job, Job::Interests);
    interests.release.send(Ok(JobOutcome::changed(false))).unwrap();
    // A later finite request proves completion consumed only the claimed dirty
    // version; no summary, embedding or digest was created by the changes.
    h.dirty.send_replace(1);
    for _ in 0..JOBS.len() {
        h.next().await.release.send(Ok(JobOutcome::noop())).unwrap();
    }
    tokio::time::timeout(Duration::from_secs(10), h.completed.wait_for(|v| *v == 1))
        .await
        .unwrap()
        .unwrap();
    assert!(h.starts.try_recv().is_err());
    h.stop().await;
}

#[tokio::test]
async fn stop_cancels_owners_without_reporting_completion() {
    let mut h = Harness::new();
    h.dirty.send_replace(1);
    let mut held = Vec::new();
    for _ in 0..5 {
        held.push(h.next().await.release);
    }
    let completed = h.completed.clone();
    h.stop().await;
    assert!(held.iter().all(oneshot::Sender::is_closed));
    assert_eq!(*completed.borrow(), 0);
}

#[test]
fn pause_reasons_are_structured_and_separate() {
    assert_eq!(
        pause_reason(&rrss_core::Error::DailyBudgetExhausted.into()),
        "budget"
    );
    assert_eq!(
        pause_reason(&rrss_core::Error::TaskModelUnset("test".into()).into()),
        "model_configuration"
    );
    assert_eq!(
        pause_reason(
            &rrss_core::Error::InvalidNetworkProxy(
                rrss_core::network::ProxyError::ConfigUnavailable
            )
            .into()
        ),
        "network_configuration"
    );
    assert_eq!(pause_reason(&space_paused()), "vector_space");
    assert_eq!(pause_reason(&anyhow::anyhow!("injected")), "job_failed");
    assert_eq!(
        pause_reason(&rrss_ai::Error::Configuration("invalid endpoint").into()),
        "model_configuration"
    );
}

#[test]
fn housekeeping_deadline_does_not_wait_for_model_jobs() {
    let now = tokio::time::Instant::now();
    let mut p = Pending::default();
    p.environment(
        Environment {
            automatic: true,
            embedding_pending: true,
            day: "2026-10-30".into(),
            ..Default::default()
        },
        now,
    );
    assert_eq!(p.claim(Job::Housekeeping, now), Some(0));
    p.finish(Job::Housekeeping, None, false, now);
    assert_eq!(p.claim(Job::Summaries, now + schedule::CATCH_UP), Some(0));
    assert_eq!(p.claim(Job::Embeddings, now + schedule::CATCH_UP), Some(0));
    assert_eq!(
        p.claim(Job::Housekeeping, now + Duration::from_secs(15 * 60)),
        Some(0)
    );
}

#[test]
fn system_proxy_repair_resumes_only_the_network_pause() {
    let now = tokio::time::Instant::now();
    let mut p = Pending::default();
    let mut env = Environment {
        day: "2026-10-30".into(),
        ..Default::default()
    };
    p.environment(env.clone(), now);
    p.request(1);
    assert_eq!(p.claim(Job::Embeddings, now), Some(1));
    p.finish(Job::Embeddings, Some("network_configuration"), false, now);
    assert_eq!(p.claim(Job::Summaries, now), Some(1));
    p.finish(Job::Summaries, Some("budget"), false, now);
    env.network_environment = Some(rrss_core::network::ProxyEnvironment::from_lookup(|key| {
        (key == "HTTPS_PROXY").then(|| "http://proxy.test:8080".into())
    }));
    p.environment(env, now);
    assert_eq!(p.claim(Job::Embeddings, now), Some(1));
    assert_eq!(p.claim(Job::Summaries, now), None);
}

#[test]
fn embedding_batches_yield_then_stop_when_empty_without_repeating_summaries() {
    let now = tokio::time::Instant::now();
    let mut p = Pending::default();
    p.request(1);
    for job in JOBS {
        assert_eq!(p.claim(job, now), Some(1));
        p.finish(job, None, job == Job::Embeddings, now);
    }
    assert_eq!(
        p.completed(),
        1,
        "finite request does not wait for catch-up"
    );
    assert_eq!(
        p.claim(
            Job::Embeddings,
            now + schedule::CATCH_UP - Duration::from_secs(1)
        ),
        None
    );
    let later = now + schedule::CATCH_UP;
    assert_eq!(p.claim(Job::Embeddings, later), Some(1));
    assert_eq!(p.claim(Job::Summaries, later), None);
    p.finish(Job::Embeddings, None, false, later);
    assert_eq!(p.deadline(), None);
}

#[test]
fn new_input_between_batch_completion_and_metadata_scan_is_not_lost() {
    let now = tokio::time::Instant::now();
    let mut p = Pending::default();
    let env = Environment {
        automatic: true,
        day: "2026-10-30".into(),
        embedding_pending: true,
        ..Default::default()
    };
    p.environment(env.clone(), now);
    let due = now + schedule::CATCH_UP;
    assert_eq!(p.claim(Job::Embeddings, due), Some(0));
    p.finish(Job::Embeddings, None, false, due);
    // New input replaced the just-completed backlog before the scanner could
    // observe an empty library; the boolean value never changed.
    p.environment(env, due);
    assert_eq!(p.claim(Job::Embeddings, due + schedule::CATCH_UP), Some(0));
}

#[test]
fn budget_config_and_space_resume_only_after_their_conditions_change() {
    let now = tokio::time::Instant::now();
    let mut p = Pending::default();
    let mut env = Environment {
        day: "2026-10-30".into(),
        budget: 10,
        embed_budget: 10,
        ..Default::default()
    };
    p.environment(env.clone(), now);
    p.request(1);
    for job in JOBS {
        assert_eq!(p.claim(job, now), Some(1));
        p.finish(
            job,
            match job {
                Job::Embeddings | Job::Daily => Some("budget"),
                Job::Summaries => Some("model_configuration"),
                Job::Clusters => Some("vector_space"),
                _ => None,
            },
            false,
            now,
        );
    }
    p.request(20);
    p.environment(env.clone(), now + Duration::from_secs(86400));
    for job in [Job::Embeddings, Job::Summaries, Job::Clusters] {
        assert_eq!(p.claim(job, now + Duration::from_secs(86400)), None);
    }
    env.budget = 20;
    p.environment(env.clone(), now);
    assert_eq!(p.claim(Job::Daily, now), Some(20));
    p.finish(Job::Daily, Some("budget"), false, now);
    assert_eq!(p.claim(Job::Embeddings, now), None);
    env.embed_budget = 20;
    p.environment(env.clone(), now);
    assert_eq!(p.claim(Job::Daily, now), None);
    assert_eq!(p.claim(Job::Embeddings, now), Some(20));
    p.finish(Job::Embeddings, Some("budget"), false, now);
    env.day = "2026-10-31".into();
    p.environment(env.clone(), now);
    assert_eq!(p.claim(Job::Embeddings, now), Some(20));
    assert_eq!(p.claim(Job::Summaries, now), None);
    env.models[0] = "repaired".into();
    p.environment(env.clone(), now);
    assert_eq!(p.claim(Job::Summaries, now), Some(20));
    env.space = "active".into();
    p.environment(env, now);
    assert_eq!(p.claim(Job::Clusters, now), Some(20));
}

#[test]
fn cooldown_survives_refresh_and_retries_without_a_new_round() {
    let now = tokio::time::Instant::now();
    let mut p = Pending::default();
    p.request(1);
    assert_eq!(p.claim(Job::Embeddings, now), Some(1));
    p.finish(Job::Embeddings, Some("job_failed"), false, now);
    p.request(99);
    assert_eq!(p.claim(Job::Embeddings, now), None);
    assert_eq!(p.snapshot()[Job::Embeddings as usize].state, "cooldown");
    assert_eq!(p.claim(Job::Embeddings, now + schedule::CATCH_UP), Some(99));
}

#[test]
fn repair_during_running_attempt_is_not_lost_to_its_stale_pause() {
    let now = tokio::time::Instant::now();
    let mut p = Pending::default();
    p.environment(
        Environment {
            day: "2026-10-30".into(),
            ..Default::default()
        },
        now,
    );
    p.request(1);
    assert_eq!(p.claim(Job::Embeddings, now), Some(1));
    let mut env = Environment::default();
    env.models[1] = "fixed".into();
    p.environment(env, now);
    p.finish(Job::Embeddings, Some("model_configuration"), false, now);
    assert_eq!(p.claim(Job::Embeddings, now), Some(1));
}

#[tokio::test(start_paused = true)]
async fn independent_digest_timer_runs_while_summary_and_rebuild_remain_busy() {
    let mut h = Harness::new();
    h.environment.send_replace(Environment {
        automatic: true,
        embedding_pending: true,
        day: "2026-10-30".into(),
        ..Default::default()
    });
    let mut held = Vec::new();
    let mut daily = 0;
    // Automatic startup first runs local jobs, then conservatively starts model work.
    while daily < 2 {
        let started = tokio::time::timeout(Duration::from_secs(20 * 60), h.starts.recv())
            .await
            .unwrap()
            .unwrap();
        match started.job {
            Job::Summaries | Job::Embeddings => held.push(started.release),
            Job::Daily => {
                daily += 1;
                started.release.send(Ok(JobOutcome::noop())).unwrap();
            }
            _ => {
                started.release.send(Ok(JobOutcome::noop())).unwrap();
            }
        }
    }
    assert_eq!(held.len(), 2);
    h.stop().await;
}

#[test]
fn cluster_summaries_follow_summary_batches_with_independent_pause_recovery() {
    let now = tokio::time::Instant::now();
    let mut pending = Pending::default();
    let mut env = Environment {
        automatic: true,
        day: "2026-11-07".into(),
        ..Default::default()
    };
    pending.environment(env.clone(), now);
    pending.request(1);
    assert_eq!(pending.claim(Job::ClusterSummaries, now), None);
    assert_eq!(pending.claim(Job::Summaries, now), Some(1));
    assert_eq!(pending.claim(Job::ClusterSummaries, now), None);
    pending.finish(Job::Summaries, None, false, now);
    assert_eq!(pending.claim(Job::ClusterSummaries, now), Some(1));
    pending.finish(Job::ClusterSummaries, Some("budget"), false, now);
    let later = now + Duration::from_secs(rrss_core::ai_store::FOCUS_BATCH_MINUTES * 60);
    assert_eq!(pending.claim(Job::Summaries, later), Some(1));
    pending.finish(Job::Summaries, Some("model_configuration"), false, later);
    assert_eq!(pending.claim(Job::ClusterSummaries, later), None);
    env.day = "2026-11-08".into();
    pending.environment(env.clone(), later);
    assert_eq!(pending.claim(Job::ClusterSummaries, later), Some(1));
    pending.finish(
        Job::ClusterSummaries,
        Some("model_configuration"),
        false,
        later,
    );
    env.models[4] = "repaired".into();
    pending.environment(env, later);
    assert_eq!(pending.claim(Job::Summaries, later), None);
    assert_eq!(pending.claim(Job::ClusterSummaries, later), Some(1));
    pending.finish(Job::ClusterSummaries, None, false, later);
    assert_eq!(
        pending.claim(Job::ClusterSummaries, later + Duration::from_secs(60)),
        None
    );
    assert_eq!(
        pending.claim(Job::ClusterSummaries, later + Duration::from_secs(15 * 60)),
        Some(1)
    );
}

#[tokio::test]
async fn rank_repair_and_cluster_assignment_run_in_the_same_round() {
    let (_dir, path) = crate::scheduler::tests::fixture();
    let conn = db::open_at(&path).unwrap();
    conn.execute_batch(
        "INSERT INTO feeds(id,url,created_at) VALUES(1,'https://cluster.example/rss',0);
         INSERT INTO articles(id,feed_id,title,created_at)
         VALUES(1,1,'Local library opens downtown',0)",
    )
    .unwrap();
    let scheduler = Scheduler::create(NetworkClients::new(&path)).unwrap();
    let version = scheduler.request_background().unwrap();
    tokio::time::timeout(Duration::from_secs(10), scheduler.wait_background(version))
        .await
        .unwrap()
        .unwrap();
    let (ranked, clustered): (bool, bool) = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM article_rank WHERE article_id=1), cluster_id IS NOT NULL
             FROM articles WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert!(scheduler.shutdown().await);
    assert!(
        ranked && clustered,
        "ranked={ranked}, clustered={clustered}"
    );
}

#[tokio::test]
async fn removing_the_last_interest_hit_emits_a_data_event() {
    use crate::scheduler::SchedulerEvent;
    use rrss_core::{cluster, interests, rag};

    let (_dir, path) = crate::scheduler::tests::fixture();
    let conn = db::open_at(&path).unwrap();
    conn.execute_batch(
        "INSERT INTO feeds(id,url,created_at) VALUES(1,'https://interest.example/rss',0);
         INSERT INTO articles(id,feed_id,title,created_at,cluster_id,simhash)
         VALUES(1,1,'Local library opens downtown',0,1,123);
         INSERT INTO clusters(id,label,representative_id,created_at) VALUES(1,'fixture',1,0);
         INSERT INTO vector_spaces(id,base_url,model,dims,prefix_version,normalized,state,created_at)
         VALUES(1,'','fixture',3,1,0,'active',0);
         INSERT INTO chunks(id,article_id,ordinal,kind,text)
         VALUES(1,1,0,'title_summary','fixture')",
    )
    .unwrap();
    db::set_setting(
        &conn,
        cluster::ALGORITHM_VERSION_KEY,
        cluster::ALGORITHM_VERSION,
    )
    .unwrap();
    rrss_focus::store::update(&conn, &[1], rrss_core::feeds::now_ms()).unwrap();
    rag::set_chunk_embedding(&conn, 1, "fixture", &[1.0, 0.0, 0.0]).unwrap();
    let interest = interests::insert_interest(&conn, "Local libraries", "manual").unwrap();
    rag::set_interest_embedding(&conn, interest, &[1.0, 0.0, 0.0]).unwrap();
    assert_eq!(interests::recompute_interest_boost(&conn).unwrap(), 1);
    rag::set_interest_embedding(&conn, interest, &[0.0, 1.0, 0.0]).unwrap();

    let scheduler = Scheduler::create(NetworkClients::new(&path)).unwrap();
    let (send, mut events) = mpsc::unbounded_channel();
    let _subscription = scheduler.subscribe(move |event| {
        if let SchedulerEvent::Feed(event) = event
            && event.status == "derived"
        {
            let _ = send.send(());
        }
    });
    let version = scheduler.request_background().unwrap();
    tokio::time::timeout(Duration::from_secs(10), scheduler.wait_background(version))
        .await
        .unwrap()
        .unwrap();
    let results: (i64, Option<String>, i64) = conn
        .query_row(
            "SELECT interest_boost, interest_reasons_json, (SELECT COUNT(*) FROM article_interests)
             FROM articles WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(results, (0, None, 0));
    let event = tokio::time::timeout(Duration::from_secs(3), events.recv()).await;
    assert!(scheduler.shutdown().await);
    assert_eq!(
        event.expect("interest removal should invalidate data"),
        Some(())
    );
}

#[tokio::test]
async fn manual_job_result_channel_retains_domain_codes() {
    let (_dir, path) = crate::scheduler::tests::fixture();
    let scheduler = Scheduler::create(NetworkClients::new(&path)).unwrap();
    // These are the same owner and watch boundary used by summary, cluster
    // summary and embedding jobs, including when their request is coalesced.
    for (key, error, code) in [
        (
            "summary",
            rrss_core::Error::ArticleNotFound,
            "article_not_found",
        ),
        (
            "cluster",
            rrss_core::Error::Jobs(rrss_core::error::JobFailure::ClusterEmpty),
            "job_cluster_empty",
        ),
        (
            "embed",
            rrss_core::Error::InvalidSetting(
                rrss_core::error::settings::SettingProblem::VectorSpaceStale,
            ),
            "setting_vector_space_stale",
        ),
    ] {
        let (sender, mut receiver) = watch::channel(None);
        let sender: ManualResult = sender;
        scheduler
            .shared
            .manual_jobs
            .lock()
            .unwrap()
            .insert(key.into(), sender);
        let mut owner = ManualOwner {
            shared: scheduler.shared.clone(),
            key: key.into(),
            finished: false,
        };
        owner.finish(Err(super::super::digest_jobs::Failure::from(
            anyhow::Error::new(error),
        )));
        let error = receiver.borrow_and_update().clone().unwrap().unwrap_err();
        let ui = crate::UiError::from(anyhow::Error::new(error));
        assert_eq!(ui.code(), code);
    }
    scheduler.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn periodic_noop_digest_checks_emit_no_status_or_data_invalidation() {
    let mut h = Harness::new();
    let _ = h.update().await;
    h.environment.send_replace(Environment {
        automatic: true,
        day: "2026-12-09".into(),
        ..Default::default()
    });
    // Complete the initial startup catch-up wave so Summaries/Housekeeping/Images are 15 min out,
    // leaving only Daily/Weekly waking on the 60 s timer.
    let mut weekly_seen = false;
    let mut summaries_seen = false;
    while !(weekly_seen && summaries_seen) {
        let started = tokio::time::timeout(Duration::from_secs(20 * 60), h.starts.recv())
            .await
            .unwrap()
            .unwrap();
        if started.job == Job::Weekly {
            weekly_seen = true;
        }
        if started.job == Job::Summaries {
            summaries_seen = true;
        }
        started.release.send(Ok(JobOutcome::noop())).unwrap();
    }
    // Wait briefly for ClusterSummaries (depends on Summaries) to finish if it was immediately claimed.
    while let Ok(Some(started)) =
        tokio::time::timeout(Duration::from_secs(1), h.starts.recv()).await
    {
        started.release.send(Ok(JobOutcome::noop())).unwrap();
    }
    tokio::task::yield_now().await;
    while h.updates.try_recv().is_ok() {}

    // Next 60 s periodic checks for Daily & Weekly find nothing to do: neither status nor data fires.
    let mut saw_daily = false;
    let mut saw_weekly = false;
    while !(saw_daily && saw_weekly) {
        let started = tokio::time::timeout(Duration::from_secs(120), h.starts.recv())
            .await
            .unwrap()
            .unwrap();
        while let Ok((_, _, signal)) = h.updates.try_recv() {
            assert!(
                !signal.any(),
                "periodic check claim for {:?} should not notify frontend: {:?}",
                started.job,
                signal
            );
        }
        if started.job == Job::Daily {
            saw_daily = true;
        }
        if started.job == Job::Weekly {
            saw_weekly = true;
        }
        started.release.send(Ok(JobOutcome::noop())).unwrap();
        let (_, _, finish_signal) = h.update().await;
        assert!(
            !finish_signal.any(),
            "periodic no-op finish for {:?} should not notify frontend: {:?}",
            started.job,
            finish_signal
        );
    }

    // When a periodic check actually writes a digest, data invalidation fires immediately.
    loop {
        let started = tokio::time::timeout(Duration::from_secs(120), h.starts.recv())
            .await
            .unwrap()
            .unwrap();
        while h.updates.try_recv().is_ok() {}
        if started.job == Job::Daily {
            started.release.send(Ok(JobOutcome::changed(false))).unwrap();
            let (_, _, finish_signal) = h.update().await;
            assert!(finish_signal.data, "persisted digest must invalidate frontend");
            break;
        }
        started.release.send(Ok(JobOutcome::noop())).unwrap();
        let _ = h.update().await;
    }

    // When a periodic check hits a pause/error, status notification fires without feed invalidation.
    loop {
        let started = tokio::time::timeout(Duration::from_secs(120), h.starts.recv())
            .await
            .unwrap()
            .unwrap();
        while h.updates.try_recv().is_ok() {}
        if started.job == Job::Weekly {
            started
                .release
                .send(Err(rrss_core::Error::DailyBudgetExhausted.into()))
                .unwrap();
            let (_, _, finish_signal) = h.update().await;
            assert!(finish_signal.status && !finish_signal.data);
            break;
        }
        started.release.send(Ok(JobOutcome::noop())).unwrap();
        let _ = h.update().await;
    }

    h.stop().await;
}
