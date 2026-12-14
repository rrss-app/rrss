//! 后台驻留：拦下主窗口的关闭、托盘图标与菜单、窗口可见状态、退出收尾与单实例唤回。
//! 关闭策略由 `rrss_app::window_close` 定义；此处适配窗口、托盘与已保存策略的内存副本。

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use rrss_app::views::{
    AppUpdateView, TrayLabels, VectorSpaceStatusView, WindowPresence, WindowRestored,
};
use rrss_app::window_close::{CloseAction, CloseChoice, CloseDecision};
use rrss_app::{UiError, ui_error::host::HostError};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};

use crate::state::{self, AppState};
use crate::webview_native;

const MAIN: &str = "main";
const TRAY_ID: &str = "main";
/// 设置为「每次询问」时，交给前端弹关闭询问。
pub const CLOSE_REQUESTED_EVENT: &str = "window:close-requested";
/// 从托盘隐藏后唤回：前端按隐藏时长与脏标记统一同步列表与调度状态。
pub const RESTORED_EVENT: &str = "window:restored";
/// 主窗口可见状态变化（`shown` / `minimized` / `tray`），宿主去重派发。
pub const PRESENCE_EVENT: &str = "window:presence";
/// 退出前通知前端结束当前阅读会话并写出信号队列，最多等 `BEFORE_EXIT_WAIT`。
pub const BEFORE_EXIT_EVENT: &str = "app:before-exit";
/// 自动检查成功；藏在托盘期间只保留最后一次结果，唤回后再发。
pub const APP_UPDATE_EVENT: &str = "app:update";
/// 「记住退出」要先写设置再退出，最多等这么久；写不进也照样退出，只是下次还会再问。
const REMEMBER_QUIT_WAIT: Duration = Duration::from_secs(2);
/// 退出前等前端回执的最长宽限；超时仍退出，不卡死关程序。
const BEFORE_EXIT_WAIT: Duration = Duration::from_secs(1);
/// `window.hide()` 后留出极短窗口让主页面在隐藏态提交干净的一帧（清掉关闭键悬停红底并完成
/// 托盘写出 IPC），再冻结 WebView2，避免旧合成帧把红底关闭键带到下次唤回首帧。
const TRAY_FREEZE_DELAY: Duration = Duration::from_millis(50);
const TRAY_CACHE_IDLE: Duration = Duration::from_secs(60);

/// 托盘菜单项（换语言时改文字）、隐藏/可见状态、隐藏期脏标记与退出握手。
pub struct Tray {
    items: Mutex<Option<[MenuItem<Wry>; 3]>>,
    hidden: AtomicBool,
    hide_epoch: AtomicU64,
    presence: Mutex<WindowPresence>,
    hidden_at: Mutex<Option<Instant>>,
    dirty_feeds: AtomicBool,
    dirty_status: AtomicBool,
    dirty_vector_stale: Mutex<Option<VectorSpaceStatusView>>,
    dirty_app_update: Mutex<Option<AppUpdateView>>,
    quitting: AtomicBool,
    exit_ack: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    close_action: Mutex<Option<CloseAction>>,
    close_updates: std::sync::Arc<tokio::sync::Mutex<()>>,
}

impl Tray {
    pub fn new(action: CloseAction) -> Self {
        Self {
            items: Mutex::new(None),
            hidden: AtomicBool::new(false),
            hide_epoch: AtomicU64::new(0),
            presence: Mutex::new(WindowPresence::Shown),
            hidden_at: Mutex::new(None),
            dirty_feeds: AtomicBool::new(false),
            dirty_status: AtomicBool::new(false),
            dirty_vector_stale: Mutex::new(None),
            dirty_app_update: Mutex::new(None),
            quitting: AtomicBool::new(false),
            exit_ack: Mutex::new(None),
            close_action: Mutex::new(Some(action)),
            close_updates: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn is_hidden(&self) -> bool {
        self.hidden.load(Ordering::SeqCst)
    }

    fn begin_hide(&self) -> u64 {
        let epoch = self
            .hide_epoch
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1);
        self.hidden.store(true, Ordering::SeqCst);
        epoch
    }

    fn restore_visibility(&self) -> bool {
        self.hide_epoch.fetch_add(1, Ordering::SeqCst);
        self.hidden.swap(false, Ordering::SeqCst)
    }

    fn hidden_in_epoch(&self, epoch: u64) -> bool {
        self.is_hidden()
            && self.hide_epoch.load(Ordering::SeqCst) == epoch
            && !self.quitting.load(Ordering::SeqCst)
    }

    pub fn stop_cache_reclaim(&self) {
        self.quitting.store(true, Ordering::SeqCst);
    }

    fn begin_quit(&self) -> bool {
        !self.quitting.swap(true, Ordering::SeqCst)
    }

    pub fn presence(&self) -> WindowPresence {
        self.presence
            .lock()
            .map(|slot| *slot)
            .unwrap_or(WindowPresence::Shown)
    }

    pub fn note_hidden_feed_event(&self) {
        self.dirty_feeds.store(true, Ordering::SeqCst);
    }

    pub fn note_hidden_status_event(&self) {
        self.dirty_status.store(true, Ordering::SeqCst);
    }

    pub fn note_hidden_vector_stale(&self, view: VectorSpaceStatusView) {
        if let Ok(mut slot) = self.dirty_vector_stale.lock() {
            *slot = Some(view);
        }
    }

    pub fn note_hidden_app_update(&self, view: AppUpdateView) {
        if let Ok(mut slot) = self.dirty_app_update.lock() {
            *slot = Some(view);
        }
    }

    fn take_hidden_app_update(&self) -> Option<AppUpdateView> {
        self.dirty_app_update
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
    }

    fn reset_hidden_state(&self) {
        if let Ok(mut slot) = self.hidden_at.lock() {
            *slot = Some(Instant::now());
        }
        self.dirty_feeds.store(false, Ordering::SeqCst);
        self.dirty_status.store(false, Ordering::SeqCst);
        if let Ok(mut slot) = self.dirty_vector_stale.lock() {
            *slot = None;
        }
        if let Ok(mut slot) = self.dirty_app_update.lock() {
            *slot = None;
        }
    }

    /// 前端完成退出收尾后回执；只认第一次，重复调用忽略。
    pub fn exit_ready(&self) {
        if let Ok(mut slot) = self.exit_ack.lock()
            && let Some(sender) = slot.take()
        {
            let _ = sender.send(());
        }
    }

    fn remember_action(&self, action: CloseAction) {
        if let Ok(mut slot) = self.close_action.lock() {
            *slot = Some(action);
        }
    }

    fn remembered_action(&self) -> Option<CloseAction> {
        self.close_action.lock().ok().and_then(|slot| *slot)
    }
}

/// 仅在状态真正变化时更新并向主页面发 `window:presence`，避免拖缩放/重复获焦刷屏。
pub fn set_presence(app: &AppHandle, next: WindowPresence) {
    let tray = app.state::<Tray>();
    let changed = match tray.presence.lock() {
        Ok(mut slot) => {
            if *slot == next {
                false
            } else {
                *slot = next;
                true
            }
        }
        Err(_) => false,
    };
    if changed && let Err(error) = app.emit_to(MAIN, PRESENCE_EVENT, next) {
        tracing::warn!(%error, "emit window presence");
    }
}

/// 最小化主窗口并更新 `presence`（Wayland 协议不上报最小化，主动记下以便门控前端）。
pub fn minimize_main(app: &AppHandle) -> Result<(), UiError> {
    let Some(window) = app.get_webview_window(MAIN) else {
        return Ok(());
    };
    window.minimize().map_err(tray_error)?;
    set_presence(app, WindowPresence::Minimized);
    Ok(())
}

/// 异步等前端完成退出收尾；绝不阻塞 UI 线程，超时或发不出事件时直接放行退出。
async fn await_before_exit(app: &AppHandle) {
    let tray = app.state::<Tray>();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    if let Ok(mut slot) = tray.exit_ack.lock() {
        *slot = Some(sender);
    } else {
        return;
    }
    if let Err(error) = app.emit_to(MAIN, BEFORE_EXIT_EVENT, ()) {
        tracing::warn!(%error, "emit before-exit");
        if let Ok(mut slot) = tray.exit_ack.lock() {
            slot.take();
        }
        return;
    }
    if tokio::time::timeout(BEFORE_EXIT_WAIT, receiver)
        .await
        .is_err()
    {
        tracing::debug!("before-exit flush timed out; exiting");
    }
    if let Ok(mut slot) = tray.exit_ack.lock() {
        slot.take();
    }
}

/// 统一退出入口（托盘菜单、直接退出、关闭询问选退出），防重入且不阻塞 UI 线程。
pub fn request_quit(app: &AppHandle) {
    let tray = app.state::<Tray>();
    if !tray.begin_quit() {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        await_before_exit(&handle).await;
        handle.exit(0);
    });
}

/// The close decision is loaded at startup and updated after each successful setting write.
/// No database work or async scheduling is needed to ask, hide or quit.
pub fn close_requested(app: &AppHandle) {
    let started = Instant::now();
    let action = app
        .state::<Tray>()
        .remembered_action()
        .unwrap_or(CloseAction::Ask);
    apply(app, action.decision(has_tray(app)));
    tracing::debug!(
        elapsed_ms = started.elapsed().as_secs_f64() * 1000.0,
        "close decision dispatched"
    );
}

pub async fn save_close_setting(
    app: &AppHandle,
    db_path: std::path::PathBuf,
    value: String,
) -> Result<rrss_app::views::SettingValue, UiError> {
    let update = app.state::<Tray>().close_updates.clone().lock_owned().await;
    let app = app.clone();
    state::with_db("set_setting", db_path, move |conn| {
        // Cancellation of the caller must not allow a later write to overtake this cache update.
        let _update = update;
        let result = rrss_app::actions::set_setting(conn, rrss_app::window_close::SETTING, &value)
            .map_err(UiError::from)?;
        app.state::<Tray>()
            .remember_action(CloseAction::parse(&result.value));
        Ok(result)
    })
    .await
}

/// 关闭询问的结果：照做不等数据库；勾了「记住」就写进设置。
/// 隐藏先做再写；退出时写设置（上限 `REMEMBER_QUIT_WAIT`）与前端退出收尾并行等待，不叠加耗时。
pub async fn close_choice(
    app: &AppHandle,
    db_path: std::path::PathBuf,
    choice: CloseChoice,
    remember: bool,
) -> Result<(), UiError> {
    let decision = CloseAction::from(choice).decision(has_tray(app));
    if decision == CloseDecision::Quit {
        let tray = app.state::<Tray>();
        if !tray.begin_quit() {
            return Ok(());
        }
        if remember {
            let write = save_close_setting(app, db_path, "quit".into());
            let (saved, ()) = tokio::join!(
                tokio::time::timeout(REMEMBER_QUIT_WAIT, write),
                await_before_exit(app)
            );
            match saved {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => {
                    tracing::warn!(code = error.code(), "remember close choice failed");
                }
                Err(_) => {
                    tracing::warn!(error_kind = "timeout", "remember close choice timed out");
                }
            }
        } else {
            await_before_exit(app).await;
        }
        app.exit(0);
        return Ok(());
    }
    if !remember {
        apply(app, decision);
        return Ok(());
    }
    let write = save_close_setting(app, db_path, "tray".into());
    apply(app, decision);
    write.await?;
    Ok(())
}

/// 建托盘（已建时只换菜单文字）。文字来自前端；托盘不可用时不建，返回 false。
// Menu and icon failures are internal; the diagnostic keeps Tauri's wording.
fn tray_error(error: tauri::Error) -> UiError {
    UiError::from(anyhow::Error::from(error))
}

pub fn install(app: &AppHandle, labels: TrayLabels) -> Result<bool, UiError> {
    let tray = app.state::<Tray>();
    let mut items = tray
        .items
        .lock()
        .map_err(|_| UiError::from(HostError::TrayStateUnavailable))?;
    if let Some([open, refresh, quit]) = items.as_ref() {
        for (item, text) in [
            (open, &labels.open),
            (refresh, &labels.refresh),
            (quit, &labels.quit),
        ] {
            item.set_text(text).map_err(tray_error)?;
        }
        return Ok(true);
    }
    if !rrss_core::platform::tray_available() {
        tracing::info!("system tray unavailable; closing to tray falls back to minimize");
        return Ok(false);
    }
    let open =
        MenuItem::with_id(app, "open", &labels.open, true, None::<&str>).map_err(tray_error)?;
    let refresh = MenuItem::with_id(app, "refresh", &labels.refresh, true, None::<&str>)
        .map_err(tray_error)?;
    let quit =
        MenuItem::with_id(app, "quit", &labels.quit, true, None::<&str>).map_err(tray_error)?;
    let separator = PredefinedMenuItem::separator(app).map_err(tray_error)?;
    let menu = Menu::with_items(app, &[&open, &refresh, &separator, &quit]).map_err(tray_error)?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("RRSS")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "refresh" => refresh_now(app),
            "quit" => request_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app).map_err(tray_error)?;
    *items = Some([open, refresh, quit]);
    Ok(true)
}

/// 唤回主窗口（托盘、再次启动）。若窗口是隐藏在托盘里的，先恢复原生 WebView 可见性再显示窗口，
/// 并把隐藏时长与脏标记通过 `window:restored` 交给前端一次同步。
pub fn show_main(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    let tray = app.state::<Tray>();
    let restored = tray.restore_visibility();
    let restored_payload = if restored {
        let hidden_ms = tray
            .hidden_at
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
            .map(|at| at.elapsed().as_millis() as u64)
            .unwrap_or(0);
        let dirty_feeds = tray.dirty_feeds.swap(false, Ordering::SeqCst);
        let dirty_status = tray.dirty_status.swap(false, Ordering::SeqCst);
        if let Some(main) = app.get_webview(MAIN) {
            webview_native::tray_restore(&main);
        }
        Some(WindowRestored {
            dirty_feeds,
            dirty_status,
            hidden_ms,
        })
    } else {
        None
    };
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    set_presence(app, WindowPresence::Shown);
    if let Some(payload) = restored_payload {
        if let Err(error) = app.emit_to(MAIN, RESTORED_EVENT, payload) {
            tracing::warn!(%error, "emit window restored");
        }
        let stale = tray
            .dirty_vector_stale
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        if let Some(view) = stale
            && let Err(error) = app.emit_to(MAIN, "vector-space:stale", view)
        {
            tracing::warn!(%error, "emit deferred vector-space stale");
        }
        if let Some(view) = tray.take_hidden_app_update()
            && let Err(error) = app.emit_to(MAIN, APP_UPDATE_EVENT, view)
        {
            tracing::warn!(%error, "emit deferred app update");
        }
    }
}

fn has_tray(app: &AppHandle) -> bool {
    app.tray_by_id(TRAY_ID).is_some()
}

fn apply(app: &AppHandle, decision: CloseDecision) {
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    match decision {
        CloseDecision::Ask => {
            if let Err(error) = app.emit_to(MAIN, CLOSE_REQUESTED_EVENT, rrss_core::feeds::now_ms())
            {
                tracing::warn!(%error, "emit close requested");
            }
        }
        CloseDecision::Hide => {
            let tray = app.state::<Tray>();
            // 先清上次隐藏留下的脏标记，再把窗口标成隐藏，避免刚进入隐藏态就擦掉新到的事件。
            tray.reset_hidden_state();
            let epoch = tray.begin_hide();
            set_presence(app, WindowPresence::Tray);
            tauri::async_runtime::spawn(crate::commands::web_window::close_for_tray(app.clone()));
            match window.hide() {
                Ok(()) => reclaim_tray_cache(app, epoch),
                Err(error) => tracing::warn!(%error, "hide main window"),
            }
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(TRAY_FREEZE_DELAY).await;
                let tray = handle.state::<Tray>();
                if tray.is_hidden() && tray.hide_epoch.load(Ordering::SeqCst) == epoch {
                    if let Some(main) = handle.get_webview(MAIN) {
                        webview_native::tray_hide(&main);
                    }
                }
            });
        }
        CloseDecision::Minimize => {
            if let Err(error) = minimize_main(app) {
                tracing::warn!(code = error.code(), "minimize main window");
            }
        }
        CloseDecision::Quit => request_quit(app),
    }
}

fn reclaim_tray_cache(app: &AppHandle, epoch: u64) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(TRAY_CACHE_IDLE).await;
        if !handle.state::<Tray>().hidden_in_epoch(epoch) {
            return;
        }
        let Some(state) = handle.try_state::<AppState>() else {
            return;
        };
        let path = state.db_path.clone();
        match rrss_app::execution::blocking(move || {
            let tray = handle.state::<Tray>();
            rrss_core::db::pool::reclaim_idle_cache(&path, TRAY_CACHE_IDLE, || {
                tray.hidden_in_epoch(epoch)
            })
        })
        .await
        {
            Ok(Ok(count)) => tracing::debug!(count, "reclaimed idle database page caches"),
            Ok(Err(error)) => {
                tracing::warn!(error = %rrss_core::logsafe::error(&error), "reclaim idle database page cache");
            }
            Err(error) => tracing::warn!(%error, "idle database page cache worker failed"),
        }
    });
}

/// 托盘「立即刷新」：后台抓取一次，不打开窗口。
fn refresh_now(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let scheduler = state.scheduler.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = scheduler.start_refresh().await {
            tracing::warn!(error = %error, "tray refresh failed to start");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rapid_restore_and_rehide_invalidate_the_previous_cache_pass() {
        let tray = Tray::new(CloseAction::Tray);
        assert!(!tray.hidden_in_epoch(0));
        let first = tray.begin_hide();
        assert!(tray.hidden_in_epoch(first));
        assert!(tray.restore_visibility());
        assert!(!tray.hidden_in_epoch(first));

        let second = tray.begin_hide();
        assert!(tray.hidden_in_epoch(second));
        assert!(!tray.hidden_in_epoch(first));
        assert!(tray.begin_quit());
        assert!(tray.is_hidden());
        assert!(!tray.hidden_in_epoch(second));
        assert!(!tray.begin_quit());
    }

    #[test]
    fn native_exit_cancels_cache_reclaim_without_restoring_the_window() {
        let tray = Tray::new(CloseAction::Tray);
        let epoch = tray.begin_hide();
        assert!(tray.hidden_in_epoch(epoch));
        tray.stop_cache_reclaim();
        assert!(tray.is_hidden());
        assert!(!tray.hidden_in_epoch(epoch));
    }

    #[test]
    fn hidden_app_update_keeps_latest_until_taken_or_rehidden() {
        let tray = Tray::new(CloseAction::Tray);
        let first = AppUpdateView {
            current: "0.5.3".into(),
            latest: Some("0.6.0".into()),
            available: true,
            skipped: false,
            checked_at: Some(1_000),
            url: "https://github.com/rrss-app/rrss/releases/tag/v0.6.0".into(),
        };
        let second = AppUpdateView {
            latest: Some("0.6.1".into()),
            url: "https://github.com/rrss-app/rrss/releases/tag/v0.6.1".into(),
            ..first.clone()
        };
        tray.reset_hidden_state();
        tray.begin_hide();
        tray.note_hidden_app_update(first.clone());
        tray.note_hidden_app_update(second);
        assert_eq!(
            tray.take_hidden_app_update()
                .and_then(|view| view.latest)
                .as_deref(),
            Some("0.6.1")
        );
        assert!(tray.take_hidden_app_update().is_none());

        tray.note_hidden_app_update(first.clone());
        tray.note_hidden_app_update(AppUpdateView {
            latest: None,
            available: false,
            url: "https://github.com/rrss-app/rrss/releases/latest".into(),
            ..first.clone()
        });
        assert!(!tray.take_hidden_app_update().unwrap().available);

        tray.note_hidden_app_update(AppUpdateView {
            current: "0.5.3".into(),
            latest: Some("0.6.2".into()),
            available: true,
            skipped: false,
            checked_at: Some(2_000),
            url: "https://github.com/rrss-app/rrss/releases/tag/v0.6.2".into(),
        });
        tray.reset_hidden_state();
        assert!(tray.take_hidden_app_update().is_none());
    }
}
