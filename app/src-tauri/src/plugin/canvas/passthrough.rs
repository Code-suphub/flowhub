use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::Manager;
#[cfg(target_os = "macos")]
use std::sync::Arc;
#[cfg(target_os = "macos")]
use tokio::sync::Notify;

/// 交互热区外扩容差（逻辑像素），避免贴着卡片边缘拖动或缩放时误穿透。
pub(super) const EDGE_PADDING: f64 = 4.0;
/// 单个画布允许上报的交互矩形上限，避免异常快照造成额外开销。
pub(super) const MAX_RECTS: usize = 128;

/// 窗口视口坐标系（左上角为原点，逻辑像素）下的矩形区域。
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
pub(super) struct HitRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl HitRect {
    fn valid(self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width > 0.0
            && self.height > 0.0
    }

    fn contains_with_padding(self, (px, py): (f64, f64), padding: f64) -> bool {
        if !self.valid() {
            return false;
        }
        px >= self.x - padding
            && py >= self.y - padding
            && px < self.x + self.width + padding
            && py < self.y + self.height + padding
    }
}

/// 前端同步的交互区域快照。
/// `blocked` 为 `true` 时整窗接收鼠标事件（拖拽、调整大小、菜单、弹窗等）；
/// 为 `false` 时仅 `rects` 及其边缘容差范围内接收鼠标事件，其余空白区域穿透。
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub(super) struct InteractiveState {
    pub blocked: bool,
    pub rects: Vec<HitRect>,
}

impl InteractiveState {
    pub(super) fn validate(&self) -> Result<(), String> {
        if self.rects.len() > MAX_RECTS {
            return Err("交互区域数量超出上限".into());
        }
        if self.rects.iter().any(|rect| {
            !rect.x.is_finite()
                || !rect.y.is_finite()
                || !rect.width.is_finite()
                || !rect.height.is_finite()
                || rect.width < 0.0
                || rect.height < 0.0
        }) {
            return Err("交互区域坐标无效".into());
        }
        Ok(())
    }
}

/// 判断给定视口坐标是否应忽略鼠标事件（点击穿透至下层窗口）。
/// 保守策略：坐标无效、处于阻塞状态、无交互区域或光标不在视口内时均返回 `false`。
#[cfg(any(target_os = "macos", test))]
pub(super) fn should_ignore_cursor(
    point: (f64, f64),
    viewport: (f64, f64),
    state: &InteractiveState,
) -> bool {
    let (px, py) = point;
    let (vw, vh) = viewport;
    if !px.is_finite() || !py.is_finite() || !vw.is_finite() || !vh.is_finite() {
        return false;
    }
    if state.blocked || state.rects.is_empty() || vw <= 0.0 || vh <= 0.0 {
        return false;
    }
    if px < 0.0 || py < 0.0 || px >= vw || py >= vh {
        return false;
    }
    !state
        .rects
        .iter()
        .any(|rect| rect.contains_with_padding(point, EDGE_PADDING))
}

struct Inner {
    epoch: Option<u64>,
    state: InteractiveState,
    last_ignored: Option<bool>,
}

pub(super) struct Store {
    inner: Mutex<Inner>,
    #[cfg(target_os = "macos")]
    notify: Arc<Notify>,
}

impl Default for Store {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner {
                epoch: None,
                state: InteractiveState::default(),
                last_ignored: None,
            }),
            #[cfg(target_os = "macos")]
            notify: Arc::new(Notify::new()),
        }
    }
}

impl Store {
    pub(super) fn begin(&self, epoch: u64) {
        let mut inner = self.inner.lock().unwrap();
        inner.epoch = Some(epoch);
        inner.state = InteractiveState::default();
        inner.last_ignored = None;
    }

    pub(super) fn end(&self, epoch: u64) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if inner.epoch != Some(epoch) {
            return false;
        }
        inner.epoch = None;
        inner.state = InteractiveState::default();
        inner.last_ignored = None;
        #[cfg(target_os = "macos")]
        self.notify.notify_waiters();
        true
    }

    pub(super) fn set_state(&self, next: InteractiveState) {
        let mut inner = self.inner.lock().unwrap();
        inner.state = next;
        #[cfg(target_os = "macos")]
        self.notify.notify_waiters();
    }

    #[cfg(target_os = "macos")]
    fn is_epoch(&self, epoch: u64) -> bool {
        self.inner.lock().unwrap().epoch == Some(epoch)
    }

    #[cfg(target_os = "macos")]
    fn snapshot(&self) -> (Option<u64>, InteractiveState) {
        let inner = self.inner.lock().unwrap();
        (inner.epoch, inner.state.clone())
    }

    #[cfg(target_os = "macos")]
    fn take_transition(&self, epoch: u64, ignored: bool) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if inner.epoch != Some(epoch) || inner.last_ignored == Some(ignored) {
            return false;
        }
        inner.last_ignored = Some(ignored);
        true
    }

    #[cfg(target_os = "macos")]
    fn clear_ignored(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.last_ignored = Some(false);
    }

    #[cfg(target_os = "macos")]
    pub(super) fn wake(&self) {
        self.notify.notify_waiters();
    }
}

/// 在窗口生命周期变化时唤醒穿透检测循环（非 macOS 下为空操作）。
pub(super) fn wake(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    app.state::<super::State>().passthrough.wake();
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// 在主线程上执行一次命中测试并按需更新 `NSWindow.ignoresMouseEvents`。
#[cfg(target_os = "macos")]
fn sync_on_main(app: &tauri::AppHandle, window: &tauri::WebviewWindow, epoch: u64) {
    let state = app.state::<super::State>();
    let (current_epoch, interactive) = state.passthrough.snapshot();
    if current_epoch != Some(epoch) {
        return;
    }
    let active = state.lifecycle.snapshot().active;
    if !active || interactive.blocked || interactive.rects.is_empty() {
        if state.passthrough.take_transition(epoch, false) {
            if let Ok(native) = super::native_window(window) {
                native.setIgnoresMouseEvents(false);
            }
        }
        return;
    }
    let (tx, rx) = std::sync::mpsc::sync_channel::<Option<bool>>(1);
    let interactive_for_view = interactive;
    if window
        .with_webview(move |webview| {
            let ignored = unsafe {
                let native = &*webview.ns_window().cast::<objc2_app_kit::NSWindow>();
                let view = &*webview.inner().cast::<objc2_app_kit::NSView>();
                let point =
                    view.convertPoint_fromView(native.mouseLocationOutsideOfEventStream(), None);
                let bounds = view.bounds();
                let local = super::viewport_point(
                    point.x,
                    point.y,
                    bounds.origin.x,
                    bounds.origin.y,
                    bounds.size.height,
                    view.isFlipped(),
                );
                let viewport = (bounds.size.width, bounds.size.height);
                should_ignore_cursor(local, viewport, &interactive_for_view)
            };
            let _ = tx.send(Some(ignored));
        })
        .is_err()
    {
        return;
    }
    let Some(Some(ignored)) = rx.try_recv().ok() else {
        return;
    };
    if state.passthrough.take_transition(epoch, ignored) {
        if let Ok(native) = super::native_window(window) {
            native.setIgnoresMouseEvents(ignored);
        }
    }
}

/// 强制恢复窗口接收鼠标事件（例如主动聚焦打开桌面组件窗口时）。
pub(super) fn reset(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(native) = super::native_window(window) {
            native.setIgnoresMouseEvents(false);
        }
        app.state::<super::State>().passthrough.clear_ignored();
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, window);
}

/// 接收前端上报的交互区域并在当前窗口上立即同步一次穿透状态。
pub(super) fn update(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    next: InteractiveState,
) -> Result<(), String> {
    next.validate()?;
    let state = app.state::<super::State>();
    state.passthrough.set_state(next);
    #[cfg(target_os = "macos")]
    {
        let epoch = state.passthrough.snapshot().0;
        if let Some(epoch) = epoch {
            let target = window.clone();
            super::compact::on_main(app, move |app| {
                sync_on_main(app, &target, epoch);
                Ok(())
            })?;
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
    Ok(())
}

/// 启动与当前画布窗口生命周期绑定的点击穿透检测循环。
pub(super) fn install(app: &tauri::AppHandle, epoch: u64) {
    let state = app.state::<super::State>();
    state.passthrough.begin(epoch);
    #[cfg(target_os = "macos")]
    {
        let notify = state.passthrough.notify.clone();
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                let (is_active, should_poll) = {
                    let state = handle.state::<super::State>();
                    if !state.passthrough.is_epoch(epoch) {
                        return;
                    }
                    let (_, interactive) = state.passthrough.snapshot();
                    let active = state.lifecycle.snapshot().active;
                    (
                        active,
                        active && !interactive.blocked && !interactive.rects.is_empty(),
                    )
                };
                if !should_poll {
                    if !is_active {
                        // 窗口隐藏、最小化或被完全遮挡时等待生命周期唤醒，避免空转。
                        notify.notified().await;
                    } else {
                        // 处于阻塞交互或无区域状态时，先确保窗口不穿透，再等待状态变更。
                        let app_for_main = handle.clone();
                        let _ = handle.run_on_main_thread(move || {
                            if let Some(window) = app_for_main.get_webview_window("plugin-canvas") {
                                sync_on_main(&app_for_main, &window, epoch);
                            }
                        });
                        notify.notified().await;
                    }
                    continue;
                }
                let app_for_main = handle.clone();
                let (tx, rx) = tokio::sync::oneshot::channel();
                if handle
                    .run_on_main_thread(move || {
                        if let Some(window) = app_for_main.get_webview_window("plugin-canvas") {
                            sync_on_main(&app_for_main, &window, epoch);
                        }
                        let _ = tx.send(());
                    })
                    .is_err()
                {
                    return;
                }
                let _ = rx.await;
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_millis(30)) => {}
                    _ = notify.notified() => {}
                }
            }
        });
    }
}

pub(super) fn destroy(app: &tauri::AppHandle, epoch: u64) {
    let _ = app.state::<super::State>().passthrough.end(epoch);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(x: f64, y: f64, width: f64, height: f64) -> HitRect {
        HitRect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn cursor_in_gap_passes_through_while_cards_and_toolbar_block() {
        let state = InteractiveState {
            blocked: false,
            rects: vec![
                card(16.0, 16.0, 420.0, 44.0),  // 顶部工具栏
                card(16.0, 72.0, 320.0, 200.0), // 左侧卡片
                card(368.0, 72.0, 320.0, 200.0), // 右侧卡片
            ],
        };
        let viewport = (1040.0, 720.0);
        // 卡片与工具栏内部不穿透
        assert!(!should_ignore_cursor((100.0, 36.0), viewport, &state));
        assert!(!should_ignore_cursor((150.0, 150.0), viewport, &state));
        assert!(!should_ignore_cursor((500.0, 150.0), viewport, &state));
        // 卡片边缘容差范围内不穿透
        assert!(!should_ignore_cursor((339.0, 150.0), viewport, &state));
        assert!(!should_ignore_cursor((365.0, 150.0), viewport, &state));
        // 卡片间空白间隙与工具栏右侧空白区域穿透
        assert!(should_ignore_cursor((352.0, 150.0), viewport, &state));
        assert!(should_ignore_cursor((600.0, 36.0), viewport, &state));
        assert!(should_ignore_cursor((900.0, 500.0), viewport, &state));
    }

    #[test]
    fn blocked_empty_invalid_or_out_of_bounds_never_passes_through() {
        let rects = vec![card(16.0, 72.0, 200.0, 150.0)];
        let viewport = (800.0, 600.0);
        // 阻塞状态（拖拽、菜单、弹窗）
        assert!(!should_ignore_cursor(
            (500.0, 400.0),
            viewport,
            &InteractiveState {
                blocked: true,
                rects: rects.clone(),
            }
        ));
        // 无矩形列表（保守不穿透）
        assert!(!should_ignore_cursor(
            (500.0, 400.0),
            viewport,
            &InteractiveState {
                blocked: false,
                rects: vec![],
            }
        ));
        let state = InteractiveState {
            blocked: false,
            rects,
        };
        // 视口外与非法坐标
        assert!(!should_ignore_cursor((-1.0, 100.0), viewport, &state));
        assert!(!should_ignore_cursor((800.0, 100.0), viewport, &state));
        assert!(!should_ignore_cursor((f64::NAN, 100.0), viewport, &state));
    }

    #[test]
    fn validate_rejects_excessive_or_non_finite_rects() {
        let too_many = InteractiveState {
            blocked: false,
            rects: (0..=MAX_RECTS).map(|i| card(i as f64, 0.0, 10.0, 10.0)).collect(),
        };
        assert!(too_many.validate().is_err());
        let negative_width = InteractiveState {
            blocked: false,
            rects: vec![card(0.0, 0.0, -10.0, 10.0)],
        };
        assert!(negative_width.validate().is_err());
        let ok = InteractiveState {
            blocked: false,
            rects: vec![card(16.0, 16.0, 100.0, 40.0)],
        };
        assert!(ok.validate().is_ok());
    }
}
