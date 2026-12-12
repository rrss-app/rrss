//! Offline, one temporary WAL database per size. RANK_SIZES=2000,10000,45000,100000,300000
//! cargo test --release --locked -p rrss-focus --features rank-perf --test perf_rank -- --ignored --nocapture
//! RANK_EXTENDED=1 adds fitted, vector-space, growing-feedback and foreground cases.
#[path = "perf_rank/metrics.rs"]
mod metrics;
use metrics::measure;
use rrss_core::db;
use rusqlite::params;
const NOW: i64 = 1_800_000_000_000;

fn vector(id: i64) -> Vec<f32> {
    let mut state = id as u32;
    let mut v: Vec<_> = (0..512)
        .map(|_| {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            ((state >> 16) as f32 / 65535.0 - 0.5) * 0.02
        })
        .collect();
    v[id as usize % 8] += 1.;
    rrss_core::vector_math::normalized(&v).unwrap()
}

fn run(n: i64) {
    assert!((2000..=300000).contains(&n));
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open_at(&dir.path().join("rank.db")).unwrap();
    db::set_setting(&conn, "pi_auto_download", "0").unwrap();
    let start = metrics::start();
    let tx = db::write_transaction(&conn).unwrap();
    tx.execute_batch("INSERT INTO vector_spaces(id,base_url,model,dims,prefix_version,normalized,state,created_at)
      VALUES(1,'','perf',512,1,1,'active',0);
      INSERT INTO feeds(id,url,created_at) VALUES(1,'https://one.example/feed',0),(2,'https://two.example/feed',0);").unwrap();
    {
        let mut insert = tx.prepare(
            "INSERT INTO articles(id,feed_id,title,author,canonical_url,published_at,created_at)
          VALUES(?1,1,?2,'benchmark','https://perf.example',?3,?3)"
        ).unwrap();
        let mut tag = tx
            .prepare("INSERT INTO article_tags(article_id,tag) VALUES(?1,'tech')")
            .unwrap();
        let mut chunk = tx
            .prepare(
                "INSERT INTO chunks(article_id,ordinal,kind,text,embedding,model,space_id)
                VALUES(?1,0,'title_summary','perf',?2,'perf',1)",
            )
            .unwrap();
        for id in 1..=n {
            insert
                .execute(params![
                    id,
                    format!("Rust 性能优化 异步内存 第 {id} 期"),
                    NOW - id * 60_000
                ])
                .unwrap();
            tag.execute([id]).unwrap();
            chunk
                .execute(params![id, rrss_core::rag::f32s_to_le(&vector(id))])
                .unwrap();
        }
    }
    tx.execute(
        "INSERT INTO feedback(article_id,kind,created_at)
         SELECT id,CASE WHEN id%5=0 THEN 'down' ELSE 'up' END,?1 FROM articles WHERE id<=1000",
        [NOW - 86400000],
    )
    .unwrap();
    tx.commit().unwrap();
    println!(
        "FIXTURE n={n} ms={:.2} heap={}",
        start.elapsed().as_secs_f64() * 1000.,
        metrics::peak()
    );
    let ids: Vec<_> = (n - 49..=n).collect();
    measure(&conn, n, "cold", NOW, None);
    for _ in 0..3 {
        measure(&conn, n, "incremental", NOW, Some(&ids));
    }
    measure(&conn, n, "unchanged", NOW, None);
    conn.execute("UPDATE article_rank SET boost=999 WHERE article_id<=50", [])
        .unwrap();
    measure(&conn, n, "repair50", NOW, None);
    conn.execute("UPDATE article_rank SET computed_at=0", [])
        .unwrap();
    measure(&conn, n, "timestamp", NOW, None);
    conn.execute(
        "UPDATE feedback SET kind='down',created_at=?1 WHERE article_id=1",
        [NOW],
    )
    .unwrap();
    measure(&conn, n, "feedback30s", NOW + 30_000, None);
    db::set_setting_enabled(&conn, db::RANK_AFFINITY_ENABLED_KEY, false).unwrap();
    measure(&conn, n, "vectors_off", NOW + 30_000, None);
    db::set_setting_enabled(&conn, db::RANK_AFFINITY_ENABLED_KEY, true).unwrap();
    if std::env::var_os("RANK_EXTENDED").is_some() {
        #[cfg(feature = "rank-perf")]
        metrics::concurrent(&conn, n);
        db::set_setting_enabled(&conn, db::RANK_FITTED_ENABLED_KEY, true).unwrap();
        measure(&conn, n, "fallback", NOW, Some(&ids));
        conn.execute("UPDATE articles SET feed_id=2 WHERE id%2=0", [])
            .unwrap();
        measure(&conn, n, "fit", NOW, Some(&ids));
        db::set_setting_enabled(&conn, db::RANK_FITTED_ENABLED_KEY, false).unwrap();
        conn.execute_batch("UPDATE vector_spaces SET state='retired';
          INSERT INTO vector_spaces(id,base_url,model,dims,prefix_version,normalized,state,created_at)
          VALUES(2,'','next',512,1,1,'active',0);").unwrap();
        measure(&conn, n, "empty_space", NOW, Some(&ids));
        conn.execute_batch(
            "UPDATE vector_spaces SET state='retired' WHERE id=2;
          UPDATE vector_spaces SET state='active' WHERE id=1;",
        )
        .unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO feedback(article_id,kind,created_at)
          SELECT id,'up',?1 FROM articles WHERE id<=?2",
            params![NOW - 86400000, n / 10],
        )
        .unwrap();
        measure(&conn, n, "growing", NOW, Some(&ids));
        let mut cache = rrss_focus::affinity::ClusterCache::default();
        for offset in [1, 30_000, 60_000, 86_400_000] {
            let at = NOW + offset;
            let reference = metrics::measure_batch(&conn, n, "reference", at, Some(&ids), None);
            let case = if offset == 1 { "populate" } else { "reuse" };
            let reused = metrics::measure_batch(&conn, n, case, at, Some(&ids), Some(&mut cache));
            assert_eq!(reference, reused, "profile replay at {at}");
        }
    }
}

#[test]
#[ignore = "explicit offline performance benchmark"]
fn perf_rank() {
    for size in std::env::var("RANK_SIZES")
        .unwrap_or_else(|_| "45000".into())
        .split(',')
    {
        run(size.parse().unwrap());
    }
}

// Keep the original affinity microbenchmark separate so its vectors never
// contribute to the peak for a database-backed refresh.
#[test]
#[ignore = "standalone offline affinity benchmark"]
fn affinity_45k() {
    let vectors: Vec<_> = (1..=45_000).map(vector).collect();
    let feedback: Vec<_> = vectors
        .iter()
        .take(1000)
        .enumerate()
        .map(|(i, v)| rrss_focus::affinity::Feedback {
            id: i as i64 + 1,
            vector: v,
            weight: if (i + 1) % 5 == 0 { -1. } else { 1. },
        })
        .collect();
    let t = std::time::Instant::now();
    let profile = rrss_focus::affinity::Profile::learn(&feedback);
    let learn = t.elapsed();
    let t = std::time::Instant::now();
    let sum: f64 = vectors.iter().map(|v| profile.score(v).0).sum();
    assert!(sum.is_finite());
    println!("AFFINITY n=45000 learn={learn:?} score={:?}", t.elapsed());
}
