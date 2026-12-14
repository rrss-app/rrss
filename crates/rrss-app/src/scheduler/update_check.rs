//! 应用新版本的自动检查：随自动调度启动、随调度器停止。检查与节奏见 `crate::update`。
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use super::SchedulerEvent;
use super::runtime::Shared;
use crate::update::{self, Scheduled};

/// 启动后先等一会儿，不和首轮订阅抓取抢网络。
const FIRST_DELAY: Duration = Duration::from_secs(60);
/// 长等待按这个粒度醒来、按库里的时间重新判断：电脑睡眠后不必等满单调时钟，开关改动也能跟上。
const MAX_SLEEP: Duration = Duration::from_secs(60 * 60);

pub(super) async fn run(shared: Arc<Shared>) {
    let network = shared.network.clone();
    run_with(shared, FIRST_DELAY, MAX_SLEEP, move || {
        let network = network.clone();
        async move { update::scheduled(&network).await }
    })
    .await;
}

async fn run_with<F, Fut>(
    shared: Arc<Shared>,
    first_delay: Duration,
    max_sleep: Duration,
    mut check: F,
) where
    F: FnMut() -> Fut,
    Fut: Future<Output = Scheduled>,
{
    let mut stop = shared.stop.subscribe();
    let mut wait = first_delay;
    loop {
        tokio::select! {
            biased;
            _ = stop.wait_for(|stopped| *stopped) => return,
            _ = tokio::time::sleep(wait.min(max_sleep)) => {}
        }
        let outcome = tokio::select! {
            biased;
            _ = stop.wait_for(|stopped| *stopped) => return,
            outcome = check() => outcome,
        };
        wait = match outcome {
            Scheduled::Wait(next) => next,
            Scheduled::Checked(view) => {
                shared
                    .work
                    .subscribers
                    .publish(SchedulerEvent::AppUpdate(&view));
                update::CHECK_INTERVAL
            }
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::network::NetworkClients;
    use crate::scheduler::Scheduler;
    use crate::views::AppUpdateView;
    use std::sync::Mutex;

    fn sample_view() -> AppUpdateView {
        AppUpdateView {
            current: "0.5.3".into(),
            latest: Some("0.6.0".into()),
            available: true,
            skipped: false,
            checked_at: Some(1_000),
            url: "https://github.com/rrss-app/rrss/releases/tag/v0.6.0".into(),
        }
    }

    #[tokio::test]
    async fn publishes_discovered_update_and_stops_cleanly_when_cancelled() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        drop(rrss_core::db::open_at(&db_path).unwrap());
        let scheduler = Scheduler::create(NetworkClients::new(&db_path)).unwrap();
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_events = seen.clone();
        let (notified, got_notice) = tokio::sync::oneshot::channel();
        let notified = Mutex::new(Some(notified));
        let _sub = scheduler.subscribe(move |event| {
            if let SchedulerEvent::AppUpdate(view) = event {
                seen_events
                    .lock()
                    .unwrap()
                    .push(view.latest.clone().unwrap_or_default());
                if let Some(tx) = notified.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            }
        });

        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let shared = scheduler.shared.clone();
        let calls_run = calls.clone();
        let task = tokio::spawn(shared.work.scope(run_with(
            shared.clone(),
            Duration::from_millis(5),
            Duration::from_secs(60),
            move || {
                let n = calls_run.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move {
                    if n == 0 {
                        Scheduled::Checked(sample_view())
                    } else {
                        Scheduled::Wait(Duration::from_secs(60))
                    }
                }
            },
        )));

        tokio::time::timeout(Duration::from_secs(5), got_notice)
            .await
            .expect("expected update event")
            .unwrap();
        assert_eq!(*seen.lock().unwrap(), vec!["0.6.0".to_string()]);

        assert!(scheduler.shutdown().await);
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("update_check task should exit after stop")
            .unwrap();
    }

    #[tokio::test]
    async fn stop_cancels_an_in_flight_check() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        drop(rrss_core::db::open_at(&db_path).unwrap());
        let scheduler = Scheduler::create(NetworkClients::new(&db_path)).unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let started_tx = Arc::new(Mutex::new(Some(started_tx)));

        let shared = scheduler.shared.clone();
        let task = tokio::spawn(shared.work.scope(run_with(
            shared.clone(),
            Duration::ZERO,
            Duration::from_secs(60),
            move || {
                let started_tx = started_tx.clone();
                async move {
                    if let Some(tx) = started_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    std::future::pending::<Scheduled>().await
                }
            },
        )));

        tokio::time::timeout(Duration::from_secs(5), started_rx)
            .await
            .expect("check should start")
            .unwrap();
        assert!(scheduler.shutdown().await);
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("in-flight check should be cancelled on stop")
            .unwrap();
    }
}
