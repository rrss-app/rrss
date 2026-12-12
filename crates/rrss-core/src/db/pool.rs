use std::collections::HashMap;
use std::io;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, Once, OnceLock};
use std::time::{Duration, Instant};

use rusqlite::{Connection, Transaction, TransactionBehavior};

use super::migrations::migrate;
use crate::error::{Error, Result};

/// 进程内按路径复用的连接池上限（WAL 下多连接可并发读）。
const POOL_MAX_SIZE: usize = 8;
/// Leave two physical connections available to foreground commands/media reads.
pub const BACKGROUND_CONNECTIONS: usize = POOL_MAX_SIZE - 2;

struct PoolInner {
    idle: Vec<IdleConnection>,
    open_count: usize,
    waiting: usize,
}

struct IdleConnection {
    conn: Connection,
    since: Instant,
    reclaimed: bool,
}

struct DbPool {
    path: PathBuf,
    inner: Mutex<PoolInner>,
    condvar: Condvar,
    reclaim: Mutex<()>,
    metrics: Arc<super::metrics::DatabaseMetrics>,
}

/// A cache operation has exclusive use of this physical connection. Restore
/// its original idle position even on cancellation, error or unwind.
struct CacheLease<'a> {
    pool: &'a DbPool,
    idle: Option<IdleConnection>,
}

impl Drop for CacheLease<'_> {
    fn drop(&mut self) {
        if let Some(idle) = self.idle.take() {
            let mut inner = self.pool.inner.lock().unwrap_or_else(|e| e.into_inner());
            let index = inner.idle.partition_point(|slot| slot.since <= idle.since);
            inner.idle.insert(index, idle);
            self.pool.condvar.notify_one();
        }
    }
}

impl IdleConnection {
    fn new(conn: Connection) -> Self {
        Self {
            conn,
            since: Instant::now(),
            reclaimed: false,
        }
    }
}

impl Deref for IdleConnection {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        &self.conn
    }
}

/// 从连接池借出的连接；`drop` 时归还，不要长期持有。
pub struct PooledConnection {
    conn: Option<Connection>,
    pool: Arc<DbPool>,
    _held: super::latency::Guard,
}

impl Deref for PooledConnection {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        self.conn.as_ref().expect("pooled connection")
    }
}

impl Drop for PooledConnection {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            self.pool.release(conn);
        }
    }
}

#[derive(Default)]
struct PoolEntry {
    pool: OnceLock<Arc<DbPool>>,
    initialize: Mutex<()>,
    metrics: Arc<super::metrics::DatabaseMetrics>,
}

static POOLS: OnceLock<Mutex<HashMap<PathBuf, Arc<PoolEntry>>>> = OnceLock::new();
static DATABASE_KEYS: OnceLock<Mutex<HashMap<PathBuf, (PathBuf, Instant)>>> = OnceLock::new();
const KEY_TTL: Duration = Duration::from_secs(5);

// Keep SQLite's special filenames intact and anchor relative filesystem paths
// before storing them for subsequent physical opens.
fn open_path(path: &Path) -> PathBuf {
    if path.is_absolute()
        || path.as_os_str().is_empty()
        || path == Path::new(":memory:")
        || path.as_os_str().as_encoded_bytes().starts_with(b"file:")
    {
        return path.to_owned();
    }
    std::path::absolute(path).unwrap_or_else(|_| path.to_owned())
}

fn resolve_target(path: &Path) -> io::Result<PathBuf> {
    if !path.is_absolute() {
        return Ok(path.to_owned());
    }
    let keys = DATABASE_KEYS.get_or_init(Mutex::default);
    {
        let mut keys = keys.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((target, checked)) = keys.get(path)
            && checked.elapsed() < KEY_TTL
        {
            return Ok(target.clone());
        }
        keys.remove(path);
    }

    // Resolve the existing ancestor before creating a new library. A dangling
    // alias is different from a missing component: its target is still unknown.
    fn resolve(path: &Path) -> io::Result<(PathBuf, bool)> {
        match path.canonicalize() {
            Ok(target) => Ok((target, true)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                match path.symlink_metadata() {
                    Ok(_) => return path.canonicalize().map(|target| (target, true)),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
                match (path.parent(), path.file_name()) {
                    (Some(parent), Some(name)) => Ok((resolve(parent)?.0.join(name), false)),
                    _ => Err(error),
                }
            }
            Err(error) => Err(error),
        }
    }

    let (target, exists) = resolve(path)?;
    // Do I/O again for each known alias and each missing file. An ordinary
    // existing path (including Windows' prefix-only difference) stays hot.
    if exists && crate::platform::Os::current().matches_canonical_path(path, &target) {
        keys.lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(path.to_owned(), (target.clone(), Instant::now()));
    }
    Ok(target)
}

/// Shared registry key for connection pools and database-scoped app resources.
/// Callers that only reserve resources may still use a provisional key when
/// resolution fails. A real open requires a resolved target.
pub fn database_key(path: &Path) -> PathBuf {
    let path = open_path(path);
    resolve_target(&path).unwrap_or(path)
}

pub fn open() -> Result<PooledConnection> {
    open_at(&crate::paths::db_path()?)
}

/// 从进程内连接池借出一条连接。父目录不存在时创建；同一规范路径只建池一次。
pub fn open_at(path: &Path) -> Result<PooledConnection> {
    let path = open_path(path);
    let result = pool_for(&path).and_then(|pool| pool.acquire());
    if result.is_err()
        && let Some(keys) = DATABASE_KEYS.get()
    {
        keys.lock().unwrap_or_else(|e| e.into_inner()).remove(&path);
    }
    result
}

/// Reclaim one cold connection at a time from an existing pool, without
/// opening a database. Call on a blocking worker. `keep_going` is checked
/// between connections and again before running SQLite outside the pool lock.
pub fn reclaim_idle_cache(
    path: &Path,
    min_idle: Duration,
    keep_going: impl FnMut() -> bool,
) -> Result<usize> {
    let Some(pools) = POOLS.get() else {
        return Ok(0);
    };
    let key = database_key(path);
    let pool = pools
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .and_then(|entry| entry.pool.get().cloned());
    pool.map_or(Ok(0), |pool| pool.reclaim_idle(min_idle, keep_going))
}

/// 开始一次写事务。一上来申请写锁，其它写者在连接的 `busy_timeout` 里等待。
/// 默认的 deferred 事务会先读再升级写锁，那种升级 SQLite 会立刻返回锁定。
pub fn write_transaction(conn: &Connection) -> Result<WriteTransaction<'_>> {
    let metrics = super::metrics::for_connection(conn);
    let start = Instant::now();
    let timeout =
        std::time::Duration::from_millis(
            conn.pragma_query_value(None, "busy_timeout", |row| row.get::<_, u64>(0))?,
        );
    let waiting = metrics
        .as_ref()
        .map(|m| m.activity.start("writer_admission"));
    // Admission and SQLite share the original busy budget; do not double the deadline.
    let permit = if conn.is_autocommit() {
        metrics
            .as_ref()
            .map(|metrics| metrics.writer.acquire(timeout))
            .transpose()
    } else {
        Ok(None)
    };
    drop(waiting);
    let result = (|| -> rusqlite::Result<_> {
        let permit = permit?;
        if permit.is_some() {
            conn.busy_timeout(timeout.saturating_sub(start.elapsed()))?;
        }
        let waiting = metrics
            .as_ref()
            .map(|m| m.activity.start("sqlite_write_wait"));
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate);
        drop(waiting);
        if permit.is_some() {
            conn.busy_timeout(timeout)?;
        }
        Ok((tx?, permit))
    })();
    if let Some(metrics) = &metrics {
        metrics.write_wait.record(start.elapsed());
    }
    let (tx, permit) = result?;
    Ok(WriteTransaction {
        tx: Some(tx),
        _held: metrics
            .as_ref()
            .map(|m| m.activity.start("write_transaction")),
        metrics,
        acquired: Instant::now(),
        _permit: permit,
    })
}

/// Same transaction semantics, with wait and lifetime measured separately. The
/// lifetime includes COMMIT's post-write-lock WAL checkpoint work. Drop
/// records rollback and cancellation too; nested savepoints are not double-counted.
pub struct WriteTransaction<'a> {
    tx: Option<Transaction<'a>>,
    metrics: Option<Arc<super::metrics::DatabaseMetrics>>,
    acquired: Instant,
    _permit: Option<super::write_gate::Permit>,
    _held: Option<super::latency::Guard>,
}
impl<'a> Deref for WriteTransaction<'a> {
    type Target = Transaction<'a>;
    fn deref(&self) -> &Self::Target {
        self.tx.as_ref().expect("active transaction")
    }
}
impl WriteTransaction<'_> {
    pub fn commit(mut self) -> rusqlite::Result<()> {
        let _timing = self.metrics.as_ref().map(|m| m.commit.start());
        let _activity = self.metrics.as_ref().map(|m| m.activity.start("commit"));
        // Admit the next writer before COMMIT: SQLite retains its own write lock
        // until the transaction is durable enough to proceed. Its automatic WAL
        // checkpoint can continue after releasing that lock; do not serialize
        // unrelated writers behind the checkpoint with our application permit.
        drop(self._permit.take());
        self.tx.take().expect("active transaction").commit()
    }
    pub fn rollback(mut self) -> rusqlite::Result<()> {
        self.tx.take().expect("active transaction").rollback()
    }
}
impl Drop for WriteTransaction<'_> {
    fn drop(&mut self) {
        // Release the write lock before recording the complete hold time.
        drop(self.tx.take());
        if let Some(metrics) = &self.metrics {
            metrics.write_hold.record(self.acquired.elapsed());
        }
    }
}

/// Only consult an already-open pool; diagnostics never open/migrate a database.
pub fn metrics(path: &Path) -> Option<Arc<super::metrics::DatabaseMetrics>> {
    let pools = POOLS.get()?;
    let key = database_key(path);
    pools
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .map(|pool| pool.metrics.clone())
}

/// 原子地执行一组读后写。独立调用时开 IMMEDIATE 写事务：先拿写锁再读，
/// 其它写者提交不会让读到的快照过期（deferred 事务读后升级写锁会直接报忙）。
/// 已在调用方事务内时改用 SAVEPOINT，失败只回滚这一段。
pub fn atomic_write<T>(conn: &Connection, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    if conn.is_autocommit() {
        let tx = write_transaction(conn)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    } else {
        let sp = Savepoint::enter(conn)?;
        let out = f(conn)?;
        sp.release()?;
        Ok(out)
    }
}

/// 在同一个读快照里执行多条查询，不占写锁（WAL 下写者照常提交）。
/// 用于把重计算移出写事务：先在这里读和算，再用短写事务核对版本后写回。
/// 已在调用方事务内时直接沿用该事务。
pub fn read_snapshot<T>(conn: &Connection, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    if !conn.is_autocommit() {
        return f(conn);
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Deferred)?;
    let out = f(&tx)?;
    tx.commit()?;
    Ok(out)
}

/// `&Connection` 上的 SAVEPOINT（rusqlite 自带的需要 `&mut`）；未释放即在 drop 时回滚。
struct Savepoint<'a> {
    conn: &'a Connection,
    released: bool,
}

impl<'a> Savepoint<'a> {
    const NAME: &'static str = "rrss_atomic_write";

    fn enter(conn: &'a Connection) -> Result<Self> {
        conn.execute_batch(&format!("SAVEPOINT {}", Self::NAME))?;
        Ok(Self {
            conn,
            released: false,
        })
    }

    fn release(mut self) -> Result<()> {
        self.conn
            .execute_batch(&format!("RELEASE SAVEPOINT {}", Self::NAME))?;
        self.released = true;
        Ok(())
    }
}

impl Drop for Savepoint<'_> {
    fn drop(&mut self) {
        if !self.released {
            let _ = self.conn.execute_batch(&format!(
                "ROLLBACK TO SAVEPOINT {name}; RELEASE SAVEPOINT {name}",
                name = Self::NAME
            ));
        }
    }
}

fn pool_for(path: &Path) -> Result<Arc<DbPool>> {
    let key = resolve_target(path)?;
    let pools = POOLS.get_or_init(|| Mutex::new(HashMap::new()));
    let entry = pools
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .entry(key.clone())
        .or_default()
        .clone();
    if let Some(pool) = entry.pool.get() {
        return Ok(Arc::clone(pool));
    }
    // Migrations may themselves record transaction metrics. Never retain the
    // registry lock across SQLite initialization (or serialize unrelated DBs).
    let _initialize = entry.initialize.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(pool) = entry.pool.get() {
        return Ok(Arc::clone(pool));
    }
    // Use the original opening form only when it already names the resolved
    // location directly. Keep normal Win32 paths normal and verbatim ones verbatim.
    let target = if crate::platform::Os::current().matches_canonical_path(path, &key) {
        path
    } else {
        &key
    };
    let pool = DbPool::bootstrap(target, entry.metrics.clone())?;
    let _ = entry.pool.set(pool.clone());
    Ok(pool)
}

impl DbPool {
    fn bootstrap(path: &Path, metrics: Arc<super::metrics::DatabaseMetrics>) -> Result<Arc<Self>> {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|source| Error::CreateDir {
                path: parent.to_path_buf(),
                source,
            })?;
        }
        register_sqlite_vec();
        tracing::info!(file = %crate::logsafe::path(path), max_size = POOL_MAX_SIZE, "opened sqlite pool");
        let conn = Connection::open(path)?;
        super::metrics::attach(&conn, metrics.clone())?;
        configure(&conn)?;
        migrate(&conn)?;
        Ok(Arc::new(Self {
            path: path.to_path_buf(),
            inner: Mutex::new(PoolInner {
                idle: vec![IdleConnection::new(conn)],
                open_count: 1,
                waiting: 0,
            }),
            condvar: Condvar::new(),
            reclaim: Mutex::default(),
            metrics,
        }))
    }

    fn acquire(self: &Arc<Self>) -> Result<PooledConnection> {
        let _timing = self.metrics.connection_wait.start();
        let _activity = self.metrics.activity.start("connection_wait");
        let mut inner = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        loop {
            if let Some(idle) = inner.idle.pop() {
                return Ok(PooledConnection {
                    conn: Some(idle.conn),
                    pool: Arc::clone(self),
                    _held: self.metrics.activity.start("connection_held"),
                });
            }
            if inner.open_count < POOL_MAX_SIZE {
                inner.open_count += 1;
                // Opening/configuring a physical connection must not prevent returns.
                drop(inner);
                match open_pool_connection(&self.path, self.metrics.clone()) {
                    Ok(conn) => {
                        return Ok(PooledConnection {
                            conn: Some(conn),
                            pool: Arc::clone(self),
                            _held: self.metrics.activity.start("connection_held"),
                        });
                    }
                    Err(err) => {
                        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        inner.open_count -= 1;
                        self.condvar.notify_all();
                        return Err(err);
                    }
                }
            }
            inner.waiting += 1;
            inner = self
                .condvar
                .wait(inner)
                .unwrap_or_else(|err| err.into_inner());
            inner.waiting -= 1;
        }
    }

    fn release(self: &Arc<Self>, conn: Connection) {
        let mut inner = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        inner.idle.push(IdleConnection::new(conn));
        self.condvar.notify_one();
    }

    fn reclaim_idle(
        &self,
        min_idle: Duration,
        mut keep_going: impl FnMut() -> bool,
    ) -> Result<usize> {
        const KEEP_HOT: usize = 2;
        let Ok(_pass) = self.reclaim.try_lock() else {
            return Ok(0);
        };
        let started = Instant::now();
        let mut reclaimed = 0;
        while keep_going() {
            // Do not let a connection returned during this pass extend it
            // indefinitely, even if the caller uses a zero idle threshold.
            let mut lease = {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if inner.waiting > 0 {
                    break;
                }
                let index = inner
                    .idle
                    .iter()
                    .take(inner.idle.len().saturating_sub(KEEP_HOT))
                    .position(|slot| {
                        !slot.reclaimed
                            && slot.since <= started
                            && started.saturating_duration_since(slot.since) >= min_idle
                            && slot.is_autocommit()
                    });
                let Some(index) = index else {
                    break;
                };
                CacheLease {
                    pool: self,
                    idle: Some(inner.idle.remove(index)),
                }
            };
            if !keep_going() {
                break;
            }
            if self.inner.lock().unwrap_or_else(|e| e.into_inner()).waiting > 0 {
                break;
            }
            let idle = lease.idle.as_mut().expect("leased idle connection");
            // The bundled SQLite uses a shared page-cache eviction group.
            // PRAGMA shrink_memory would also evict hot/borrowed connections'
            // unpinned pages. RESET_CACHE targets this connection's main pager.
            // SAFETY: this lease owns the connection; RESET_CACHE takes no
            // argument and is a no-op if SQLite still has a transaction open.
            let status = unsafe {
                rusqlite::ffi::sqlite3_file_control(
                    idle.handle(),
                    c"main".as_ptr(),
                    rusqlite::ffi::SQLITE_FCNTL_RESET_CACHE,
                    std::ptr::null_mut(),
                )
            };
            if status != rusqlite::ffi::SQLITE_OK {
                return Err(rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(status),
                    None,
                )
                .into());
            }
            idle.reclaimed = true;
            reclaimed += 1;
        }
        Ok(reclaimed)
    }
}

/// 池内新增物理连接：只跑 `configure`，迁移在建池时已完成。
fn open_pool_connection(
    path: &Path,
    metrics: Arc<super::metrics::DatabaseMetrics>,
) -> Result<Connection> {
    // Expansion is already on the physical-open path. Reject a target that
    // has disappeared or turned into an alias while its cached key is live.
    if path.is_absolute()
        && !crate::platform::Os::current().matches_canonical_path(path, &path.canonicalize()?)
    {
        return Err(io::Error::other("SQLite pool target changed while open").into());
    }
    let conn = Connection::open(path)?;
    super::metrics::attach(&conn, metrics)?;
    configure(&conn)?;
    Ok(conn)
}

fn register_sqlite_vec() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| unsafe {
        #[allow(clippy::missing_transmute_annotations)]
        rusqlite::ffi::sqlite3_auto_extension(Some(std::mem::transmute(
            sqlite_vec::sqlite3_vec_init as *const (),
        )));
    });
}

fn configure(conn: &Connection) -> Result<()> {
    let mode: String =
        conn.pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") && !mode.eq_ignore_ascii_case("memory") {
        tracing::warn!(journal_mode = %mode, error_kind = "journal_mode", "sqlite did not switch to wal");
    }
    conn.pragma_update(None, "foreign_keys", "ON")?;
    // 写锁被占用时在库内重试。配合 write_transaction 的 IMMEDIATE，后来的写会等而不是立刻失败。
    conn.pragma_update(None, "busy_timeout", 30_000)?;
    // WAL 下用 NORMAL：提交写入 WAL 后不再逐次 fsync，落盘交给检查点。程序崩溃不丢，
    // 断电 / 系统崩溃可能回滚最后几次提交，库不损坏。FULL 时每次提交持写锁 fsync，
    // 遇到检查点写库文件会拖到数百毫秒，避免阻塞交互写入排队。
    // 备份与恢复另开连接，仍是默认的 FULL。
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn path_aliases_share_initialization_and_writer_admission() {
        let cwd = std::env::current_dir().unwrap();
        let dir = tempfile::tempdir_in(&cwd).unwrap();
        let relative = dir.path().strip_prefix(&cwd).unwrap().join("new/deep/db");
        let absolute = cwd.join(&relative);
        let through_canonical_parent = dir.path().canonicalize().unwrap().join("new/deep/db");
        let key = database_key(&relative);
        assert_eq!(key, database_key(&absolute));
        assert_eq!(key, database_key(&through_canonical_parent));
        assert!(metrics(&absolute).is_none());
        let ready = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let first = scope.spawn(|| {
                ready.wait();
                open_at(&relative).unwrap()
            });
            ready.wait();
            let second = open_at(&through_canonical_parent).unwrap();
            let first = first.join().unwrap();
            let canonical = absolute.canonicalize().unwrap();
            assert_eq!(database_key(&canonical), key);
            assert!(Arc::ptr_eq(&first.pool, &second.pool));
            assert!(Arc::ptr_eq(
                &first.pool.metrics,
                &metrics(&canonical).unwrap()
            ));
            assert_eq!(
                first
                    .pragma_query_value(None, "user_version", |row| row.get::<_, i32>(0))
                    .unwrap(),
                super::super::SCHEMA_VERSION
            );
            let other = open_at(&absolute.with_file_name("independent.db")).unwrap();
            assert!(!Arc::ptr_eq(&first.pool.metrics, &other.pool.metrics));
        });
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_database_and_parent_use_the_same_pool() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        let alias = dir.path().join("alias");
        std::fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let key = database_key(&alias.join("test.db"));
        let first = open_at(&real.join("test.db")).unwrap();
        let link = dir.path().join("link.db");
        std::os::unix::fs::symlink(real.join("test.db"), &link).unwrap();
        let second = open_at(&link).unwrap();
        assert_eq!(database_key(&link), key);
        assert!(Arc::ptr_eq(&first.pool, &second.pool));
    }

    #[cfg(unix)]
    #[test]
    fn retargeted_parent_alias_does_not_redirect_pool_expansion() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a/library.db");
        let b = dir.path().join("b/library.db");
        let alias = dir.path().join("alias");
        let alias_db = alias.join("library.db");
        std::fs::create_dir(a.parent().unwrap()).unwrap();
        symlink(a.parent().unwrap(), &alias).unwrap();
        let first = open_at(&alias_db).unwrap();
        super::super::set_setting(&first, "pool_fixture", "a").unwrap();
        let independent = open_at(&b).unwrap();
        super::super::set_setting(&independent, "pool_fixture", "b").unwrap();

        let replacement = dir.path().join("replacement");
        symlink(b.parent().unwrap(), &replacement).unwrap();
        std::fs::rename(&replacement, &alias).unwrap();
        let expanded = open_at(&a.canonicalize().unwrap()).unwrap();
        assert!(Arc::ptr_eq(&first.pool, &expanded.pool));
        assert_eq!(
            super::super::get_setting(&expanded, "pool_fixture")
                .unwrap()
                .as_deref(),
            Some("a")
        );
        let through_alias = open_at(&alias_db).unwrap();
        assert!(Arc::ptr_eq(&independent.pool, &through_alias.pool));
        assert!(!Arc::ptr_eq(&first.pool, &through_alias.pool));
        assert_eq!(
            super::super::get_setting(&through_alias, "pool_fixture")
                .unwrap()
                .as_deref(),
            Some("b")
        );
    }

    #[cfg(unix)]
    #[test]
    fn failed_open_and_dangling_alias_do_not_pin_keys() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let invalid = base.join("invalid.db");
        std::fs::write(&invalid, b"not a database").unwrap();
        assert!(open_at(&invalid).is_err());
        std::fs::remove_file(&invalid).unwrap();
        let target = base.join("valid.db");
        symlink(&target, &invalid).unwrap();
        assert!(open_at(&invalid).is_err());
        let first = open_at(&target).unwrap();
        let next = open_at(&invalid).unwrap();
        assert!(Arc::ptr_eq(&first.pool, &next.pool));
    }

    #[cfg(unix)]
    #[test]
    fn expansion_rejects_a_target_replaced_by_an_alias() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let a = base.join("a/library.db");
        let b = base.join("b/library.db");
        let held = open_at(&a).unwrap();
        let independent = open_at(&b).unwrap();
        // Populate the direct-path cache before replacing that path.
        assert_eq!(database_key(&a), a);
        std::fs::rename(a.parent().unwrap(), base.join("original")).unwrap();
        std::os::unix::fs::symlink(b.parent().unwrap(), a.parent().unwrap()).unwrap();

        assert!(open_at(&a).is_err());
        let resolved = open_at(&a).unwrap();
        assert!(Arc::ptr_eq(&resolved.pool, &independent.pool));
        assert!(!Arc::ptr_eq(&resolved.pool, &held.pool));
    }

    #[test]
    fn preserves_sqlite_special_filenames() {
        for spelling in [
            "",
            ":memory:",
            "file:phase30_pool_fixture?mode=memory&cache=shared",
        ] {
            let path = Path::new(spelling);
            assert_eq!(database_key(path), path);
            assert_eq!(open_at(path).unwrap().pool.path, path);
        }
    }

    #[test]
    fn idle_cache_pass_releases_pages_and_preserves_hot_connections() {
        fn cached_bytes(conn: &Connection) -> i32 {
            let (mut used, mut high) = (0, 0);
            // SAFETY: the caller owns conn or holds the pool lock for this idle slot.
            assert_eq!(
                unsafe {
                    rusqlite::ffi::sqlite3_db_status(
                        conn.handle(),
                        rusqlite::ffi::SQLITE_DBSTATUS_CACHE_USED,
                        &mut used,
                        &mut high,
                        0,
                    )
                },
                rusqlite::ffi::SQLITE_OK
            );
            used
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cache.db");
        let conns: Vec<_> = (0..POOL_MAX_SIZE)
            .map(|_| open_at(&path).unwrap())
            .collect();
        conns[0]
            .execute_batch(
                "CREATE TABLE cache_fixture(body BLOB);
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024)
             INSERT INTO cache_fixture SELECT randomblob(3000) FROM n;",
            )
            .unwrap();
        for conn in &conns {
            assert_eq!(
                conn.query_row("SELECT sum(length(body)) FROM cache_fixture", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                3_072_000
            );
        }
        let pool = conns[0].pool.clone();
        let before: Vec<_> = conns.iter().map(|conn| cached_bytes(conn)).collect();
        for conn in conns {
            drop(conn);
        }
        assert_eq!(
            reclaim_idle_cache(&path, Duration::from_secs(60), || true).unwrap(),
            0
        );
        let calls = std::cell::Cell::new(0);
        // Cancel after leasing the second cold slot. Its cache must still be
        // eligible for the next pass.
        assert_eq!(
            reclaim_idle_cache(&path, Duration::ZERO, || {
                calls.set(calls.get() + 1);
                calls.get() <= 3
            })
            .unwrap(),
            1
        );
        assert_eq!(
            reclaim_idle_cache(&path, Duration::ZERO, || true).unwrap(),
            POOL_MAX_SIZE - 3
        );
        let inner = pool.inner.lock().unwrap();
        assert_eq!(
            (inner.open_count, inner.idle.len(), inner.waiting),
            (POOL_MAX_SIZE, POOL_MAX_SIZE, 0)
        );
        let after: Vec<_> = inner.idle.iter().map(|slot| cached_bytes(slot)).collect();
        assert_eq!(
            before[POOL_MAX_SIZE - 2..],
            after[POOL_MAX_SIZE - 2..],
            "before={before:?}, after={after:?}"
        );
        let reclaimed = before.iter().sum::<i32>() - after.iter().sum::<i32>();
        println!("cold SQLite cache reduction: {reclaimed} bytes");
        assert!(reclaimed > 1_000_000);
    }

    #[test]
    fn cache_pass_skips_busy_or_transactional_connections_and_yields_to_waiters() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("busy.db");
        let mut conns: Vec<_> = (0..POOL_MAX_SIZE)
            .map(|_| open_at(&path).unwrap())
            .collect();
        let pool = conns[0].pool.clone();
        assert_eq!(pool.reclaim_idle(Duration::ZERO, || true).unwrap(), 0);
        let transactional = conns.pop().unwrap();
        transactional.execute_batch("BEGIN").unwrap();
        drop(transactional);
        drop(conns.pop());
        drop(conns.pop());
        let mut taken = Vec::new();
        let mut waiter = None;
        let calls = std::cell::Cell::new(0);
        let mut claim = || {
            calls.set(calls.get() + 1);
            if calls.get() == 2 {
                // A foreground command takes the spare slots while the cache lease
                // is out. The waiting command must wake when that lease returns.
                taken.extend((0..3).map(|_| open_at(&path).unwrap()));
                let path = path.clone();
                waiter = Some(std::thread::spawn(move || {
                    let conn = open_at(&path).unwrap();
                    super::super::set_setting(&conn, "foreground_fixture", "done").unwrap();
                }));
                let deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    if pool.inner.lock().unwrap().waiting == 1 {
                        break;
                    }
                    assert!(Instant::now() < deadline);
                    std::thread::yield_now();
                }
            }
            true
        };
        // The oldest idle connection is inside a transaction, so add one cold
        // eligible slot ahead of the two hot slots for the handoff.
        drop(conns.pop());
        assert_eq!(pool.reclaim_idle(Duration::ZERO, &mut claim).unwrap(), 0);
        waiter.take().unwrap().join().unwrap();
        for conn in &taken {
            if !conn.is_autocommit() {
                conn.execute_batch("ROLLBACK").unwrap();
            }
        }
        drop((conns, taken));
        let inner = pool.inner.lock().unwrap();
        assert_eq!(
            (inner.open_count, inner.idle.len(), inner.waiting),
            (POOL_MAX_SIZE, POOL_MAX_SIZE, 0)
        );
    }

    #[test]
    fn post_commit_wal_work_does_not_hold_writer_admission() {
        // SQLite invokes the WAL hook after releasing the writer lock, where its
        // automatic checkpoint normally runs. Hold that callback deterministically.
        struct Hook {
            committed: mpsc::Sender<()>,
            resume: mpsc::Receiver<()>,
        }
        unsafe extern "C" fn hold_checkpoint(
            context: *mut std::ffi::c_void,
            _: *mut rusqlite::ffi::sqlite3,
            _: *const std::ffi::c_char,
            _: std::ffi::c_int,
        ) -> std::ffi::c_int {
            // SAFETY: the hook's boxed state lives until registration is removed.
            let hook = unsafe { &*context.cast::<Hook>() };
            let _ = hook.committed.send(());
            let _ = hook.resume.recv_timeout(Duration::from_secs(5));
            rusqlite::ffi::SQLITE_OK
        }
        struct Registration<'a>(&'a Connection, Box<Hook>);
        impl Drop for Registration<'_> {
            fn drop(&mut self) {
                // SAFETY: remove the callback before its state or pooled connection
                // is released, including when the test unwinds.
                unsafe {
                    rusqlite::ffi::sqlite3_wal_hook(self.0.handle(), None, std::ptr::null_mut());
                }
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("checkpoint.db");
        drop(open_at(&path).unwrap());
        let (committed, ready) = mpsc::channel();
        let (resume, release) = mpsc::channel();
        let writer_path = path.clone();
        let writer = std::thread::spawn(move || {
            let conn = open_at(&writer_path).unwrap();
            let mut hook = Registration(
                &conn,
                Box::new(Hook {
                    committed,
                    resume: release,
                }),
            );
            // SAFETY: only this thread accesses conn; Registration owns callback state.
            unsafe {
                rusqlite::ffi::sqlite3_wal_hook(
                    conn.handle(),
                    Some(hold_checkpoint),
                    (&mut *hook.1 as *mut Hook).cast(),
                );
            }
            super::super::set_setting(&conn, "checkpoint_fixture", "committed").unwrap();
        });
        ready.recv_timeout(Duration::from_secs(5)).unwrap();
        let (finished, result) = mpsc::channel();
        let next = std::thread::spawn(move || {
            let conn = open_at(&path).unwrap();
            let outcome = super::super::set_setting(&conn, "next_fixture", "committed");
            let _ = finished.send(outcome);
        });
        let outcome = result.recv_timeout(Duration::from_secs(2));
        resume.send(()).unwrap();
        writer.join().unwrap();
        next.join().unwrap();
        outcome
            .expect("post-commit WAL work blocked another writer")
            .unwrap();
    }
}
