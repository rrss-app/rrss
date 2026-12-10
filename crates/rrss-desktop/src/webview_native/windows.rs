use rrss_app::{UiError, ui_error::web::WebError};
use rrss_core::network::WebviewRoute;
use tauri::{Manager, Webview};
use webview2_com::{
    AcceleratorKeyPressedEventHandler, CallDevToolsProtocolMethodCompletedHandler,
    ContextMenuRequestedEventHandler, CustomItemSelectedEventHandler,
    Microsoft::Web::WebView2::Win32::*, PermissionRequestedEventHandler,
    ScreenCaptureStartingEventHandler, take_pwstr,
};
use windows::core::{HSTRING, Interface, PWSTR};

pub(super) fn configure(
    handle: tauri::webview::PlatformWebview,
    window: &Webview,
    _: &WebviewRoute,
    _: rrss_app::WebViewBounds,
    labels: rrss_app::views::NativeWebLabels,
) -> Result<(), UiError> {
    // COM calls run on Tauri's UI thread. The initial document is about:blank;
    // any unsupported interface or failed registration aborts before navigation.
    unsafe { install(handle, window, labels) }
        .map_err(|_| UiError::from(WebError::Webview2Unavailable))
}

unsafe fn install(
    handle: tauri::webview::PlatformWebview,
    window: &Webview,
    labels: rrss_app::views::NativeWebLabels,
) -> windows::core::Result<()> {
    unsafe {
        let view = handle.controller().CoreWebView2()?;
        let mut token = 0;
        // Deny every native permission, including future kinds absent from wry.
        view.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        // getDisplayMedia uses a distinct event, not PermissionRequested.
        view.cast::<ICoreWebView2_27>()?.add_ScreenCaptureStarting(
            &ScreenCaptureStartingEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetCancel(true)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        let escape_app = window.app_handle().clone();
        let escape_label = window.label().to_owned();
        handle.controller().add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND(0);
                args.KeyEventKind(&mut kind)?;
                let mut virtual_key = 0u32;
                args.VirtualKey(&mut virtual_key)?;
                if (kind.0 == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN.0
                    || kind.0 == COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN.0)
                    && virtual_key == 0x1B
                {
                    args.SetHandled(true)?;
                    super::emit_escape(&escape_app, &escape_label);
                }
                Ok(())
            })),
            &mut token,
        )?;
        let environment = handle.environment().cast::<ICoreWebView2Environment9>()?;
        let target_window = window.clone();
        view.cast::<ICoreWebView2_11>()?.add_ContextMenuRequested(
            &ContextMenuRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                // Fail closed: suppress the browser menu until replacement is complete.
                args.SetHandled(true)?;
                let items = args.MenuItems()?;
                let mut count = 0;
                items.Count(&mut count)?;
                for _ in 0..count {
                    items.RemoveValueAtIndex(0)?;
                }
                let target = args.ContextMenuTarget()?;
                let mut has_link = windows::core::BOOL::default();
                target.HasLinkUri(&mut has_link)?;
                if !has_link.as_bool() {
                    return Ok(());
                }
                let mut uri = PWSTR::null();
                target.LinkUri(&mut uri)?;
                let url = take_pwstr(uri);
                for (index, (text, copy)) in [
                    (labels.open_in_browser.as_str(), false),
                    (labels.copy_link.as_str(), true),
                ]
                .into_iter()
                .enumerate()
                {
                    let item = environment.CreateContextMenuItem(
                        &HSTRING::from(text),
                        None::<&windows::Win32::System::Com::IStream>,
                        COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND,
                    )?;
                    let window = target_window.clone();
                    let url = url.clone();
                    let item_labels = labels.clone();
                    item.add_CustomItemSelected(
                        &CustomItemSelectedEventHandler::create(Box::new(move |_, _| {
                            super::link_action(&window, &url, copy, &item_labels);
                            Ok(())
                        })),
                        &mut 0,
                    )?;
                    items.InsertValueAtIndex(index as u32, &item)?;
                }
                args.SetHandled(false)?;
                Ok(())
            })),
            &mut token,
        )?;
        Ok(())
    }
}

pub(super) fn history(window: &Webview, back: bool) -> tauri::Result<()> {
    window.with_webview(move |handle| unsafe {
        if let Ok(view) = handle.controller().CoreWebView2() {
            let _ = if back {
                view.GoBack()
            } else {
                view.GoForward()
            };
        }
    })
}

pub(super) fn page_title(
    handle: tauri::webview::PlatformWebview,
) -> Result<Option<String>, UiError> {
    unsafe {
        let mut title = PWSTR::null();
        handle
            .controller()
            .CoreWebView2()
            .and_then(|view| view.DocumentTitle(&mut title))
            .map_err(|_| UiError::from(WebError::TitleReadFailed))?;
        Ok(Some(take_pwstr(title)))
    }
}

pub(super) fn snapshot(
    handle: tauri::webview::PlatformWebview,
    send: tokio::sync::oneshot::Sender<Result<Vec<u8>, UiError>>,
) {
    // Invocation and callback stay on the creating STA/UI thread. The helper
    // copies PCWSTR into an owned String before the COM callback returns.
    unsafe {
        if let Ok(view) = handle.controller().CoreWebView2() {
            let _ = view.CallDevToolsProtocolMethod(
                &HSTRING::from("Page.captureSnapshot"),
                &HSTRING::from(r#"{"format":"mhtml"}"#),
                &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                    move |status, json| {
                        tauri::async_runtime::spawn_blocking(move || {
                            #[derive(serde::Deserialize)]
                            struct Snapshot {
                                data: String,
                            }
                            let result = (|| {
                                status
                                    .map_err(|_| UiError::from(WebError::Webview2SnapshotFailed))?;
                                // JSON escapes can expand each byte to six ASCII bytes.
                                if json.len()
                                    > rrss_app::web_snapshot::MAX_SNAPSHOT_BYTES * 6 + 1024
                                {
                                    return Err(UiError::from(WebError::SnapshotTooLarge));
                                }
                                let snapshot: Snapshot =
                                    serde_json::from_str(&json).map_err(|_| {
                                        UiError::from(WebError::Webview2SnapshotInvalid)
                                    })?;
                                if snapshot.data.len() > rrss_app::web_snapshot::MAX_SNAPSHOT_BYTES
                                {
                                    return Err(UiError::from(WebError::SnapshotTooLarge));
                                }
                                Ok(snapshot.data.into_bytes())
                            })();
                            let _ = send.send(result);
                        });
                        Ok(())
                    },
                )),
            );
        }
    }
}

/// 收进托盘时把主 WebView2 标为不可见并下调内存目标，让 Chromium 停止合成并进入效率模式。
pub(super) fn tray_hide(webview: &Webview) {
    if let Err(error) = webview.with_webview(move |handle| unsafe {
        let controller = handle.controller();
        if let Err(error) = controller.SetIsVisible(false) {
            tracing::warn!(%error, "webview2 SetIsVisible(false) failed");
        }
        if let Ok(view) = controller
            .CoreWebView2()
            .and_then(|view| view.cast::<ICoreWebView2_19>())
        {
            if let Err(error) =
                view.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW)
            {
                tracing::warn!(%error, "webview2 SetMemoryUsageTargetLevel(LOW) failed");
            }
        }
    }) {
        tracing::warn!(%error, "schedule webview2 tray_hide failed");
    }
}

/// 从托盘唤回前先恢复内存目标与可见性，再由调用方 `window.show()`，避免恢复时白屏闪烁。
pub(super) fn tray_restore(webview: &Webview) {
    if let Err(error) = webview.with_webview(move |handle| unsafe {
        let controller = handle.controller();
        if let Ok(view) = controller
            .CoreWebView2()
            .and_then(|view| view.cast::<ICoreWebView2_19>())
        {
            if let Err(error) =
                view.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL)
            {
                tracing::warn!(%error, "webview2 SetMemoryUsageTargetLevel(NORMAL) failed");
            }
        }
        if let Err(error) = controller.SetIsVisible(true) {
            tracing::warn!(%error, "webview2 SetIsVisible(true) failed");
        }
    }) {
        tracing::warn!(%error, "schedule webview2 tray_restore failed");
    }
}

/// tauri-build 把 `icons/icon.ico`（16–256 px 多尺寸）嵌进 exe 时用的资源 ID。
const APP_ICON_RESOURCE: u16 = 32512;
const MAIN_WINDOW_SUBCLASS_ID: usize = 0x5252_5353;

/// `tao` 的无边框 `WM_NCCALCSIZE` 处理没有检查 `IsIconic`：最小化/还原过渡时它仍按常规或最大化
/// 窗口改写 `NCCALCSIZE_PARAMS.rgrc[0]` 并返回 0，导致 Windows DWM 动画期间丢掉子 WebView2 合成层、
/// 整窗露出底层宿主 GDI 位图（白屏/纯色空白）。在最小化或折叠矩形上直接交给 `DefWindowProcW`，
/// 既保留无边框阴影、圆角与原生最小化动画，又彻底消除空白闪烁。
pub(super) fn prepare_main_window(window: &tauri::WebviewWindow) {
    use windows::Win32::UI::Shell::SetWindowSubclass;

    let Ok(hwnd) = window.hwnd() else { return };
    unsafe {
        if !SetWindowSubclass(hwnd, Some(main_window_subclass), MAIN_WINDOW_SUBCLASS_ID, 0)
            .as_bool()
        {
            tracing::warn!(
                error = %std::io::Error::last_os_error(),
                "SetWindowSubclass for main window failed"
            );
        }
    }
}

unsafe extern "system" fn main_window_subclass(
    hwnd: windows::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    id: usize,
    _data: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        DefWindowProcW, IsIconic, NCCALCSIZE_PARAMS, WM_NCCALCSIZE, WM_NCDESTROY,
    };

    unsafe {
        match msg {
            WM_NCCALCSIZE if wparam.0 != 0 && lparam.0 != 0 => {
                let rect = (*(lparam.0 as *const NCCALCSIZE_PARAMS)).rgrc[0];
                let collapsed =
                    rect.left <= -30_000 || rect.right <= rect.left || rect.bottom <= rect.top;
                if IsIconic(hwnd).as_bool() || collapsed {
                    DefWindowProcW(hwnd, msg, wparam, lparam)
                } else {
                    DefSubclassProc(hwnd, msg, wparam, lparam)
                }
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(hwnd, Some(main_window_subclass), id);
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            _ => DefSubclassProc(hwnd, msg, wparam, lparam),
        }
    }
}

/// 按窗口当前 DPI，从 exe 内嵌的多尺寸图标里取任务栏（大）与标题栏（小）两种尺寸，
/// 让系统用现成的那一层，而不是把 256 px 位图临时缩小。取不到时保留 Tauri 设的图标。
/// 窗口移到 DPI 不同的显示器时不重取；图标随主窗口存活到进程结束，不释放。
pub(super) fn window_icons(window: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::{HINSTANCE, LPARAM, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
    use windows::Win32::UI::WindowsAndMessaging::{
        ICON_BIG, ICON_SMALL, IMAGE_ICON, LR_DEFAULTCOLOR, LoadImageW, SM_CXICON, SM_CXSMICON,
        SendMessageW, WM_SETICON,
    };
    use windows::core::PCWSTR;

    let Ok(hwnd) = window.hwnd() else { return };
    let Ok(module) = (unsafe { GetModuleHandleW(PCWSTR::null()) }) else {
        return;
    };
    let instance = HINSTANCE(module.0);
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    for (kind, metric) in [(ICON_BIG, SM_CXICON), (ICON_SMALL, SM_CXSMICON)] {
        let size = unsafe { GetSystemMetricsForDpi(metric, dpi) };
        let name = PCWSTR(APP_ICON_RESOURCE as usize as *const u16);
        let Ok(icon) = (unsafe {
            LoadImageW(
                Some(instance),
                name,
                IMAGE_ICON,
                size,
                size,
                LR_DEFAULTCOLOR,
            )
        }) else {
            continue;
        };
        unsafe {
            SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(kind as usize)),
                Some(LPARAM(icon.0 as isize)),
            );
        }
    }
}
