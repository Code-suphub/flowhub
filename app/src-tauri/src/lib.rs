mod menu_bar;
mod storage;
use menu_bar::{apply_menu_bar, apply_menu_bar_organizer, config_flag};
use storage::{
    configured_path, ensure_object_path, hydrated_config, initialize_state, read_json,
    write_json_atomic,
};
mod config_history;
mod config_save;
mod config_transfer;
mod settings_navigation;
mod web_open;
mod web_probe;
mod launcher;
mod shortcut;
mod application_index;
#[cfg(target_os = "macos")]
mod macos;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Write},
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering as AtomicOrdering},
        Arc, Mutex, RwLock,
    },
    time::{Duration, Instant, UNIX_EPOCH},
};
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
#[cfg(target_os = "macos")]
use tauri_nspanel::{
    tauri_panel, ManagerExt as PanelManagerExt, PanelLevel,
    WebviewWindowExt,
};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

mod clipboard;
#[cfg(all(test, feature = "custom-protocol"))]
mod desktop_security;
mod diagnostics;
mod local_overview;
mod network;
mod plugin;
mod plugin_workspace;
mod updater;
#[cfg(feature = "ui-test")]
mod ui_test;
#[cfg(feature = "ui-test")]
pub use ui_test::run as run_ui_test;

#[cfg(target_os = "macos")]
tauri_panel! {
    panel!(FlowHubLauncherPanel {
        config: {
            can_become_key_window: true,
            can_become_main_window: false,
            is_floating_panel: true
        }
    })
}

const DEFAULT_CONFIG: &str = include_str!("../../../config.json");
static MAIN_VISIBILITY: Mutex<crate::launcher::visibility::Visibility> = Mutex::new(crate::launcher::visibility::Visibility::new());
#[tauri::command]
fn send_test_notification(app: tauri::AppHandle) -> Result<Value, String> {
    let config = hydrated_config(&app.state::<AppState>())?;
    if !config_flag(&config, "/core/notifications/enabled", true) {
        return Ok(json!({ "ok": false, "reason": "请先开启 FlowHub 应用通知" }));
    }
    app.notification()
        .builder()
        .title("FlowHub 通知已开启")
        .body("之后可在这里接收更新提醒。")
        .show()
        .map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true }))
}

#[derive(Clone)]
struct AppPaths {
    config_path: PathBuf,
    storage_dir: PathBuf,
    db_path: PathBuf,
}

#[cfg(target_os = "macos")]
fn mihomo_api(path: &str) -> Option<Value> {
    use std::os::unix::net::UnixStream;
    let entries = fs::read_dir("/tmp").ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("mihomo-party-") || !name.ends_with(".sock") {
            continue;
        }
        let Ok(mut stream) = UnixStream::connect(entry.path()) else {
            continue;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let request = format!("GET {path} HTTP/1.1\r\nHost: mihomo\r\nConnection: close\r\n\r\n");
        if stream.write_all(request.as_bytes()).is_err() {
            continue;
        }
        let mut bytes = Vec::new();
        if stream.read_to_end(&mut bytes).is_err() {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let Some(body) = text.split("\r\n\r\n").nth(1) else {
            continue;
        };
        if let Ok(value) = serde_json::from_str(body) {
            return Some(value);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn clash_rest_api(path: &str) -> Option<Value> {
    use std::net::TcpStream;
    for port in [9090_u16, 9097, 7897] {
        let Ok(mut stream) =
            TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(700))
        else {
            continue;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
        let request =
            format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        if stream.write_all(request.as_bytes()).is_err() {
            continue;
        }
        let mut bytes = Vec::new();
        if stream.read_to_end(&mut bytes).is_err() {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let Some(body) = text.split("\r\n\r\n").nth(1) else {
            continue;
        };
        if let Ok(value) = serde_json::from_str(body) {
            return Some(value);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn node_from_connections(payload: &Value) -> Option<Value> {
    let connections = payload.get("connections")?.as_array()?;
    let latest = connections
        .iter()
        .filter(|connection| {
            connection
                .pointer("/metadata/remoteDestination")
                .and_then(Value::as_str)
                .map(|value| !value.is_empty())
                .unwrap_or(false)
        })
        .max_by_key(|connection| {
            connection
                .get("start")
                .and_then(Value::as_str)
                .unwrap_or("")
        })?;
    let metadata = latest.get("metadata")?;
    Some(json!({
        "nodeName": latest.get("chains").and_then(Value::as_array).and_then(|chains| chains.first()).and_then(Value::as_str).unwrap_or(""),
        "remoteAddress": metadata.get("remoteDestination").and_then(Value::as_str).unwrap_or(""),
        "chains": latest.get("chains").cloned().unwrap_or_else(|| json!([])),
        "observedAt": latest.get("start").and_then(Value::as_str).unwrap_or("")
    }))
}

#[cfg(target_os = "macos")]
fn current_proxy_node(adapter: &str) -> Option<Value> {
    match adapter {
        "system" => None,
        "mihomo" => node_from_connections(&mihomo_api("/connections")?),
        "clash-rest" => node_from_connections(&clash_rest_api("/connections")?),
        _ => mihomo_api("/connections")
            .and_then(|payload| node_from_connections(&payload))
            .or_else(|| {
                clash_rest_api("/connections").and_then(|payload| node_from_connections(&payload))
            }),
    }
}

pub(crate) struct AppState {
    storage_access: RwLock<()>,
    config_save: Mutex<()>,
    root_dir: PathBuf,
    default_config_path: PathBuf,
    default_storage_dir: PathBuf,
    paths: RwLock<AppPaths>,
    application_index: RwLock<Vec<Value>>,
    application_index_path: PathBuf,
    application_fingerprint: Mutex<String>,
    application_icon_cache: Mutex<HashMap<String, String>>,
    application_icon_cache_dir: PathBuf,
}

impl AppState {
    fn paths(&self) -> AppPaths {
        self.paths
            .read()
            .expect("FlowHub paths lock poisoned")
            .clone()
    }

    pub(crate) fn storage_dir(&self) -> PathBuf {
        self.paths().storage_dir
    }
}

fn apply_autostart(app: &tauri::AppHandle, config: &Value) -> Value {
    let requested = config
        .pointer("/core/launchAtLogin")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if cfg!(debug_assertions) {
        return json!({ "launchAtLogin": requested, "applied": false, "reason": "开发模式不修改登录项" });
    }
    let result = if requested {
        app.autolaunch().enable()
    } else {
        app.autolaunch().disable()
    };
    match result {
        Ok(()) => json!({ "launchAtLogin": requested, "applied": true }),
        Err(error) => {
            json!({ "launchAtLogin": requested, "applied": false, "reason": error.to_string() })
        }
    }
}

#[tauri::command]
async fn get_config(app: tauri::AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || hydrated_config(&app.state::<AppState>()))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
fn save_config(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    mut config: Value,
) -> Result<Value, String> {
    let _save = state
        .config_save
        .lock()
        .map_err(|error| error.to_string())?;
    if !config.is_object() {
        return Ok(json!({ "ok": false, "reason": "配置必须是 JSON 对象" }));
    }
    let items = config
        .pointer("/plugins/web/settings/items")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| "网页插件配置缺少 items 数组".to_string())?;
    let target_storage = configured_path(
        &config,
        &["plugins", "clipboard", "settings", "storagePath"],
    )
    .unwrap_or_else(|| state.default_storage_dir.clone());
    if !target_storage.is_absolute() {
        return Ok(json!({ "ok": false, "reason": "剪贴板存放位置必须是绝对路径" }));
    }
    let target_config = configured_path(&config, &["core", "configPath"])
        .unwrap_or_else(|| state.default_config_path.clone());
    if !target_config.is_absolute() {
        return Ok(json!({ "ok": false, "reason": "配置文件位置必须是绝对路径" }));
    }
    let previous_config = hydrated_config(&state)?;
    let storage_changed = config_save::resolved_path(&target_storage)?
        != config_save::resolved_path(&state.paths().storage_dir)?;
    if storage_changed {
        if let Err(reason) = clipboard::stop_monitor(&app) {
            if let Err(resume_error) = clipboard::apply_config(&app, &previous_config) {
                return Err(format!("{reason}; 恢复剪贴板监控失败：{resume_error}"));
            }
            return Err(reason);
        }
    }
    let persisted =
        config_save::persist(&state, &mut config, &items, &target_storage, &target_config);
    let (storage_state, count, saved_items) = match persisted {
        Ok(state) => state,
        Err(reason) => {
            if storage_changed {
                if let Err(resume_error) = clipboard::apply_config(&app, &previous_config) {
                    return Ok(
                        json!({ "ok": false, "reason": format!("{reason}; 恢复剪贴板监控失败：{resume_error}") }),
                    );
                }
            }
            return Ok(json!({ "ok": false, "reason": reason }));
        }
    };

    let mut hydrated = config.clone();
    ensure_object_path(&mut hydrated, &["plugins", "web", "settings"])
        .expect("validated persisted settings")
        .insert("items".to_string(), Value::Array(saved_items));
    let integrations =
        config_save::IntegrationPlan::between(&previous_config, &hydrated, storage_changed);
    Ok(config_save::saved_response(
        &hydrated,
        storage_state,
        count,
        &integrations,
        |name| match name {
            "clipboard" => {
                clipboard::apply_config(&app, &config).map(|_| json!({ "applied": true }))
            }
            "hotkey" => Ok(register_hotkey(
                &app,
                hydrated
                    .pointer("/core/hotkey")
                    .and_then(Value::as_str)
                    .unwrap_or("Alt+Space"),
            )),
            "autostart" => Ok(apply_autostart(&app, &hydrated)),
            "menuBar" => apply_menu_bar(&app, &hydrated),
            "organizer" => Ok(apply_menu_bar_organizer(&app, &hydrated)),
            "broadcast" => app
                .emit("flowhub:config", json!({ "config": hydrated, "query": "" }))
                .map(|_| json!({ "applied": true }))
                .map_err(|error| error.to_string()),
            _ => unreachable!("unknown settings integration"),
        },
    ))
}

#[tauri::command]
async fn search_applications(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    query: String,
    limit: usize,
    offset: usize,
    include_icons: bool,
) -> Result<Vec<Value>, String> {
    application_index::check(&app);
    let keyword = query.trim().to_lowercase();
    let applications = state
        .application_index
        .read()
        .expect("application index lock poisoned")
        .clone();
    let mut selected: Vec<Value> = applications
        .iter()
        .filter(|application| {
            keyword.is_empty()
                || application
                    .get("hay")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .contains(&keyword)
        })
        .skip(offset)
        .take(limit.clamp(1, 100))
        .cloned()
        .collect();
    if include_icons {
        let paths: Vec<String> = selected
            .iter()
            .filter_map(|application| {
                application
                    .get("path")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .collect();
        let icons = application_icon_data_urls(&state, &paths);
        for application in &mut selected {
            let path = application
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("");
            if let Some(icon) = icons.get(path) {
                application
                    .as_object_mut()
                    .unwrap()
                    .insert("iconUrl".to_string(), Value::String(icon.clone()));
            }
        }
    }
    Ok(selected)
}

#[tauri::command]
async fn load_application_icons(
    app: tauri::AppHandle,
    paths: Vec<String>,
) -> HashMap<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        application_icon_data_urls(&state, &paths)
    })
    .await
    .unwrap_or_default()
}

/// Resolve native application icons once per path for both app search and usage cards.
/// Icon extraction invokes `osascript`, so keeping this cache in process avoids a
/// visible delay every time the launcher is shown or the query becomes empty.
pub(crate) fn application_icon_data_urls(
    state: &AppState,
    paths: &[String],
) -> HashMap<String, String> {
    let unique_paths: Vec<String> = paths
        .iter()
        .filter(|path| !path.trim().is_empty())
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if unique_paths.is_empty() {
        return HashMap::new();
    }

    let mut result = HashMap::new();
    {
        let cache = state
            .application_icon_cache
            .lock()
            .expect("application icon cache lock poisoned");
        for path in &unique_paths {
            if let Some(icon) = cache.get(path).filter(|icon| !icon.is_empty()) {
                result.insert(path.clone(), icon.clone());
            }
        }
    }

    let mut disk_loaded = HashMap::new();
    for path in unique_paths
        .iter()
        .filter(|path| !result.contains_key(*path))
    {
        let cache_path = application_icon_cache_path(state, path);
        if let Ok(bytes) = fs::read(cache_path) {
            if !bytes.is_empty() {
                disk_loaded.insert(
                    path.clone(),
                    format!("data:image/png;base64,{}", BASE64.encode(bytes)),
                );
            }
        }
    }
    if !disk_loaded.is_empty() {
        state
            .application_icon_cache
            .lock()
            .expect("application icon cache lock poisoned")
            .extend(disk_loaded.clone());
        result.extend(disk_loaded);
    }

    let missing: Vec<String> = unique_paths
        .iter()
        .filter(|path| !result.contains_key(*path))
        .cloned()
        .collect();
    if !missing.is_empty() {
        let resolved = clipboard::native_icon_data_urls(&missing);
        let mut cache_updates = HashMap::new();
        for path in missing {
            let icon = resolved.get(&path).cloned().unwrap_or_default();
            if let Some(encoded) = icon.strip_prefix("data:image/png;base64,") {
                if let Ok(bytes) = BASE64.decode(encoded) {
                    let _ = fs::write(application_icon_cache_path(state, &path), bytes);
                }
            }
            if !icon.is_empty() {
                result.insert(path.clone(), icon.clone());
            }
            cache_updates.insert(path, icon);
        }
        state
            .application_icon_cache
            .lock()
            .expect("application icon cache lock poisoned")
            .extend(cache_updates);
    }

    result
}

fn application_icon_cache_path(state: &AppState, application_path: &str) -> PathBuf {
    let modified = fs::metadata(application_path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_secs())
        .unwrap_or_default();
    let key = format!("{application_path}\0{modified}");
    let digest = format!("{:x}", Sha256::digest(key.as_bytes()));
    state
        .application_icon_cache_dir
        .join(format!("{digest}.png"))
}

pub(crate) fn hide_main(app: &tauri::AppHandle) {
    hide_main_with_return(app, true);
}

fn hide_main_with_return(app: &tauri::AppHandle, restore: bool) {
    MAIN_VISIBILITY.lock().unwrap().dismiss();
    #[cfg(target_os = "macos")]
    if let Err(error) = crate::macos::launcher_activation::hide(app, restore) {
        eprintln!("[flowhub-tauri] 收起启动器并交还焦点失败：{error}");
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    #[cfg(not(target_os = "macos"))]
    let _ = restore;
}

static LAUNCHER_PINNED: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn get_launcher_pinned() -> bool {
    LAUNCHER_PINNED.load(AtomicOrdering::Acquire)
}

#[tauri::command]
fn set_launcher_pinned(app: tauri::AppHandle, pinned: bool) -> bool {
    LAUNCHER_PINNED.store(pinned, AtomicOrdering::Release);
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Ok(panel) = handle.get_webview_panel("main") {
                crate::macos::launcher_activation::apply_space_behavior(panel.as_panel());
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    pinned
}

#[tauri::command]
fn hide_main_window(app: tauri::AppHandle) -> Result<Value, String> {
    hide_main(&app);
    Ok(json!({ "ok": true }))
}

#[tauri::command]
async fn get_proxy_info(adapter: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || get_proxy_info_blocking(adapter))
        .await
        .map_err(|error| error.to_string())?
}

fn get_proxy_info_blocking(adapter: Option<String>) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    {
        let output = Command::new("scutil")
            .arg("--proxy")
            .output()
            .map_err(|error| error.to_string())?;
        if !output.status.success() {
            return Err("无法读取 macOS 系统代理".to_string());
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let values: HashMap<String, String> = text
            .lines()
            .filter_map(|line| line.split_once(':'))
            .map(|(key, value)| (key.trim().to_string(), value.trim().to_string()))
            .collect();
        let proxy = |name: &str| {
            json!({
                "enabled": values.get(&format!("{name}Enable")).map(|value| value == "1").unwrap_or(false),
                "host": values.get(&format!("{name}Proxy")).cloned().unwrap_or_default(),
                "port": values.get(&format!("{name}Port")).cloned().unwrap_or_default()
            })
        };
        let mut result =
            json!({ "http": proxy("HTTP"), "https": proxy("HTTPS"), "socks": proxy("SOCKS") });
        if let Some(object) = result.as_object_mut() {
            object.insert(
                "node".to_string(),
                current_proxy_node(adapter.as_deref().unwrap_or("auto")).unwrap_or(Value::Null),
            );
        }
        return Ok(result);
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(
            json!({ "http": { "enabled": false, "host": "", "port": "" }, "https": { "enabled": false, "host": "", "port": "" }, "socks": { "enabled": false, "host": "", "port": "" } }),
        )
    }
}

#[tauri::command]
async fn activate_target(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    plugin_id: String,
    payload: Value,
) -> Result<Value, String> {
    let target = match plugin_id.as_str() {
        "web" => {
            let url = payload.get("url").and_then(Value::as_str).unwrap_or("");
            web_open::validated_url(url)?
        }
        "app" => {
            let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
            if path.is_empty() {
                return Ok(json!({ "ok": false, "reason": "应用路径为空" }));
            }
            path.to_string()
        }
        "memo" => {
            let content = payload.get("content").and_then(Value::as_str).unwrap_or("");
            return clipboard::paste_text(&app, content).await;
        }
        _ => {
            return Ok(json!({ "ok": false, "reason": format!("当前版本不支持插件：{plugin_id}") }))
        }
    };
    let ticket=launcher::handoff::begin(&app).await?;
    let handle=app.clone();let open_target=target.clone();
    let opened=tauri::async_runtime::spawn_blocking(move|| {
        if plugin_id=="web" {return web_open::open(&handle,&open_target);}
        #[cfg(target_os="macos")]
        crate::launcher::app::launch(&open_target)?;
        #[cfg(not(target_os="macos"))]
        handle.opener().open_path(&open_target,None::<&str>).map_err(|e|e.to_string())?;
        Ok(json!({"ok":true}))
    }).await.map_err(|e|e.to_string()).and_then(|result|result);
    let response=match opened {
        Ok(response)=>response,
        Err(error)=>{
            if let Err(recovery)=launcher::handoff::recover(&app,ticket).await {eprintln!("[flowhub-tauri] {recovery}");}
            return Err(error);
        }
    };
    // Usage is bookkeeping after a successful launch, not a reason to reopen it.
    if let Some(usage)=payload.get("usage") {
        if let Err(error)=storage::record_usage(&state,usage,&target) {eprintln!("[flowhub-tauri] 记录使用历史失败：{error}");}
    }
    let _ = app.emit("flowhub:usage-updated", ());
    // Never hide here: a slow opener may finish after the next hotkey summons.
    Ok(response)
}

#[tauri::command]
async fn search_usage(app: tauri::AppHandle, scope: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        storage::search_usage(&state, &scope, |paths| application_icon_data_urls(&state, paths))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn close_settings(app: tauri::AppHandle) -> Result<(), String> {
    // Only invoked after the frontend resolves its unsaved-draft decision.
    // The workspace uses independent native windows, so destroying Settings
    // cannot implicitly hide its capsule or plugin panel.
    plugin_workspace::hide(&app)?;
    if let Some(window) = app.get_webview_window("settings") {
        // The frontend has already resolved the draft/confirmation decision.
        // Destroy bypasses the title-bar close-request guard below.
        window.destroy().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn open_settings(app: tauri::AppHandle, initial_url: Option<String>, initial_module: Option<String>) -> Result<Value, String> {
    if initial_url.is_some() && initial_module.is_some() { return Err("一次只能选择一个设置目标".into()); }
    open_settings_window_target(app, initial_url, false, initial_module)
}

pub(crate) fn open_settings_window(app: tauri::AppHandle, initial_url: Option<String>, update: bool) -> Result<Value, String> {
    open_settings_window_target(app, initial_url, update, None)
}

pub(crate) fn open_canvas_settings(app: tauri::AppHandle) -> Result<Value, String> {
    open_settings_window_target(app, None, false, Some("canvas".into()))
}

fn open_settings_window_target(app: tauri::AppHandle, initial_url: Option<String>, update: bool, initial_module: Option<String>) -> Result<Value, String> {
    if let Some(module)=&initial_module {
        if !settings_navigation::valid_module(module) {return Err("未知设置入口".into());}
        if let Some(id)=module.strip_prefix("plugin:") {
            if !app.state::<crate::plugin::runtime::Runtime>().has_launcher_entry(id) {return Err("插件已停用或卸载，请重新查找命令".into());}
        }
    }
    // Opening settings from the launcher is an in-app navigation. Workspace
    // activation notifications do not fire because both windows belong to
    // FlowHub, so explicitly dismiss the launcher before bringing settings up.
    hide_main_with_return(&app, false);
    let initial_url = initial_url.and_then(|value| {
        let value = value.trim().to_string();
        match url::Url::parse(&value) {
            Ok(parsed) if matches!(parsed.scheme(), "http" | "https") => Some(value),
            _ => None,
        }
    });
    if let Some(window) = app.get_webview_window("settings") {
        window.show().map_err(|error| error.to_string())?;
        plugin_workspace::schedule_follow(&app);
        window.set_focus().map_err(|error| error.to_string())?;
        if update {
            window.eval("(() => { let attempts = 0; const run = () => { if (window.runMenuUpdate) { window.runMenuUpdate(); } else if (++attempts < 200) { setTimeout(run, 100); } }; run(); })();")
                .map_err(|error| error.to_string())?;
        }
        if let Some(module)=&initial_module {
            window.eval(&settings_navigation::script(module))
                .map_err(|error| error.to_string())?;
        }
        if let Some(url) = initial_url {
            let argument = serde_json::to_string(&url).map_err(|error| error.to_string())?;
            window
                .eval(&format!(
                    "(function(){{const value={argument}; const apply=()=>{{if(window.prepareAddWebUrl){{window.prepareAddWebUrl(value);}}else{{setTimeout(apply,100);}}}}; apply();}})();"
                ))
                .map_err(|error| error.to_string())?;
        }
        return Ok(json!({ "ok": true }));
    }
    let settings_path = initial_url
        .as_ref()
        .map(|url| {
            let mut query = url::form_urlencoded::Serializer::new(String::new());
            query.append_pair("addUrl", url);
            format!("settings.html?{}", query.finish())
        })
        .unwrap_or_else(|| if update { "settings.html?update=1".to_string() } else if let Some(module)=&initial_module { settings_navigation::path(module) } else { "settings.html".to_string() });
    let builder = WebviewWindowBuilder::new(&app, "settings", WebviewUrl::App(settings_path.into()))
        .title("FlowHub 设置")
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .inner_size(980.0, 720.0)
        .min_inner_size(640.0, 360.0)
        .center()
        .visible(false)
        .focused(false);
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    let window = builder.build()
        .map_err(|error| error.to_string())?;
    let close_window = window.clone();
    let follow_app = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            // Also cover native destruction outside the confirmed-close command.
            if let Err(error)=plugin_workspace::hide(&follow_app) {
                eprintln!("[flowhub-tauri] 关闭设置时收起插件工作区：{error}");
            }
        }
        // macOS moves the native child windows during the drag itself; a queued
        // positioning callback would fight AppKit and lag behind the parent.
        if matches!(event, WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged {..}) {
            plugin_workspace::schedule_follow(&follow_app);
        }
        #[cfg(not(target_os="macos"))]
        if matches!(event, WindowEvent::Moved(_)) {plugin_workspace::schedule_follow(&follow_app);}
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            // Queue early title-bar clicks until React installs its handler.
            let _ = close_window.eval("(() => { let attempts = 0; const request = () => { if (window.requestSettingsClose) { window.requestSettingsClose(); } else if (++attempts < 200) { setTimeout(request, 50); } else { window.__TAURI__?.core?.invoke('close_settings'); } }; request(); })();");
        }
    });
    // Explicitly show before requesting focus: on macOS Tao ignores focus
    // requests for windows that have not become visible yet.
    window.show().map_err(|error| error.to_string())?;
    plugin_workspace::schedule_follow(&app);
    window.set_focus().map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn set_native_theme(app: tauri::AppHandle, theme: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    crate::macos::material::apply_native_theme(&app, theme.as_deref());
    #[cfg(not(target_os = "macos"))]
    let _ = (app, theme);
    Ok(())
}

#[tauri::command]
fn open_accessibility_settings(app: tauri::AppHandle) -> Result<Value, String> {
    app.opener()
        .open_url(
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            None::<&str>,
        )
        .map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn list_config_history(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(json!({
        "entries": config_history::list(&state.root_dir)?,
        "limit": config_history::LIMIT,
        "directory": config_history::directory(&state.root_dir).to_string_lossy(),
    }))
}

#[tauri::command]
fn preview_config_history(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let bytes = config_history::read(&state.root_dir, &id)?;
    let config: Value =
        serde_json::from_slice(&bytes).map_err(|error| format!("备份不是有效 JSON：{error}"))?;
    if !config.is_object() {
        return Err("备份不是 JSON 对象".into());
    }
    Ok(json!({ "id": id, "config": config, "bytes": bytes.len() }))
}

#[tauri::command]
fn restore_config_history(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    // Serialize against save_config: both write the same config file.
    let _save = state
        .config_save
        .lock()
        .map_err(|error| error.to_string())?;
    config_save::restore_history(&state, &id)
}

#[tauri::command]
fn get_config_path_info(state: State<'_, AppState>) -> Value {
    let paths = state.paths();
    let configured = hydrated_config(&state)
        .ok()
        .and_then(|config| configured_path(&config, &["core", "configPath"]))
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default();
    json!({
        "available": true,
        "configuredPath": configured,
        "defaultPath": state.default_config_path.to_string_lossy(),
        "resolvedPath": paths.config_path.to_string_lossy(),
        "activePath": paths.config_path.to_string_lossy()
    })
}

#[tauri::command]
fn get_storage_info(state: State<'_, AppState>) -> Value {
    let paths = state.paths();
    let configured = hydrated_config(&state)
        .ok()
        .and_then(|config| {
            configured_path(
                &config,
                &["plugins", "clipboard", "settings", "storagePath"],
            )
        })
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default();
    json!({
        "available": true,
        "configuredPath": configured,
        "defaultPath": state.default_storage_dir.to_string_lossy(),
        "resolvedPath": paths.storage_dir.to_string_lossy(),
        "activePath": paths.storage_dir.to_string_lossy()
    })
}

#[tauri::command]
async fn export_config(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    scope: String,
) -> Result<Value, String> {
    let payload = config_transfer::export_payload(&state, &scope)?;
    let directory = state
        .paths()
        .config_path
        .parent()
        .unwrap_or(&state.root_dir)
        .to_path_buf();
    let selected = app
        .dialog()
        .file()
        .set_title("导出 FlowHub 配置")
        .set_directory(directory)
        .set_file_name(config_transfer::suggested_file_name(&scope))
        .add_filter("JSON 配置", &["json"])
        .blocking_save_file();
    let Some(selected) = selected else {
        return Ok(json!({ "ok": false, "canceled": true }));
    };
    let mut path = selected.into_path().map_err(|error| error.to_string())?;
    if path.extension().is_none() {
        path.set_extension("json");
    }
    let bytes = serde_json::to_vec_pretty(&payload).map_err(|error| error.to_string())?;
    config_save::atomic_bytes(&path, &bytes)?;
    Ok(json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "scope": scope,
        "bytes": bytes.len(),
    }))
}

#[tauri::command]
async fn pick_config_import(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let directory = state
        .paths()
        .config_path
        .parent()
        .unwrap_or(&state.root_dir)
        .to_path_buf();
    let selected = app
        .dialog()
        .file()
        .set_title("选择要导入的 FlowHub 配置")
        .set_directory(directory)
        .add_filter("JSON 配置", &["json"])
        .blocking_pick_file();
    let Some(selected) = selected else {
        return Ok(json!({ "ok": false, "canceled": true }));
    };
    let path = selected.into_path().map_err(|error| error.to_string())?;
    let bytes = fs::read(&path).map_err(|error| format!("无法读取所选文件：{error}"))?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("导入文件过大（上限 8 MiB）".into());
    }
    // 只解析，不在这里落地：应用导入要经过正常保存管线，才能复用 journal、
    // 历史备份与系统集成。
    let payload = config_transfer::parse_import(&bytes)?;
    Ok(json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "bytes": bytes.len(),
        "scope": payload["scope"],
        "exportedAt": payload["exportedAt"],
        "appVersion": payload["appVersion"],
        "currentAppVersion": env!("CARGO_PKG_VERSION"),
        "inferred": payload["inferred"],
        "config": payload["config"],
    }))
}

#[tauri::command]
async fn pick_web_import(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let directory = state
        .paths()
        .config_path
        .parent()
        .unwrap_or(&state.root_dir)
        .to_path_buf();
    let selected = app
        .dialog()
        .file()
        .set_title("选择要导入的网页目录")
        .set_directory(directory)
        .add_filter("JSON 备份", &["json"])
        .blocking_pick_file();
    let Some(selected) = selected else {
        return Ok(json!({ "ok": false, "canceled": true }));
    };
    let path = selected.into_path().map_err(|error| error.to_string())?;
    let bytes = fs::read(&path).map_err(|error| format!("无法读取所选文件：{error}"))?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("导入文件过大（上限 8 MiB）".into());
    }
    // 只解析，不在这里落地：合并与冲突预览在界面里完成，写入仍走正常保存管线。
    let items = config_transfer::parse_web_items(&bytes)?;
    Ok(json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "bytes": bytes.len(),
        "items": items,
    }))
}

#[tauri::command]
async fn choose_config_path(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let current = state.paths().config_path;
    let directory = current.parent().unwrap_or(&state.root_dir);
    let file_name = current
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("config.json");
    let selected = app
        .dialog()
        .file()
        .set_title("选择 FlowHub 配置文件位置")
        .set_directory(directory)
        .set_file_name(file_name)
        .add_filter("JSON 配置", &["json"])
        .blocking_save_file();
    let Some(selected) = selected else {
        return Ok(json!({ "ok": false, "canceled": true }));
    };
    let mut path = selected.into_path().map_err(|error| error.to_string())?;
    if path.extension().is_none() {
        path.set_extension("json");
    }
    Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
}

#[tauri::command]
async fn choose_storage_path(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let selected = app
        .dialog()
        .file()
        .set_title("选择 FlowHub 数据存放目录")
        .set_directory(state.paths().storage_dir)
        .blocking_pick_folder();
    let Some(selected) = selected else {
        return Ok(json!({ "ok": false, "canceled": true }));
    };
    let path = selected.into_path().map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
}

#[tauri::command]
fn open_config_path(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let path = state.paths().config_path;
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
}

#[tauri::command]
fn open_storage_path(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let path = state.paths().storage_dir;
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
}

fn toggle_main(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("[flowhub-tauri] 唤出失败：主窗口不存在");
        return;
    };
    let visible = window.is_visible().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);
    eprintln!("[flowhub-tauri] 收到唤出请求，当前可见：{visible}，当前聚焦：{focused}");
    if visible && focused {
        hide_main(app);
        return;
    }
    application_index::check(app);
    // macOS uses a fullscreen-compatible panel. Select the
    // pointer's NSScreen and position it on the main thread immediately before
    // showing; NSWindow::center does not explicitly choose the pointer screen.
    #[cfg(not(target_os = "macos"))]
    let _ = window.set_visible_on_all_workspaces(true);
    #[cfg(not(target_os = "macos"))]
    let _ = window.set_always_on_top(true);
    #[cfg(not(target_os = "macos"))]
    let _ = window.center();
    let session = MAIN_VISIBILITY.lock().unwrap().show(Instant::now());
    #[cfg(target_os = "macos")]
    show_macos_window(&window, session);
    #[cfg(not(target_os = "macos"))]
    {
        if let Err(error) = window.show() {
            eprintln!("[flowhub-tauri] 显示主窗口失败：{error}");
        }
        if let Err(error) = window.set_focus() {
            eprintln!("[flowhub-tauri] 聚焦主窗口失败：{error}");
        }
        let _ = window.eval("window.prepareForShow?.(); window.restoreLauncherFocus?.();");
    }
    // Showing and focusing are dispatched to the windowing system. A second
    // focus request is only needed for regular windows; macOS focuses the
    // nonactivating panel and its WebView on the main thread.
    #[cfg(not(target_os = "macos"))]
    let focus_window = window.clone();
    #[cfg(not(target_os = "macos"))]
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(40));
        if focus_window.is_visible().unwrap_or(false) && !focus_window.is_focused().unwrap_or(false)
        {
            let _ = focus_window.set_focus();
        }
        eprintln!(
            "[flowhub-tauri] 唤出完成，可见：{}，聚焦：{}，位置：{:?}",
            focus_window.is_visible().unwrap_or(false),
            focus_window.is_focused().unwrap_or(false),
            focus_window.outer_position().ok()
        );
    });
    // macOS performs the reset/focus after the native key request below. Calling
    // it here races native first-responder assignment and can send the first
    // typed characters back to the previously active application.
}

#[cfg(target_os = "macos")]
fn show_macos_window(window: &tauri::WebviewWindow, session: u64) {
    let handle = window.app_handle().clone();
    let panel_handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        let queued_at = std::time::Instant::now();
        let _ = handle.run_on_main_thread(move || {
            if !MAIN_VISIBILITY.lock().unwrap().is_current_show(session) {
                return;
            }
            let queue_ms = queued_at.elapsed().as_secs_f64() * 1000.0;
            let mut detail = match panel_handle.get_webview_panel("main") {
                Ok(panel) => {
                    let mut detail = objc2::MainThreadMarker::new()
                        .map(|mtm| crate::macos::launcher_position::position_at_pointer(panel.as_panel(), mtm))
                        .unwrap_or_else(|| json!({"status": "missing-main-thread"}));
                    if crate::diagnostics::focus::focus_diagnostics_enabled() {
                        detail["beforeFocus"] = crate::diagnostics::focus::native_window_state(panel.as_panel());
                    }
                    crate::macos::launcher_activation::show(&panel_handle, true, true);
                    if crate::diagnostics::focus::focus_diagnostics_enabled() {
                        detail["afterFocus"] = crate::diagnostics::focus::native_window_state(panel.as_panel());
                    }
                    detail["visible"] = json!(panel.as_panel().isVisible());
                    detail["keyWindow"] = json!(panel.as_panel().isKeyWindow());
                    detail
                }
                Err(error) => {
                    eprintln!("[flowhub-tauri] 显示 macOS Panel 失败：{error:?}");
                    json!({"status": "panel-error", "error": format!("{error:?}")})
                }
            };
            crate::diagnostics::focus::record("native-show", detail.clone());
            detail["mainThreadQueueMs"] = json!(queue_ms);
            detail["nativeShowMs"] = json!(queued_at.elapsed().as_secs_f64() * 1000.0);
            // Disk access must not delay the panel's first frame. Diagnostics retain
            // the existing opt-in setting and contain geometry, never search text.
            tauri::async_runtime::spawn_blocking(move || {
                diagnostics::record_event(&panel_handle, "launcher-show", detail);
            });
        });
    });
}

#[cfg(target_os = "macos")]
fn configure_macos_panel(window: &tauri::WebviewWindow) -> Result<(), String> {
    let panel = window
        .to_panel::<FlowHubLauncherPanel>()
        .map_err(|error| error.to_string())?;
    panel.set_level(PanelLevel::PopUpMenu.value());
    panel.set_floating_panel(true);
    // App-switch dismissal is session-guarded by the workspace observer.
    // Native automatic hiding would bypass that lifecycle and its return target.
    panel.set_hides_on_deactivate(false);
    // The launcher must acquire keys without moving ordinary FlowHub windows
    // to the front. Keep Tauri's structural styles; the panel library also
    // synchronizes the WindowServer tag for a converted NSWindow.
    panel.set_becomes_key_only_if_needed(false);
    panel
        .set_style_mask(panel.as_panel().styleMask() | objc2_app_kit::NSWindowStyleMask::NonactivatingPanel)
        .map_err(|error| format!("配置启动器非激活面板失败：{error}"))?;
    crate::macos::launcher_activation::apply_space_behavior(panel.as_panel());
    Ok(())
}

#[cfg(target_os = "macos")]
fn install_launcher_activation_observer(app: &tauri::AppHandle) {
    use block2::RcBlock;
    use objc2_app_kit::{
        NSRunningApplication, NSWorkspace, NSWorkspaceActiveSpaceDidChangeNotification, NSWorkspaceApplicationKey,
        NSWorkspaceDidActivateApplicationNotification,
    };
    use objc2_foundation::{NSNotification, NSOperationQueue};
    use std::ptr::NonNull;

    let activation_app = app.clone();
    let activation = RcBlock::new(move |notification: NonNull<NSNotification>| {
        // Read the application carried by this event. Querying frontmost here
        // can still return the previous application during our activation turn.
        let application = unsafe {
            notification
                .as_ref()
                .userInfo()
                .and_then(|info| info.objectForKey(NSWorkspaceApplicationKey))
        };
        let own = application
            .as_ref()
            .and_then(|value| value.downcast_ref::<NSRunningApplication>())
            .is_some_and(|application| {
                application.processIdentifier() == std::process::id() as i32
            });
        let dismiss =
            !own && crate::macos::launcher_activation::should_dismiss_for_external_activation();
        crate::diagnostics::focus::record(
            "native-workspace-activation",
            json!({"own":own,"dismiss":dismiss}),
        );
        if own {
            return;
        }
        if LAUNCHER_PINNED.load(AtomicOrdering::Acquire) {
            // Pinned search remains visible while the user works elsewhere.
            // Keep its paste/return source current before a native click activates us.
            crate::macos::launcher_activation::remember_pinned_source();
        } else if MAIN_VISIBILITY.lock().unwrap().active_session().is_some()
            && dismiss
        {
            // A launch or paste already dismissed the panel before returning
            // to its source. Do not invalidate that handoff or consume its target.
            hide_main(&activation_app);
        }
    });
    let space_app = app.clone();
    let space_change = RcBlock::new(move |_: NonNull<NSNotification>| {
        let dismissed = MAIN_VISIBILITY.lock().unwrap().dismiss_for_space_change(
            LAUNCHER_PINNED.load(AtomicOrdering::Acquire),
        );
        if dismissed {
            crate::diagnostics::focus::record("native-space-dismiss", json!({}));
            // The Space switch owns the destination. Never activate the old source here.
            if let Err(error) = crate::macos::launcher_activation::hide(&space_app, false) {
                eprintln!("[flowhub-tauri] 切换空间时收起启动器失败：{error}");
            }
        }
    });
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    let queue = NSOperationQueue::mainQueue();
    let activation_observer = unsafe {
        center.addObserverForName_object_queue_usingBlock(
            Some(NSWorkspaceDidActivateApplicationNotification), None, Some(&queue), &activation,
        )
    };
    let space_observer = unsafe {
        center.addObserverForName_object_queue_usingBlock(
            Some(NSWorkspaceActiveSpaceDidChangeNotification), None, Some(&queue), &space_change,
        )
    };
    let display_app = app.clone();
    let display_change = RcBlock::new(move |_: NonNull<NSNotification>| {
        crate::macos::material::display_options_changed(&display_app);
    });
    let display_observer = unsafe {
        center.addObserverForName_object_queue_usingBlock(
            Some(objc2_app_kit::NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification),
            None, Some(&queue), &display_change,
        )
    };
    // The tokens retain the process-lifetime workspace observer blocks.
    std::mem::forget((activation_observer, space_observer, display_observer));
}

fn register_hotkey(app: &tauri::AppHandle, hotkey: &str) -> Value {
    let parsed = shortcut::parse(hotkey);
    match parsed {
        Ok(shortcut) => match register_platform_hotkey(app, shortcut) {
            Ok(()) => json!({ "hotkey": hotkey, "hotkeyRegistered": true }),
            Err(error) => {
                json!({ "hotkey": hotkey, "hotkeyRegistered": false, "reason": error.to_string() })
            }
        },
        Err(error) => {
            json!({ "hotkey": hotkey, "hotkeyRegistered": false, "reason": error.to_string() })
        }
    }
}

#[cfg(target_os = "macos")]
fn register_platform_hotkey(app: &tauri::AppHandle, shortcut: Shortcut) -> Result<(), String> {
    // Use the Carbon/event-tap path on macOS. The system global-shortcut
    // registrar can report Command+Space as registered while Spotlight still
    // consumes the event, leaving FlowHub unable to summon its launcher.
    eprintln!("[flowhub-tauri] 使用 macOS Carbon/Event Tap 热键路径");
    app.try_state::<crate::macos::hotkey::MacHotkeyRuntime>()
        .ok_or_else(|| "自定义 macOS 热键运行时未初始化".to_string())?
        .register(shortcut)
}

#[cfg(not(target_os = "macos"))]
fn register_platform_hotkey(app: &tauri::AppHandle, shortcut: Shortcut) -> Result<(), String> {
    let _ = app.global_shortcut().unregister_all();
    app.global_shortcut()
        .register(shortcut)
        .map_err(|error| error.to_string())
}

pub fn run() {
    if std::env::args().nth(1).as_deref() == Some("--plugin-cli") {
        #[cfg(target_os = "macos")]
        let result = plugin::runtime::cli::client(std::env::args().skip(2).collect());
        #[cfg(not(target_os = "macos"))]
        let result: Result<Value, String> = Err("插件管理 CLI 目前仅支持 macOS".into());
        let success = result.as_ref().is_ok_and(|value| value["ok"] == true);
        println!("{}", result.unwrap_or_else(|error| json!({"ok":false,"error":error})));
        std::process::exit(if success { 0 } else { 1 });
    }
    crate::diagnostics::focus::initialize();
    // macOS 26 decides a window's backdrop material when the window is born,
    // so restore the saved appearance before Tauri creates its config windows.
    #[cfg(target_os = "macos")]
    crate::macos::material::apply_startup_theme();
    let builder = tauri::Builder::default()
        .manage(plugin_workspace::Workspace::default())
        .register_uri_scheme_protocol("flowhub-plugin", |context, request| {
            let uri=request.uri();
            let id=uri.host().unwrap_or("");
            let path=uri.path().trim_start_matches('/');
            let result=context.app_handle().state::<crate::plugin::runtime::Runtime>().asset(id,path);
            let (status,body,mime)=match result {Ok((data,mime))=>(200,data,mime),Err(error)=>(404,error.into_bytes(),"text/plain")};
            tauri::http::Response::builder().status(status).header("Content-Type",mime).header("Cache-Control","no-store")
                // The sandbox gives the document an opaque origin. WebKit cannot
                // match its custom-protocol subresources against 'self'.
                .header("Content-Security-Policy",crate::plugin::runtime::asset_csp(id))
                .body(body).unwrap()
        })
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(index) = args.iter().position(|arg| arg == "--open-web") {
                if let Some(url) = args.get(index + 1).cloned() {
                    let handle = app.clone();
                    tauri::async_runtime::spawn_blocking(move || { let _ = web_open::open(&handle, &url); });
                }
                return;
            }
            if args.iter().any(|arg| arg == "--search-diagnostics") {
                crate::diagnostics::search_run::start(app);
                return;
            }
            #[cfg(target_os = "macos")]
            if args.iter().any(|arg| arg == "--menu-bar-menu") {
                menu_bar::open_native_menu(app);
                return;
            }
            #[cfg(target_os = "macos")]
            if args.iter().any(|arg| arg == "--menu-bar-controls") {
                crate::macos::item_submenu::open_controls(app);
                return;
            }
            if args.iter().any(|arg| arg == "--menu-bar-panel") {
                let _ = menu_bar::toggle_menu_bar_panel(app.clone());
            } else {
                toggle_main(app);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("FlowHub")
                .build(),
        )
        .plugin(tauri_plugin_opener::init());

    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());

    let hotkey_down = Arc::new(AtomicBool::new(false));
    let last_hotkey_trigger = Arc::new(Mutex::new(None::<Instant>));
    let builder = builder.plugin(
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler({
                let hotkey_down = hotkey_down.clone();
                let last_hotkey_trigger = last_hotkey_trigger.clone();
                move |app, shortcut, event| {
                    eprintln!(
                        "[flowhub-tauri] 官方 global-shortcut 事件：{} {:?}",
                        shortcut.into_string(),
                        event.state()
                    );
                    match event.state() {
                        ShortcutState::Pressed => {
                            // macOS may emit repeated Pressed events while the key
                            // combination is held. Toggle only on the first edge.
                            if !hotkey_down.swap(true, AtomicOrdering::AcqRel) {
                                let now = Instant::now();
                                let allow_trigger = last_hotkey_trigger
                                    .lock()
                                    .map(|mut last| {
                                        let allow = last
                                            .map(|previous| {
                                                now.duration_since(previous).as_millis() >= 250
                                            })
                                            .unwrap_or(true);
                                        if allow {
                                            *last = Some(now);
                                        }
                                        allow
                                    })
                                    .unwrap_or(true);
                                if allow_trigger {
                                    toggle_main(app);
                                } else {
                                    eprintln!("[flowhub-tauri] 忽略快捷键冷却期内的 Pressed 事件");
                                }
                            } else {
                                eprintln!("[flowhub-tauri] 忽略快捷键重复 Pressed 事件");
                            }
                        }
                        ShortcutState::Released => {
                            hotkey_down.store(false, AtomicOrdering::Release);
                        }
                    }
                }
            })
            .build(),
    );

    #[cfg(target_os = "macos")]
    let builder = builder.on_tray_icon_event(menu_bar::on_tray_event);

    builder
        .on_page_load(|window, payload| {
            #[cfg(target_os = "macos")]
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                if let Some(window) = window.app_handle().get_webview_window(window.label()) {
                    crate::macos::material::page_ready(&window);
                }
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (window, payload);
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            if let Err(error) = crate::macos::dock_menu::install(app.handle()) {
                eprintln!("[flowhub-tauri] Dock 菜单安装失败：{error}");
            }
            let state = initialize_state().map_err(std::io::Error::other)?;
            let config = hydrated_config(&state).map_err(std::io::Error::other)?;
            app.manage(state);
            app.manage(crate::plugin::runtime::Runtime::new(app.state::<AppState>().root_dir.clone()).map_err(std::io::Error::other)?);
            #[cfg(target_os = "macos")]
            if let Err(error) = plugin::runtime::cli::start(app.handle().clone()) {
                eprintln!("[flowhub-tauri] 插件 CLI 启动失败：{error}");
            }
            let mail_monitor = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                mail_monitor.state::<crate::plugin::runtime::Runtime>().sync_mail_monitor().await;
            });
            app.manage(crate::plugin::status::State::new(&app.state::<AppState>().root_dir).map_err(std::io::Error::other)?);
            app.manage(crate::plugin::canvas::State::new(&app.state::<AppState>().root_dir).map_err(std::io::Error::other)?);
            crate::plugin::canvas::restore(app.handle());
            crate::plugin::status::start(app.handle().clone());
            application_index::start(app.handle());
            crate::plugin::script_observer::start(app.handle(),app.state::<AppState>().root_dir.clone());
            #[cfg(target_os = "macos")]
            // Keep the Carbon/event-tap fallback ready. Command+Space is often
            // claimed by Spotlight, which can make the official registrar fail.
            app.manage(
                crate::macos::hotkey::MacHotkeyRuntime::install(app.handle())
                    .map_err(std::io::Error::other)?,
            );
            app.manage(clipboard::ClipboardRuntime::new());
            app.manage(clipboard::image_preview::ImagePreviewState::default());
            app.manage(updater::UpdateRuntime::new(
                app.package_info().version.to_string().as_str(),
            ));
            clipboard::apply_config(app.handle(), &config).map_err(std::io::Error::other)?;

            let hotkey = config
                .pointer("/core/hotkey")
                .and_then(Value::as_str)
                .unwrap_or("Alt+Space");
            let hotkey_state = register_hotkey(app.handle(), hotkey);
            let autostart_state = apply_autostart(app.handle(), &config);
            let menu_bar_state =
                apply_menu_bar(app.handle(), &config).map_err(std::io::Error::other)?;
            let organizer_state = apply_menu_bar_organizer(app.handle(), &config);
            #[cfg(target_os = "macos")]
            menu_bar::run_smoke_test(app.handle()).map_err(std::io::Error::other)?;
            println!(
                "[flowhub-tauri] 数据目录：{}",
                app.state::<AppState>().root_dir.display()
            );
            println!("[flowhub-tauri] 快捷键状态：{hotkey_state}");
            println!("[flowhub-tauri] 登录项状态：{autostart_state}");
            println!("[flowhub-tauri] 菜单栏状态：{menu_bar_state}");
            println!("[flowhub-tauri] 菜单栏整理状态：{organizer_state}");

            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                configure_macos_panel(&window).map_err(std::io::Error::other)?;
                #[cfg(target_os = "macos")]
                install_launcher_activation_observer(app.handle());
                #[cfg(target_os = "macos")]
                crate::diagnostics::focus::install_native_monitor();
                #[cfg(not(target_os = "macos"))]
                let _ = window.set_visible_on_all_workspaces(true);
                let main_window = window.clone();
                window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        hide_main(main_window.app_handle());
                    } else if let WindowEvent::Focused(true) = event {
                        crate::diagnostics::focus::record("native-focus", json!({"focused": true}));
                        eprintln!("[flowhub-tauri] 主窗口获得焦点");
                        MAIN_VISIBILITY.lock().unwrap().invalidate();
                        #[cfg(target_os = "macos")]
                        if !crate::macos::launcher_activation::claiming() {
                            if LAUNCHER_PINNED.load(AtomicOrdering::Acquire) {
                                crate::macos::launcher_activation::remember_pinned_source();
                            }
                            crate::macos::launcher_focus::restore(&main_window, false);
                        }
                    } else if let WindowEvent::Focused(false) = event {
                        crate::diagnostics::focus::record("native-focus", json!({"focused": false}));
                        eprintln!("[flowhub-tauri] 主窗口失去焦点");
                        // Defer early blur, never discard it. A later focus/show
                        // invalidates this check so it cannot hide a new session.
                        let check = MAIN_VISIBILITY.lock().unwrap().blur(Instant::now());
                        let blur_window = main_window.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(check.delay).await;
                            let app = blur_window.app_handle().clone();
                            let _ = app.run_on_main_thread(move || {
                                let visible = blur_window.is_visible().unwrap_or(false);
                                let focused = blur_window.is_focused().unwrap_or(true);
                                let hide = MAIN_VISIBILITY.lock().unwrap().should_hide(&check,visible,focused,LAUNCHER_PINNED.load(AtomicOrdering::Acquire));
                                if hide {
                                    eprintln!("[flowhub-tauri] 失焦复查后隐藏主窗口");
                                    hide_main(blur_window.app_handle());
                                }
                            });
                        });
                    }
                });
                if std::env::var("FLOWHUB_TAURI_SHOW_ON_START").as_deref() == Ok("1") {
                    toggle_main(app.handle());
                }
            }

            if std::env::var("FLOWHUB_TAURI_SHOW_SETTINGS_ON_START").as_deref() == Ok("1") {
                open_settings(app.handle().clone(), None, None).map_err(std::io::Error::other)?;
            }

            if std::env::var("FLOWHUB_TAURI_SMOKE_TEST").as_deref() == Ok("1") {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(700));
                    handle.exit(0);
                });
            }
            updater::schedule_update_checks(app.handle());
            local_overview::start_audio_guard(app.handle());
            if std::env::args().any(|arg| arg == "--menu-bar-panel") {
                menu_bar::toggle_menu_bar_panel(app.handle().clone()).map_err(std::io::Error::other)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_config,
            save_config,
            list_config_history,
            preview_config_history,
            restore_config_history,
            export_config,
            pick_config_import,
            pick_web_import,
            web_probe::probe_web_links,
            search_applications,
            load_application_icons,
            activate_target,
            hide_main_window,
            get_launcher_pinned,
            set_launcher_pinned,
            get_proxy_info,
            search_usage,
            open_settings,
            crate::plugin::runtime::launcher_plugin_entries,
            plugin_workspace::plugin_workspace,
            crate::plugin::runtime::plugin_api,
            crate::plugin::runtime::plugin_search_call,
            crate::plugin::runtime::plugin_rpc,
            crate::plugin::status::plugin_status_api,
            local_overview::local_overview_api,
            crate::plugin::canvas::plugin_canvas_api,
            crate::plugin::canvas::plugin_widget_rpc,
            close_settings,
            crate::network::diagnostics::run_network_diagnostic,
            crate::network::port_inspector::inspect_port,
            crate::network::port_inspector::terminate_port_process,
            open_accessibility_settings,
            menu_bar::get_menu_bar_management_state,
            menu_bar::request_menu_bar_management_permission,
            menu_bar::list_menu_bar_items,
            menu_bar::toggle_menu_bar_panel,
            menu_bar::open_system_menu_bar_settings,
            menu_bar::menu_bar_app_visibility,
            menu_bar::set_menu_bar_item_hidden,
            get_config_path_info,
            get_storage_info,
            crate::diagnostics::search_run::save_search_diagnostic_run,
            crate::diagnostics::focus::focus_diagnostics_enabled,
            crate::diagnostics::focus::focus_diagnostics_loop_enabled,
            crate::diagnostics::focus::record_focus_sample,
            diagnostics::get_diagnostics_state,
            diagnostics::set_diagnostics_enabled,
            diagnostics::sample_diagnostics,
            diagnostics::clear_diagnostics,
            choose_config_path,
            choose_storage_path,
            open_config_path,
            open_storage_path,
            clipboard::search_clipboard,
            clipboard::organization::clipboard_sources,
            clipboard::organization::set_clipboard_note,
            clipboard::load_clipboard_assets,
            clipboard::image_preview::open_clipboard_image_preview,
            clipboard::image_preview::warm_clipboard_image_preview,
            clipboard::image_preview::get_clipboard_image_preview,
            clipboard::image_preview::close_clipboard_image_preview,
            clipboard::activate_clipboard,
            clipboard::copy_text,
            clipboard::delete_clipboard,
            clipboard::pin_clipboard,
            clipboard::paste_clipboard_text,
            clipboard::edit_clipboard,
            crate::network::cloudflare::inspect_cloudflare,
            updater::log_update_event,
            updater::get_update_state,
            updater::check_for_updates,
            updater::download_update,
            updater::download_and_install_update,
            updater::quit_and_install_update,
            send_test_notification,
            crate::plugin::script_observer::script_alert_api,
            menu_bar::toggle_menu_bar_items,
            set_native_theme
        ])
        .build(tauri::generate_context!())
        .expect("FlowHub failed to build")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
                application_index::stop(app);
                if let Err(error) = clipboard::stop_monitor(app) {
                    eprintln!("[flowhub][clipboard] shutdown failed: {error}");
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{normalize_migrated_config, validate_catalog};

    #[test]
    fn migrated_config_uses_official_default_paths() {
        let input = json!({
            "core": { "configPath": "/tmp/legacy.json" },
            "plugins": {
                "clipboard": { "settings": { "storagePath": "/tmp/legacy-data" } }
            }
        });
        let migrated = normalize_migrated_config(input);
        assert_eq!(migrated.pointer("/core/configPath"), Some(&json!("")));
        assert_eq!(
            migrated.pointer("/plugins/clipboard/settings/storagePath"),
            Some(&json!(""))
        );
        assert_eq!(migrated.pointer("/core/hotkey"), Some(&json!("Alt+Space")));
        assert_eq!(
            migrated.pointer("/plugins/tools/enabled"),
            Some(&json!(true))
        );
    }

    #[test]
    fn catalog_validation_rejects_duplicate_ids_at_any_depth() {
        let duplicate = vec![json!({
            "id": "same",
            "children": [{ "id": "same", "title": "duplicate" }]
        })];
        assert!(validate_catalog(&duplicate)
            .expect_err("duplicate ids must fail")
            .contains("重复"));
    }

    #[test]
    fn catalog_validation_accepts_nested_unique_ids() {
        let catalog = vec![json!({
            "id": "root",
            "children": [{ "id": "page", "url": "https://example.com" }]
        })];
        assert!(validate_catalog(&catalog).is_ok());
    }
}
