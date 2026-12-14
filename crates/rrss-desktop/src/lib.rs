use std::sync::{Arc, Mutex};

use rrss_app::network::NetworkClients;
use rrss_app::queries;
use rrss_core::db;
use tauri::Manager;

pub mod commands;
pub mod events;
mod mcp_debug;
pub mod protocol;
pub mod state;
mod tray;
mod webview_native;

pub use commands::*;
pub use events::TauriChatSink;
pub use protocol::media_payload;
pub use state::{AppState, tool_path};

/// 主窗口当前主题偏好（`"system"` / `"light"` / `"dark"`），供系统深浅色切换时决定是否同步底色。
pub struct WindowTheme(Mutex<String>);

impl WindowTheme {
    fn new(pref: String) -> Self {
        Self(Mutex::new(pref))
    }

    pub fn get(&self) -> String {
        self.0
            .lock()
            .map(|slot| slot.clone())
            .unwrap_or_else(|_| "system".into())
    }

    pub fn set(&self, pref: String) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = pref;
        }
    }
}

/// 记录上次下发给主页面的非零物理尺寸，避免从最小化还原到同一尺寸时重复调用 `set_bounds`。
struct MainWebviewSize(Mutex<Option<tauri::PhysicalSize<u32>>>);

impl MainWebviewSize {
    fn should_fit(&self, size: tauri::PhysicalSize<u32>) -> bool {
        match self.0.lock() {
            Ok(mut last) => {
                if *last == Some(size) {
                    return false;
                }
                *last = Some(size);
                true
            }
            Err(_) => true,
        }
    }
}

/// 让主页面铺满窗口客户区。只在窗口有实际尺寸时调用，最小化的 0×0 不传进来。
fn fit_main_webview(window: &tauri::Window, size: tauri::PhysicalSize<u32>) {
    let Some(webview) = window.get_webview("main") else {
        return;
    };
    let bounds = tauri::Rect {
        position: tauri::Position::Physical(tauri::PhysicalPosition::new(0, 0)),
        size: tauri::Size::Physical(size),
    };
    if let Err(error) = webview.set_bounds(bounds) {
        tracing::warn!(%error, "resize main webview");
    }
}

/// 启动桌面宿主。
/// 沙箱配置与日志初始化在二进制入口完成。
pub fn run() -> anyhow::Result<()> {
    let data_dir = rrss_core::data_dir()?;
    std::fs::create_dir_all(&data_dir)?;
    let db_path = rrss_core::db_path()?;
    // 恢复与升级前备份都要在建连接池之前：恢复要换库文件，备份要赶在迁移前。
    if let Some(result) = rrss_core::backup::apply_pending(&data_dir, &db_path)? {
        tracing::info!(ok = result.ok, message = %result.message, "pending restore handled");
    }
    rrss_core::backup::before_upgrade(&db_path, &data_dir, rrss_app::actions::APP_VERSION)?;
    let (close_action, theme_pref) = {
        let conn = db::open_at(&db_path)?;
        (
            rrss_app::window_close::action(&conn)?,
            db::theme_preference(&conn)?,
        )
    };
    let network = NetworkClients::new(&db_path);

    let web_windows = WebWindows::new(rrss_app::web_window::WebSession::initialize(
        &data_dir,
        &uuid::Uuid::new_v4().to_string(),
    ));
    let protocol_db = db_path.clone();
    let initial_theme = theme_pref.clone();
    // 单实例要最先注册：再次启动时不开第二个进程，唤回已有窗口。
    mcp_debug::attach(
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main(app)
        })),
    )
    .manage(web_windows)
    .manage(tray::Tray::new(close_action))
    .manage(WindowTheme::new(theme_pref))
    .manage(MainWebviewSize(Mutex::new(None)))
    .on_window_event(|window, event| {
        if window.label() != "main" {
            return;
        }
        match event {
            // 关闭先拦下：按设置询问、隐藏到托盘或退出。
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                tray::close_requested(window.app_handle());
            }
            tauri::WindowEvent::Destroyed => window.app_handle().exit(0),
            // 主页面自己跟随窗口尺寸，跳过最小化时的 0×0（见 setup 里关掉的自动缩放）；
            // 同时统一派发去重后的 window:presence（Windows 报 0×0，Linux X11 查 is_minimized）。
            tauri::WindowEvent::Resized(size) => {
                let tray = window.app_handle().state::<tray::Tray>();
                if size.width == 0 || size.height == 0 {
                    if !tray.is_hidden() {
                        tray::set_presence(
                            window.app_handle(),
                            rrss_app::views::WindowPresence::Minimized,
                        );
                    }
                } else {
                    if window
                        .app_handle()
                        .state::<MainWebviewSize>()
                        .should_fit(*size)
                    {
                        fit_main_webview(window, *size);
                    }
                    if !tray.is_hidden() {
                        let minimized = window.is_minimized().unwrap_or(false);
                        tray::set_presence(
                            window.app_handle(),
                            if minimized {
                                rrss_app::views::WindowPresence::Minimized
                            } else {
                                rrss_app::views::WindowPresence::Shown
                            },
                        );
                    }
                }
            }
            tauri::WindowEvent::Focused(true) => {
                let tray = window.app_handle().state::<tray::Tray>();
                if !tray.is_hidden() && !window.is_minimized().unwrap_or(false) {
                    tray::set_presence(window.app_handle(), rrss_app::views::WindowPresence::Shown);
                }
            }
            tauri::WindowEvent::ThemeChanged(theme) => {
                let pref = window.app_handle().state::<WindowTheme>().get();
                if pref == "system" {
                    webview_native::sync_window_theme(window.app_handle(), &pref, Some(*theme));
                }
            }
            _ => {}
        }
    })
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_clipboard_manager::init())
    .plugin(tauri_plugin_opener::init())
    .register_asynchronous_uri_scheme_protocol("rrss", move |ctx, request, responder| {
        let db_path = protocol_db.clone();
        let allowed = rrss_core::media::media_window_allowed(ctx.webview_label());
        let reader_origin = if tauri::is_dev() {
            ctx.app_handle()
                .config()
                .build
                .dev_url
                .as_ref()
                .map(|url| url.origin().ascii_serialization())
        } else {
            None
        }
        .unwrap_or_else(|| rrss_core::platform::Os::current().protocol_origin("tauri"));
        tauri::async_runtime::spawn(async move {
            let mut response = if !allowed {
                tauri::http::Response::builder()
                    .status(403)
                    .body(Vec::new())
                    .unwrap()
            } else {
                let path = request.uri().path().to_string();
                let range = request
                    .headers()
                    .get(tauri::http::header::RANGE)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string);
                let id = queries::media_id_from_path(&path);
                let result = match id {
                    Some(id) => rrss_app::execution::blocking(move || {
                        media_payload(id, &db_path, range.as_deref())
                    })
                    .await
                    .map_err(|error| error.to_string())
                    .and_then(|result| result),
                    None => Err(format!("bad path: {path}")),
                };
                match result {
                    Ok(payload) => {
                        let av = payload.mime.starts_with("audio/")
                            || payload.mime.starts_with("video/");
                        let mut builder = tauri::http::Response::builder()
                            .status(payload.status)
                            .header(tauri::http::header::CONTENT_TYPE, payload.mime)
                            .header(tauri::http::header::CONTENT_LENGTH, payload.body.len())
                            .header(
                                tauri::http::header::CACHE_CONTROL,
                                "public, max-age=31536000, immutable",
                            );
                        if av {
                            builder = builder.header(
                                tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN,
                                reader_origin,
                            );
                        }
                        if payload.accept_ranges {
                            builder = builder.header(tauri::http::header::ACCEPT_RANGES, "bytes");
                        }
                        if let Some(range) = payload.content_range {
                            builder = builder.header(tauri::http::header::CONTENT_RANGE, range);
                        }
                        builder
                            .body(payload.body)
                            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
                    }
                    Err(_) => tauri::http::Response::builder()
                        .status(404)
                        .body(Vec::new())
                        .unwrap(),
                }
            };
            for (name, value) in rrss_core::media::MEDIA_SECURITY_HEADERS {
                response.headers_mut().insert(
                    name.parse::<tauri::http::HeaderName>().unwrap(),
                    value.parse().unwrap(),
                );
            }
            responder.respond(response);
        });
    })
    .setup(move |app| {
        match tauri::async_runtime::block_on(async {
            rrss_app::execution::monitor::start(&db_path)
        }) {
            Ok(monitor) => {
                app.manage(monitor);
            }
            Err(error) => tracing::warn!(error = %error, "latency observer unavailable"),
        }
        // 对话运行时要在 tokio 运行时里建（它会起事件泵与空闲回收任务）。
        let chat = tauri::async_runtime::block_on({
            let cfg = rrss_app::pi::SupervisorConfig {
                db_path: db_path.clone(),
                data_dir: data_dir.clone(),
                tool_path: state::tool_path(),
                idle_tick: std::time::Duration::from_secs(5),
            };
            let network = network.clone();
            let sink = Arc::new(events::TauriChatSink {
                app: app.handle().clone(),
            });
            async move { rrss_app::pi::ChatRuntime::start(cfg, network, sink, true) }
        });
        let scheduler = tauri::async_runtime::block_on(async {
            let scheduler = rrss_app::scheduler::Scheduler::create(network.clone())?;
            let handle = app.handle().clone();
            app.manage(scheduler.subscribe(move |event| {
                use rrss_app::scheduler::SchedulerEvent;
                use tauri::Emitter;
                let tray = handle.state::<tray::Tray>();
                if tray.is_hidden() {
                    match event {
                        SchedulerEvent::Feed(_) => tray.note_hidden_feed_event(),
                        SchedulerEvent::Status(_) => tray.note_hidden_status_event(),
                        SchedulerEvent::VectorStale(view) => {
                            tray.note_hidden_vector_stale(view.clone());
                        }
                        // 藏在托盘时不弹提示，等用户唤回窗口再交给前端。
                        SchedulerEvent::AppUpdate(view) => {
                            tray.note_hidden_app_update(view.clone())
                        }
                    }
                    return;
                }
                let result = match event {
                    SchedulerEvent::Feed(feed) => handle.emit("feed:updated", feed),
                    SchedulerEvent::Status(snapshot) => handle.emit("scheduler:updated", snapshot),
                    SchedulerEvent::VectorStale(view) => handle.emit("vector-space:stale", view),
                    SchedulerEvent::AppUpdate(view) => handle.emit(tray::APP_UPDATE_EVENT, view),
                };
                if let Err(error) = result {
                    tracing::warn!(%error, "emit scheduler event");
                }
            }));
            scheduler.start_polling();
            anyhow::Ok(scheduler)
        })?;
        let install_app = app.handle().clone();
        rrss_app::pi::install::set_install_notifier(move |view| {
            use tauri::Emitter;
            if let Err(error) = install_app.emit("pi:install", view) {
                tracing::warn!(%error, "emit pi install progress");
            }
        });
        let db_pi = db_path.clone();
        let data_pi = data_dir.clone();
        tauri::async_runtime::spawn(async move {
            let _ = rrss_app::pi::install::ensure_pi_binary(&db_pi, &data_pi, false).await;
        });
        let translation = rrss_app::translate::runtime::Runtime::with_network(
            network.clone(),
            Arc::new(events::TauriTranslationSink {
                app: app.handle().clone(),
            }),
        )?;
        if let Some(main) = app.get_webview_window("main") {
            webview_native::window_icons(&main);
            webview_native::prepare_main_window(&main, &initial_theme);
        }
        // 开了多 webview（`unstable`）后，主页面是按窗口比例自动缩放的子 webview。Windows 最小化时
        // 窗口报 0×0，自动缩放会把整页缩成 0×0、还原时再撑开，表现为最小化 / 还原时闪一下，
        // 页面也会按 0 宽重排。改由 `on_window_event` 跟随窗口，并跳过 0 尺寸。
        if let Some(main) = app.get_webview("main") {
            if let Err(error) = main.set_auto_resize(false) {
                tracing::warn!(%error, "main webview keeps automatic resizing");
            }
        }
        app.manage(AppState {
            db_path,
            data_dir,
            network,
            discovery: rrss_app::discover::Runtime::default(),
            scheduler,
            chat,
            translation,
        });
        Ok(())
    })
    .invoke_handler(main_only(commands::invoke_handler))
    .build(tauri::generate_context!())?
    .run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            app.state::<tray::Tray>().stop_cache_reclaim();
            let scheduler = app.state::<AppState>().scheduler.clone();
            if !tauri::async_runtime::block_on(scheduler.shutdown()) {
                tracing::warn!(
                    error_kind = "shutdown_timeout",
                    "background shutdown grace period expired"
                );
            }
        }
        if matches!(event, tauri::RunEvent::Exit)
            && let Ok(windows) = app.state::<WebWindows>().inner.try_lock()
        {
            if let Ok(session) = &windows.session {
                let _ = session.cleanup();
            }
        }
        if matches!(event, tauri::RunEvent::Exit) {
            rrss_app::log::end_session();
        }
    });
    Ok(())
}
