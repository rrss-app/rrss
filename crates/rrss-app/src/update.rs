//! 应用新版本检查：只读公开仓库最新的正式 Release，与本程序版本比较，给出发布页地址。
//! 不下载、不替换程序。自动检查由调度器按天触发（`scheduler::update_check`），手动检查随时可用。
//!
//! 节奏参照常见做法（gh、Sparkle）：成功后隔 24 小时再查，失败后隔 1 小时重试；
//! 失败时间单独记录，重启后仍遵守重试间隔。用户跳过的版本不再自动提示，手动检查仍照常显示。

use std::time::Duration;

use anyhow::Result;
use reqwest::StatusCode;
use reqwest::header::{ACCEPT, USER_AGENT as USER_AGENT_HEADER};
use rrss_core::db;
use rrss_core::feeds::now_ms;
use rrss_core::network::{ErrorKind, NetworkScope, Redacted, RequestErrorMessage};
use rusqlite::Connection;
use serde::Deserialize;

use crate::actions::APP_VERSION;
use crate::network::NetworkClients;
use crate::views::AppUpdateView;
use crate::{execution, jobs};

/// 公开发布仓库。草稿与预发布不会出现在 `releases/latest`。
const REPO: &str = "rrss-app/rrss";
/// GitHub API 要求带 User-Agent；只写程序名，不带版本与主机信息。
const USER_AGENT: &str = "rrss-update-check";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// GitHub `releases/latest` 的响应通常在几十 KiB 内；加硬上限避免异常代理或劫持响应无限占内存。
const MAX_RESPONSE_BYTES: usize = 512 * 1024;

/// 用户设置：是否自动检查。手动检查不受它影响。
pub const AUTO_CHECK_KEY: &str = "app_update_check";
const CHECKED_AT_KEY: &str = "app_update_checked_at";
const FAILED_AT_KEY: &str = "app_update_failed_at";
const LATEST_KEY: &str = "app_update_latest";
const SKIPPED_KEY: &str = "app_update_skipped";

/// 自动检查成功后的间隔。
pub(crate) const CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
/// 自动检查失败（断网、限流、服务端出错）后的重试间隔。
pub(crate) const RETRY_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// 生产固定查 GitHub；测试换成本地地址，不访问真实服务。
struct ReleaseSource<'a> {
    api: &'a str,
}

const GITHUB: ReleaseSource<'static> = ReleaseSource {
    api: "https://api.github.com",
};

/// 正式版版本号：只认 `x.y.z`（可带前缀 `v`），带预发布或构建后缀的不算。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Version(u64, u64, u64);

impl Version {
    fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        let text = text.strip_prefix('v').unwrap_or(text);
        let mut parts = text.split('.').map(number);
        let version = Self(parts.next()??, parts.next()??, parts.next()??);
        parts.next().is_none().then_some(version)
    }
}

fn number(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.0, self.1, self.2)
    }
}

/// 发布页地址由这里拼出，不用接口返回的链接：前端打开的只会是本仓库的发布页。
fn release_url(tag: Option<&str>) -> String {
    match tag {
        Some(tag) => format!("https://github.com/{REPO}/releases/tag/{tag}"),
        None => format!("https://github.com/{REPO}/releases/latest"),
    }
}

fn stored_version(conn: &Connection, key: &str) -> rrss_core::Result<Option<Version>> {
    Ok(db::get_setting(conn, key)?
        .as_deref()
        .and_then(Version::parse))
}

fn timestamp(conn: &Connection, key: &str) -> rrss_core::Result<Option<i64>> {
    Ok(db::get_setting(conn, key)?.and_then(|value| value.trim().parse().ok()))
}

/// 上次检查的结果，不联网。
pub fn status(conn: &Connection) -> rrss_core::Result<AppUpdateView> {
    db::read_snapshot(conn, read_status)
}

fn read_status(conn: &Connection) -> rrss_core::Result<AppUpdateView> {
    let current = Version::parse(APP_VERSION);
    // 比较和跳过按版本号，链接保留已校验标签的原始拼写（包括可选的 v）。
    let raw = db::get_setting(conn, LATEST_KEY)?;
    let tag = raw.as_deref().map(str::trim);
    let latest = tag.and_then(Version::parse);
    let available = matches!((latest, current), (Some(latest), Some(current)) if latest > current);
    let skipped = available && stored_version(conn, SKIPPED_KEY)? == latest;
    Ok(AppUpdateView {
        current: APP_VERSION.into(),
        latest: latest.map(|v| v.to_string()),
        available,
        skipped,
        checked_at: timestamp(conn, CHECKED_AT_KEY)?,
        url: release_url(tag.filter(|_| available)),
    })
}

fn save_result(conn: &Connection, tag: Option<&str>) -> rrss_core::Result<AppUpdateView> {
    db::atomic_write(conn, |tx| {
        db::set_setting(tx, LATEST_KEY, tag.unwrap_or_default())?;
        db::set_setting(tx, CHECKED_AT_KEY, &now_ms().to_string())?;
        db::set_setting(tx, FAILED_AT_KEY, "")?;
        read_status(tx)
    })
}

/// 跳过某个版本：之后自动检查不再提示它，更新的版本照常提示。
pub fn skip(conn: &Connection, version: &str) -> rrss_core::Result<AppUpdateView> {
    db::atomic_write(conn, |tx| {
        if let Some(version) = Version::parse(version) {
            db::set_setting(tx, SKIPPED_KEY, &version.to_string())?;
        }
        read_status(tx)
    })
}

/// 手动检查：立即联网查一次，不看自动检查开关与间隔。
pub async fn check_now(network: &NetworkClients) -> Result<AppUpdateView> {
    check_with(network, &GITHUB, false).await
}

async fn check_with(
    network: &NetworkClients,
    source: &ReleaseSource<'_>,
    background: bool,
) -> Result<AppUpdateView> {
    let client = network.client(NetworkScope::Content).await?;
    let latest = fetch_latest(&client, source).await?;
    let db_path = network.db_path().to_path_buf();
    let view = if background {
        jobs::spawn_db(db_path, move |conn| save_result(conn, latest.as_deref())).await?
    } else {
        execution::core_db(db_path, move |conn| save_result(conn, latest.as_deref())).await?
    };
    tracing::info!(
        current = APP_VERSION,
        latest = view.latest.as_deref().unwrap_or("-"),
        available = view.available,
        "app update checked"
    );
    Ok(view)
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

/// 最新正式版；仓库还没有正式版时为空。
async fn fetch_latest(
    client: &reqwest::Client,
    source: &ReleaseSource<'_>,
) -> Result<Option<String>> {
    let url = format!("{}/repos/{REPO}/releases/latest", source.api);
    let mut response = client
        .get(&url)
        .header(USER_AGENT_HEADER, USER_AGENT)
        .header(ACCEPT, "application/vnd.github+json")
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .redacted()?;
    let status = response.status();
    // 没有任何正式发布时 GitHub 返回 404。
    if status == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if status == StatusCode::PROXY_AUTHENTICATION_REQUIRED {
        return Err(rrss_core::Error::Network {
            kind: ErrorKind::ProxyAuth,
            status: status.as_u16(),
            message: RequestErrorMessage::Connect,
        }
        .into());
    }
    if !status.is_success() {
        return Err(rrss_core::Error::Http {
            status: status.as_u16(),
            message: "release check".into(),
        }
        .into());
    }
    let body = read_bounded_body(&mut response, status.as_u16(), MAX_RESPONSE_BYTES).await?;
    let release: Release =
        serde_json::from_slice(&body).map_err(|_| rrss_core::Error::Network {
            kind: ErrorKind::Decode,
            status: status.as_u16(),
            message: RequestErrorMessage::Decode,
        })?;
    if release.draft || release.prerelease {
        return Ok(None);
    }
    let tag = release.tag_name.trim();
    Version::parse(tag).ok_or(rrss_core::Error::Network {
        kind: ErrorKind::Parse,
        status: status.as_u16(),
        message: RequestErrorMessage::Decode,
    })?;
    Ok(Some(tag.to_owned()))
}

async fn read_bounded_body(
    response: &mut reqwest::Response,
    status: u16,
    limit: usize,
) -> Result<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Err(rrss_core::Error::Network {
            kind: ErrorKind::Body,
            status,
            message: RequestErrorMessage::Decode,
        }
        .into());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.redacted()? {
        if body.len().saturating_add(chunk.len()) > limit {
            return Err(rrss_core::Error::Network {
                kind: ErrorKind::Body,
                status,
                message: RequestErrorMessage::Decode,
            }
            .into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// 调度器一轮的结论。
pub(crate) enum Scheduled {
    /// 关闭、未到期或失败：隔这么久再看。
    Wait(Duration),
    /// 每次成功都同步，包括撤回发布和已跳过的版本。
    Checked(AppUpdateView),
}

/// 调度器调用：开启且到期时检查一次。
pub(crate) async fn scheduled(network: &NetworkClients) -> Scheduled {
    scheduled_with(network, &GITHUB, now_ms()).await
}

async fn scheduled_with(
    network: &NetworkClients,
    source: &ReleaseSource<'_>,
    now: i64,
) -> Scheduled {
    let due = jobs::spawn_db(network.db_path().to_path_buf(), move |conn| {
        if !db::setting_enabled(conn, AUTO_CHECK_KEY, true)? {
            return Ok(None);
        }
        let normal = remaining(timestamp(conn, CHECKED_AT_KEY)?, now, CHECK_INTERVAL);
        let retry = remaining(timestamp(conn, FAILED_AT_KEY)?, now, RETRY_INTERVAL);
        Ok(Some(normal.max(retry)))
    })
    .await;
    match due {
        Ok(Some(wait)) if wait.is_zero() => {}
        Ok(Some(wait)) => return Scheduled::Wait(wait),
        // 关闭时不联网；开关改回来后下一轮醒来就会按间隔判断。
        Ok(None) => return Scheduled::Wait(RETRY_INTERVAL),
        Err(error) => {
            tracing::warn!(error = %crate::log::error(error.as_ref()), "app update state unavailable");
            return Scheduled::Wait(RETRY_INTERVAL);
        }
    }
    match check_with(network, source, true).await {
        Ok(view) => Scheduled::Checked(view),
        Err(error) => {
            // 断网、限流都很常见，自动检查不打扰用户，只记一条。
            tracing::info!(error = %crate::log::error(error.as_ref()), "app update check failed");
            let failed_at = now_ms();
            if let Err(error) = jobs::spawn_db(network.db_path().to_path_buf(), move |conn| {
                db::set_setting(conn, FAILED_AT_KEY, &failed_at.to_string())
            })
            .await
            {
                tracing::warn!(error = %crate::log::error(error.as_ref()), "app update retry time unavailable");
            }
            Scheduled::Wait(RETRY_INTERVAL)
        }
    }
}

/// 距离下次自动检查还要多久；系统时间被调回到上次检查之前或发生溢出时视为到期。
fn remaining(checked_at: Option<i64>, now: i64, interval: Duration) -> Duration {
    let Some(checked_at) = checked_at else {
        return Duration::ZERO;
    };
    let Some(elapsed) = now.checked_sub(checked_at) else {
        return Duration::ZERO;
    };
    let interval = interval.as_millis() as i64;
    if elapsed < 0 || elapsed >= interval {
        Duration::ZERO
    } else {
        Duration::from_millis((interval - elapsed) as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rrss_core::network::{self, ProxyConfig, ProxyRule};
    use std::path::{Path, PathBuf};
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn fixture() -> (tempfile::TempDir, PathBuf, NetworkClients) {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        drop(db::open_at(&db_path).unwrap());
        let network = NetworkClients::new(&db_path);
        (dir, db_path, network)
    }

    fn current() -> Version {
        Version::parse(APP_VERSION).unwrap()
    }

    fn newer() -> String {
        let v = current();
        format!("v{}.{}.{}", v.0, v.1, v.2 + 1)
    }

    fn only_update_user_agent(request: &wiremock::Request) -> bool {
        let values: Vec<_> = request
            .headers
            .get_all("user-agent")
            .into_iter()
            .filter_map(|v| v.to_str().ok())
            .collect();
        values == [USER_AGENT]
    }

    async fn github(status: u16, body: serde_json::Value) -> MockServer {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path(format!("/repos/{REPO}/releases/latest")))
            .and(only_update_user_agent)
            .and(header("accept", "application/vnd.github+json"))
            .respond_with(ResponseTemplate::new(status).set_body_json(body))
            .mount(&server)
            .await;
        server
    }

    fn read(db_path: &Path) -> AppUpdateView {
        status(&db::open_at(db_path).unwrap()).unwrap()
    }

    #[test]
    fn versions_accept_only_plain_releases() {
        assert_eq!(Version::parse("v1.2.3"), Some(Version(1, 2, 3)));
        assert_eq!(Version::parse("0.10.0"), Some(Version(0, 10, 0)));
        assert!(Version::parse("0.10.0") > Version::parse("0.9.9"));
        for bad in [
            "",
            "v1.2",
            "1.2.3.4",
            "1.2.3-rc.1",
            "1.2.x",
            "v",
            "1..3",
            "+1.2.3",
        ] {
            assert_eq!(Version::parse(bad), None, "{bad}");
        }
        assert!(
            Version::parse(APP_VERSION).is_some(),
            "app version must be x.y.z"
        );
    }

    #[test]
    fn remaining_counts_down_from_the_last_success() {
        let remaining = |at, now| super::remaining(at, now, CHECK_INTERVAL);
        let day = CHECK_INTERVAL.as_millis() as i64;
        assert_eq!(remaining(None, 1_000), Duration::ZERO);
        assert_eq!(remaining(Some(1_000), 1_000 + day), Duration::ZERO);
        assert_eq!(
            remaining(Some(1_000), 1_000 + day - 5_000),
            Duration::from_secs(5)
        );
        // 系统时间被调回去或库值极端异常：不溢出，直接视为到期。
        assert_eq!(remaining(Some(1_000 + day), 1_000), Duration::ZERO);
        assert_eq!(remaining(Some(i64::MIN), 1_000), Duration::ZERO);
        assert_eq!(remaining(Some(i64::MAX), -1_000), Duration::ZERO);
    }

    #[tokio::test]
    async fn newer_release_points_to_its_own_page() {
        let (_dir, db_path, network) = fixture();
        let tag = newer();
        let server = github(
            200,
            serde_json::json!({"tag_name": tag, "html_url": "https://elsewhere.example/"}),
        )
        .await;
        let uri = server.uri();
        let view = check_with(&network, &ReleaseSource { api: &uri }, false)
            .await
            .unwrap();
        let version = tag.trim_start_matches('v');
        assert!(view.available && !view.skipped);
        assert_eq!(view.latest.as_deref(), Some(version));
        assert_eq!(view.current, APP_VERSION);
        assert_eq!(
            view.url,
            format!("https://github.com/{REPO}/releases/tag/v{version}")
        );
        assert!(view.checked_at.is_some());
        // 结果落库：重开后不联网也能读到。
        assert_eq!(read(&db_path).latest.as_deref(), Some(version));
    }

    #[tokio::test]
    async fn unprefixed_tag_survives_reopen_and_withdrawal_replaces_it() {
        let (_dir, db_path, network) = fixture();
        let tag = newer().trim_start_matches('v').to_owned();
        let server = github(200, serde_json::json!({"tag_name": tag})).await;
        let view = check_with(&network, &ReleaseSource { api: &server.uri() }, false)
            .await
            .unwrap();
        assert_eq!(
            view.url,
            format!("https://github.com/{REPO}/releases/tag/{tag}")
        );
        assert_eq!(read(&db_path).url, view.url);

        let withdrawn = github(404, serde_json::json!({})).await;
        let later = view.checked_at.unwrap() + CHECK_INTERVAL.as_millis() as i64;
        let Scheduled::Checked(next) = scheduled_with(
            &network,
            &ReleaseSource {
                api: &withdrawn.uri(),
            },
            later,
        )
        .await
        else {
            panic!("withdrawal must reach subscribers");
        };
        assert!(!next.available);
        assert_eq!(next.latest, None);
        assert_eq!(read(&db_path).latest, None);
    }

    #[test]
    fn failed_timestamp_write_rolls_back_the_release() {
        let (_dir, db_path, _) = fixture();
        let conn = db::open_at(&db_path).unwrap();
        let before = save_result(&conn, Some(&newer())).unwrap();
        conn.execute_batch(
            "CREATE TEMP TRIGGER reject_timestamp BEFORE INSERT ON settings
            WHEN NEW.key = 'app_update_checked_at'
            BEGIN SELECT RAISE(ABORT, 'injected failure'); END;",
        )
        .unwrap();
        assert!(save_result(&conn, None).is_err());
        let after = read(&db_path);
        assert_eq!(after.latest, before.latest);
        assert_eq!(after.checked_at, before.checked_at);
    }

    #[tokio::test]
    async fn same_or_older_release_is_not_an_update() {
        for tag in [format!("v{APP_VERSION}"), "v0.0.1".to_string()] {
            let (_dir, _db_path, network) = fixture();
            let server = github(200, serde_json::json!({"tag_name": tag})).await;
            let uri = server.uri();
            let view = check_with(&network, &ReleaseSource { api: &uri }, false)
                .await
                .unwrap();
            assert!(!view.available, "{tag}");
            assert_eq!(
                view.url,
                format!("https://github.com/{REPO}/releases/latest")
            );
        }
    }

    #[tokio::test]
    async fn repository_without_releases_is_up_to_date() {
        let (_dir, _db_path, network) = fixture();
        let server = github(404, serde_json::json!({"message": "Not Found"})).await;
        let uri = server.uri();
        let view = check_with(&network, &ReleaseSource { api: &uri }, false)
            .await
            .unwrap();
        assert!(!view.available);
        assert_eq!(view.latest, None);
        assert!(view.checked_at.is_some());
    }

    #[tokio::test]
    async fn draft_and_prerelease_responses_are_ignored() {
        let tag = newer();
        for body in [
            serde_json::json!({"tag_name": tag, "draft": true}),
            serde_json::json!({"tag_name": tag, "prerelease": true}),
        ] {
            let (_dir, _db_path, network) = fixture();
            let server = github(200, body).await;
            let uri = server.uri();
            let view = check_with(&network, &ReleaseSource { api: &uri }, false)
                .await
                .unwrap();
            assert!(!view.available);
            assert_eq!(view.latest, None);
            assert!(view.checked_at.is_some());
        }
    }

    #[tokio::test]
    async fn failures_keep_the_previous_result_and_carry_a_code() {
        let (_dir, db_path, network) = fixture();
        let tag = newer();
        let ok = github(200, serde_json::json!({"tag_name": tag})).await;
        let uri = ok.uri();
        let before = check_with(&network, &ReleaseSource { api: &uri }, false)
            .await
            .unwrap();

        let limited = github(403, serde_json::json!({"message": "rate limited"})).await;
        let uri = limited.uri();
        let error = check_with(&network, &ReleaseSource { api: &uri }, false)
            .await
            .unwrap_err();
        assert_eq!(
            crate::views::UiError::from_anyhow_pretty(error).code(),
            "network_http"
        );

        let malformed = github(200, serde_json::json!({"tag_name": "nightly"})).await;
        let uri = malformed.uri();
        let error = check_with(&network, &ReleaseSource { api: &uri }, false)
            .await
            .unwrap_err();
        assert_eq!(
            crate::views::UiError::from_anyhow_pretty(error).code(),
            "network_parse"
        );

        let invalid_json = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path(format!("/repos/{REPO}/releases/latest")))
            .respond_with(ResponseTemplate::new(200).set_body_string("<html>captive portal</html>"))
            .mount(&invalid_json)
            .await;
        let uri = invalid_json.uri();
        let error = check_with(&network, &ReleaseSource { api: &uri }, false)
            .await
            .unwrap_err();
        assert_eq!(
            crate::views::UiError::from_anyhow_pretty(error).code(),
            "network_decode"
        );

        let after = read(&db_path);
        assert_eq!(after.latest, before.latest);
        assert_eq!(after.checked_at, before.checked_at);
    }

    #[tokio::test]
    async fn oversized_response_is_rejected_without_overwriting_state() {
        let (_dir, db_path, network) = fixture();
        let tag = newer();
        let ok = github(200, serde_json::json!({"tag_name": tag})).await;
        let uri = ok.uri();
        let before = check_with(&network, &ReleaseSource { api: &uri }, false)
            .await
            .unwrap();

        let huge = MockServer::start().await;
        let body = format!(
            r#"{{"tag_name":"{tag}","body":"{}"}}"#,
            "a".repeat(MAX_RESPONSE_BYTES + 16)
        );
        Mock::given(method("GET"))
            .and(path(format!("/repos/{REPO}/releases/latest")))
            .respond_with(ResponseTemplate::new(200).set_body_string(body))
            .mount(&huge)
            .await;
        let uri = huge.uri();
        let error = check_with(&network, &ReleaseSource { api: &uri }, false)
            .await
            .unwrap_err();
        assert_eq!(
            crate::views::UiError::from_anyhow_pretty(error).code(),
            "network_body"
        );

        let after = read(&db_path);
        assert_eq!(after.latest, before.latest);
        assert_eq!(after.checked_at, before.checked_at);
    }

    #[tokio::test]
    async fn uses_content_proxy_and_redacts_bad_proxy_credentials() {
        let (_dir, db_path, network) = fixture();
        let content_proxy = MockServer::start().await;
        let unused_proxy = MockServer::start().await;
        let tag = newer();
        Mock::given(method("GET"))
            .and(path(format!("/repos/{REPO}/releases/latest")))
            .and(only_update_user_agent)
            .and(header("accept", "application/vnd.github+json"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "tag_name": tag
            })))
            .expect(1)
            .mount(&content_proxy)
            .await;

        let conn = db::open_at(&db_path).unwrap();
        let config = ProxyConfig {
            global: ProxyRule::custom(unused_proxy.uri()),
            content: ProxyRule::custom(content_proxy.uri()),
            api: ProxyRule::custom(unused_proxy.uri()),
            pi: ProxyRule::custom(unused_proxy.uri()),
            ..Default::default()
        };
        network::save(&conn, &config).unwrap();

        let view = check_with(
            &network,
            &ReleaseSource {
                api: "http://update.invalid",
            },
            false,
        )
        .await
        .unwrap();
        assert!(view.available);
        assert!(unused_proxy.received_requests().await.unwrap().is_empty());

        // 坏代理配置（含凭据）返回受控错误码，不泄露凭据文本。
        db::set_setting(
            &conn,
            network::SETTING_KEY,
            r#"{"version":1,"global":{"mode":"custom","url":"http://alice:super-secret-pass@proxy.example:8080/bad-path","no_proxy":""}}"#,
        )
        .unwrap();
        let error = check_with(
            &network,
            &ReleaseSource {
                api: "http://update.invalid",
            },
            false,
        )
        .await
        .unwrap_err();
        let ui = crate::views::UiError::from(error);
        assert_eq!(ui.code(), "proxy_url_components_unsupported");
        assert!(!ui.log_detail().contains("super-secret-pass"));
        assert!(!ui.log_detail().contains("alice"));
    }

    #[tokio::test]
    async fn skipped_version_is_quiet_until_a_newer_one() {
        let (_dir, db_path, network) = fixture();
        let tag = newer();
        let server = github(200, serde_json::json!({"tag_name": tag})).await;
        let uri = server.uri();
        check_with(&network, &ReleaseSource { api: &uri }, false)
            .await
            .unwrap();
        let conn = db::open_at(&db_path).unwrap();
        let view = skip(&conn, &tag).unwrap();
        assert!(view.available && view.skipped);

        // 跳过之后出了更新的版本：照常提示。
        let v = current();
        db::set_setting(&conn, LATEST_KEY, &format!("{}.{}.0", v.0, v.1 + 1)).unwrap();
        assert!(!status(&conn).unwrap().skipped);
    }

    #[tokio::test]
    async fn schedule_respects_switch_interval_and_skip() {
        let (_dir, db_path, network) = fixture();
        let tag = newer();
        let server = github(200, serde_json::json!({"tag_name": tag})).await;
        let uri = server.uri();
        let source = ReleaseSource { api: &uri };
        let conn = db::open_at(&db_path).unwrap();

        db::set_setting_enabled(&conn, AUTO_CHECK_KEY, false).unwrap();
        assert!(matches!(
            scheduled_with(&network, &source, now_ms()).await,
            Scheduled::Wait(_)
        ));
        assert!(server.received_requests().await.unwrap().is_empty());

        db::set_setting_enabled(&conn, AUTO_CHECK_KEY, true).unwrap();
        let Scheduled::Checked(found) = scheduled_with(&network, &source, now_ms()).await else {
            panic!("first scheduled run should report the new release");
        };
        assert!(found.available);

        // 刚查过：不到 24 小时不再联网。
        let Scheduled::Wait(wait) = scheduled_with(&network, &source, now_ms()).await else {
            panic!("second run inside the interval must wait");
        };
        assert!(wait > CHECK_INTERVAL - Duration::from_secs(60));
        assert_eq!(server.received_requests().await.unwrap().len(), 1);

        // 跳过后仍同步状态，让界面清除旧提示。
        skip(&conn, &tag).unwrap();
        let later = now_ms() + CHECK_INTERVAL.as_millis() as i64;
        assert!(matches!(
            scheduled_with(&network, &source, later).await,
            Scheduled::Checked(AppUpdateView { skipped: true, .. })
        ));
        assert_eq!(server.received_requests().await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn scheduled_failure_respects_retry_delay_after_restart() {
        let (_dir, db_path, network) = fixture();
        let server = github(500, serde_json::json!({})).await;
        let uri = server.uri();
        let Scheduled::Wait(wait) =
            scheduled_with(&network, &ReleaseSource { api: &uri }, now_ms()).await
        else {
            panic!("failed check must wait");
        };
        assert_eq!(wait, RETRY_INTERVAL);
        assert_eq!(read(&db_path).checked_at, None);
        let restarted = NetworkClients::new(&db_path);
        let at = timestamp(&db::open_at(&db_path).unwrap(), FAILED_AT_KEY)
            .unwrap()
            .unwrap();
        let source = ReleaseSource { api: &uri };
        let Scheduled::Wait(left) = scheduled_with(&restarted, &source, at + 60_000).await else {
            panic!("restart must not bypass backoff");
        };
        assert_eq!(left, RETRY_INTERVAL - Duration::from_secs(60));
        assert_eq!(server.received_requests().await.unwrap().len(), 1);
        scheduled_with(&restarted, &source, at + RETRY_INTERVAL.as_millis() as i64).await;
        assert_eq!(server.received_requests().await.unwrap().len(), 2);

        // 手动检查可跳过重试等待，成功后按新的成功时间计算。
        let ok = github(404, serde_json::json!({})).await;
        check_with(&restarted, &ReleaseSource { api: &ok.uri() }, false)
            .await
            .unwrap();
        assert_eq!(
            timestamp(&db::open_at(&db_path).unwrap(), FAILED_AT_KEY).unwrap(),
            None
        );
        assert!(read(&db_path).checked_at.is_some());
    }
}
