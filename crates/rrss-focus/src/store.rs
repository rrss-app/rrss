//! 排序缓存存储（`article_rank`）：可重建的排序缓存，事务保证旧结果不会半写入。
//!
//! 模型加载与打分只在读快照里做，写锁只包住核对与写回。
//! 写回前核对开关与整表刷新标记：其间有整表刷新或开关变化就丢掉结果重算；
//! 其余输入（行为、新文章）的滞后与原先一样，由防抖 / 每小时整表刷新收敛。

use super::{
    combine::{ALGO_VERSION, Switches},
    model::Model,
};
use rrss_core::error::settings::SettingProblem;
use rrss_core::{Result, db};
use rusqlite::{Connection, params};
use std::io::{BufReader, BufWriter, Read, Seek, Write};

/// Experimental opt-in; absent means the existing manual scorer.
pub use db::RANK_FITTED_ENABLED_KEY as FITTED_ENABLED_KEY;

pub(crate) fn fitted_enabled(conn: &Connection) -> Result<bool> {
    db::setting_enabled(conn, FITTED_ENABLED_KEY, false)
}

/// 最近一次整表刷新的时间；整表刷新与它在同一写事务里更新。
pub const REFRESHED_KEY: &str = "rank_refreshed_at";
// 开关切换的代次：即使 A → B → A，也不能让切换前算出的后台结果重新覆盖缓存。
const SWITCH_REVISION_KEY: &str = "rank_switch_revision";
// Incremental writers do not advance REFRESHED_KEY. Protect comparisons
// against another rank commit, including two updates in the same millisecond.
const CACHE_REVISION_KEY: &str = "rank_cache_revision";
/// 快照重算上限；耗尽后在写锁内计算一次，保证后台刷新推进、用户开关得到保存。
const SNAPSHOT_ATTEMPTS: usize = 3;

pub fn rebuild(conn: &Connection, now: i64) -> Result<usize> {
    refresh(conn, None, now, |_| Ok(()))
}

/// 算法版本不一致时自动整表重建；不存在 / 已删除文章直接跳过。
pub fn update(conn: &Connection, ids: &[i64], now: i64) -> Result<usize> {
    refresh(conn, Some(ids), now, |_| Ok(()))
}

/// The batch owner drops this cache on scheduler shutdown or database change.
pub fn update_with_cache(
    conn: &Connection,
    ids: &[i64],
    now: i64,
    cache: &mut crate::affinity::ClusterCache,
) -> Result<usize> {
    refresh_inner(conn, Some(ids), now, |_| Ok(()), Some(cache))
}

// Each side is an index seek, including the common all-current case.
// Keep the empty cache valid and detect versions both older and newer.
const VERSION_SQL: &str = "SELECT EXISTS(SELECT 1 FROM article_rank WHERE algo_version<?1)
        OR EXISTS(SELECT 1 FROM article_rank WHERE algo_version>?1)";

/// Incremental updates and scheduler consistency checks also handle restored
/// or mixed-version caches, including databases with no refresh markers.
pub fn has_outdated_rows(conn: &Connection) -> Result<bool> {
    #[cfg(feature = "rank-perf")]
    let _timer = crate::perf::timer(|s| &mut s.version_ns);
    Ok(conn
        .prepare_cached(VERSION_SQL)?
        .query_row([ALGO_VERSION], |r| r.get(0))?)
}

/// 设置成功时开关和全部排序结果一起生效；重计算通常不持写锁。
/// 只接受独立调用，不能在已有写事务中重新包裹这条用户路径。
/// B1 / B2 五个分量默认开启；未写过的新旧库都使用相同默认值。
pub fn switches(conn: &Connection) -> Result<super::combine::Switches> {
    Ok(super::combine::Switches {
        features: db::setting_enabled(conn, db::RANK_FEATURES_ENABLED_KEY, true)?,
        source: db::setting_enabled(conn, db::RANK_SOURCE_ENABLED_KEY, true)?,
        coverage: db::setting_enabled(conn, db::RANK_COVERAGE_ENABLED_KEY, true)?,
        freshness: db::setting_enabled(conn, db::RANK_FRESHNESS_ENABLED_KEY, true)?,
        affinity: db::setting_enabled(conn, db::RANK_AFFINITY_ENABLED_KEY, true)?,
    })
}

/// 影响排序的用户开关：五个分量与拟合模型。焦点页每次请求在同一快照里读一次，往下传。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    pub switches: super::combine::Switches,
    pub fitted: bool,
}

pub fn settings(conn: &Connection) -> Result<Settings> {
    Ok(Settings {
        switches: switches(conn)?,
        fitted: fitted_enabled(conn)?,
    })
}

pub fn set_switch(conn: &Connection, key: &str, enabled: bool) -> Result<()> {
    set_switch_with(conn, key, enabled, || Ok(()))
}

/// `between` 在每次快照计算后、取写锁前调用，只供测试注入并发写入。
fn set_switch_with(
    conn: &Connection,
    key: &str,
    enabled: bool,
    between: impl Fn() -> Result<()>,
) -> Result<()> {
    if !conn.is_autocommit() {
        return Err(rrss_core::Error::InvalidSetting(
            SettingProblem::RankTransactionRequired,
        ));
    }
    for _ in 0..SNAPSHOT_ATTEMPTS {
        let change = db::read_snapshot(conn, |snapshot| {
            SwitchChange::prepare(snapshot, key, enabled)
        })?;
        between()?;
        if db::atomic_write(conn, |tx| change.commit(tx))? {
            return Ok(());
        }
    }
    if let Some(metrics) = rrss_core::db::metrics::for_connection(conn) {
        metrics
            .rank_fallbacks
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
    tracing::warn!(
        error_kind = "lock_fallback",
        operation = "rank_switch",
        "ranking inputs repeatedly changed; computing under writer lock"
    );
    // 后台持续入库时快照总会失效；与后台整表刷新一样在写锁内算一次，保证用户的设置能保存。
    // 命令已在阻塞线程执行，持锁只让其他写入稍等，不占界面线程。
    db::atomic_write(conn, |tx| {
        SwitchChange::prepare(tx, key, enabled)?.apply(tx)
    })
}

struct SwitchChange<'a> {
    key: &'a str,
    enabled: bool,
    // Database triggers version ranking inputs across all connections.
    version: i64,
    plan: Plan,
}

fn input_version(conn: &Connection) -> Result<i64> {
    db::input_revision(conn, "rank")
}

impl<'a> SwitchChange<'a> {
    fn prepare(conn: &Connection, key: &'a str, enabled: bool) -> Result<Self> {
        let version = input_version(conn)?;
        // 每次重试在快照建立后取新的截止时间，覆盖等待期间刚入库的文章与行为。
        let now = rrss_core::feeds::now_ms();
        let Settings {
            mut switches,
            mut fitted,
        } = settings(conn)?;
        let selected = match key {
            FITTED_ENABLED_KEY => &mut fitted,
            db::RANK_FEATURES_ENABLED_KEY => &mut switches.features,
            db::RANK_SOURCE_ENABLED_KEY => &mut switches.source,
            db::RANK_COVERAGE_ENABLED_KEY => &mut switches.coverage,
            db::RANK_FRESHNESS_ENABLED_KEY => &mut switches.freshness,
            db::RANK_AFFINITY_ENABLED_KEY => &mut switches.affinity,
            _ => {
                return Err(rrss_core::Error::InvalidSetting(
                    SettingProblem::RankSwitchUnknown,
                ));
            }
        };
        *selected = enabled;
        Ok(Self {
            key,
            enabled,
            version,
            plan: plan_with_switches(conn, None, now, switches, fitted, None, None)?,
        })
    }

    fn commit(&self, tx: &Connection) -> Result<bool> {
        if input_version(tx)? != self.version
            || !self.plan.cache_valid(tx)?
            || db::get_setting(tx, SWITCH_REVISION_KEY)? != self.plan.switch_revision
        {
            return Ok(false);
        }
        self.apply(tx)?;
        Ok(true)
    }

    fn apply(&self, tx: &Connection) -> Result<()> {
        db::set_setting_enabled(tx, self.key, self.enabled)?;
        self.plan.write(tx)?;
        let revision = self
            .plan
            .switch_revision
            .as_deref()
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        db::set_setting(
            tx,
            SWITCH_REVISION_KEY,
            &revision.saturating_add(1).to_string(),
        )?;
        Ok(())
    }
}

/// `ids` 为 `None` 时整表重算。`after` 与写回在同一写事务内执行，
/// 用于把作业标记与结果一起提交。在调用方事务内时整段在该事务里完成。
pub fn refresh(
    conn: &Connection,
    ids: Option<&[i64]>,
    now: i64,
    after: impl Fn(&Connection) -> Result<()>,
) -> Result<usize> {
    refresh_inner(conn, ids, now, after, None)
}

fn refresh_inner(
    conn: &Connection,
    ids: Option<&[i64]>,
    now: i64,
    after: impl Fn(&Connection) -> Result<()>,
    mut cache: Option<&mut crate::affinity::ClusterCache>,
) -> Result<usize> {
    // An older job must not expand its deletion range on retry. New articles
    // may already have incremental scores and be newer than this job's clock.
    let mut through = None;
    let mut prepare = |snapshot: &Connection| {
        let Settings { switches, fitted } = settings(snapshot)?;
        let result = plan_with_switches(
            snapshot,
            ids,
            now,
            switches,
            fitted,
            through,
            cache.as_deref_mut(),
        )?;
        through = through.or(result.replace_through);
        Ok(result)
    };
    if conn.is_autocommit() {
        for _ in 0..SNAPSHOT_ATTEMPTS {
            let plan = db::read_snapshot(conn, &mut prepare)?;
            let written = db::atomic_write(conn, |tx| {
                if !plan.still_valid(tx)? {
                    #[cfg(feature = "rank-perf")]
                    crate::perf::record(|s| s.retries += 1);
                    return Ok(None);
                }
                let n = plan.write(tx)?;
                after(tx)?;
                Ok(Some(n))
            })?;
            if let Some(n) = written {
                return Ok(n);
            }
        }
    }
    if let Some(metrics) = rrss_core::db::metrics::for_connection(conn) {
        metrics
            .rank_fallbacks
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
    tracing::warn!(
        error_kind = "lock_fallback",
        operation = "rank_refresh",
        "ranking calculation uses writer lock"
    );
    db::atomic_write(conn, |tx| {
        let n = prepare(tx)?.write(tx)?;
        after(tx)?;
        Ok(n)
    })
}

/// 在某个快照上算好的写回内容。
struct Plan {
    switches: Switches,
    fitted: bool,
    switch_revision: Option<String>,
    refreshed: Option<String>,
    cache_revision: Option<String>,
    delta: Option<Delta>,
    input_revision: i64,
    // 整表重算时为快照里的最大文章 ID：只替换它及以下的行，
    // 快照之后入库、已由增量写入的文章保留。
    replace_through: Option<i64>,
    rows: PendingRows,
    now: i64,
}

#[cfg(test)]
fn plan(conn: &Connection, ids: Option<&[i64]>, now: i64) -> Result<Plan> {
    let Settings { switches, fitted } = settings(conn)?;
    plan_with_switches(conn, ids, now, switches, fitted, None, None)
}

fn plan_with_switches(
    conn: &Connection,
    ids: Option<&[i64]>,
    now: i64,
    switches: Switches,
    fitted: bool,
    through: Option<i64>,
    cache: Option<&mut crate::affinity::ClusterCache>,
) -> Result<Plan> {
    let refreshed = db::get_setting(conn, REFRESHED_KEY)?;
    let mut plan = Plan {
        switches,
        fitted,
        switch_revision: db::get_setting(conn, SWITCH_REVISION_KEY)?,
        refreshed,
        cache_revision: db::get_setting(conn, CACHE_REVISION_KEY)?,
        delta: None,
        input_revision: input_version(conn)?,
        replace_through: None,
        rows: PendingRows::default(),
        now,
    };
    let on = switches;
    if !on.features && !on.source && !on.coverage && !on.freshness && !on.affinity {
        plan.replace_through = Some(i64::MAX);
        return Ok(plan);
    }
    let all = ids.is_none() || has_outdated_rows(conn)?;
    #[cfg(feature = "rank-perf")]
    let model_timer = crate::perf::timer(|s| &mut s.model_ns);
    let model = Model::load_cached(
        conn,
        now.saturating_add(1),
        on.affinity,
        if all { Some(&[]) } else { ids },
        fitted,
        cache.filter(|_| !all && !fitted && on.affinity),
    )?;
    #[cfg(feature = "rank-perf")]
    drop(model_timer);
    if all {
        let max = match through {
            Some(limit) => limit,
            None => conn.query_row("SELECT COALESCE(MAX(id),0) FROM articles", [], |r| r.get(0))?,
        };
        plan.replace_through = Some(max);
        plan.compare_library(conn, model, max)?;
    } else {
        for &id in ids.unwrap_or_default() {
            if let Some((boost, topics)) = model.article_rank(id, now, on) {
                plan.rows.push(encode(id, boost, topics)?)?;
            }
        }
    }
    plan.rows.finish()?;
    Ok(plan)
}

type ScoreRow = (i64, i64, String);

// Keep small plans in memory. Large refreshes stream the serialized reasons
// to an anonymous file during the read snapshot, before taking the write lock.
// The file belongs to this plan only, including on retries and rollback.
#[derive(Default)]
struct PendingRows {
    memory: Vec<(i64, i64, Box<str>)>,
    bytes: usize,
    spilled: Vec<(i64, i64, usize)>,
    file: Option<BufWriter<std::fs::File>>,
}

impl PendingRows {
    const MEMORY_LIMIT: usize = 8 * 1024 * 1024;
    const BUFFER: usize = 256 * 1024;

    fn len(&self) -> usize {
        self.memory.len() + self.spilled.len()
    }

    fn push(&mut self, (id, boost, json): ScoreRow) -> Result<()> {
        let size = json.len() + std::mem::size_of::<(i64, i64, Box<str>)>();
        if self.file.is_none() && self.bytes + size <= Self::MEMORY_LIMIT {
            self.bytes += size;
            self.memory.push((id, boost, json.into_boxed_str()));
            return Ok(());
        }
        if self.file.is_none() {
            self.file = Some(BufWriter::with_capacity(
                Self::BUFFER,
                tempfile::tempfile()?,
            ));
        }
        self.file.as_mut().unwrap().write_all(json.as_bytes())?;
        self.spilled.push((id, boost, json.len()));
        Ok(())
    }

    fn finish(&mut self) -> Result<()> {
        if let Some(file) = &mut self.file {
            file.flush()?;
        }
        Ok(())
    }

    fn execute(
        &self,
        mut apply: impl FnMut(i64, i64, &[u8]) -> rusqlite::Result<usize>,
    ) -> Result<usize> {
        let mut count = 0;
        for (id, boost, json) in &self.memory {
            count += apply(*id, *boost, json.as_bytes())?;
        }
        if let Some(file) = &self.file {
            let mut reader = BufReader::with_capacity(Self::BUFFER, file.get_ref());
            reader.rewind()?;
            let mut json = Vec::new();
            for &(id, boost, len) in &self.spilled {
                json.resize(len, 0);
                reader.read_exact(&mut json)?;
                count += apply(id, boost, &json)?;
            }
        }
        Ok(count)
    }
}

// The plan stores the original UTF-8 output of cache::encode. Bind it as
// SQLite text without parsing it again. Parameters 4 and 5 are plan constants.
fn write_row(
    stmt: &mut rusqlite::Statement<'_>,
    id: i64,
    boost: i64,
    json: &[u8],
) -> rusqlite::Result<usize> {
    use rusqlite::types::{ToSqlOutput, ValueRef};
    stmt.raw_bind_parameter(1, id)?;
    stmt.raw_bind_parameter(2, boost)?;
    stmt.raw_bind_parameter(3, ToSqlOutput::Borrowed(ValueRef::Text(json)))?;
    stmt.raw_execute()
}

fn encode(
    id: i64,
    boost: super::combine::Boost,
    topics: Option<super::topics::Evidence>,
) -> Result<ScoreRow> {
    #[cfg(feature = "rank-perf")]
    let _timer = crate::perf::timer(|s| &mut s.encoding_ns);
    Ok((
        id,
        boost.score,
        super::cache::encode(&boost.reasons, topics)?,
    ))
}

#[derive(Default)]
struct Delta {
    scored: usize,
    stale: Vec<i64>,
    advance_time: bool,
    needs_upsert: bool,
}

impl Plan {
    // Merge sorted streams in one read snapshot. Unchanged explanations
    // can be released immediately. Keep only changes until the atomic write.
    fn compare_library(&mut self, conn: &Connection, model: Model, max: i64) -> Result<()> {
        let mut stmt = conn.prepare_cached(
            "SELECT article_id,boost,reasons_json,algo_version,computed_at
            FROM article_rank WHERE article_id<=?1 ORDER BY article_id",
        )?;
        let mut cached = stmt.query_map([max], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1).ok(),
                r.get::<_, String>(2).ok(),
                r.get::<_, i64>(3).ok(),
                r.get::<_, i64>(4).ok(),
            ))
        })?;
        let mut current = cached.next().transpose()?;
        let mut delta = Delta::default();
        model.score_library(conn, max, self.switches, self.now, |id, boost, topics| {
            let row = encode(id, boost, topics)?;
            #[cfg(feature = "rank-perf")]
            let _timer = crate::perf::timer(|s| &mut s.compare_ns);
            delta.scored += 1;
            while let Some(old) = current.as_ref().filter(|old| old.0 < id) {
                delta.stale.push(old.0);
                current = cached.next().transpose()?;
            }
            if let Some(old) = current.as_ref().filter(|old| old.0 == id) {
                let current_version = old.3 == Some(ALGO_VERSION);
                let same =
                    current_version && old.1 == Some(row.1) && old.2.as_ref() == Some(&row.2);
                delta.needs_upsert |= !current_version;
                delta.advance_time |= same && old.4 != Some(self.now);
                current = cached.next().transpose()?;
                if same {
                    return Ok(());
                }
            } else {
                delta.needs_upsert = true;
            }
            self.rows.push(row)?;
            Ok(())
        })?;
        while let Some(old) = current {
            delta.stale.push(old.0);
            current = cached.next().transpose()?;
        }
        self.delta = Some(delta);
        Ok(())
    }

    fn cache_valid(&self, tx: &Connection) -> Result<bool> {
        Ok(db::get_setting(tx, CACHE_REVISION_KEY)? == self.cache_revision)
    }

    fn still_valid(&self, tx: &Connection) -> Result<bool> {
        Ok(self.cache_valid(tx)?
            && switches(tx)? == self.switches
            && fitted_enabled(tx)? == self.fitted
            && db::get_setting(tx, SWITCH_REVISION_KEY)? == self.switch_revision
            && db::get_setting(tx, REFRESHED_KEY)? == self.refreshed)
    }

    fn write(&self, tx: &Connection) -> Result<usize> {
        let changes = tx.total_changes();
        let count = match (self.replace_through, &self.delta) {
            (Some(max), Some(delta)) => self.write_delta(tx, max, delta)?,
            (max, None) => {
                if let Some(max) = max {
                    tx.execute("DELETE FROM article_rank WHERE article_id<=?1", [max])?;
                }
                self.upsert(tx)?
            }
            (None, Some(_)) => unreachable!("only full plans have a delta"),
        };
        if tx.total_changes() != changes {
            tx.execute(
                "INSERT INTO settings(key,value) VALUES(?1,'1')
                ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1",
                [CACHE_REVISION_KEY],
            )?;
        }
        Ok(count)
    }

    fn write_delta(&self, tx: &Connection, max: i64, delta: &Delta) -> Result<usize> {
        if !delta.stale.is_empty() {
            let mut delete = tx.prepare_cached("DELETE FROM article_rank WHERE article_id=?1")?;
            for id in &delta.stale {
                delete.execute([id])?;
            }
        }
        let inputs_changed = input_version(tx)? != self.input_revision;
        // Deletions cascade. A previously retained row may also have become
        // temporary since the read snapshot. Use the partial expiry index.
        if inputs_changed {
            tx.execute(
                "DELETE FROM article_rank WHERE article_id IN
            (SELECT id FROM articles WHERE expires_at IS NOT NULL AND id<=?1)",
                [max],
            )?;
        }
        if delta.needs_upsert {
            self.upsert(tx)?;
        } else if self.rows.len() > 0 {
            // All changed rows already exist at this algorithm version.
            // Leaving the indexed column alone avoids rebuilding index entries.
            let mut update = tx.prepare_cached(
                "UPDATE article_rank SET boost=?2,reasons_json=?3,computed_at=?4 WHERE article_id=?1",
            )?;
            update.raw_bind_parameter(4, self.now)?;
            // Read state changes also bump the input revision. Only a missing
            // row needs the live-article check after expiry cleanup or cascade.
            let mut fallback = self.prepare_upsert(tx)?;
            self.rows.execute(|id, boost, json| {
                let written = write_row(&mut update, id, boost, json)?;
                if written == 0 && inputs_changed {
                    return write_row(&mut fallback, id, boost, json);
                }
                Ok(written)
            })?;
        }
        if delta.advance_time {
            tx.execute(
                "UPDATE article_rank SET computed_at=?1 WHERE article_id<=?2 AND computed_at<>?1",
                params![self.now, max],
            )?;
        }
        // The API reports eligible scores, including untouched rows.
        if !inputs_changed {
            return Ok(delta.scored);
        }
        Ok(tx.query_row(
            "SELECT COUNT(*) FROM article_rank WHERE article_id<=?1",
            [max],
            |r| r.get(0),
        )?)
    }

    fn upsert(&self, tx: &Connection) -> Result<usize> {
        let mut stmt = self.prepare_upsert(tx)?;
        self.rows
            .execute(|id, boost, json| write_row(&mut stmt, id, boost, json))
    }

    fn prepare_upsert<'a>(&self, tx: &'a Connection) -> Result<rusqlite::CachedStatement<'a>> {
        // 快照之后被删除或转为临时的文章不再写入。
        let mut stmt = tx.prepare_cached(
            "INSERT INTO article_rank(article_id,boost,reasons_json,algo_version,computed_at)
            SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM articles WHERE id=?1 AND expires_at IS NULL)
            ON CONFLICT(article_id) DO UPDATE SET
            boost=excluded.boost,reasons_json=excluded.reasons_json,algo_version=excluded.algo_version,computed_at=excluded.computed_at",
        )?;
        stmt.raw_bind_parameter(4, ALGO_VERSION)?;
        stmt.raw_bind_parameter(5, self.now)?;
        Ok(stmt)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn unrelated_setting_and_media_writes_do_not_invalidate_a_switch_plan() {
        let (dir, conn) = fixture();
        let other = db::open_at(&dir.path().join("rank.db")).unwrap();
        let rounds = std::cell::Cell::new(0);
        set_switch_with(&conn, db::RANK_FRESHNESS_ENABLED_KEY, false, || {
            rounds.set(rounds.get() + 1);
            db::set_setting(&other, "close_action", "ask")?;
            other.execute(
                "INSERT INTO media(url,created_at) VALUES('https://rank.example/image',0)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        assert_eq!(rounds.get(), 1);
        assert_eq!(
            db::pool::metrics(&dir.path().join("rank.db"))
                .unwrap()
                .rank_fallbacks
                .load(std::sync::atomic::Ordering::Relaxed),
            0
        );
    }

    use super::*;

    fn fixture() -> (tempfile::TempDir, db::PooledConnection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open_at(&dir.path().join("rank.db")).unwrap();
        conn.execute_batch("INSERT INTO feeds(id,url,created_at) VALUES(1,'https://rank.invalid/feed',0);
            INSERT INTO articles(id,feed_id,title,published_at,created_at) VALUES(1,1,'old',0,0),(2,1,'new',86400000,0);").unwrap();
        (dir, conn)
    }

    #[test]
    fn spilled_reasons_replay_exactly_and_short_reads_roll_back() {
        let (_dir, conn) = fixture();
        let mut pending = plan(&conn, None, 100).unwrap();
        let mut rows = PendingRows::default();
        rows.push((1, 7, "[]".to_owned())).unwrap();
        rows.bytes = PendingRows::MEMORY_LIMIT;
        let json = format!("[\"{}\"]", "π".repeat(PendingRows::BUFFER));
        rows.push((2, 9, json.clone())).unwrap();
        rows.finish().unwrap();
        pending.rows = rows;
        db::atomic_write(&conn, |tx| pending.write(tx)).unwrap();
        let stored: String = conn.query_row(
            "SELECT reasons_json FROM article_rank WHERE article_id=2 AND typeof(reasons_json)='text'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(stored, json);
        conn.execute("DELETE FROM article_rank", []).unwrap();
        pending
            .rows
            .file
            .as_ref()
            .unwrap()
            .get_ref()
            .set_len(1)
            .unwrap();
        assert!(db::atomic_write(&conn, |tx| pending.write(tx)).is_err());
        assert!(
            !conn
                .query_row("SELECT EXISTS(SELECT 1 FROM article_rank)", [], |r| r
                    .get::<_, bool>(0))
                .unwrap()
        );
    }

    #[test]
    fn changed_rows_recheck_missing_articles_after_concurrent_input_changes() {
        let (_dir, conn) = fixture();
        rebuild(&conn, 100).unwrap();
        conn.execute("UPDATE article_rank SET boost=999", [])
            .unwrap();
        let pending = plan(&conn, None, 101).unwrap();
        assert!(!pending.delta.as_ref().unwrap().needs_upsert);
        conn.execute_batch(
            "UPDATE articles SET read=1 WHERE id=1;
             DELETE FROM article_rank WHERE article_id=1;
             UPDATE articles SET expires_at=102 WHERE id=2;",
        )
        .unwrap();
        assert_eq!(db::atomic_write(&conn, |tx| pending.write(tx)).unwrap(), 1);
        assert_eq!(
            conn.query_row(
                "SELECT article_id FROM article_rank WHERE computed_at=101",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn version_check_seeks_both_sides_of_the_current_version() {
        let (_dir, conn) = fixture();
        assert!(!has_outdated_rows(&conn).unwrap());
        rebuild(&conn, 10).unwrap();
        assert!(!has_outdated_rows(&conn).unwrap());
        let steps = conn
            .prepare(&format!("EXPLAIN QUERY PLAN {VERSION_SQL}"))
            .unwrap()
            .query_map([ALGO_VERSION], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(
            steps
                .iter()
                .filter(|s| s
                    .contains("SEARCH article_rank USING COVERING INDEX idx_article_rank_version"))
                .count(),
            2,
            "{steps:?}"
        );
        for other in [ALGO_VERSION - 1, ALGO_VERSION + 1] {
            conn.execute(
                "UPDATE article_rank SET algo_version=?1 WHERE article_id=2",
                [other],
            )
            .unwrap();
            assert!(has_outdated_rows(&conn).unwrap());
            assert_eq!(update(&conn, &[1], 11).unwrap(), 2);
            assert!(!has_outdated_rows(&conn).unwrap());
        }
    }

    #[test]
    fn rebuild_and_incremental_version_upgrade_are_atomic_and_tolerate_deleted_ids() {
        let (_dir, conn) = fixture();
        assert_eq!(rebuild(&conn, 86400000).unwrap(), 2);
        assert_eq!(update(&conn, &[1, 999], 86400001).unwrap(), 1);
        let time = || {
            conn.query_row(
                "SELECT computed_at FROM article_rank WHERE article_id=2",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        assert_eq!(time(), 86400000);
        conn.execute(
            "UPDATE article_rank SET algo_version=?1,reasons_json=?2 WHERE article_id=1",
            params![
                ALGO_VERSION - 1,
                r#"[{"component":"source","text":"old cache reason"}]"#
            ],
        )
        .unwrap();
        assert_eq!(update(&conn, &[1], 86400002).unwrap(), 2);
        assert_eq!(time(), 86400002);
        let cached: Vec<String> = conn
            .prepare("SELECT reasons_json FROM article_rank")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for json in cached {
            let reasons = serde_json::to_value(super::super::cache::reasons(&json)).unwrap();
            for reason in reasons.as_array().unwrap() {
                assert!(reason.get("code").is_some());
                assert!(reason.get("params").is_some());
                assert!(reason.get("text").is_none());
            }
        }
        conn.execute_batch("CREATE TEMP TRIGGER fail_rank BEFORE INSERT ON article_rank BEGIN SELECT RAISE(FAIL,'injected'); END;
             CREATE TEMP TRIGGER fail_stamp BEFORE UPDATE ON article_rank BEGIN SELECT RAISE(FAIL,'injected'); END;").unwrap();
        assert!(rebuild(&conn, 86400003).is_err());
        assert_eq!(time(), 86400002);
    }

    #[test]
    fn sparse_writes_compare_every_field_and_keep_logical_counts() {
        let (_dir, conn) = fixture();
        rebuild(&conn, 100).unwrap();
        conn.execute_batch("CREATE TEMP TABLE writes(id INTEGER);
            CREATE TEMP TRIGGER watch_updates AFTER UPDATE ON article_rank BEGIN INSERT INTO writes VALUES(new.article_id); END;
            CREATE TEMP TRIGGER watch_inserts AFTER INSERT ON article_rank BEGIN INSERT INTO writes VALUES(new.article_id); END;
            CREATE TEMP TRIGGER watch_deletes AFTER DELETE ON article_rank BEGIN INSERT INTO writes VALUES(old.article_id); END;").unwrap();
        let writes = || {
            conn.prepare("SELECT id FROM writes ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get::<_, i64>(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        let before = conn.total_changes();
        assert_eq!(rebuild(&conn, 100).unwrap(), 2);
        assert_eq!(before, conn.total_changes());
        for damage in [
            "boost=999",
            "algo_version=0",
            "reasons_json='{}'",
            "computed_at=0",
        ] {
            conn.execute_batch(&format!(
                "UPDATE article_rank SET {damage} WHERE article_id=1; DELETE FROM writes;"
            ))
            .unwrap();
            assert_eq!(rebuild(&conn, 100).unwrap(), 2);
            assert_eq!(writes(), [1], "{damage}");
            conn.execute("DELETE FROM writes", []).unwrap();
            assert_eq!(rebuild(&conn, 100).unwrap(), 2);
            assert!(writes().is_empty());
        }
        conn.execute_batch("DELETE FROM article_rank WHERE article_id=2; DELETE FROM writes;")
            .unwrap();
        assert_eq!(rebuild(&conn, 100).unwrap(), 2);
        assert_eq!(writes(), [2]);
        conn.execute_batch("UPDATE articles SET expires_at=101 WHERE id=2; DELETE FROM writes;")
            .unwrap();
        assert_eq!(rebuild(&conn, 100).unwrap(), 1);
        assert_eq!(writes(), [2]);
    }

    #[test]
    fn sparse_plan_rechecks_expiry_deletion_and_competing_updates() {
        let (dir, conn) = fixture();
        let other = db::open_at(&dir.path().join("rank.db")).unwrap();
        rebuild(&conn, 100).unwrap();
        let old = plan(&conn, None, 101).unwrap();
        assert!(old.delta.is_some());
        update(&other, &[1], 101).unwrap();
        assert!(!old.still_valid(&conn).unwrap());
        let fresh = plan(&conn, None, 102).unwrap();
        other
            .execute_batch(
                "DELETE FROM articles WHERE id=1; UPDATE articles SET expires_at=103 WHERE id=2;",
            )
            .unwrap();
        assert_eq!(db::atomic_write(&conn, |tx| fresh.write(tx)).unwrap(), 0);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM article_rank", [], |r| r
                .get::<_, usize>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn retry_cannot_clear_or_restamp_later_incremental_results() {
        let (_dir, conn) = fixture();
        rebuild(&conn, 100).unwrap();
        let initial = plan(&conn, None, 101).unwrap();
        conn.execute(
            "INSERT INTO articles(id,feed_id,title,created_at) VALUES(3,1,'later',102)",
            [],
        )
        .unwrap();
        update(&conn, &[3], 102).unwrap();
        assert!(!initial.still_valid(&conn).unwrap());
        let retry = plan_with_switches(
            &conn,
            None,
            101,
            initial.switches,
            false,
            initial.replace_through,
            None,
        )
        .unwrap();
        assert_eq!(db::atomic_write(&conn, |tx| retry.write(tx)).unwrap(), 2);
        assert_eq!(
            conn.query_row(
                "SELECT computed_at FROM article_rank WHERE article_id=3",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            102
        );
    }

    #[test]
    fn scoring_runs_on_a_read_snapshot_without_blocking_writers() {
        let (dir, conn) = fixture();
        let path = dir.path().join("rank.db");
        let planned = db::read_snapshot(&conn, |snapshot| {
            let plan = plan(snapshot, None, 86400000)?;
            // 另一连接此时能立即拿到写锁（不等 busy_timeout）。
            let other = db::open_at(&path)?;
            other.busy_timeout(std::time::Duration::ZERO)?;
            other.execute(
                "INSERT INTO articles(id,feed_id,title,created_at) VALUES(3,1,'later',0)",
                [],
            )?;
            Ok(plan)
        })
        .unwrap();
        assert_eq!(
            planned.rows.memory.len(),
            2,
            "the snapshot predates article 3"
        );
    }

    #[test]
    fn switch_calculation_allows_writers_and_rejects_changed_inputs() {
        let (dir, conn) = fixture();
        rebuild(&conn, 86400000).unwrap();
        let path = dir.path().join("rank.db");
        let key = db::RANK_FRESHNESS_ENABLED_KEY;
        let change = db::read_snapshot(&conn, |snapshot| {
            let change = SwitchChange::prepare(snapshot, key, false)?;
            let other = db::open_at(&path)?;
            other.busy_timeout(std::time::Duration::ZERO)?;
            other.execute_batch(
                "INSERT INTO articles(id,feed_id,title,created_at) VALUES(3,1,'arrived',0);
                INSERT INTO feedback(article_id,kind,created_at) VALUES(1,'up',1);
                UPDATE articles SET read=1 WHERE id=2;",
            )?;
            assert!(
                switches(&other)?.freshness,
                "the new switch is not published during calculation"
            );
            Ok(change)
        })
        .unwrap();
        assert!(!db::atomic_write(&conn, |tx| change.commit(tx)).unwrap());
        assert!(switches(&conn).unwrap().freshness);
        assert_eq!(
            conn.query_row(
                "SELECT computed_at FROM article_rank WHERE article_id=1",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            86400000
        );
        set_switch(&conn, key, false).unwrap();
        assert!(!switches(&conn).unwrap().freshness);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM article_rank", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            3
        );
        let current = plan(&conn, Some(&[1, 2, 3]), rrss_core::feeds::now_ms()).unwrap();
        assert_eq!(current.rows.memory.len(), 3);
        for (id, boost, _) in current.rows.memory {
            assert_eq!(
                conn.query_row(
                    "SELECT boost FROM article_rank WHERE article_id=?1",
                    [id],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
                boost
            );
        }
    }

    #[test]
    fn switch_and_cache_rollback_together_and_old_background_plans_stay_invalid() {
        for key in [db::RANK_FRESHNESS_ENABLED_KEY, FITTED_ENABLED_KEY] {
            let (_dir, conn) = fixture();
            db::set_setting_enabled(&conn, key, true).unwrap();
            rebuild(&conn, 86400000).unwrap();
            let old = plan(&conn, Some(&[1]), 86400000).unwrap();
            conn.execute_batch("CREATE TEMP TRIGGER fail_rank BEFORE INSERT ON article_rank BEGIN SELECT RAISE(FAIL,'injected'); END;
             CREATE TEMP TRIGGER fail_stamp BEFORE UPDATE ON article_rank BEGIN SELECT RAISE(FAIL,'injected'); END;").unwrap();
            assert!(set_switch(&conn, key, false).is_err());
            assert!(db::setting_enabled(&conn, key, true).unwrap());
            assert!(old.still_valid(&conn).unwrap());
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM article_rank WHERE computed_at=86400000",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
                2
            );
            conn.execute_batch("DROP TRIGGER fail_rank; DROP TRIGGER fail_stamp;")
                .unwrap();
            set_switch(&conn, key, false).unwrap();
            set_switch(&conn, key, true).unwrap();
            assert!(
                !old.still_valid(&conn).unwrap(),
                "switching back cannot revive stale background work"
            );

            let change = db::read_snapshot(&conn, |snapshot| {
                SwitchChange::prepare(snapshot, key, false)
            })
            .unwrap();
            conn.execute("DELETE FROM articles WHERE id=2", []).unwrap();
            assert!(
                !db::atomic_write(&conn, |tx| change.commit(tx)).unwrap(),
                "same-connection changes also invalidate the plan"
            );
            set_switch(&conn, key, false).unwrap();
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM article_rank", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
        }
    }

    #[test]
    fn switch_still_saves_under_the_write_lock_when_inputs_keep_changing() {
        let (dir, conn) = fixture();
        rebuild(&conn, 86400000).unwrap();
        let other = db::open_at(&dir.path().join("rank.db")).unwrap();
        let next = std::cell::Cell::new(10_i64);
        // 每次快照算完都有别的连接入库，模拟后台抓取持续写入。
        set_switch_with(&conn, db::RANK_FRESHNESS_ENABLED_KEY, false, || {
            other.execute(
                "INSERT INTO articles(id,feed_id,title,created_at) VALUES(?1,1,'busy',0)",
                [next.get()],
            )?;
            next.set(next.get() + 1);
            Ok(())
        })
        .unwrap();
        assert_eq!(
            next.get(),
            10 + SNAPSHOT_ATTEMPTS as i64,
            "every snapshot conflicted"
        );
        assert!(!switches(&conn).unwrap().freshness);
        let count = |sql: &str| conn.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
        assert_eq!(
            count("SELECT COUNT(*) FROM article_rank"),
            count("SELECT COUNT(*) FROM articles")
        );
    }

    #[test]
    fn stale_snapshots_are_recomputed_and_never_drop_newer_rows() {
        let (_dir, conn) = fixture();
        let count = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        // 整表刷新的快照之后才入库的文章：增量已写的行在整表写回后保留。
        let full = plan(&conn, None, 86400000).unwrap();
        conn.execute(
            "INSERT INTO articles(id,feed_id,title,created_at) VALUES(3,1,'later',0)",
            [],
        )
        .unwrap();
        assert_eq!(update(&conn, &[3], 86400000).unwrap(), 1);
        assert!(
            !full.still_valid(&conn).unwrap(),
            "a competing rank commit requires a fresh comparison"
        );
        // Even applying this plan directly must respect the snapshot boundary.
        assert_eq!(full.write(&conn).unwrap(), 2);
        assert_eq!(count("SELECT COUNT(*) FROM article_rank"), 3);

        // 快照之后被删除的文章不写回。
        let partial = plan(&conn, Some(&[2]), 86400001).unwrap();
        conn.execute("DELETE FROM articles WHERE id=2", []).unwrap();
        assert_eq!(partial.write(&conn).unwrap(), 0);
        assert_eq!(
            count("SELECT COUNT(*) FROM article_rank WHERE article_id=2"),
            0
        );

        // 其间有整表刷新或开关变化：旧结果作废，`refresh` 重算后写回。
        let stale = plan(&conn, Some(&[1]), 86400002).unwrap();
        db::set_setting(&conn, REFRESHED_KEY, "86400002").unwrap();
        assert!(!stale.still_valid(&conn).unwrap());
        let stale = plan(&conn, Some(&[1]), 86400002).unwrap();
        db::set_setting_enabled(&conn, db::RANK_AFFINITY_ENABLED_KEY, false).unwrap();
        assert!(!stale.still_valid(&conn).unwrap());
        assert_eq!(update(&conn, &[1], 86400003).unwrap(), 1);
        assert_eq!(
            count("SELECT computed_at FROM article_rank WHERE article_id=1"),
            86400003
        );
    }

    #[test]
    fn fitted_switch_defaults_off_rebuilds_and_invalidates_pending_switches() {
        let (_dir, conn) = fixture();
        assert!(!fitted_enabled(&conn).unwrap());
        rebuild(&conn, 86400000).unwrap();
        let old = plan(&conn, Some(&[1]), 86400000).unwrap();
        let change = SwitchChange::prepare(&conn, db::RANK_FEATURES_ENABLED_KEY, false).unwrap();
        set_switch(&conn, FITTED_ENABLED_KEY, true).unwrap();
        assert!(fitted_enabled(&conn).unwrap());
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM article_rank WHERE computed_at<>86400000",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
        assert!(!old.still_valid(&conn).unwrap());
        set_switch(&conn, FITTED_ENABLED_KEY, false).unwrap();
        assert!(!old.still_valid(&conn).unwrap());
        assert!(!db::atomic_write(&conn, |tx| change.commit(tx)).unwrap());
        assert!(switches(&conn).unwrap().features);
    }

    #[test]
    fn independent_switches_and_all_off_clear_the_cache() {
        let (_dir, conn) = fixture();
        assert_eq!(rebuild(&conn, 86400000).unwrap(), 2);
        for key in [
            db::RANK_FEATURES_ENABLED_KEY,
            db::RANK_SOURCE_ENABLED_KEY,
            db::RANK_COVERAGE_ENABLED_KEY,
            db::RANK_FRESHNESS_ENABLED_KEY,
            db::RANK_AFFINITY_ENABLED_KEY,
        ] {
            db::set_setting_enabled(&conn, key, false).unwrap();
        }
        assert_eq!(rebuild(&conn, 86400000).unwrap(), 0);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM article_rank", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        db::set_setting_enabled(&conn, db::RANK_FRESHNESS_ENABLED_KEY, true).unwrap();
        // One fixed half-life (3 days) after publication: one penalty point.
        assert_eq!(rebuild(&conn, 3 * 86400000).unwrap(), 2);
        assert_eq!(
            conn.query_row(
                "SELECT boost FROM article_rank WHERE article_id=1",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            -1
        );
    }
}
