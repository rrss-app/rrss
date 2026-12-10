//! Native webview handles stay here; policy and persistence stay in rrss-app.
use rrss_app::{UiError, ui_error::web::WebError};
use rrss_core::network::WebviewRoute;
use rrss_core::url_norm::is_http_url;
use tauri::Manager;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::commands::web_window::emit_main;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux as native;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as native;
#[cfg(not(any(target_os = "linux", windows)))]
mod native {
    use super::{UiError, WebError};
    // 未实现：其他平台的原生菜单、权限与下载适配。
    pub fn configure(
        _: tauri::webview::PlatformWebview,
        _: &tauri::Webview,
        _: &rrss_core::network::WebviewRoute,
        _: rrss_app::WebViewBounds,
        _: rrss_app::views::NativeWebLabels,
    ) -> Result<(), UiError> {
        Ok(())
    }
    pub fn history(_: &tauri::Webview, _: bool) -> tauri::Result<()> {
        Ok(())
    }
    pub fn window_icons(_: &tauri::WebviewWindow) {}
    pub fn prepare_main_window(_: &tauri::WebviewWindow) {}
    pub fn tray_hide(_: &tauri::Webview) {}
    pub fn tray_restore(_: &tauri::Webview) {}
    pub fn page_title(_: tauri::webview::PlatformWebview) -> Result<Option<String>, UiError> {
        Err(UiError::from(WebError::SnapshotUnimplemented))
    }
    pub fn snapshot(
        _: tauri::webview::PlatformWebview,
        send: tokio::sync::oneshot::Sender<Result<Vec<u8>, UiError>>,
    ) {
        let _ = send.send(Err(UiError::from(WebError::SnapshotUnimplemented)));
    }
}

pub fn tray_hide(webview: &tauri::Webview) {
    native::tray_hide(webview);
}

pub fn tray_restore(webview: &tauri::Webview) {
    native::tray_restore(webview);
}

/// 主窗口的任务栏与标题栏图标。Windows 上 Tauri 只给窗口一张 256 px 位图，由系统临时缩小，
/// 「R。」的细笔画会糊；这里改用 exe 内嵌的多尺寸图标。其他平台沿用 Tauri 默认。
pub fn window_icons(window: &tauri::WebviewWindow) {
    native::window_icons(window)
}

/// 与 `apps/desktop/src/styles/tokens.css` 的 `--surface` 保持一致，避免冷启动或拖动缩放边缘闪白。
const SURFACE_LIGHT: tauri::window::Color = tauri::window::Color(0xF3, 0xF1, 0xEC, 0xFF);
const SURFACE_DARK: tauri::window::Color = tauri::window::Color(0x18, 0x19, 0x1B, 0xFF);

pub fn surface_color(theme_pref: &str, system: Option<tauri::Theme>) -> tauri::window::Color {
    let dark = match theme_pref {
        "dark" => true,
        "light" => false,
        _ => matches!(system, Some(tauri::Theme::Dark)),
    };
    if dark { SURFACE_DARK } else { SURFACE_LIGHT }
}

/// 同步主窗口与主 WebView 的底层填充色，匹配当前浅/深色主题。窗口与页面分开取：主窗口挂上原网页
/// 子 webview 后不再是 `WebviewWindow`，按它去取会落空。
pub fn sync_window_theme(app: &tauri::AppHandle, theme_pref: &str, system: Option<tauri::Theme>) {
    let Some(window) = app.get_window("main") else {
        return;
    };
    let resolved = system.or_else(|| window.theme().ok());
    let color = surface_color(theme_pref, resolved);
    if let Err(error) = window.set_background_color(Some(color)) {
        tracing::warn!(%error, "sync main window background color");
    }
    if let Some(webview) = app.get_webview("main")
        && let Err(error) = webview.set_background_color(Some(color))
    {
        tracing::warn!(%error, "sync main webview background color");
    }
}

/// 初始化主窗口底色与原生窗口修补（Windows 修复最小化时 `WM_NCCALCSIZE` 触发的空白闪烁）。
pub fn prepare_main_window(window: &tauri::WebviewWindow, theme_pref: &str) {
    sync_window_theme(window.app_handle(), theme_pref, None);
    native::prepare_main_window(window);
}

pub async fn page_title(webview: &tauri::Webview) -> Result<Option<String>, UiError> {
    let (send, receive) = tokio::sync::oneshot::channel();
    webview
        .with_webview(move |handle| {
            let _ = send.send(native::page_title(handle));
        })
        .map_err(|_| failure())?;
    receive.await.map_err(|_| failure())?
}

pub async fn snapshot_mhtml(webview: &tauri::Webview) -> Result<Vec<u8>, UiError> {
    let (send, receive) = tokio::sync::oneshot::channel();
    webview
        .with_webview(move |handle| native::snapshot(handle, send))
        .map_err(|_| failure())?;
    tokio::time::timeout(std::time::Duration::from_secs(30), receive)
        .await
        .map_err(|_| UiError::from(WebError::SnapshotTimeout))?
        .map_err(|_| failure())?
}

const ACTIONS: &[&str] = &[
    "back",
    "forward",
    "reload",
    "copy",
    "open",
    "disable-js",
    "clear",
    "close",
];

fn known_action(action: &str) -> bool {
    ACTIONS.contains(&action)
}

pub async fn configure(
    webview: &tauri::Webview,
    route: WebviewRoute,
    bounds: rrss_app::WebViewBounds,
    labels: rrss_app::views::NativeWebLabels,
) -> Result<(), UiError> {
    let target = webview.clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    webview
        .with_webview(move |handle| {
            let _ = send.send(native::configure(handle, &target, &route, bounds, labels));
        })
        .map_err(|_| failure())?;
    // with_webview queues work on the UI thread. Do not navigate until it finishes.
    receive.await.map_err(|_| failure())?
}

pub(super) fn emit_escape(app: &tauri::AppHandle, label: &str) {
    emit_main(
        app,
        "web:escape",
        rrss_app::WebEscape {
            label: label.into(),
        },
    );
}

pub(super) fn failure() -> UiError {
    WebError::NativeFailed.into()
}

fn message(app: &tauri::AppHandle, labels: &rrss_app::views::NativeWebLabels) {
    app.dialog()
        .message(labels.failure.clone())
        .title(labels.dialog_title.clone())
        .show(|_| {});
}

fn link_result(app: &tauri::AppHandle, url: &tauri::Url, copy: bool) -> Result<(), UiError> {
    if copy {
        app.clipboard()
            .write_text(url.as_str())
            .map_err(|_| failure())
    } else {
        app.opener()
            .open_url(url.as_str(), None::<&str>)
            .map_err(|_| failure())
    }
}

pub(super) fn link_action(
    webview: &tauri::Webview,
    url: &str,
    copy: bool,
    labels: &rrss_app::views::NativeWebLabels,
) {
    // Native hit-test results are untrusted too. Never forward javascript/file URLs.
    let Ok(url) = tauri::Url::parse(url) else {
        return;
    };
    if !is_http_url(&url) {
        return;
    }
    let app = webview.app_handle();
    if link_result(app, &url, copy).is_err() {
        message(app, labels);
    }
}

pub async fn dispatch(webview: &tauri::Webview, action: &str) -> Result<(), rrss_app::UiError> {
    if !known_action(action) {
        return Err(UiError::from(WebError::ActionUnknown));
    }
    match action {
        "back" | "forward" => native::history(webview, action == "back")
            .map_err(|_| rrss_app::UiError::from(failure())),
        "reload" => webview
            .reload()
            .map_err(|_| rrss_app::UiError::from(failure())),
        "close" => {
            crate::commands::web_window::close_web_view(
                webview.app_handle().clone(),
                webview.state(),
                webview.label().to_string(),
            )
            .await
        }
        "copy" | "open" => {
            let url = webview.url().map_err(|_| failure())?;
            if !is_http_url(&url) {
                return Err(rrss_app::UiError::from(failure()));
            }
            link_result(webview.app_handle(), &url, action == "copy")
                .map_err(rrss_app::UiError::from)
        }
        "disable-js" | "clear" => {
            if action == "clear" {
                return crate::commands::web_window::clear_web_data(
                    webview.app_handle().clone(),
                    webview.state(),
                )
                .await;
            }
            let path = webview.state::<crate::AppState>().db_path.clone();
            let url = webview
                .url()
                .map(|u| u.to_string())
                .map_err(|_| failure())?;
            crate::state::with_db("disable_site_javascript", path, move |conn| {
                rrss_app::site_rules::disable_site_javascript(conn, &url)
                    .map_err(rrss_app::UiError::from)
            })
            .await
        }
        _ => Err(UiError::from(WebError::ActionUnknown)),
    }
}

/// Windows 和其他平台用逻辑像素 `set_bounds`。
/// Linux 的子 webview 在 GtkBox 里，`set_bounds` 无效，改为 Overlay 的边距和 size_request。
pub fn place(webview: &tauri::Webview, bounds: rrss_app::WebViewBounds) -> Result<(), UiError> {
    #[cfg(target_os = "linux")]
    {
        linux::place(webview, bounds)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let logical = tauri::LogicalRect {
            position: tauri::LogicalPosition::new(bounds.x, bounds.y),
            size: tauri::LogicalSize::new(bounds.width, bounds.height),
        };
        webview
            .set_bounds(tauri::Rect {
                position: logical.position.into(),
                size: logical.size.into(),
            })
            .map_err(|_| failure())
    }
}

// Linux handles downloads itself: wry installs one context-wide callback per
// window, without inspecting Download::web_view(), so its labels are unreliable.
pub fn download_handler(
    builder: tauri::webview::WebviewBuilder<tauri::Wry>,
) -> tauri::webview::WebviewBuilder<tauri::Wry> {
    #[cfg(target_os = "linux")]
    {
        builder
    }
    #[cfg(not(target_os = "linux"))]
    {
        builder.on_download(|view, event| {
            if let tauri::webview::DownloadEvent::Requested { url, .. } = event {
                emit_main(
                    view.app_handle(),
                    "web:download-blocked",
                    rrss_app::WebDownloadBlocked {
                        label: view.label().into(),
                        url: url.to_string(),
                    },
                );
            }
            false
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{ACTIONS, SURFACE_DARK, SURFACE_LIGHT, known_action, surface_color};

    #[test]
    fn web_view_actions_are_whitelisted() {
        for action in ACTIONS {
            assert!(known_action(action), "{action}");
        }
        for action in ["reader", "unknown", "", "BACK", "close-window"] {
            assert!(!known_action(action), "{action}");
        }
    }

    #[test]
    fn surface_color_matches_preference_and_system_fallback() {
        assert_eq!(
            surface_color("dark", Some(tauri::Theme::Light)),
            SURFACE_DARK
        );
        assert_eq!(
            surface_color("light", Some(tauri::Theme::Dark)),
            SURFACE_LIGHT
        );
        assert_eq!(
            surface_color("system", Some(tauri::Theme::Dark)),
            SURFACE_DARK
        );
        assert_eq!(
            surface_color("system", Some(tauri::Theme::Light)),
            SURFACE_LIGHT
        );
        assert_eq!(surface_color("system", None), SURFACE_LIGHT);
    }
}
