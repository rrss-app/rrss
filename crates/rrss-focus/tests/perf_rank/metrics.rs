//! Allocation deltas for this benchmark thread, excluding SQLite's C heap.
use rrss_core::db;
use rusqlite::Connection;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
    sync::atomic::Ordering,
    time::Instant,
};

struct Tracker;
#[global_allocator]
static ALLOCATOR: Tracker = Tracker;
thread_local! {
    static HEAP: Cell<(i64, i64)> = const { Cell::new((0,0)) };
}
fn record(delta: i64) {
    let _ = HEAP.try_with(|heap| {
        let (live, peak) = heap.get();
        heap.set((live + delta, peak.max(live + delta)));
    });
}
// SAFETY: System owns all allocations. The counter never touches the memory.
unsafe impl GlobalAlloc for Tracker {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            record(layout.size() as i64);
        }
        ptr
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        record(-(layout.size() as i64));
        unsafe { System.dealloc(ptr, layout) }
    }
}

pub fn start() -> Instant {
    HEAP.set((0, 0));
    Instant::now()
}
pub fn peak() -> i64 {
    HEAP.get().1
}

fn cpu_ns() -> Option<u64> {
    // Linux scheduler's per-thread runtime. Other systems report null.
    std::fs::read_to_string("/proc/thread-self/schedstat")
        .ok()?
        .split_whitespace()
        .next()?
        .parse()
        .ok()
}

fn digest(conn: &Connection) -> String {
    let mut hash = Sha256::new();
    let mut stmt = conn.prepare("SELECT article_id,boost,algo_version,computed_at,reasons_json FROM article_rank ORDER BY article_id").unwrap();
    let mut rows = stmt.query([]).unwrap();
    while let Some(row) = rows.next().unwrap() {
        for i in 0..4 {
            hash.update(row.get::<_, i64>(i).unwrap().to_le_bytes());
        }
        let json = row.get_ref(4).unwrap().as_str().unwrap();
        hash.update((json.len() as u64).to_le_bytes());
        hash.update(json);
    }
    format!("{:x}", hash.finalize())
}

pub fn measure(conn: &Connection, n: i64, case: &str, now: i64, ids: Option<&[i64]>) {
    measure_batch(conn, n, case, now, ids, None);
}

pub fn measure_batch(
    conn: &Connection,
    n: i64,
    case: &str,
    now: i64,
    ids: Option<&[i64]>,
    cache: Option<&mut rrss_focus::affinity::ClusterCache>,
) -> String {
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
    let m = db::metrics::for_connection(conn).unwrap();
    let times = || {
        [
            m.connection_wait.snapshot(),
            m.write_wait.snapshot(),
            m.write_hold.snapshot(),
            m.commit.snapshot(),
        ]
        .map(|t| t.total_ms)
    };
    let before = times();
    let changes = conn.total_changes();
    let fallbacks = m.rank_fallbacks.load(Ordering::Relaxed);
    #[cfg(feature = "rank-perf")]
    rrss_focus::perf::take();
    let cpu = cpu_ns();
    let t = start();
    let count = match cache {
        Some(cache) => rrss_focus::store::update_with_cache(conn, ids.unwrap(), now, cache),
        None => rrss_focus::store::refresh(conn, ids, now, |_| Ok(())),
    }
    .unwrap();
    let ms = t.elapsed().as_secs_f64() * 1000.;
    let heap = peak();
    let cpu = cpu_ns()
        .zip(cpu)
        .and_then(|(end, start)| end.checked_sub(start));
    let mut delta = times();
    for (v, b) in delta.iter_mut().zip(before) {
        *v -= b;
    }
    assert_eq!(count, ids.map_or(n as usize, <[i64]>::len));
    let wal = std::fs::metadata(format!("{}-wal", conn.path().unwrap())).map_or(0, |m| m.len());
    #[cfg(feature = "rank-perf")]
    let stages = rrss_focus::perf::take();
    #[cfg(feature = "rank-perf")]
    match case {
        "fallback" => assert_eq!(stages.fallbacks, 1),
        "populate" => assert_eq!(stages.cluster_hits, 0),
        "reuse" => assert_eq!(stages.cluster_hits, 2),
        "fit" => assert_eq!(stages.fits, 1),
        "empty_space" | "vectors_off" => assert_eq!(stages.vectors, 0),
        "incremental" => {
            assert_eq!(
                (stages.articles, stages.tags, stages.vectors),
                (1050, 1050, 1050)
            );
            assert_eq!(stages.extraction_calls, 2100);
        }
        _ => {}
    }
    #[cfg(not(feature = "rank-perf"))]
    let stages = ();
    let digest = digest(conn);
    println!(
        "PERF {}",
        json!({"case":case,"n":n,"ms":ms,"peak_bytes":heap,"cpu_ns":cpu,
       "changes":conn.total_changes()-changes,"wal_bytes":wal,"stages":stages,
       "connection_ms":delta[0],"wait_ms":delta[1],"hold_ms":delta[2],"commit_ms":delta[3],
       "fallbacks":m.rank_fallbacks.load(Ordering::Relaxed)-fallbacks,"digest":digest})
    );
    digest
}

#[cfg(feature = "rank-perf")]
pub fn concurrent(conn: &Connection, n: i64) {
    let path = std::path::PathBuf::from(conn.path().unwrap());
    let stop = std::sync::atomic::AtomicBool::new(false);
    let m = db::metrics::for_connection(conn).unwrap();
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            let mut open = Vec::new();
            let mut list = Vec::new();
            let mut article = Vec::new();
            let mut write = Vec::new();
            barrier.wait();
            while !stop.load(Ordering::Acquire) {
                let t = Instant::now();
                let db = db::open_at(&path).unwrap();
                open.push(t.elapsed());
                let t = Instant::now();
                let cards = rrss_core::evaluation_clock::at_time(super::NOW, || {
                    rrss_focus::list_focus(&db, 20)
                })
                .unwrap();
                assert!(!cards.is_empty());
                list.push(t.elapsed());
                let t = Instant::now();
                rrss_core::articles::get_article(&db, 1).unwrap();
                article.push(t.elapsed());
                let t = Instant::now();
                rrss_core::articles::set_read(&db, 1, write.len() % 2 == 0).unwrap();
                write.push(t.elapsed());
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            [open, list, article, write].map(|mut samples| {
                samples.sort_unstable();
                let at = |p: usize| {
                    samples
                        .get((samples.len() * p).div_ceil(100).saturating_sub(1))
                        .map(|d| d.as_micros())
                };
                json!({"count":samples.len(),"p50":at(50),"p95":at(95),"max":at(100)})
            })
        });
        let wait = m.write_wait.snapshot().total_ms;
        let hold = m.write_hold.snapshot().total_ms;
        rrss_focus::perf::take();
        barrier.wait();
        let result = rrss_focus::store::rebuild(conn, super::NOW + 3_600_000);
        stop.store(true, Ordering::Release);
        let [open, list, article, write] = worker.join().unwrap();
        assert_eq!(result.unwrap(), n as usize);
        println!(
            "FRONT {}",
            json!({"n":n,"open_us":open,"list_us":list,"article_us":article,"write_us":write,
          "total_wait_ms":m.write_wait.snapshot().total_ms-wait,"total_hold_ms":m.write_hold.snapshot().total_ms-hold,
          "fallbacks":m.rank_fallbacks.load(Ordering::Relaxed),"retries":rrss_focus::perf::take().retries})
        );
    });
}
