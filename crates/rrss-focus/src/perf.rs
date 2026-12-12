//! Per-thread counters for the offline rank benchmark only.
use std::{cell::RefCell, time::Instant};

#[derive(Default, serde::Serialize)]
pub struct Sample {
    pub articles: usize,
    pub tags: usize,
    pub vectors: usize,
    pub extraction_calls: usize,
    pub retries: usize,
    pub fits: usize,
    pub cluster_hits: usize,
    pub fallbacks: usize,
    pub feature_ns: u64,
    pub vector_ns: u64,
    pub training_ns: u64,
    pub model_ns: u64,
    pub scoring_ns: u64,
    pub encoding_ns: u64,
    pub compare_ns: u64,
    pub version_ns: u64,
}

thread_local! {
    static SAMPLE: RefCell<Sample> = RefCell::default();
}

pub fn take() -> Sample {
    SAMPLE.take()
}

pub(crate) fn record(f: impl FnOnce(&mut Sample)) {
    SAMPLE.with_borrow_mut(f);
}

pub(crate) fn timer(field: fn(&mut Sample) -> &mut u64) -> impl Drop {
    struct Timer(Instant, fn(&mut Sample) -> &mut u64);
    impl Drop for Timer {
        fn drop(&mut self) {
            let elapsed = self.0.elapsed().as_nanos() as u64;
            record(|s| *(self.1)(s) += elapsed);
        }
    }
    Timer(Instant::now(), field)
}
