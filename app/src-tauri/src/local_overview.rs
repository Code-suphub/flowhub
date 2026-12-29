//! Local desktop controls and read-only resource summaries.
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

#[cfg(target_os = "macos")]
#[path = "local_overview/macos.rs"]
mod macos;
#[path = "local_overview/audio.rs"]
mod audio;

const WINDOW: &str = "local-overview";
pub(crate) const CARD_ID: &str = "builtin:local-overview";
const RESOURCE_MONITOR: &str = "resource-monitor";

pub(crate) fn open(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(WINDOW) {
        window.show().map_err(|e| e.to_string())?;
        if window.is_minimized().unwrap_or(false) {
            window.unminimize().map_err(|e| e.to_string())?;
        }
        return window.set_focus().map_err(|e| e.to_string());
    }
    let builder = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("local-overview.html".into()))
        .title("FlowHub · 本机概览")
        .inner_size(820., 600.)
        .min_inner_size(360., 320.)
        .center();
    #[cfg(target_os = "macos")]
    let builder = builder.transparent(true);
    builder.build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

async fn on_main<T: Send + 'static>(
    app: &AppHandle,
    operation: impl FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = send.send(operation(&handle));
    })
    .map_err(|e| e.to_string())?;
    receive
        .await
        .map_err(|_| "本机概览窗口操作中断".to_string())?
}

pub(crate) async fn show(app: &AppHandle) -> Result<(), String> {
    on_main(app, open).await
}

/// 在应用启动时注册后台输出音量上限监听，无需打开本机概览窗口即可实时拦截。
pub(crate) fn start_audio_guard(app: &AppHandle) {
    let dir = app.state::<crate::AppState>().storage_dir();
    audio::start_guard(&dir);
}

#[tauri::command]
pub(crate) async fn local_overview_api(
    window: WebviewWindow,
    app: AppHandle,
    action: String,
    position: Option<String>,
    auto_hide: Option<bool>,
    display_id: Option<u32>,
    metric: Option<String>,
    kind: Option<String>,
    device_id: Option<u32>,
    device_uid: Option<String>,
    volume: Option<f32>,
    volume_limit: Option<u8>,
    mode: Option<String>,
    muted: Option<bool>,
    board_id: Option<String>,
    card_id: Option<String>,
) -> Result<Value, String> {
    if action == "open" && matches!(window.label(), "settings" | "plugin-panel") {
        show(&app).await?;
        return Ok(Value::Null);
    }
    let canvas_source = match window.label() {
        WINDOW => None,
        "plugin-canvas" if matches!(action.as_str(), "desktop" | "resources" | "trends" | "audio") => None,
        "plugin-canvas" => {
            let source = board_id.zip(card_id).ok_or("本机概览组件来源无效")?;
            crate::plugin::canvas::validate_overview_action(&app, &source.0, &source.1)?;
            Some(source)
        }
        _ => return Err("本机概览来源无效".into()),
    };
    let storage_dir = || app.state::<crate::AppState>().storage_dir();
    match action.as_str() {
        "audio" => {
            let dir = storage_dir();
            tauri::async_runtime::spawn_blocking(move || audio::snapshot(&dir))
                .await
                .map_err(|e| e.to_string())?
        }
        "setAudioDevice" => {
            let dir = storage_dir();
            let target_kind = audio::AudioKind::parse(kind.as_deref().unwrap_or_default())?;
            let id = device_id.ok_or("请选择音频设备")?;
            tauri::async_runtime::spawn_blocking(move || audio::set_device(&dir, target_kind, id))
                .await
                .map_err(|e| e.to_string())?
        }
        "setAudioVolume" => {
            let dir = storage_dir();
            let target_kind = audio::AudioKind::parse(kind.as_deref().unwrap_or_default())?;
            let level = volume.ok_or("请提供目标音量")?;
            tauri::async_runtime::spawn_blocking(move || audio::set_volume(&dir, target_kind, level))
                .await
                .map_err(|e| e.to_string())?
        }
        "setAudioVolumeLimit" => {
            let dir = storage_dir();
            let uid = device_uid.ok_or("请提供音频设备标识")?;
            let hfp = audio::parse_limit_mode(mode.as_deref())?;
            tauri::async_runtime::spawn_blocking(move || audio::set_volume_limit(&dir, &uid, volume_limit, hfp))
                .await
                .map_err(|e| e.to_string())?
        }
        "setAudioMute" => {
            let dir = storage_dir();
            let target_kind = audio::AudioKind::parse(kind.as_deref().unwrap_or_default())?;
            let target_muted = muted.ok_or("请提供静音状态")?;
            tauri::async_runtime::spawn_blocking(move || audio::set_mute(&dir, target_kind, target_muted))
                .await
                .map_err(|e| e.to_string())?
        }
        "clearAudioEvents" => {
            let dir = storage_dir();
            tauri::async_runtime::spawn_blocking(move || audio::clear_events(&dir))
                .await
                .map_err(|e| e.to_string())?
        }
        "open" if canvas_source.is_some() => {
            show(&app).await?;
            Ok(Value::Null)
        }
        #[cfg(target_os = "macos")]
        "desktop" => {
            let value = on_main(&app, |_| macos::desktop()).await?;
            let dir = storage_dir();
            let snapshot = value.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || audio::record_dock_snapshot(&dir, &snapshot)).await;
            Ok(value)
        }
        #[cfg(target_os = "macos")]
        "setDock" => {
            let result = tauri::async_runtime::spawn_blocking(move || macos::set_dock(position.as_deref(), auto_hide))
                .await
                .map_err(|e| e.to_string())?;
            if let Ok(value) = on_main(&app, |_| macos::desktop()).await {
                let dir = storage_dir();
                let _ = tauri::async_runtime::spawn_blocking(move || audio::record_dock_snapshot(&dir, &value)).await;
            }
            result
        }
        #[cfg(target_os = "macos")]
        "moveDock" => {
            let display = display_id.ok_or("请选择目标显示器")?;
            let already_there = on_main(&app, move |_| {
                if macos::dock_is_on(display)? {
                    return Ok(true);
                }
                macos::authorize_dock_move(display)?;
                Ok(false)
            })
            .await?;
            if already_there {
                return Ok(Value::Null);
            }
            let gesture = tauri::async_runtime::spawn_blocking(move || macos::move_dock(display))
                .await
                .map_err(|e| e.to_string())?;
            // A visible move may complete shortly before the pointer guard
            // notices new input. Check the actual target before reporting failure.
            if gesture.is_err() && on_main(&app, move |_| macos::dock_is_on(display)).await? {
                return Ok(Value::Null);
            }
            let auto_hide = gesture?;
            for _ in 0..8 {
                if on_main(&app, move |_| macos::dock_is_on(display)).await? {
                    return Ok(Value::Null);
                }
                tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            }
            if auto_hide {
                return Ok(json!({"warning":"已触发切换。Dock 自动隐藏，暂无法确认所在屏幕。"}));
            }
            Err("暂未确认 Dock 已移到所选屏幕。".into())
        }
        "trends" => app.state::<crate::plugin::runtime::Runtime>().overview_trends().await,
        "resources" => {
            let runtime = app.state::<crate::plugin::runtime::Runtime>();
            let data = runtime.status_snapshot(RESOURCE_MONITOR).await?;
            let history = runtime
                .widget(RESOURCE_MONITOR)
                .is_ok_and(|definition| !definition.detail.is_empty());
            Ok(
                json!({"at":data["at"],"stale":data["stale"],"error":data["error"],
                "system":data["system"],"history":history}),
            )
        }
        "history" => {
            crate::plugin::canvas::open_system_history(
                app,
                metric.as_deref().unwrap_or_default(),
                canvas_source,
            )
            .await?;
            Ok(Value::Null)
        }
        "openMonitor" => {
            on_main(&app, |app| {
                crate::plugin_workspace::select(app, "plugin:resource-monitor", false)
            })
            .await?;
            Ok(Value::Null)
        }
        _ => Err("本机概览操作不可用".into()),
    }
}
