//! 窗口与托盘（后台驻留）：只转接 `crate::tray`，关闭后怎么做由 `rrss_app::window_close` 决定。

use rrss_app::views::{TrayLabels, UiError, WindowPresence};
use rrss_app::window_close::CloseChoice;
use tauri::{AppHandle, Manager};

use crate::state::AppState;

/// 关闭询问的结果：隐藏到托盘或退出程序，勾了「记住」就写进设置。
#[tauri::command]
pub async fn window_close_choice(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    choice: CloseChoice,
    remember: bool,
) -> Result<(), UiError> {
    crate::tray::close_choice(&app, state.db_path.clone(), choice, remember).await
}

/// 建托盘或换菜单文字；托盘不可用时返回 false。
#[tauri::command]
pub fn tray_install(app: AppHandle, labels: TrayLabels) -> Result<bool, UiError> {
    crate::tray::install(&app, labels)
}

/// 查询主窗口当前可见状态（供前端启动或重载初始化，不访问数据库）。
#[tauri::command]
pub fn window_presence(app: AppHandle) -> WindowPresence {
    app.state::<crate::tray::Tray>().presence()
}

/// 前端完成 `app:before-exit` 写出收尾后的回执（只认第一次）。
#[tauri::command]
pub fn window_exit_ready(app: AppHandle) {
    app.state::<crate::tray::Tray>().exit_ready();
}

/// 最小化主窗口并更新 `window:presence`（Wayland 协议不上报最小化）。
#[tauri::command]
pub fn window_minimize(app: AppHandle) -> Result<(), UiError> {
    crate::tray::minimize_main(&app)
}

command_handler![
    window_close_choice,
    tray_install,
    window_presence,
    window_exit_ready,
    window_minimize,
];
