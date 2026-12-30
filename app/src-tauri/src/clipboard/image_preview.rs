use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

/// 单次大屏预览允许携带的最大图片记录数。
pub const MAX_PREVIEW_ITEMS: usize = 200;
/// 独立大屏预览窗口 label。
pub const PREVIEW_WINDOW_LABEL: &str = "clipboard-image-preview";

/// 传递给大屏预览窗口的单张图片元信息（图片字节仍复用 `load_clipboard_assets` 按需读取）。
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewImageItem {
    pub id: i64,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub file_type: Option<String>,
    #[serde(default)]
    pub source_name: Option<String>,
    #[serde(default)]
    pub last_seen_at: Option<String>,
}

/// 大屏预览窗口当前状态快照。
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSnapshot {
    pub items: Vec<PreviewImageItem>,
    pub index: usize,
    pub revision: u64,
}

/// 保存大屏图片预览画廊的共享状态。
#[derive(Default)]
pub struct ImagePreviewState(Mutex<PreviewSnapshot>);

impl ImagePreviewState {
    fn replace(&self, items: Vec<PreviewImageItem>, index: usize) -> PreviewSnapshot {
        let mut guard = self.0.lock().unwrap();
        guard.revision += 1;
        guard.items = items;
        guard.index = index;
        guard.clone()
    }

    fn snapshot(&self) -> PreviewSnapshot {
        self.0.lock().unwrap().clone()
    }
}

/// 校验预览列表与当前下标，防止空列表、越界或非图片记录。
pub fn validate_preview_request(items: &[PreviewImageItem], index: usize) -> Result<(), String> {
    if items.is_empty() {
        return Err("没有可预览的图片".into());
    }
    if items.len() > MAX_PREVIEW_ITEMS {
        return Err(format!("单次最多预览 {MAX_PREVIEW_ITEMS} 张图片"));
    }
    if index >= items.len() {
        return Err("图片预览索引超出范围".into());
    }
    for item in items {
        if item.id <= 0 {
            return Err("图片记录 ID 无效".into());
        }
        let is_image = item.kind == "image"
            || (item.kind == "file" && item.file_type.as_deref() == Some("image"));
        if !is_image {
            return Err("仅支持预览剪贴板图片记录".into());
        }
    }
    Ok(())
}

/// 在给定显示器可用区域 `(left, top, width, height)`（逻辑像素）内居中计算大屏预览窗口矩形。
pub fn compute_preview_bounds((left, top, avail_w, avail_h): (f64, f64, f64, f64)) -> (f64, f64, f64, f64) {
    let safe_w = avail_w.max(360.0);
    let safe_h = avail_h.max(260.0);
    let max_w = (safe_w - 32.0).max(360.0).min(1680.0);
    let max_h = (safe_h - 32.0).max(260.0).min(1080.0);
    let width = (safe_w * 0.88).clamp(560.0_f64.min(max_w), max_w).round();
    let height = (safe_h * 0.88).clamp(400.0_f64.min(max_h), max_h).round();
    let x = (left + (safe_w - width) / 2.0).round();
    let y = (top + (safe_h - height) / 2.0).round();
    (x, y, width, height)
}

#[cfg(target_os = "macos")]
fn active_screen_visible_frame() -> Option<(f64, f64, f64, f64)> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSEvent, NSScreen};
    let mtm = MainThreadMarker::new()?;
    let screens = NSScreen::screens(mtm);
    let mouse = NSEvent::mouseLocation();
    let primary_height = screens.firstObject()?.frame().size.height;
    let target = screens
        .iter()
        .find(|screen| {
            let f = screen.frame();
            mouse.x >= f.origin.x
                && mouse.x < f.origin.x + f.size.width
                && mouse.y >= f.origin.y
                && mouse.y < f.origin.y + f.size.height
        })
        .or_else(|| screens.firstObject())?;
    let v = target.visibleFrame();
    let top = primary_height - (v.origin.y + v.size.height);
    Some((v.origin.x, top, v.size.width, v.size.height))
}

#[cfg(not(target_os = "macos"))]
fn active_screen_visible_frame() -> Option<(f64, f64, f64, f64)> {
    None
}

#[cfg(target_os = "macos")]
thread_local! {
    static MAGNIFY_MONITOR: std::cell::RefCell<Option<objc2::rc::Retained<objc2::runtime::AnyObject>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(target_os = "macos")]
fn remove_magnify_monitor() {
    MAGNIFY_MONITOR.with(|slot| {
        if let Some(monitor) = slot.borrow_mut().take() {
            unsafe { objc2_app_kit::NSEvent::removeMonitor(&monitor) };
        }
    });
}

/// 监听当前大屏预览窗口的 macOS 原生双指捏合（Magnify）与智能缩放（SmartMagnify）事件，
/// 直接转发给前端控制图片缩放，避免 WKWebView 吞掉手势或整页缩放。
#[cfg(target_os = "macos")]
fn install_magnify_monitor(window: &tauri::WebviewWindow) {
    use block2::RcBlock;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventType, NSWindow};
    use std::ptr::NonNull;

    remove_magnify_monitor();
    // 禁止 WKWebView 自己吞掉双指缩放做整页放大，统一交给图片舞台精确控制。
    let _ = window.with_webview(|webview| unsafe {
        let wk = webview.inner().cast::<objc2_web_kit::WKWebView>();
        if let Some(wk_ref) = wk.as_ref() {
            wk_ref.setAllowsMagnification(false);
        }
    });
    let target_window = window.clone();
    let mask = NSEventMask::Magnify | NSEventMask::SmartMagnify;
    let handler = RcBlock::new(move |event_ptr: NonNull<NSEvent>| -> *mut NSEvent {
        let event = unsafe { event_ptr.as_ref() };
        if !target_window.is_visible().unwrap_or(false) {
            return event_ptr.as_ptr();
        }
        // 实时读取窗口编号，避免窗口在 show() 之前或隐藏恢复后编号变化导致手势被过滤。
        let Ok(raw) = target_window.ns_window() else {
            return event_ptr.as_ptr();
        };
        let target_number = unsafe { (&*raw.cast::<NSWindow>()).windowNumber() };
        if target_number <= 0 || event.windowNumber() != target_number {
            return event_ptr.as_ptr();
        }
        match event.r#type() {
            NSEventType::Magnify => {
                let delta = event.magnification();
                if delta.is_finite() && delta.abs() > 0.0001 {
                    let _ = target_window.eval(format!(
                        "window.dispatchEvent(new CustomEvent('flowhub:native-magnify',{{detail:{{magnification:{delta}}}}}))"
                    ));
                }
                std::ptr::null_mut()
            }
            NSEventType::SmartMagnify => {
                let _ = target_window.eval(
                    "window.dispatchEvent(new CustomEvent('flowhub:native-smart-magnify'))",
                );
                std::ptr::null_mut()
            }
            _ => event_ptr.as_ptr(),
        }
    });
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &handler) };
    MAGNIFY_MONITOR.with(|slot| *slot.borrow_mut() = monitor);
}

#[cfg(not(target_os = "macos"))]
fn install_magnify_monitor(_window: &tauri::WebviewWindow) {}

#[cfg(not(target_os = "macos"))]
fn remove_magnify_monitor() {}

fn position_preview_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    let bounds = active_screen_visible_frame()
        .or_else(|| {
            window.current_monitor().ok().flatten().map(|monitor| {
                let scale = monitor.scale_factor();
                let pos = monitor.position();
                let size = monitor.size();
                (
                    pos.x as f64 / scale,
                    pos.y as f64 / scale,
                    size.width as f64 / scale,
                    size.height as f64 / scale,
                )
            })
        })
        .map(compute_preview_bounds);
    if let Some((x, y, width, height)) = bounds {
        window
            .set_size(tauri::LogicalSize::new(width, height))
            .map_err(|error| error.to_string())?;
        window
            .set_position(tauri::LogicalPosition::new(x, y))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// 打开或更新独立大屏图片预览窗口。
#[tauri::command]
pub async fn open_clipboard_image_preview(
    app: tauri::AppHandle,
    items: Vec<PreviewImageItem>,
    index: usize,
) -> Result<PreviewSnapshot, String> {
    validate_preview_request(&items, index)?;
    let snapshot = app
        .state::<ImagePreviewState>()
        .replace(items, index);
    let handle = app.clone();
    let payload = snapshot.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = (|| -> Result<(), String> {
            if let Some(window) = handle.get_webview_window(PREVIEW_WINDOW_LABEL) {
                let _ = position_preview_window(&window);
                window
                    .emit("flowhub:image-preview-updated", &payload)
                    .map_err(|error| error.to_string())?;
                window.show().map_err(|error| error.to_string())?;
                if window.is_minimized().unwrap_or(false) {
                    window.unminimize().map_err(|error| error.to_string())?;
                }
                window.set_focus().map_err(|error| error.to_string())?;
                install_magnify_monitor(&window);
                return Ok(());
            }
            let (init_x, init_y, init_w, init_h) = active_screen_visible_frame()
                .map(compute_preview_bounds)
                .unwrap_or((120.0, 80.0, 1280.0, 820.0));
            let window = WebviewWindowBuilder::new(
                &handle,
                PREVIEW_WINDOW_LABEL,
                WebviewUrl::App("clipboard-image-preview.html".into()),
            )
            .title("图片预览 · FlowHub")
            .decorations(false)
            .transparent(true)
            .shadow(true)
            .resizable(true)
            .min_inner_size(560.0, 400.0)
            .inner_size(init_w, init_h)
            .position(init_x, init_y)
            .always_on_top(true)
            .visible(false)
            .build()
            .map_err(|error| error.to_string())?;
            let _ = position_preview_window(&window);
            let close_window = window.clone();
            window.on_window_event(move |event| {
                match event {
                    // 拦截系统关闭动作改为隐藏，复用 WebView 消除冷启动卡顿与销毁竞态。
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        let _ = close_window.hide();
                    }
                    tauri::WindowEvent::Destroyed => {
                        remove_magnify_monitor();
                    }
                    _ => {}
                }
            });
            window.show().map_err(|error| error.to_string())?;
            window.set_focus().map_err(|error| error.to_string())?;
            install_magnify_monitor(&window);
            Ok(())
        })();
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    rx.await.map_err(|_| "打开图片预览窗口中断")??;
    Ok(snapshot)
}

/// 懒预热大屏图片预览隐藏窗口（仅在尚未创建时后台构建，不抢焦点、不显示）。
#[tauri::command]
pub fn warm_clipboard_image_preview(app: tauri::AppHandle) -> Result<(), String> {
    if app.get_webview_window(PREVIEW_WINDOW_LABEL).is_some() {
        return Ok(());
    }
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if handle.get_webview_window(PREVIEW_WINDOW_LABEL).is_some() {
            return;
        }
        let (init_x, init_y, init_w, init_h) = active_screen_visible_frame()
            .map(compute_preview_bounds)
            .unwrap_or((120.0, 80.0, 1280.0, 820.0));
        if let Ok(window) = WebviewWindowBuilder::new(
            &handle,
            PREVIEW_WINDOW_LABEL,
            WebviewUrl::App("clipboard-image-preview.html".into()),
        )
        .title("图片预览 · FlowHub")
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .resizable(true)
        .min_inner_size(560.0, 400.0)
        .inner_size(init_w, init_h)
        .position(init_x, init_y)
        .always_on_top(true)
        .visible(false)
        .build()
        {
            let _ = position_preview_window(&window);
            let close_window = window.clone();
            window.on_window_event(move |event| match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = close_window.hide();
                }
                tauri::WindowEvent::Destroyed => {
                    remove_magnify_monitor();
                }
                _ => {}
            });
            install_magnify_monitor(&window);
        }
    })
    .map_err(|error| error.to_string())
}

/// 读取当前大屏图片预览窗口的状态快照。
#[tauri::command]
pub fn get_clipboard_image_preview(app: tauri::AppHandle) -> Result<PreviewSnapshot, String> {
    Ok(app.state::<ImagePreviewState>().snapshot())
}

/// 关闭大屏图片预览窗口，并在主搜索窗口可见时将焦点还回搜索框。
#[tauri::command]
pub fn close_clipboard_image_preview(app: tauri::AppHandle) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window(PREVIEW_WINDOW_LABEL) {
            remove_magnify_monitor();
            let _ = window.hide();
        }
        if let Some(main) = handle.get_webview_window("main") {
            if main.is_visible().unwrap_or(false) {
                let _ = main.set_focus();
            }
        }
    })
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: i64, kind: &str, file_type: Option<&str>) -> PreviewImageItem {
        PreviewImageItem {
            id,
            title: format!("img-{id}"),
            kind: kind.to_string(),
            file_type: file_type.map(str::to_string),
            source_name: None,
            last_seen_at: None,
        }
    }

    #[test]
    fn validates_preview_request_items_and_bounds() {
        assert!(validate_preview_request(&[], 0).is_err());
        let valid = vec![
            sample(1, "image", None),
            sample(2, "file", Some("image")),
        ];
        assert!(validate_preview_request(&valid, 0).is_ok());
        assert!(validate_preview_request(&valid, 1).is_ok());
        assert!(validate_preview_request(&valid, 2).is_err());
        assert!(validate_preview_request(&[sample(0, "image", None)], 0).is_err());
        assert!(validate_preview_request(&[sample(3, "text", None)], 0).is_err());
        assert!(validate_preview_request(&[sample(4, "file", Some("pdf"))], 0).is_err());
        let too_many: Vec<_> = (1..=MAX_PREVIEW_ITEMS as i64 + 1)
            .map(|id| sample(id, "image", None))
            .collect();
        assert!(validate_preview_request(&too_many, 0).is_err());
    }

    #[test]
    fn computes_centered_bounds_within_monitor_limits() {
        let (x, y, w, h) = compute_preview_bounds((0.0, 25.0, 1512.0, 957.0));
        assert!(w > 1200.0 && w <= 1512.0);
        assert!(h > 780.0 && h <= 957.0);
        assert!((x - (1512.0 - w) / 2.0).abs() <= 1.0);
        assert!((y - (25.0 + (957.0 - h) / 2.0)).abs() <= 1.0);
        // 超大 5K 屏限制最大尺寸
        let (_, _, big_w, big_h) = compute_preview_bounds((0.0, 0.0, 3840.0, 2160.0));
        assert_eq!((big_w, big_h), (1680.0, 1080.0));
        // 小屏幕不会溢出
        let (sx, sy, sw, sh) = compute_preview_bounds((0.0, 0.0, 640.0, 480.0));
        assert!(sx >= 0.0 && sy >= 0.0 && sw <= 640.0 && sh <= 480.0);
    }
}
