
pub(crate) mod privacy;
pub(crate) mod organization;
pub(crate) mod image_preview;

use crate::storage::database;
use crate::{application_icon_data_urls, AppState};
#[cfg(not(target_os = "macos"))]
use crate::hide_main;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Utc;
use clipboard_rs::{
    common::RustImage, Clipboard, ClipboardContext, ClipboardHandler, ClipboardWatcher,
    ClipboardWatcherContext, ContentFormat, RustImageData, WatcherShutdown,
};
use enigo::{Direction, Enigo, Key, Keyboard, Settings};
use image::ImageFormat;
use rusqlite::{functions::FunctionFlags, params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Cursor, Read},
    path::Path,
    process::Command,
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::{self, SyncSender},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, State};

pub struct ClipboardRuntime {
    privacy: Arc<Mutex<crate::clipboard::privacy::Gate>>,
    shutdown: Mutex<Option<ClipboardMonitor>>,
    suppressed: Mutex<Option<(String, Instant)>>,
    writer: Mutex<Option<ClipboardWriter>>,
}

impl ClipboardRuntime {
    pub fn new() -> Self {
        Self {
            privacy: Arc::new(Mutex::new(crate::clipboard::privacy::Gate::new())),
            shutdown: Mutex::new(None),
            suppressed: Mutex::new(None),
            writer: Mutex::new(None),
        }
    }

    fn suppress(&self, signature: String) {
        *self
            .suppressed
            .lock()
            .expect("clipboard suppression lock poisoned") =
            Some((signature, Instant::now() + Duration::from_secs(2)));
    }

    fn should_suppress(&self, signature: &str) -> bool {
        let mut guard = self
            .suppressed
            .lock()
            .expect("clipboard suppression lock poisoned");
        let Some((expected, expires_at)) = guard.as_ref() else {
            return false;
        };
        if Instant::now() > *expires_at {
            *guard = None;
            return false;
        }
        if expected == signature {
            *guard = None;
            return true;
        }
        false
    }
}

struct ClipboardMonitor {
    shutdown: WatcherShutdown,
    worker: thread::JoinHandle<()>,
    observation: Arc<Mutex<ClipboardObservation>>,
}

#[derive(Default)]
struct ClipboardObservation {
    stopped: bool,
    revision: Option<isize>,
}

impl ClipboardObservation {
    fn begin_capture(&mut self, revision: isize, retry: Option<CaptureRetry>) -> bool {
        if self.stopped {
            return false;
        }
        if let Some(retry) = retry {
            return revision == retry.revision && self.revision == Some(revision);
        }
        if self.revision == Some(revision) {
            return false;
        }
        self.revision = Some(revision);
        true
    }
}

const CAPTURE_RETRY_DELAY: Duration = Duration::from_millis(50);
const CAPTURE_RETRY_LIMIT: u8 = 2;

#[derive(Clone, Copy)]
struct CaptureRetry {
    revision: isize,
    attempt: u8,
}

#[derive(Clone)]
struct ClipboardChangeHandler {
    app: tauri::AppHandle,
    observation: Arc<Mutex<ClipboardObservation>>,
}

impl ClipboardHandler for ClipboardChangeHandler {
    fn on_clipboard_change(&mut self) {
        self.dispatch_capture(None);
    }
}

impl ClipboardChangeHandler {
    fn dispatch_capture(&self, retry: Option<CaptureRetry>) {
        let handler = self.clone();
        // The watcher must be able to stop even when the main thread is joining it.
        if let Err(error) = self.app.run_on_main_thread(move || handler.capture(retry)) {
            self.report_failure(&error.to_string());
        }
    }

    fn capture(self, retry: Option<CaptureRetry>) {
        let mut observation = self
            .observation
            .lock()
            .expect("clipboard observation lock poisoned");
        let Some(revision) = clipboard_revision() else {
            return;
        };
        if !observation.begin_capture(revision, retry) {
            return;
        }
        let result = capture_clipboard(&self.app, revision);
        drop(observation);

        match result {
            Ok(CaptureOutcome::Retry) => {
                // A clear and its subsequent write can share one change count.
                let attempt = retry.map_or(1, |retry| retry.attempt + 1);
                if attempt <= CAPTURE_RETRY_LIMIT {
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(CAPTURE_RETRY_DELAY).await;
                        self.dispatch_capture(Some(CaptureRetry { revision, attempt }));
                    });
                }
            }
            Ok(CaptureOutcome::Finished) => {}
            Err(error) => self.report_failure(&error),
        }
    }

    fn report_failure(&self, error: &str) {
        eprintln!("[flowhub][clipboard] 读取剪贴板失败：{error}");
        crate::diagnostics::record_event(
            &self.app,
            "clipboard_capture_failed",
            json!({"stage": "read_or_store"}),
        );
    }
}

/// AppKit's NSPasteboard is main-thread confined on macOS. The clipboard
/// watcher invokes handlers from its worker thread, so every clipboard-rs
/// operation must cross the Tauri main-thread boundary before touching it.
fn run_on_main_thread<T, F>(app: &tauri::AppHandle, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let (sender, receiver) = mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = sender.send(work());
    })
    .map_err(|error| error.to_string())?;
    receiver
        .recv()
        .map_err(|_| "主线程剪贴板任务未返回".to_string())
}

pub(crate) async fn activate_private_code(
    app: tauri::AppHandle,
    code: String,
    paste: Option<PasteRequest>,
) -> Result<Value, String> {
    if !(4..=8).contains(&code.len()) || !code.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("验证码格式无效".into());
    }
    #[cfg(target_os = "macos")]
    {
        use objc2::runtime::ProtocolObject;
        use objc2_app_kit::{NSPasteboard, NSPasteboardItem};
        use objc2_foundation::{NSArray, NSString};
        tauri::async_runtime::spawn_blocking(move || {
            let revision = run_on_main_thread(&app, move || {
                let item = NSPasteboardItem::new();
                if !item.setString_forType(&NSString::from_str(&code), &NSString::from_str("public.utf8-plain-text"))
                    || !item.setString_forType(&NSString::from_str("1"), &NSString::from_str(privacy::PRIVATE_CODE_FORMAT))
                    || !item.setString_forType(&NSString::from_str("1"), &NSString::from_str("org.nspasteboard.ConcealedType"))
                {
                    return Err("无法准备验证码复制".into());
                }
                let objects = NSArray::from_slice(&[ProtocolObject::from_ref(&*item)]);
                let pasteboard = NSPasteboard::generalPasteboard();
                pasteboard.clearContents();
                if !pasteboard.writeObjects(&objects) {
                    return Err("无法复制验证码".to_owned());
                }
                Ok(Some(pasteboard.changeCount()))
            })??;
            Ok(match paste.map(|request| send_paste(&app, request, revision)) {
                Some(Ok(())) => json!({"ok":true,"copied":true,"pasted":true}),
                Some(Err(reason)) => json!({"ok":true,"copied":true,"pasted":false,"pasteReason":reason}),
                None => json!({"ok":true,"copied":true}),
            })
        }).await.map_err(|_| "无法复制验证码".to_owned())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, paste);
        Err("验证码复制仅支持 macOS".into())
    }
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn signature(kind: &str, hash: &str) -> String {
    format!("{kind}:{hash}")
}

fn normalize_file_path(value: &str) -> String {
    if value.starts_with("file://") {
        if let Ok(url) = url::Url::parse(value) {
            if let Ok(path) = url.to_file_path() {
                return path.to_string_lossy().to_string();
            }
        }
    }
    value.to_string()
}

fn image_file(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| {
            matches!(
                extension.to_lowercase().as_str(),
                "png"
                    | "jpg"
                    | "jpeg"
                    | "gif"
                    | "webp"
                    | "bmp"
                    | "tif"
                    | "tiff"
                    | "heic"
                    | "heif"
                    | "avif"
                    | "svg"
                    | "ico"
            )
        })
        .unwrap_or(false)
}

fn add_text(
    state: &AppState,
    text: &str,
    hash: &str,
    timing: &mut CaptureTiming,
    now: &str,
) -> Result<(), String> {
    let connection = timing.measure("dbOpen", || database(state))?;
    timing.measure("dbExecute", || write_text_record(&connection, text, hash, now))
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn write_text_record(
    connection: &rusqlite::Connection,
    text: &str,
    hash: &str,
    now: &str,
) -> rusqlite::Result<usize> {
    connection.execute(
        "INSERT INTO clipboard_records(kind, hash, content, size, created_at, last_seen_at, copy_count)
             VALUES ('text', ?, ?, ?, ?, ?, 1)
             ON CONFLICT(kind, hash) DO UPDATE SET content = excluded.content, size = excluded.size,
               last_seen_at = CASE WHEN julianday(excluded.last_seen_at) >= COALESCE(julianday(clipboard_records.last_seen_at), 0)
                 THEN excluded.last_seen_at ELSE clipboard_records.last_seen_at END,
               copy_count = clipboard_records.copy_count + 1",
        params![hash, text, text.len() as i64, now, now],
    )
}

fn add_image(state: &AppState, bytes: &[u8], hash: &str, now: &str) -> Result<(), String> {
    let connection = database(state)?;
    let image_dir = connection.storage_dir.join("images");
    fs::create_dir_all(&image_dir).map_err(|error| error.to_string())?;
    let file_name = format!("{hash}.png");
    let image_path = image_dir.join(&file_name);
    if !image_path.exists() {
        fs::write(&image_path, bytes).map_err(|error| error.to_string())?;
    }
    connection
        .execute(
            "INSERT INTO clipboard_records(kind, hash, file_name, size, created_at, last_seen_at, copy_count)
             VALUES ('image', ?, ?, ?, ?, ?, 1)
             ON CONFLICT(kind, hash) DO UPDATE SET
               last_seen_at = CASE WHEN julianday(excluded.last_seen_at) >= COALESCE(julianday(clipboard_records.last_seen_at), 0)
                 THEN excluded.last_seen_at ELSE clipboard_records.last_seen_at END,
               copy_count = clipboard_records.copy_count + 1",
            params![hash, file_name, bytes.len() as i64, now, now],
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn add_files(state: &AppState, paths: &[String], hash: &str, now: &str) -> Result<(), String> {
    let types: Vec<&str> = paths
        .iter()
        .map(|path| {
            if image_file(Path::new(path)) {
                "image"
            } else {
                "file"
            }
        })
        .collect();
    let size = paths
        .iter()
        .filter_map(|path| fs::metadata(path).ok())
        .map(|metadata| metadata.len())
        .sum::<u64>();
    database(state)?
        .execute(
            "INSERT INTO clipboard_records(kind, hash, file_paths, file_types, size, created_at, last_seen_at, copy_count)
             VALUES ('file', ?, ?, ?, ?, ?, ?, 1)
             ON CONFLICT(kind, hash) DO UPDATE SET file_paths = excluded.file_paths, file_types = excluded.file_types,
               size = excluded.size,
               last_seen_at = CASE WHEN julianday(excluded.last_seen_at) >= COALESCE(julianday(clipboard_records.last_seen_at), 0)
                 THEN excluded.last_seen_at ELSE clipboard_records.last_seen_at END,
               copy_count = clipboard_records.copy_count + 1",
            params![
                hash,
                serde_json::to_string(paths).map_err(|error| error.to_string())?,
                serde_json::to_string(&types).map_err(|error| error.to_string())?,
                size as i64,
                now,
                now
            ],
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

const WRITE_QUEUE_CAPACITY: usize = 64;
const WRITE_QUEUE_BYTES: usize = 64 * 1024 * 1024;

enum ClipboardPayload {
    Text(String),
    Image(Vec<u8>),
    Files(Vec<String>),
}

struct PendingClipboard {
    generation: u64,
    payload: ClipboardPayload,
    hash: String,
    captured_at: String,
    queued_at: Instant,
    capture_report: Value,
    reservation: QueueReservation,
}

// Reservation survives dequeue so the byte budget includes the in-flight write.
struct QueueReservation {
    bytes: usize,
    budget: Arc<AtomicUsize>,
}
impl QueueReservation {
    fn reserve(budget: &Arc<AtomicUsize>, bytes: usize) -> Result<Self, String> {
        budget
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |used| {
                used.checked_add(bytes)
                    .filter(|next| *next <= WRITE_QUEUE_BYTES)
            })
            .map_err(|_| "clipboard write queue memory limit reached".to_string())?;
        Ok(Self {
            bytes,
            budget: budget.clone(),
        })
    }
}
impl Drop for QueueReservation {
    fn drop(&mut self) {
        self.budget.fetch_sub(self.bytes, Ordering::AcqRel);
    }
}

#[derive(Clone)]
struct ClipboardWriter {
    generation: u64,
    sender: SyncSender<PendingClipboard>,
    budget: Arc<AtomicUsize>,
    worker: Arc<Mutex<Option<thread::JoinHandle<()>>>>,
}
impl ClipboardWriter {
    fn start(app: tauri::AppHandle, policy: CleanupPolicy) -> Result<Self, String> {
        let privacy = app.state::<ClipboardRuntime>().privacy.clone();
        let generation = privacy.lock().map_err(|e| e.to_string())?.generation;
        let (sender, receiver) = mpsc::sync_channel::<PendingClipboard>(WRITE_QUEUE_CAPACITY);
        let worker = thread::Builder::new()
            .name("clipboard-writer".into())
            .spawn(move || {
                let mut deadline = Instant::now();
                loop {
                    let Some(job) = scheduled_receive(&receiver, &mut deadline, || {
                        let result = cleanup_at(&app.state::<AppState>(), policy, Utc::now());
                        match result {
                            Ok(count) => {
                                if count > 0 {
                                    let _ = app.emit("flowhub:clipboard-updated", ());
                                }
                                if count == CLEANUP_BATCH {
                                    Duration::from_secs(1)
                                } else {
                                    CLEANUP_INTERVAL
                                }
                            }
                            Err(error) => {
                                eprintln!("[flowhub][clipboard] cleanup failed: {error}");
                                CLEANUP_INTERVAL
                            }
                        }
                    }) else {
                        break;
                    };
                    let queue_wait_ms = job.queued_at.elapsed().as_secs_f64() * 1000.0;
                    crate::diagnostics::record_event(
                        &app,
                        "clipboard_capture_timing",
                        job.capture_report.clone(),
                    );
                    let mut timing = CaptureTiming::new(&app);
                    timing.event = "clipboard_persistence_timing";
                    timing.bytes = job.reservation.bytes;
                    timing.phases.push(("queueWait", queue_wait_ms));
                    let state = app.state::<AppState>();
                    let Some(result) =
                        with_authorized_job(&privacy, job.generation, || match &job.payload {
                            ClipboardPayload::Text(text) => {
                                timing.kind = "text";
                                add_text(&state, text, &job.hash, &mut timing, &job.captured_at)
                            }
                            ClipboardPayload::Image(bytes) => {
                                timing.kind = "image";
                                timing.measure("storeImage", || {
                                    add_image(&state, bytes, &job.hash, &job.captured_at)
                                })
                            }
                            ClipboardPayload::Files(paths) => {
                                timing.kind = "file";
                                timing.measure("storeFiles", || {
                                    add_files(&state, paths, &job.hash, &job.captured_at)
                                })
                            }
                        })
                    else {
                        continue;
                    };
                    match result {
                        Ok(()) => {
                            timing.outcome = "stored";
                            let _ = timing
                                .measure("emit", || app.emit("flowhub:clipboard-updated", ()));
                        }
                        Err(_) => {
                            crate::diagnostics::record_event(
                                &app,
                                "clipboard_persistence_failed",
                                json!({"kind": timing.kind}),
                            );
                            eprintln!("[flowhub][clipboard] queued clipboard persistence failed");
                        }
                    }
                }
            })
            .map_err(|error| error.to_string())?;
        Ok(Self {
            generation,
            sender,
            budget: Arc::new(AtomicUsize::new(0)),
            worker: Arc::new(Mutex::new(Some(worker))),
        })
    }

    // Only call after the watcher has joined, so no producer clone survives.
    fn finish(self) -> Result<(), String> {
        drop(self.sender);
        if let Some(worker) = self.worker.lock().map_err(|e| e.to_string())?.take() {
            worker
                .join()
                .map_err(|_| "clipboard writer panicked".to_string())?;
        }
        Ok(())
    }
    fn enqueue(
        &self,
        payload: ClipboardPayload,
        hash: String,
        captured_at: &str,
        timing: &mut CaptureTiming,
    ) -> Result<(), String> {
        if timing.revision != clipboard_revision() {
            return Err("clipboard changed during capture".into());
        }
        let bytes = match &payload {
            ClipboardPayload::Text(value) => value.len(),
            ClipboardPayload::Image(value) => value.len(),
            ClipboardPayload::Files(paths) => paths.iter().map(String::len).sum(),
        };
        timing.bytes = bytes;
        timing.outcome = "queued";
        let report = timing.report();
        timing.outcome = "error";
        self.submit(payload, hash, captured_at, bytes, report)?;
        timing.outcome = "queued";
        timing.emit_on_drop = false;
        Ok(())
    }
}

impl ClipboardWriter {
    fn submit(
        &self,
        payload: ClipboardPayload,
        hash: String,
        captured_at: &str,
        bytes: usize,
        capture_report: Value,
    ) -> Result<(), String> {
        let reservation = QueueReservation::reserve(&self.budget, bytes)?;
        let job = PendingClipboard {
            generation: self.generation,
            payload,
            hash,
            captured_at: captured_at.into(),
            queued_at: Instant::now(),
            capture_report,
            reservation,
        };
        self.sender
            .try_send(job)
            .map_err(|_| "clipboard write queue full or unavailable".to_string())
    }
}

// Opt-in diagnostic timings contain no clipboard content, paths or hashes.
struct CaptureTiming<'a> {
    revision: Option<isize>,
    app: &'a tauri::AppHandle,
    started: Instant,
    phases: Vec<(&'static str, f64)>,
    kind: &'static str,
    bytes: usize,
    outcome: &'static str,
    event: &'static str,
    emit_on_drop: bool,
}

impl<'a> CaptureTiming<'a> {
    fn new(app: &'a tauri::AppHandle) -> Self {
        Self {
            revision: None,
            app,
            started: Instant::now(),
            phases: Vec::new(),
            kind: "unknown",
            bytes: 0,
            outcome: "error",
            event: "clipboard_capture_timing",
            emit_on_drop: true,
        }
    }
    fn measure<T>(&mut self, phase: &'static str, work: impl FnOnce() -> T) -> T {
        let started = Instant::now();
        let result = work();
        self.phases
            .push((phase, started.elapsed().as_secs_f64() * 1000.0));
        result
    }
}

impl CaptureTiming<'_> {
    fn report(&self) -> Value {
        json!({ "totalMs": self.started.elapsed().as_secs_f64() * 1000.0,
            "phases": self.phases, "kind": self.kind, "bytes": self.bytes, "outcome": self.outcome })
    }
}
impl Drop for CaptureTiming<'_> {
    fn drop(&mut self) {
        if self.emit_on_drop {
            crate::diagnostics::record_event(self.app, self.event, self.report());
        }
    }
}

enum CaptureOutcome {
    Finished,
    Retry,
}

fn capture_clipboard(app: &tauri::AppHandle, revision: isize) -> Result<CaptureOutcome, String> {
    let runtime = app.state::<ClipboardRuntime>();
    let authorization = runtime.privacy.lock().map_err(|e| e.to_string())?;
    if !authorization.permits_revision(Some(revision)) {
        return Ok(CaptureOutcome::Finished);
    }
    let mut timing = CaptureTiming::new(app);
    timing.revision = Some(revision);
    let context = timing
        .measure("context", ClipboardContext::new)
        .map_err(|error| error.to_string())?;
    // Some writers have not declared types yet. Only read payloads after authorization.
    let Ok(formats) = context.available_formats() else {
        timing.outcome = "metadata_unavailable";
        return Ok(CaptureOutcome::Retry);
    };
    if !authorization.policy.permits_formats(&formats) {
        return Ok(CaptureOutcome::Finished);
    }
    let captured_at = Utc::now().to_rfc3339();
    let writer = runtime
        .writer
        .lock()
        .expect("clipboard writer lock poisoned")
        .clone()
        .ok_or("clipboard writer unavailable")?;
    let mut changed = false;
    let mut captured = false;
    let mut failed_formats = Vec::new();

    // An advertised format may be empty or unreadable. Only stop after actually
    // reading a payload; an intentional self-copy suppression still counts.
    if timing.measure("hasFiles", || context.has(ContentFormat::Files)) {
        match timing.measure("readFiles", || context.get_files()) {
            Ok(paths) => {
                let files: Vec<String> = paths
                    .into_iter()
                    .map(|path| normalize_file_path(&path))
                    .filter(|path| !path.is_empty())
                    .collect();
                if !files.is_empty() {
                    captured = true;
                    timing.kind = "file";
                    let hash = timing.measure("hash", || sha256(files.join("\0").as_bytes()));
                    if !runtime.should_suppress(&signature("file", &hash)) {
                        writer.enqueue(
                            ClipboardPayload::Files(files),
                            hash,
                            &captured_at,
                            &mut timing,
                        )?;
                        changed = true;
                    }
                } else {
                    failed_formats.push("files_empty");
                }
            }
            Err(_) => failed_formats.push("files_read"),
        }
    }
    if !captured && timing.measure("hasImage", || context.has(ContentFormat::Image)) {
        match timing
            .measure("readImage", || context.get_image())
            .and_then(|image| timing.measure("encodePng", || image.to_png()))
        {
            Ok(png) if !png.get_bytes().is_empty() => {
                captured = true;
                let bytes = png.get_bytes();
                timing.kind = "image";
                timing.bytes = bytes.len();
                let hash = timing.measure("hash", || sha256(bytes));
                if !runtime.should_suppress(&signature("image", &hash)) {
                    writer.enqueue(
                        ClipboardPayload::Image(bytes.to_vec()),
                        hash,
                        &captured_at,
                        &mut timing,
                    )?;
                    changed = true;
                }
            }
            _ => failed_formats.push("image_read"),
        }
    }
    if !captured && timing.measure("hasText", || context.has(ContentFormat::Text)) {
        match timing.measure("readText", || context.get_text()) {
            Ok(text) if !text.trim().is_empty() => {
                captured = true;
                timing.kind = "text";
                timing.bytes = text.len();
                let hash = timing.measure("hash", || sha256(text.as_bytes()));
                if !runtime.should_suppress(&signature("text", &hash)) {
                    writer.enqueue(
                        ClipboardPayload::Text(text),
                        hash,
                        &captured_at,
                        &mut timing,
                    )?;
                    changed = true;
                }
            }
            Ok(_) => {}
            Err(_) => failed_formats.push("text_read"),
        }
    }
    if !failed_formats.is_empty() {
        crate::diagnostics::record_event(
            app,
            "clipboard_capture_fallback",
            json!({"failedFormats": failed_formats, "recovered": captured}),
        );
    }

    timing.outcome = if changed {
        "queued"
    } else if captured {
        "suppressed"
    } else {
        "empty_or_unsupported"
    };
    if captured {
        Ok(CaptureOutcome::Finished)
    } else {
        Ok(CaptureOutcome::Retry)
    }
}

pub(crate) fn poll_interval_ms(config: &Value) -> u64 {
    match config
        .pointer("/plugins/clipboard/settings/pollIntervalMs")
        .and_then(Value::as_u64)
    {
        Some(ms @ (100 | 250 | 500 | 1000)) => ms,
        _ => 500,
    }
}

fn start_monitor(app: &tauri::AppHandle, config: &Value) -> Result<(), String> {
    let runtime = app.state::<ClipboardRuntime>();
    let mut shutdown = runtime
        .shutdown
        .lock()
        .expect("clipboard monitor lock poisoned");
    if shutdown.is_some() {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    let mut watcher = ClipboardWatcherContext::new_with_interval(Duration::from_millis(
        poll_interval_ms(config),
    ))
    .map_err(|error| error.to_string())?;
    #[cfg(not(target_os = "macos"))]
    let mut watcher = ClipboardWatcherContext::new().map_err(|error| error.to_string())?;
    // Stop joins the watcher before closing and draining this writer.
    let mut writer = runtime
        .writer
        .lock()
        .expect("clipboard writer lock poisoned");
    if writer.is_none() {
        *writer = Some(ClipboardWriter::start(app.clone(), CleanupPolicy::from_config(config))?);
    }
    drop(writer);
    let observation = Arc::new(Mutex::new(ClipboardObservation::default()));
    let channel = watcher
        .add_handler(ClipboardChangeHandler {
            app: app.clone(),
            observation: observation.clone(),
        })
        .get_shutdown_channel();
    let worker = thread::spawn(move || watcher.start_watch());
    *shutdown = Some(ClipboardMonitor {
        shutdown: channel,
        worker,
        observation,
    });
    Ok(())
}

pub fn stop_monitor(app: &tauri::AppHandle) -> Result<(), String> {
    let runtime = app.state::<ClipboardRuntime>();
    let mut shutdown = runtime
        .shutdown
        .lock()
        .expect("clipboard monitor lock poisoned");
    // Hold the lifecycle lock through both joins to exclude a concurrent restart.
    let watcher_result = if let Some(monitor) = shutdown.take() {
        monitor
            .observation
            .lock()
            .expect("clipboard observation lock poisoned")
            .stopped = true;
        monitor.shutdown.stop();
        monitor
            .worker
            .join()
            .map_err(|_| "clipboard watcher panicked".to_string())
    } else {
        Ok(())
    };
    let writer = runtime
        .writer
        .lock()
        .expect("clipboard writer lock poisoned")
        .take();
    if let Some(writer) = writer {
        writer.finish()?;
    }
    watcher_result
}

pub fn apply_config(app: &tauri::AppHandle, config: &Value) -> Result<(), String> {
    {
        let runtime = app.state::<ClipboardRuntime>();
        let mut gate = runtime.privacy.lock().map_err(|e| e.to_string())?;
        gate.replace(
            crate::clipboard::privacy::Policy::from_config(config),
            clipboard_revision(),
        );
    }
    let enabled = config
        .pointer("/plugins/clipboard/enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    stop_monitor(app)?;
    if enabled {
        start_monitor(app, config)?;
    }
    Ok(())
}

fn clipboard_revision() -> Option<isize> {
    #[cfg(target_os = "macos")]
    {
        Some(objc2_app_kit::NSPasteboard::generalPasteboard().changeCount())
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

fn parse_string_array(value: Option<String>) -> Vec<String> {
    value
        .and_then(|value| serde_json::from_str(&value).ok())
        .unwrap_or_default()
}

fn clipboard_file_name(path: &str) -> &str {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(path)
}

fn image_data_url(storage_dir: &Path, file_name: &str) -> String {
    if file_name.is_empty()
        || Path::new(file_name)
            .file_name()
            .and_then(|name| name.to_str())
            != Some(file_name)
    {
        return String::new();
    }
    fs::read(storage_dir.join("images").join(file_name))
        .map(|bytes| format!("data:image/png;base64,{}", BASE64.encode(bytes)))
        .unwrap_or_default()
}

fn file_image_preview(path: &Path) -> Option<String> {
    const MAX_PREVIEW_BYTES: u64 = 8 * 1024 * 1024;
    if !path.is_absolute() || !image_file(path) || !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_PREVIEW_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_PREVIEW_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_PREVIEW_BYTES {
        return None;
    }
    let mime = match image::guess_format(&bytes).ok()? {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Gif => "image/gif",
        ImageFormat::WebP => "image/webp",
        ImageFormat::Bmp => "image/bmp",
        ImageFormat::Avif => "image/avif",
        ImageFormat::Ico => "image/x-icon",
        _ => return None,
    };
    Some(format!("data:{mime};base64,{}", BASE64.encode(bytes)))
}

pub(crate) fn native_icon_data_urls(paths: &[String]) -> HashMap<String, String> {
    if !cfg!(target_os = "macos") || paths.is_empty() {
        return HashMap::new();
    }
    const SCRIPT: &str = "ObjC.import('AppKit'); var args=$.NSProcessInfo.processInfo.arguments; var result=[]; for(var i=6;i<args.count;i++){try{var p=ObjC.unwrap(args.objectAtIndex(i));var image=$.NSWorkspace.sharedWorkspace.iconForFile(p);var bitmap=image?$.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation):null;var data=bitmap?bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG,$.NSDictionary.dictionary):null;result.push(data?ObjC.unwrap(data.base64EncodedStringWithOptions(0)):'');}catch(e){result.push('');}} console.log(JSON.stringify(result));";
    let mut command = Command::new("osascript");
    command.args(["-l", "JavaScript", "-e", SCRIPT, "--"]);
    command.args(paths);
    let Ok(output) = command.output() else {
        return HashMap::new();
    };
    let text = if output.stdout.is_empty() {
        output.stderr
    } else {
        output.stdout
    };
    let icons: Vec<String> = serde_json::from_slice(&text).unwrap_or_default();
    paths
        .iter()
        .cloned()
        .zip(icons.into_iter().map(|icon| optimize_icon_data_url(&icon)))
        .collect()
}

fn optimize_icon_data_url(base64: &str) -> String {
    if base64.is_empty() {
        return String::new();
    }
    let Ok(bytes) = BASE64.decode(base64) else {
        return String::new();
    };
    let Ok(image) = image::load_from_memory(&bytes) else {
        return format!("data:image/png;base64,{base64}");
    };
    let resized = image.thumbnail(64, 64);
    let mut output = Cursor::new(Vec::new());
    if resized.write_to(&mut output, ImageFormat::Png).is_err() {
        return format!("data:image/png;base64,{base64}");
    }
    format!(
        "data:image/png;base64,{}",
        BASE64.encode(output.into_inner())
    )
}

#[tauri::command]
pub async fn search_clipboard(
    app: tauri::AppHandle,
    query: String,
    kind: String,
    limit: usize,
    offset: usize,
    source: Option<String>,
    pinned_only: Option<bool>,
) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        search_clipboard_filtered(&app.state::<AppState>(), &query, &kind, limit, offset, source.as_deref(), pinned_only.unwrap_or(false))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
fn search_clipboard_records(
    state: &AppState,
    query: &str,
    kind: &str,
    limit: usize,
    offset: usize,
) -> Result<Vec<Value>, String> {
    search_clipboard_filtered(state,query,kind,limit,offset,None,false)
}
fn search_clipboard_filtered(state:&AppState,query:&str,kind:&str,limit:usize,offset:usize,source:Option<&str>,pinned_only:bool)->Result<Vec<Value>,String> {
    if source.is_some_and(|value|value.chars().count()>512){return Err("来源名称过长".into());}
    let connection = database(state)?;
    connection
        .create_scalar_function(
            "clipboard_file_matches",
            2,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |args| {
                let paths = parse_string_array(args.get(0)?);
                let keyword: String = args.get(1)?;
                let search_path = keyword.contains('/');
                Ok(paths.iter().any(|path| {
                    let target = if search_path { path } else { clipboard_file_name(path) };
                    target.to_lowercase().contains(&keyword)
                }))
            },
        )
        .map_err(|error| error.to_string())?;
    let policy = CleanupPolicy::from_config(
        &crate::storage::read_json(&state.paths().config_path).unwrap_or_default(),
    );
    let cutoff = (Utc::now() - chrono::Duration::days(policy.days)).to_rfc3339();
    let mut statement = connection
        .prepare(
            "SELECT id, kind, hash, content, file_name, source_name, file_paths, file_types,
                    size, created_at, last_seen_at, copy_count, pinned_at, COALESCE(note,'')
             FROM clipboard_records
             WHERE (
               ?1 = 'all'
               OR (?1 = 'text' AND kind = 'text')
               OR (?1 = 'image' AND (
                 kind = 'image'
                 OR (kind = 'file' AND json_array_length(COALESCE(file_types, '[]')) > 0
                   AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(file_types, '[]')) WHERE value <> 'image'))
               ))
               OR (?1 = 'file' AND kind = 'file' AND (
                 json_array_length(COALESCE(file_types, '[]')) = 0
                 OR EXISTS (SELECT 1 FROM json_each(COALESCE(file_types, '[]')) WHERE value <> 'image')
               ))
             )
             AND (
               ?2 = '' OR instr(lower(
                 COALESCE(content, '') || ' ' || COALESCE(source_name, '') || ' ' || COALESCE(note, '')
               ), ?2) > 0
               OR (kind = 'file' AND clipboard_file_matches(file_paths, ?2))
             )
             AND (?5 = 0 OR pinned_at IS NOT NULL OR julianday(last_seen_at) >= julianday(?6))
             AND (?7 IS NULL OR trim(COALESCE(source_name, '')) = ?7)
             AND (?8 = 0 OR pinned_at IS NOT NULL)
             ORDER BY CASE WHEN pinned_at IS NULL THEN 1 ELSE 0 END, julianday(last_seen_at) DESC, id DESC
             LIMIT ?3 OFFSET ?4",
        )
        .map_err(|error| error.to_string())?;
    let keyword = query.trim().to_lowercase();
    let normalized_kind = match kind {
        "text" | "image" | "file" => kind,
        _ => "all",
    };
    let page_limit = limit.clamp(1, 100);
    let rows = statement
        .query_map(
            params![
                normalized_kind,
                keyword,
                page_limit as i64,
                offset as i64,
                policy.days,
                cutoff,
                source.map(str::trim),
                pinned_only
            ],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, String>(9)?,
                    row.get::<_, String>(10)?,
                    row.get::<_, i64>(11)?,
                    row.get::<_, Option<String>>(12)?,
                    row.get::<_, String>(13)?,
                ))
            },
        )
        .map_err(|error| error.to_string())?;
    let mut records = Vec::new();
    for row in rows {
        let (
            id,
            record_kind,
            hash,
            content,
            _file_name,
            source_name,
            file_paths,
            file_types,
            size,
            created_at,
            last_seen_at,
            copy_count,
            pinned_at,
            note,
        ) = row.map_err(|error| error.to_string())?;
        let paths = parse_string_array(file_paths);
        let types = parse_string_array(file_types);
        let file_names: Vec<String> = paths.iter().map(|path| clipboard_file_name(path).to_owned()).collect();
        let file_type = if !types.is_empty() && types.iter().all(|value| value == &types[0]) {
            types[0].clone()
        } else {
            "file".to_string()
        };
        records.push(json!({
            "id": id,
            "kind": record_kind,
            "hash": hash,
            "content": content.unwrap_or_default(),
            "sourceName": source_name.unwrap_or_default(),
            "note": note,
            "filePaths": paths,
            "fileNames": file_names,
            "fileCount": paths.len(),
            "fileTypes": types,
            "fileType": file_type,
            "imageUrl": "",
            "fileIconUrl": "",
            "size": size,
            "createdAt": created_at,
            "lastSeenAt": last_seen_at,
            "copyCount": copy_count,
            "pinnedAt": pinned_at.unwrap_or_default(),
            "pluginId": "clipboard"
        }));
    }
    Ok(records)
}

#[tauri::command]
pub async fn load_clipboard_assets(
    app: tauri::AppHandle,
    ids: Vec<i64>,
    include_file_preview: Option<bool>,
) -> Result<HashMap<String, Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let unique_ids: Vec<i64> = ids
            .into_iter()
            .take(100)
            .collect::<std::collections::HashSet<_>>()
            .into_iter()
            .collect();
        if unique_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let include_file_preview = include_file_preview == Some(true) && unique_ids.len() == 1;
        let connection = database(&state)?;
        let mut records = Vec::new();
        let mut statement = connection
            .prepare("SELECT kind, file_name, file_paths, file_types FROM clipboard_records WHERE id = ?")
            .map_err(|error| error.to_string())?;
        for id in unique_ids {
            let record = statement
                .query_row([id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                })
                .optional()
                .map_err(|error| error.to_string())?;
            if let Some((kind, file_name, file_paths, file_types)) = record {
                let first_path = parse_string_array(file_paths)
                    .into_iter()
                    .next()
                    .unwrap_or_default();
                let image_file = include_file_preview && kind == "file" &&
                    parse_string_array(file_types).first().is_some_and(|value| value == "image");
                records.push((id, kind, file_name.unwrap_or_default(), first_path, image_file));
            }
        }
        let icon_paths: Vec<String> = records
            .iter()
            .filter(|(_, kind, _, path, preview)| kind == "file" && !path.is_empty() && !*preview)
            .map(|(_, _, _, path, _)| path.clone())
            .collect();
        let icons = application_icon_data_urls(&state, &icon_paths);
        Ok(records
            .into_iter()
            .map(|(id, kind, file_name, path, preview)| {
                let image_url = if kind == "image" {
                    image_data_url(&connection.storage_dir, &file_name)
                } else if preview {
                    file_image_preview(Path::new(&path)).unwrap_or_default()
                } else {
                    String::new()
                };
                let file_icon_url = icons.get(&path).cloned().unwrap_or_default();
                (
                    id.to_string(),
                    json!({ "imageUrl": image_url, "fileIconUrl": file_icon_url }),
                )
            })
            .collect())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn touch_copied_record(connection: &rusqlite::Connection, id: i64, at: &str, kind: &str, hash: &str) -> rusqlite::Result<usize> {
    connection.execute(
        "UPDATE clipboard_records SET
           last_seen_at = CASE WHEN julianday(?2) >= COALESCE(julianday(last_seen_at), 0)
             THEN ?2 ELSE last_seen_at END,
           copy_count = copy_count + 1 WHERE id = ?1 AND kind = ?3 AND hash = ?4",
        params![id, at, kind, hash],
    )
}

fn publish_copy_recency(app: &tauri::AppHandle, result: Result<usize, String>) {
    match result {
        Ok(count) if count > 0 => {
            let _ = app.emit("flowhub:clipboard-updated", ());
        }
        Ok(_) => {}
        Err(_) => crate::diagnostics::record_event(app, "clipboard_recency_failed", json!({})),
    }
}

fn record_existing_text_copy(app: &tauri::AppHandle, hash: &str) {
    // A suppressed self-write must update an existing history entry explicitly.
    // Do not add new memo/tool contents or bypass clipboard capture privacy.
    let state = app.state::<AppState>();
    let Ok(connection) = database(&state) else {
        return;
    };
    let existing_id = connection
        .query_row(
            "SELECT id FROM clipboard_records WHERE kind='text' AND hash=?1",
            [hash],
            |row| row.get::<_, i64>(0),
        )
        .optional();
    if let Ok(Some(id)) = existing_id {
        let result = touch_copied_record(&connection, id, &Utc::now().to_rfc3339(), "text", hash);
        drop(connection);
        publish_copy_recency(app, result.map_err(|e| e.to_string()));
    }
}

pub(crate) struct PasteRequest {
    #[cfg(target_os = "macos")]
    show_session: Option<u64>,
    #[cfg(target_os = "macos")]
    source_generation: u64,
}

impl PasteRequest {
    pub(crate) fn capture() -> Self {
        Self {
            #[cfg(target_os = "macos")]
            show_session: crate::MAIN_VISIBILITY.lock().unwrap().active_session(),
            #[cfg(target_os = "macos")]
            source_generation: crate::macos::launcher_activation::source_generation(),
        }
    }
}

fn send_paste(
    app: &tauri::AppHandle,
    request: PasteRequest,
    revision: Option<isize>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use crate::macos::launcher_activation::{prepare_paste, try_paste_to_source};

        let receipt = prepare_paste(app, request.show_session, request.source_generation)?;
        let deadline = Instant::now() + Duration::from_millis(500);
        thread::sleep(Duration::from_millis(70));
        loop {
            if try_paste_to_source(app, receipt, move || {
                if clipboard_revision() != revision {
                    return Err("剪贴板已变化，本次未自动粘贴".into());
                }
                send_paste_keys()
            })? {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err("已复制；接收窗口尚未就绪，请手动粘贴".into());
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (request, revision);
        hide_main(app);
        thread::sleep(Duration::from_millis(70));
        send_paste_keys()
    }
}

fn send_paste_keys() -> Result<(), String> {
    let mut enigo = Enigo::new(&Settings::default()).map_err(|error| error.to_string())?;
    #[cfg(target_os = "macos")]
    let modifier = Key::Meta;
    #[cfg(not(target_os = "macos"))]
    let modifier = Key::Control;
    enigo
        .key(modifier, Direction::Press)
        .map_err(|error| error.to_string())?;
    let key_result = enigo
        .key(Key::Unicode('v'), Direction::Click)
        .map_err(|error| error.to_string());
    let release_result = enigo
        .key(modifier, Direction::Release)
        .map_err(|error| error.to_string());
    key_result?;
    release_result
}

pub async fn paste_text(app: &tauri::AppHandle, text: &str) -> Result<Value, String> {
    if text.trim().is_empty() {
        return Ok(json!({ "ok": false, "reason": "内容为空" }));
    }
    let request = PasteRequest::capture();
    let app = app.clone();
    let text = text.to_string();
    tauri::async_runtime::spawn_blocking(move || paste_text_blocking(&app, text, request))
        .await
        .map_err(|error| error.to_string())?
}

fn paste_text_blocking(
    app: &tauri::AppHandle,
    text: String,
    request: PasteRequest,
) -> Result<Value, String> {
    let hash = sha256(text.as_bytes());
    app.state::<ClipboardRuntime>()
        .suppress(signature("text", &hash));
    let revision = run_on_main_thread(app, move || {
        ClipboardContext::new()
            .and_then(|context| context.set_text(text))
            .map(|_| clipboard_revision())
            .map_err(|error| error.to_string())
    })??;
    record_existing_text_copy(app, &hash);
    let paste = send_paste(app, request, revision);
    Ok(match paste {
        Ok(()) => json!({ "ok": true, "pasted": true }),
        Err(reason) => json!({ "ok": true, "pasted": false, "pasteReason": reason }),
    })
}

#[tauri::command]
pub fn copy_text(app: tauri::AppHandle, text: String) -> Result<Value, String> {
    run_on_main_thread(&app, move || {
        let context = ClipboardContext::new().map_err(|error| error.to_string())?;
        context.set_text(text).map_err(|error| error.to_string())
    })??;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn activate_clipboard(app: tauri::AppHandle, id: i64) -> Result<Value, String> {
    let request = PasteRequest::capture();
    tauri::async_runtime::spawn_blocking(move || activate_clipboard_record(&app, id, request))
        .await
        .map_err(|error| error.to_string())?
}

// Only owned data crosses the UI boundary. A StorageConnection holds a read
// lease that save_config may need to acquire exclusively on the main thread.
struct HistoryCopy {
    storage_dir: std::path::PathBuf,
    id: i64,
    kind: String,
    hash: String,
}

impl HistoryCopy {
    fn record(&self, state: &AppState) -> Result<usize, String> {
        let connection = database(state)?;
        if connection.storage_dir != self.storage_dir {
            return Ok(0);
        }
        touch_copied_record(&connection, self.id, &Utc::now().to_rfc3339(), &self.kind, &self.hash)
            .map_err(|e| e.to_string())
    }
}

fn read_history_copy(state: &AppState, id: i64) -> Result<Option<(HistoryCopy, ClipboardPayload)>, String> {
    let connection = database(state)?;
    let record = connection
        .query_row(
            "SELECT kind, hash, content, file_name, file_paths FROM clipboard_records WHERE id = ?",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((kind, hash, content, file_name, file_paths)) = record else {
        return Ok(None);
    };
    let copy = HistoryCopy { storage_dir: connection.storage_dir.clone(), id, kind, hash };
    let payload = match copy.kind.as_str() {
        "text" => ClipboardPayload::Text(content.unwrap_or_default()),
        "file" => {
            let files = parse_string_array(file_paths);
            drop(connection);
            let files: Vec<_> = files.into_iter().filter(|path| Path::new(path).exists()).collect();
            ClipboardPayload::Files(files)
        }
        "image" => ClipboardPayload::Image(
            fs::read(connection.storage_dir.join("images").join(file_name.unwrap_or_default()))
                .map_err(|_| "图片文件不存在或已损坏".to_string())?,
        ),
        _ => return Err("未知剪贴板记录类型".into()),
    };
    Ok(Some((copy, payload)))
}

fn activate_clipboard_record(
    app: &tauri::AppHandle,
    id: i64,
    request: PasteRequest,
) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let Some((copy, payload)) = read_history_copy(&state, id)? else {
        return Ok(json!({ "ok": false, "reason": "剪贴板记录不存在或已过期" }));
    };
    if matches!(&payload, ClipboardPayload::Files(files) if files.is_empty()) {
        return Ok(json!({ "ok": false, "reason": "文件已不存在或无法访问" }));
    }
    app.state::<ClipboardRuntime>().suppress(signature(&copy.kind, &copy.hash));
    let revision = run_on_main_thread(app, move || {
        let context = ClipboardContext::new().map_err(|error| error.to_string())?;
        match payload {
            ClipboardPayload::Text(text) => context.set_text(text),
            ClipboardPayload::Files(files) => context.set_files(files),
            ClipboardPayload::Image(bytes) => {
                let image = RustImageData::from_bytes(&bytes).map_err(|error| error.to_string())?;
                context.set_image(image)
            }
        }
        .map(|_| clipboard_revision())
        .map_err(|error| error.to_string())
    })??;
    publish_copy_recency(app, copy.record(&state));
    let paste = send_paste(app, request, revision);
    Ok(match paste {
        Ok(()) => json!({ "ok": true, "pasted": true }),
        Err(reason) => json!({ "ok": true, "pasted": false, "pasteReason": reason }),
    })
}

#[tauri::command]
pub fn delete_clipboard(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: i64,
) -> Result<Value, String> {
    let mut connection = database(&state)?;
    let (removed, image) = delete_record_transaction(&mut connection, id, |tx, name| {
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM clipboard_records WHERE file_name=?)",
            [name],
            |row| row.get(0),
        )
    })
    .map_err(|error| error.to_string())?;
    if !removed {
        return Ok(json!({ "ok": false, "reason": "剪贴板记录不存在或已删除" }));
    }
    // Filesystem cleanup is best effort and only runs after the database commit.
    // Keep the storage lease held so a path migration cannot redirect cleanup.
    if let Some(name) = image {
        remove_managed_image(&connection.storage_dir, &name);
    }
    let _ = app.emit("flowhub:clipboard-updated", ());
    Ok(json!({ "ok": true }))
}

fn delete_record_transaction(
    connection: &mut rusqlite::Connection,
    id: i64,
    referenced: impl FnOnce(&rusqlite::Transaction<'_>, &str) -> rusqlite::Result<bool>,
) -> rusqlite::Result<(bool, Option<String>)> {
    let tx = connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let file_name: Option<String> = tx
        .query_row(
            "SELECT file_name FROM clipboard_records WHERE id = ? AND kind = 'image'",
            [id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let removed = tx.execute("DELETE FROM clipboard_records WHERE id = ?", [id])?;
    if removed == 0 {
        return Ok((false, None));
    }
    let image = match file_name {
        Some(name) if !referenced(&tx, &name)? => Some(name),
        _ => None,
    };
    tx.commit()?;
    Ok((true, image))
}

// 置顶只改 pinned_at：清理时按 pinned_at IS NULL 过滤，收藏内容不会被过期、
// 条数或容量规则删掉，也不占用这些预算。
fn set_pinned(state: &AppState, id: i64, pinned: bool) -> Result<Value, String> {
    let connection = database(state)?;
    let now = Utc::now().to_rfc3339();
    let updated = connection
        .execute(
            "UPDATE clipboard_records SET pinned_at = CASE WHEN ?2 THEN ?3 ELSE NULL END WHERE id = ?1",
            params![id, pinned, now],
        )
        .map_err(|error| error.to_string())?;
    if updated == 0 {
        return Ok(json!({ "ok": false, "reason": "剪贴板记录不存在或已删除" }));
    }
    Ok(json!({ "ok": true, "pinned": pinned }))
}

#[tauri::command]
pub fn pin_clipboard(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: i64,
    pinned: bool,
) -> Result<Value, String> {
    let result = set_pinned(&state, id, pinned)?;
    if result["ok"] == json!(true) {
        let _ = app.emit("flowhub:clipboard-updated", ());
    }
    Ok(result)
}

// 纯文本粘贴的取文本规则：图片没有文本表示，文件记录粘贴绝对路径。
enum PlainText {
    Text(String),
    Unavailable(String),
}

fn plain_text(state: &AppState, id: i64) -> Result<PlainText, String> {
    let connection = database(state)?;
    let record = connection
        .query_row(
            "SELECT kind, content, file_paths FROM clipboard_records WHERE id = ?",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((kind, content, file_paths)) = record else {
        return Ok(PlainText::Unavailable("剪贴板记录不存在或已过期".into()));
    };
    let text = match kind.as_str() {
        "text" => content.unwrap_or_default(),
        "file" => parse_string_array(file_paths).join("\n"),
        "image" => return Ok(PlainText::Unavailable("图片记录没有可粘贴的文本".into())),
        _ => return Ok(PlainText::Unavailable("未知剪贴板记录类型".into())),
    };
    if text.trim().is_empty() {
        return Ok(PlainText::Unavailable("这条记录没有可粘贴的文本".into()));
    }
    Ok(PlainText::Text(text))
}

#[tauri::command]
pub async fn paste_clipboard_text(app: tauri::AppHandle, id: i64) -> Result<Value, String> {
    let request = PasteRequest::capture();
    tauri::async_runtime::spawn_blocking(move || paste_clipboard_record_as_text(&app, id, request))
        .await
        .map_err(|error| error.to_string())?
}

fn paste_clipboard_record_as_text(
    app: &tauri::AppHandle,
    id: i64,
    request: PasteRequest,
) -> Result<Value, String> {
    let text = match plain_text(&app.state::<AppState>(), id)? {
        PlainText::Text(text) => text,
        PlainText::Unavailable(reason) => return Ok(json!({ "ok": false, "reason": reason })),
    };
    // 纯文本是以应用自己写入剪贴板的，按新文本指纹抑制回采，避免多出一条重复记录。
    let hash = sha256(text.as_bytes());
    app.state::<ClipboardRuntime>()
        .suppress(signature("text", &hash));
    let revision = run_on_main_thread(app, move || {
        ClipboardContext::new()
            .map_err(|error| error.to_string())?
            .set_text(text)
            .map(|_| clipboard_revision())
            .map_err(|error| error.to_string())
    })??;
    record_existing_text_copy(app, &hash);
    let paste = send_paste(app, request, revision);
    Ok(match paste {
        Ok(()) => json!({ "ok": true, "pasted": true, "plain": true }),
        Err(reason) => json!({ "ok": true, "pasted": false, "plain": true, "pasteReason": reason }),
    })
}

// 编辑文本副本：写入一条新的文本记录，原记录保持不动；编辑结果与已有文本相同
// 时只刷新那条记录的时间与次数。
fn edited_copy(state: &AppState, id: i64, content: &str) -> Result<Value, String> {
    let text = content.trim_end().to_string();
    if text.trim().is_empty() {
        return Ok(json!({ "ok": false, "reason": "编辑后的内容不能为空" }));
    }
    let connection = database(state)?;
    let editable: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM clipboard_records WHERE id = ? AND kind = 'text')",
            [id],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if !editable {
        return Ok(json!({ "ok": false, "reason": "只有文本记录可以编辑副本" }));
    }
    let hash = sha256(text.as_bytes());
    let now = Utc::now().to_rfc3339();
    write_text_record(&connection, &text, &hash, &now)
        .map_err(|error| error.to_string())?;
    let new_id: i64 = connection
        .query_row(
            "SELECT id FROM clipboard_records WHERE kind = 'text' AND hash = ?",
            [&hash],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "id": new_id, "hash": hash }))
}

#[tauri::command]
pub fn edit_clipboard(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: i64,
    content: String,
) -> Result<Value, String> {
    let result = edited_copy(&state, id, &content)?;
    if result["ok"] == json!(true) {
        let _ = app.emit("flowhub:clipboard-updated", ());
    }
    Ok(result)
}

// Maintenance is checked before every queued job as well as on idle timeout,
// so a continuously nonempty queue cannot starve it. Disconnect wakes immediately.
fn scheduled_receive<T>(
    receiver: &mpsc::Receiver<T>,
    deadline: &mut Instant,
    mut maintain: impl FnMut() -> Duration,
) -> Option<T> {
    loop {
        if Instant::now() >= *deadline {
            *deadline = Instant::now() + maintain();
        }
        match receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(job) => return Some(job),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => return None,
        }
    }
}

// Lock order: privacy -> storage. Config application releases privacy before
// joining the writer; migrations drain the writer before taking storage locks.
fn with_authorized_job<T>(
    privacy: &Mutex<crate::clipboard::privacy::Gate>,
    generation: u64,
    persist: impl FnOnce() -> T,
) -> Option<T> {
    let gate = privacy.lock().expect("clipboard privacy lock poisoned");
    if !gate.permits_job(generation) {
        return None;
    }
    Some(persist()) // Keep authorization until the write has completed.
}

const CLEANUP_INTERVAL: Duration = Duration::from_secs(60);
const CLEANUP_BATCH: usize = 256;

#[derive(Clone, Copy, Debug)]
struct CleanupPolicy {
    days: i64,
    max_records: i64,
    max_bytes: i64,
}
impl CleanupPolicy {
    fn from_config(config: &Value) -> Self {
        let settings = &config["plugins"]["clipboard"]["settings"];
        Self {
            days: settings["retentionDays"]
                .as_i64()
                .unwrap_or(30)
                .clamp(0, 3650),
            max_records: settings["maxRecords"].as_i64().unwrap_or(0).max(0),
            max_bytes: settings["maxBytes"].as_i64().unwrap_or(0).max(0),
        }
    }
}

// Only generated SHA-256 PNG basenames, regular files, and a real images
// directory are managed. Never follow symlinks or delete referenced user files.
fn remove_managed_image(storage: &Path, name: &str) {
    let Some(hash) = name.strip_suffix(".png") else {
        return;
    };
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return;
    }
    let directory = storage.join("images");
    if !fs::symlink_metadata(&directory)
        .map(|m| m.file_type().is_dir())
        .unwrap_or(false)
    {
        return;
    }
    let path = directory.join(name);
    if fs::symlink_metadata(&path)
        .map(|m| m.file_type().is_file())
        .unwrap_or(false)
    {
        let _ = fs::remove_file(path); // A failed unlink is retried by the orphan sweep.
    }
}

fn cleanup_at(
    state: &AppState,
    policy: CleanupPolicy,
    now: chrono::DateTime<Utc>,
) -> Result<usize, String> {
    let mut connection = database(state)?;
    let storage = connection.storage_dir.clone();
    let tx = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    // Logical payload bytes: UTF-8 text, encoded PNG, serialized file paths.
    // Referenced files' sizes and SQLite pages/WAL/index overhead are excluded.
    let cutoff = (now - chrono::Duration::days(policy.days)).to_rfc3339();
    let ids: Vec<i64> = {
        let mut stmt = tx
            .prepare(
                "WITH ranked AS (
            SELECT id, last_seen_at,
              row_number() OVER (ORDER BY last_seen_at DESC, id DESC) AS position,
              sum(CASE WHEN kind='image' THEN max(size,0)
                       WHEN kind='text' THEN length(CAST(COALESCE(content,'') AS BLOB))
                       ELSE length(CAST(COALESCE(file_paths,'') AS BLOB)) END)
                OVER (ORDER BY last_seen_at DESC, id DESC) AS bytes
            FROM clipboard_records
            WHERE pinned_at IS NULL)
            SELECT id FROM ranked WHERE (?1 > 0 AND julianday(last_seen_at) < julianday(?2))
              OR (?3 > 0 AND position > ?3) OR (?4 > 0 AND bytes > ?4)
            ORDER BY last_seen_at, id LIMIT ?5",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                params![
                    policy.days,
                    cutoff,
                    policy.max_records,
                    policy.max_bytes,
                    CLEANUP_BATCH as i64
                ],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    for id in &ids {
        tx.execute("DELETE FROM clipboard_records WHERE id=?", [id])
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    // Keep the storage lease through unlink; the writer serializes image writes
    // with this sweep, and config saves drain it before switching directories.
    let referenced: std::collections::HashSet<String> = {
        let mut stmt = connection
            .prepare("SELECT file_name FROM clipboard_records WHERE file_name IS NOT NULL")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    if let Ok(entries) = fs::read_dir(storage.join("images")) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !referenced.contains(&name) {
                remove_managed_image(&storage, &name);
            }
        }
    }
    Ok(ids.len())
}

#[cfg(test)]
mod observation_tests {
    use super::*;

    #[test]
    fn delayed_retry_applies_only_to_its_own_revision_and_active_monitor() {
        let mut observation = ClipboardObservation::default();
        let retry = CaptureRetry {
            revision: 10,
            attempt: 1,
        };

        assert!(observation.begin_capture(10, None));
        assert!(!observation.begin_capture(10, None));
        assert!(observation.begin_capture(10, Some(retry)));
        assert!(!observation.begin_capture(11, Some(retry)));
        assert!(observation.begin_capture(11, None));
        assert!(!observation.begin_capture(11, Some(retry)));

        observation.stopped = true;
        assert!(!observation.begin_capture(12, None));
        assert!(!observation.begin_capture(11, Some(CaptureRetry { revision: 11, ..retry })));
    }

    #[test]
    fn clipboard_interval_uses_supported_presets_or_the_default() {
        assert_eq!(poll_interval_ms(&json!({})), 500);
        let mut config = json!({"plugins": {"clipboard": {"settings": {}}}});
        for value in [100, 250, 500, 1000] {
            config["plugins"]["clipboard"]["settings"]["pollIntervalMs"] = json!(value);
            assert_eq!(poll_interval_ms(&config), value);
        }
        for value in [json!(0), json!(50), json!(1001), json!("250"), json!(250.5)] {
            config["plugins"]["clipboard"]["settings"]["pollIntervalMs"] = value;
            assert_eq!(poll_interval_ms(&config), 500);
        }
    }
}

#[cfg(test)]
mod writer_tests {
    use super::*;

    #[test]
    fn privacy_transition_waits_for_inflight_and_discards_queued_images_after_resume() {
        let f = crate::storage::tests::Fixture::new();
        let privacy = Arc::new(Mutex::new(crate::clipboard::privacy::Gate::new()));
        let worker_gate = privacy.clone();
        let state = f.state.clone();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            with_authorized_job(&worker_gate, 0, || {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                add_image(&state, b"existing", "existing", "now").unwrap();
            })
        });
        entered_rx.recv().unwrap();
        let transition_gate = privacy.clone();
        let (done_tx, done_rx) = mpsc::channel();
        let transition = thread::spawn(move || {
            let mut gate = transition_gate.lock().unwrap();
            let mut policy = gate.policy.clone();
            policy.paused = true;
            gate.replace(policy, Some(3));
            done_tx.send(()).unwrap();
        });
        assert!(done_rx.recv_timeout(Duration::from_millis(30)).is_err());
        release_tx.send(()).unwrap();
        worker.join().unwrap();
        done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        transition.join().unwrap();
        let (sender, receiver) = mpsc::sync_channel(2);
        let writer = ClipboardWriter {
            generation: 0,
            sender,
            budget: Arc::new(AtomicUsize::new(0)),
            worker: Arc::new(Mutex::new(None)),
        };
        writer
            .submit(
                ClipboardPayload::Image(vec![1, 2]),
                "private".into(),
                "now",
                2,
                json!({}),
            )
            .unwrap();
        {
            let mut gate = privacy.lock().unwrap();
            let mut policy = gate.policy.clone();
            policy.paused = false;
            gate.replace(policy, Some(4));
        }
        let job = receiver.recv().unwrap();
        assert!(with_authorized_job(&privacy, job.generation, || add_image(
            &f.state, b"private", &job.hash, "now"
        ))
        .is_none());
        drop(job);
        assert_eq!(writer.budget.load(Ordering::Acquire), 0);
        assert!(!f
            .state
            .paths()
            .storage_dir
            .join("images/private.png")
            .exists());
        assert_eq!(
            database(&f.state)
                .unwrap()
                .query_row("SELECT count(*) FROM clipboard_records", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn finish_waits_for_in_flight_write_and_drains_queued_images_before_migration() {
        let fixture = crate::storage::tests::Fixture::new();
        let state = fixture.state.clone();
        let (sender, receiver) = mpsc::sync_channel::<PendingClipboard>(2);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let first = receiver.recv().unwrap();
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            for job in std::iter::once(first).chain(receiver) {
                if let ClipboardPayload::Image(bytes) = job.payload {
                    add_image(&state, &bytes, &job.hash, &job.captured_at).unwrap();
                }
            }
        });
        let writer = ClipboardWriter {
            generation: 0,
            sender,
            budget: Arc::new(AtomicUsize::new(0)),
            worker: Arc::new(Mutex::new(Some(worker))),
        };
        for hash in ["one", "two"] {
            writer
                .submit(
                    ClipboardPayload::Image(vec![1, 2, 3]),
                    hash.into(),
                    "now",
                    3,
                    json!({}),
                )
                .unwrap();
        }
        entered_rx.recv().unwrap();
        let budget = writer.budget.clone();
        let (done_tx, done_rx) = mpsc::channel();
        let stopper = thread::spawn(move || {
            done_tx.send(writer.finish()).unwrap();
        });
        assert!(done_rx.recv_timeout(Duration::from_millis(50)).is_err());
        release_tx.send(()).unwrap();
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .unwrap();
        stopper.join().unwrap();
        assert_eq!(budget.load(Ordering::Acquire), 0);
        let target = fixture.root.join("target");
        crate::storage::switch_storage(&fixture.state, &target).unwrap();
        let connection = database(&fixture.state).unwrap();
        let count: i64 = connection
            .query_row("SELECT count(*) FROM clipboard_records", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);
        for hash in ["one", "two"] {
            assert_eq!(
                fs::read(target.join(format!("images/{hash}.png"))).unwrap(),
                vec![1, 2, 3]
            );
        }
    }

    #[test]
    fn blocked_writer_keeps_fifo_and_releases_budget_on_full_and_disconnect() {
        let (sender, receiver) = mpsc::sync_channel(2);
        let writer = ClipboardWriter {
            generation: 0,
            sender,
            budget: Arc::new(AtomicUsize::new(0)),
            worker: Arc::new(Mutex::new(None)),
        };
        let submit = |id: &str| {
            writer.submit(
                ClipboardPayload::Text(id.into()),
                id.into(),
                "capture-time",
                id.len(),
                json!({}),
            )
        };
        // No consumer runs: submitting must return while persistence is stalled.
        submit("one").unwrap();
        submit("two").unwrap();
        assert!(submit("three").is_err());
        assert_eq!(writer.budget.load(Ordering::Acquire), 6);
        let first = receiver.recv().unwrap();
        assert_eq!(first.hash, "one");
        assert_eq!(first.captured_at, "capture-time");
        assert_eq!(writer.budget.load(Ordering::Acquire), 6); // in-flight is charged
        drop(first);
        submit("four").unwrap();
        assert_eq!(receiver.recv().unwrap().hash, "two");
        assert_eq!(receiver.recv().unwrap().hash, "four");
        assert_eq!(writer.budget.load(Ordering::Acquire), 0);
        drop(receiver);
        assert!(submit("five").is_err());
        assert_eq!(writer.budget.load(Ordering::Acquire), 0);
    }

    #[test]
    fn queue_memory_limit_rejects_overflow_and_recovers_after_release() {
        let budget = Arc::new(AtomicUsize::new(0));
        let full = QueueReservation::reserve(&budget, WRITE_QUEUE_BYTES).unwrap();
        assert!(QueueReservation::reserve(&budget, 1).is_err());
        assert!(QueueReservation::reserve(&budget, usize::MAX).is_err());
        assert_eq!(budget.load(Ordering::Acquire), WRITE_QUEUE_BYTES);
        drop(full);
        let small = QueueReservation::reserve(&budget, 42).unwrap();
        assert_eq!(budget.load(Ordering::Acquire), 42);
        drop(small);
        assert_eq!(budget.load(Ordering::Acquire), 0);
    }
}

#[cfg(test)]
mod cleanup_tests {
    use super::*;
    use crate::storage::tests::Fixture;
    fn now() -> chrono::DateTime<Utc> {
        "2026-09-09T00:00:00Z".parse().unwrap()
    }
    fn policy(days: i64, max_records: i64, max_bytes: i64) -> CleanupPolicy {
        CleanupPolicy {
            days,
            max_records,
            max_bytes,
        }
    }
    fn text(f: &Fixture, hash: &str, time: &str, content: &str) {
        database(&f.state).unwrap().execute("INSERT INTO clipboard_records(kind,hash,content,size,created_at,last_seen_at) VALUES ('text',?1,?2,999999,?3,?3)", params![hash, content, time]).unwrap();
    }
    fn count(f: &Fixture) -> i64 {
        database(&f.state)
            .unwrap()
            .query_row("SELECT count(*) FROM clipboard_records", [], |r| r.get(0))
            .unwrap()
    }
    #[test]
    fn idle_timeout_cleans_without_save_or_restart_and_zero_keeps_history() {
        let f = Fixture::new();
        text(&f, "boundary", "2026-09-08T00:00:00Z", "abc");
        text(&f, "old", "2026-09-07T23:59:59Z", "abc");
        assert_eq!(cleanup_at(&f.state, policy(0, 0, 0), now()).unwrap(), 0);
        assert_eq!(cleanup_at(&f.state, policy(1, 0, 0), now()).unwrap(), 1);
        let (tx, rx) = mpsc::channel::<()>();
        let state = f.state.clone();
        let (cleaned_tx, cleaned_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut deadline = Instant::now() + Duration::from_millis(5);
            assert!(scheduled_receive(&rx, &mut deadline, || {
                let removed = cleanup_at(
                    &state,
                    policy(1, 0, 0),
                    now() + chrono::Duration::seconds(1),
                )
                .unwrap();
                cleaned_tx.send(removed).unwrap();
                Duration::from_secs(60)
            })
            .is_none());
        });
        assert_eq!(cleaned_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 1);
        drop(tx);
        worker.join().unwrap();
    }
    #[test]
    fn opt_in_limits_use_utf8_bytes_and_stable_oldest_first_order() {
        let f = Fixture::new();
        assert_eq!(CleanupPolicy::from_config(&json!({})).max_records, 0);
        assert_eq!(CleanupPolicy::from_config(&json!({})).max_bytes, 0);
        for hash in ["a", "b", "c"] {
            text(&f, hash, "2026-09-09T00:00:00Z", "中文");
        }
        assert_eq!(cleanup_at(&f.state, policy(0, 2, 0), now()).unwrap(), 1);
        assert_eq!(cleanup_at(&f.state, policy(0, 0, 6), now()).unwrap(), 1);
        let hash: String = database(&f.state)
            .unwrap()
            .query_row("SELECT hash FROM clipboard_records", [], |r| r.get(0))
            .unwrap();
        assert_eq!(hash, "c");
        assert_eq!(cleanup_at(&f.state, policy(0, 0, 5), now()).unwrap(), 1);
        assert_eq!(count(&f), 0);
    }
    #[test]
    fn batches_bound_deletes_under_continuous_writes() {
        let f = Fixture::new();
        for id in 0..300 {
            text(&f, &id.to_string(), "2026-09-01T00:00:00Z", "x");
        }
        assert_eq!(
            cleanup_at(&f.state, policy(1, 0, 0), now()).unwrap(),
            CLEANUP_BATCH
        );
        text(&f, "new", "2026-09-09T00:00:00Z", "x");
        assert_eq!(cleanup_at(&f.state, policy(1, 0, 0), now()).unwrap(), 44);
        assert_eq!(count(&f), 1);
    }
    #[test]
    fn nonempty_queue_does_not_starve_maintenance() {
        let (tx, rx) = mpsc::channel();
        for id in 0..100 {
            tx.send(id).unwrap();
        }
        let mut deadline = Instant::now();
        let mut runs = 0;
        for id in 0..100 {
            assert_eq!(
                scheduled_receive(&rx, &mut deadline, || {
                    runs += 1;
                    Duration::ZERO
                }),
                Some(id)
            );
        }
        assert_eq!(runs, 100);
    }
    #[test]
    fn file_reference_bytes_exclude_original_file_size() {
        let f = Fixture::new();
        database(&f.state).unwrap().execute("INSERT INTO clipboard_records(kind,hash,file_paths,size,created_at,last_seen_at) VALUES ('file','f','[\"/a\"]',999999999,'2026-09-09T00:00:00Z','2026-09-09T00:00:00Z')", []).unwrap();
        assert_eq!(cleanup_at(&f.state, policy(0, 0, 6), now()).unwrap(), 0);
        assert_eq!(cleanup_at(&f.state, policy(0, 0, 5), now()).unwrap(), 1);
    }
    #[test]
    fn recovery_journal_blocks_cleanup_and_images_directory_symlink_is_preserved() {
        let f = Fixture::new();
        text(&f, "old", "2026-09-01T00:00:00Z", "x");
        let journal = f.root.join(".flowhub-config-save");
        fs::create_dir(&journal).unwrap();
        fs::write(
            journal.join("journal.json"),
            serde_json::to_vec(
                &json!({"committed":false,"database":f.state.paths().db_path,"files":[]}),
            )
            .unwrap(),
        )
        .unwrap();
        assert!(cleanup_at(&f.state, policy(1, 0, 0), now()).is_err());
        fs::remove_dir_all(journal).unwrap();
        assert_eq!(count(&f), 1);
        let outside = f.root.join("outside-images");
        fs::create_dir(&outside).unwrap();
        let name = format!("{}.png", "d".repeat(64));
        fs::write(outside.join(&name), b"safe").unwrap();
        std::os::unix::fs::symlink(&outside, f.state.paths().storage_dir.join("images")).unwrap();
        assert_eq!(cleanup_at(&f.state, policy(1, 0, 0), now()).unwrap(), 1);
        assert!(outside.join(name).exists());
    }
    #[test]
    fn attachments_orphans_other_tables_and_migration_are_isolated() {
        let f = Fixture::new();
        let source = f.state.paths().storage_dir;
        let hash = "a".repeat(64);
        add_image(&f.state, b"png", &hash, "2026-09-01T00:00:00Z").unwrap();
        let db = database(&f.state).unwrap();
        db.execute("INSERT INTO usage_records(target_type,target_key,title,first_used_at,last_used_at) VALUES ('web','keep','keep','now','now')", []).unwrap();
        drop(db);
        crate::storage::replace_catalog(&mut database(&f.state).unwrap(), &[json!({"id":"keep"})])
            .unwrap();
        let target = f.root.join("target");
        crate::storage::switch_storage(&f.state, &target).unwrap();
        let orphan = format!("{}.png", "b".repeat(64));
        fs::write(target.join("images").join(&orphan), b"orphan").unwrap();
        fs::write(target.join("images/user.png"), b"user").unwrap();
        let outside = f.root.join("outside");
        fs::write(&outside, b"safe").unwrap();
        let link = target
            .join("images")
            .join(format!("{}.png", "c".repeat(64)));
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert_eq!(cleanup_at(&f.state, policy(1, 0, 0), now()).unwrap(), 1);
        assert!(source.join(format!("images/{hash}.png")).exists());
        assert!(!target.join(format!("images/{hash}.png")).exists());
        assert!(!target.join("images").join(orphan).exists());
        assert!(target.join("images/user.png").exists());
        assert!(link.symlink_metadata().unwrap().file_type().is_symlink());
        remove_managed_image(&target, "../../outside");
        assert_eq!(fs::read(outside).unwrap(), b"safe");
        let db = database(&f.state).unwrap();
        assert_eq!(crate::storage::catalog_items(&db).unwrap()[0]["id"], "keep");
        assert_eq!(
            db.query_row("SELECT count(*) FROM usage_records", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
}

#[cfg(test)]
mod record_tests {
    use super::*;
    use crate::storage::tests::Fixture;

    fn fixture() -> Fixture {
        fixture_with_retention(0)
    }

    fn fixture_with_retention(days: i64) -> Fixture {
        let f = Fixture::new();
        crate::storage::write_json_atomic(
            &f.state.paths().config_path,
            &json!({ "plugins": { "clipboard": { "settings": { "retentionDays": days } } } }),
        )
        .unwrap();
        f
    }

    #[test]
    fn deletion_reference_query_failure_rolls_back_record() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE clipboard_records(id INTEGER PRIMARY KEY,kind TEXT,file_name TEXT);
            INSERT INTO clipboard_records VALUES(1,'image','shared.png');").unwrap();
        let result = delete_record_transaction(&mut db, 1, |tx, _| {
            tx.query_row("SELECT missing_column FROM clipboard_records", [], |row| row.get(0))
        });
        assert!(result.is_err());
        assert_eq!(db.query_row("SELECT count(*) FROM clipboard_records WHERE id=1", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert!(db.is_autocommit());
    }

    #[test]
    fn deletion_preserves_shared_images_and_returns_only_committed_orphans() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE clipboard_records(id INTEGER PRIMARY KEY,kind TEXT,file_name TEXT);
            INSERT INTO clipboard_records VALUES(1,'image','shared.png'),(2,'image','shared.png'),(3,'text',NULL);").unwrap();
        let check = |tx: &rusqlite::Transaction<'_>, name: &str| tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM clipboard_records WHERE file_name=?)", [name], |row| row.get(0));
        assert_eq!(delete_record_transaction(&mut db, 1, check).unwrap(), (true, None));
        assert_eq!(delete_record_transaction(&mut db, 2, check).unwrap(), (true, Some("shared.png".into())));
        assert_eq!(delete_record_transaction(&mut db, 3, |_, _| panic!("text needs no image lookup")).unwrap(), (true, None));
        assert_eq!(delete_record_transaction(&mut db, 2, |_, _| panic!("missing row needs no lookup")).unwrap(), (false, None));
    }

    #[test]
    fn deletion_commit_failure_rolls_back_without_returning_image_for_cleanup() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;
            CREATE TABLE clipboard_records(id INTEGER PRIMARY KEY,kind TEXT,file_name TEXT);
            CREATE TABLE refs(record_id INTEGER REFERENCES clipboard_records(id) DEFERRABLE INITIALLY DEFERRED);
            INSERT INTO clipboard_records VALUES(1,'image','kept.png');
            INSERT INTO refs VALUES(1);").unwrap();
        assert!(delete_record_transaction(&mut db, 1, |_, _| Ok(false)).is_err());
        assert_eq!(db.query_row("SELECT count(*) FROM clipboard_records WHERE id=1", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert!(db.is_autocommit());
    }

    fn now() -> chrono::DateTime<Utc> {
        "2026-09-09T00:00:00Z".parse().unwrap()
    }
    fn policy(days: i64, max_records: i64, max_bytes: i64) -> CleanupPolicy {
        CleanupPolicy {
            days,
            max_records,
            max_bytes,
        }
    }
    fn insert_text(f: &Fixture, hash: &str, content: &str, at: &str) -> i64 {
        database(&f.state)
            .unwrap()
            .execute(
                "INSERT INTO clipboard_records(kind,hash,content,size,created_at,last_seen_at) VALUES ('text',?1,?2,?3,?4,?4)",
                params![hash, content, content.len() as i64, at],
            )
            .unwrap();
        database(&f.state)
            .unwrap()
            .query_row(
                "SELECT id FROM clipboard_records WHERE kind='text' AND hash=?",
                [hash],
                |row| row.get(0),
            )
            .unwrap()
    }
    fn ids(state: &AppState) -> Vec<i64> {
        search_clipboard_records(state, "", "all", 20, 0)
            .unwrap()
            .iter()
            .map(|record| record["id"].as_i64().unwrap())
            .collect()
    }

    #[test]
    fn file_search_uses_names_unless_the_query_contains_a_path() {
        let f = fixture();
        let connection = database(&f.state).unwrap();
        for (hash, paths, at) in [
            ("screenshot", json!(["/Users/fixtureuser/CleanShot.png"]), "2026-09-02T00:00:00Z"),
            ("multi-file", json!(["/tmp/readme.md", "/tmp/FixtureUser-report.pdf"]), "2026-09-01T00:00:00Z"),
        ] {
            connection.execute(
                "INSERT INTO clipboard_records(kind,hash,file_paths,file_types,size,created_at,last_seen_at)
                 VALUES ('file',?1,?2,'[]',1,?3,?3)",
                params![hash, paths.to_string(), at],
            ).unwrap();
        }
        let text = insert_text(&f, "mention", "fixtureuser", "2026-09-03T00:00:00Z");
        let records = search_clipboard_records(&f.state, "fixtureuser", "all", 1, 0).unwrap();
        assert_eq!(records[0]["id"], text);
        let next = search_clipboard_records(&f.state, "fixtureuser", "all", 1, 1).unwrap();
        assert_eq!(next[0]["hash"], "multi-file");
        assert!(search_clipboard_records(&f.state, "fixtureuser", "all", 1, 2).unwrap().is_empty());
        assert_eq!(search_clipboard_records(&f.state, "cleanshot", "all", 10, 0).unwrap()[0]["hash"], "screenshot");
        assert_eq!(search_clipboard_records(&f.state, "/Users/fixtureuser", "all", 10, 0).unwrap()[0]["hash"], "screenshot");
        assert!(search_clipboard_records(&f.state, "multi-file", "all", 10, 0).unwrap().is_empty());
    }

    #[test]
    fn organization_filters_compose_before_pagination_and_notes_preserve_original_records() {
        let f=fixture();let a=insert_text(&f,"a","original","2026-09-01T00:00:00Z");
        let b=insert_text(&f,"b","other","2026-09-02T00:00:00Z");
        let c=insert_text(&f,"c","third","2026-09-03T00:00:00Z");
        let db=database(&f.state).unwrap();db.execute("UPDATE clipboard_records SET source_name=' Editor ' WHERE id IN (?1,?2)",params![a,c]).unwrap();set_pinned(&f.state,a,true).unwrap();
        organization::set_note(&f.state,a," 发布步骤 ","").unwrap();
        let rows=search_clipboard_filtered(&f.state,"发布","text",1,0,Some("Editor"),true).unwrap();assert_eq!(rows.len(),1);assert_eq!(rows[0]["id"],a);assert_eq!(rows[0]["content"],"original");assert_eq!(rows[0]["note"],"发布步骤");assert_eq!(rows[0]["copyCount"],1);
        assert_eq!(search_clipboard_filtered(&f.state,"","all",1,1,Some("Editor"),false).unwrap()[0]["id"],c);
        assert_eq!(search_clipboard_filtered(&f.state,"","all",10,0,Some(""),false).unwrap()[0]["id"],b);
        assert!(search_clipboard_filtered(&f.state,"发布","image",10,0,None,false).unwrap().is_empty());
        assert_eq!(organization::sources(&f.state).unwrap()[0],json!({"name":"Editor","count":2}));
        write_text_record(&db,"original","a","2026-09-04T00:00:00Z").unwrap();let row=search_clipboard_filtered(&f.state,"发布","all",10,0,None,true).unwrap();assert_eq!(row[0]["note"],"发布步骤");assert_eq!(row[0]["id"],a);assert_eq!(row[0]["copyCount"],2);
    }
    #[test]
    fn note_updates_reject_stale_missing_or_oversized_targets_and_can_clear() {
        let f=fixture();let id=insert_text(&f,"note","body","2026-09-01T00:00:00Z");
        organization::set_note(&f.state,id,"first","").unwrap();
        assert!(organization::set_note(&f.state,id,"stale","").is_err());assert!(organization::set_note(&f.state,999,"missing","").is_err());assert!(organization::set_note(&f.state,id,&"x".repeat(501),"first").is_err());assert!(organization::set_note(&f.state,id,"bad\0value","first").is_err());
        organization::set_note(&f.state,id,"","first").unwrap();assert_eq!(search_clipboard_records(&f.state,"", "all",1,0).unwrap()[0]["note"],"");
    }

    #[test]
    fn history_paste_releases_storage_before_waiting_for_main_thread() {
        let f = fixture();
        let id = insert_text(&f, "old", "mock", "2026-09-01T00:00:00Z");
        let (ready, waiting) = mpsc::channel();
        let (resume, ui) = mpsc::channel();
        let state = f.state.clone();
        let worker = thread::spawn(move || {
            let (copy, payload) = read_history_copy(&state, id).unwrap().unwrap();
            ready.send(()).unwrap();
            ui.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(matches!(payload, ClipboardPayload::Text(s) if s == "mock"));
            copy.record(&state).unwrap()
        });
        waiting.recv_timeout(Duration::from_secs(5)).unwrap();
        // Never block the test runner if this regresses to a lock cycle.
        assert!(f.state.storage_access.try_write().is_ok());
        crate::storage::switch_storage(&f.state, &f.root.join("new")).unwrap();
        resume.send(()).unwrap();
        assert_eq!(worker.join().unwrap(), 0, "do not update the migrated copy");
        let (copy, _) = read_history_copy(&f.state, id).unwrap().unwrap();
        assert_eq!(copy.record(&f.state).unwrap(), 1);
        database(&f.state).unwrap().execute("UPDATE clipboard_records SET hash='new' WHERE id=?1", [id]).unwrap();
        assert_eq!(copy.record(&f.state).unwrap(), 0, "same ID, different record");
        assert!(f.state.storage_access.try_write().is_ok());
    }

    #[test]
    fn recopy_promotes_the_existing_record_below_pins_and_delayed_capture_cannot_demote_it() {
        let f = fixture();
        let original_at = "2026-09-01T00:00:00Z";
        let old = insert_text(&f, "old", "reused text", original_at);
        let pinned = insert_text(&f, "pin", "pinned text", original_at);
        let recent = insert_text(&f, "recent", "recent text", "2026-09-02T00:00:00Z");
        set_pinned(&f.state, pinned, true).unwrap();
        let db = database(&f.state).unwrap();
        write_text_record(&db, "reused text", "old", "2026-09-03T00:00:00Z").unwrap();
        assert_eq!(ids(&f.state), vec![pinned, old, recent]);
        // A suppressed history paste counts as a new copy without adding a row.
        assert_eq!(touch_copied_record(&db, old, "2026-09-05T00:00:00Z", "text", "old").unwrap(), 1);
        write_text_record(&db, "reused text", "old", "2026-09-04T00:00:00Z").unwrap();
        let listed = search_clipboard_records(&f.state, "", "all", 20, 0).unwrap();
        assert_eq!(listed.len(), 3);
        assert_eq!(listed[1]["id"], json!(old));
        assert_eq!(listed[1]["createdAt"], json!(original_at));
        assert_eq!(listed[1]["lastSeenAt"], json!("2026-09-05T00:00:00Z"));
        assert_eq!(listed[1]["copyCount"], json!(4));
        assert_eq!(listed[1]["content"], json!("reused text"));
        assert_eq!(listed[1]["pinnedAt"], json!(""));
        let pin_time = listed[0]["pinnedAt"].clone();
        touch_copied_record(&db, pinned, "2026-09-06T00:00:00Z", "text", "pin").unwrap();
        assert_eq!(touch_copied_record(&db, 9999, original_at, "text", "old").unwrap(), 0);
        let listed = search_clipboard_records(&f.state, "", "all", 20, 0).unwrap();
        assert_eq!(listed[0]["pinnedAt"], pin_time);
        assert_eq!(listed.len(), 3);
    }

    #[test]
    fn image_and_file_recopies_keep_identity_and_latest_time_after_delayed_capture() {
        let f = fixture();
        let image_hash = "a".repeat(64);
        let file_hash = "b".repeat(64);
        let paths = vec![f.root.join("fixture.txt").to_string_lossy().into_owned()];
        add_image(&f.state, b"fixture", &image_hash, "2026-09-01T00:00:00Z").unwrap();
        add_files(&f.state, &paths, &file_hash, "2026-09-02T00:00:00Z").unwrap();
        let original_ids = ids(&f.state);
        let db = database(&f.state).unwrap();
        for id in &original_ids {
            let (copy, _) = read_history_copy(&f.state, *id).unwrap().unwrap();
            touch_copied_record(&db, *id, "2026-09-05T00:00:00Z", &copy.kind, &copy.hash).unwrap();
        }
        add_image(&f.state, b"fixture", &image_hash, "2026-09-03T00:00:00Z").unwrap();
        add_files(&f.state, &paths, &file_hash, "2026-09-04T00:00:00Z").unwrap();
        assert_eq!(ids(&f.state), original_ids);
        for record in search_clipboard_records(&f.state, "", "all", 20, 0).unwrap() {
            assert_eq!(record["lastSeenAt"], json!("2026-09-05T00:00:00Z"));
            assert_eq!(record["copyCount"], json!(3));
        }
    }

    #[test]
    fn recency_uses_actual_time_and_breaks_equal_timestamp_ties_by_id() {
        let f = fixture();
        let older = insert_text(&f, "older", "offset time", "2026-09-02T08:00:00+08:00");
        let newer = insert_text(&f, "newer", "UTC time", "2026-09-02T01:00:00Z");
        let tied = insert_text(&f, "tied", "same UTC time", "2026-09-02T01:00:00Z");
        assert_eq!(ids(&f.state), vec![tied, newer, older]);
    }

    #[test]
    fn pinned_records_sort_first_and_survive_cleanup_until_unpinned() {
        let f = fixture();
        let old = insert_text(&f, "old", "旧", "2026-09-01T00:00:00Z");
        let mid = insert_text(&f, "mid", "中", "2026-09-05T00:00:00Z");
        let fresh = insert_text(&f, "fresh", "新", "2026-09-09T00:00:00Z");
        assert_eq!(set_pinned(&f.state, 9999, true).unwrap()["ok"], json!(false));
        assert_eq!(
            set_pinned(&f.state, old, true).unwrap(),
            json!({ "ok": true, "pinned": true })
        );

        let listed = search_clipboard_records(&f.state, "", "all", 20, 0).unwrap();
        assert_eq!(listed[0]["id"], json!(old), "置顶记录排在最前");
        assert_ne!(listed[0]["pinnedAt"], json!(""));
        assert_eq!(listed[1]["pinnedAt"], json!(""));

        // 条数预算只数未置顶的记录：上限 2 时 mid 与 fresh 都在。
        assert_eq!(cleanup_at(&f.state, policy(0, 2, 0), now()).unwrap(), 0);
        assert_eq!(ids(&f.state), vec![old, fresh, mid]);
        // 上限收紧到 1 时只删未置顶里最旧的那条。
        assert_eq!(cleanup_at(&f.state, policy(0, 1, 0), now()).unwrap(), 1);
        assert_eq!(ids(&f.state), vec![old, fresh]);

        // 过期规则同样跳过置顶记录。
        assert_eq!(cleanup_at(&f.state, policy(1, 0, 0), now()).unwrap(), 0);
        assert_eq!(ids(&f.state), vec![old, fresh]);

        // 取消置顶后重新受清理规则约束。
        assert_eq!(
            set_pinned(&f.state, old, false).unwrap(),
            json!({ "ok": true, "pinned": false })
        );
        let listed = search_clipboard_records(&f.state, "", "all", 20, 0).unwrap();
        assert_eq!(listed[0]["pinnedAt"], json!(""));
        assert_eq!(cleanup_at(&f.state, policy(1, 0, 0), now()).unwrap(), 1);
        assert_eq!(ids(&f.state), vec![fresh]);
    }

    #[test]
    fn pinned_expired_records_remain_searchable_until_unpinned() {
        let f = fixture_with_retention(30);
        let expired_at = (Utc::now() - chrono::Duration::days(60)).to_rfc3339();
        let recent_at = (Utc::now() - chrono::Duration::days(1)).to_rfc3339();
        let expired_pinned = insert_text(&f, "expired-pinned", "needle pinned", &expired_at);
        let expired_unpinned = insert_text(&f, "expired-unpinned", "needle expired", &expired_at);
        let recent = insert_text(&f, "recent", "needle recent", &recent_at);
        insert_text(&f, "unmatched", "other text", &recent_at);
        set_pinned(&f.state, expired_pinned, true).unwrap();

        let listed = search_clipboard_records(&f.state, "needle", "text", 20, 0).unwrap();
        assert_eq!(
            listed.iter().map(|record| record["id"].as_i64().unwrap()).collect::<Vec<_>>(),
            vec![expired_pinned, recent],
            "过期置顶记录仍可搜到并排在较新的未置顶记录之前，过期未置顶及不匹配关键词的记录不出现"
        );
        assert!(search_clipboard_records(&f.state, "needle", "image", 20, 0)
            .unwrap()
            .is_empty());

        set_pinned(&f.state, expired_pinned, false).unwrap();
        let listed = search_clipboard_records(&f.state, "needle", "text", 20, 0).unwrap();
        assert_eq!(
            listed.iter().map(|record| record["id"].as_i64().unwrap()).collect::<Vec<_>>(),
            vec![recent],
            "取消置顶后，过期记录重新受查询保留期限制"
        );
        assert!(!listed.iter().any(|record| record["id"] == json!(expired_unpinned)));
    }

    #[test]
    fn edited_copy_keeps_the_original_and_rejects_empty_or_non_text() {
        let f = fixture();
        let original = insert_text(&f, "original", "原文", "2026-09-01T00:00:00Z");
        let result = edited_copy(&f.state, original, "改过的文本  ").unwrap();
        assert_eq!(result["ok"], json!(true));
        let copy = result["id"].as_i64().unwrap();
        assert_ne!(copy, original);

        let listed = search_clipboard_records(&f.state, "", "text", 20, 0).unwrap();
        assert_eq!(listed.len(), 2, "编辑副本是新增记录，原记录保留");
        assert_eq!(listed[0]["id"], json!(copy));
        assert_eq!(listed[0]["content"], json!("改过的文本"));
        let kept: String = database(&f.state)
            .unwrap()
            .query_row("SELECT content FROM clipboard_records WHERE id=?", [original], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(kept, "原文");

        // 同一内容重复编辑只刷新那条副本。
        assert_eq!(edited_copy(&f.state, original, "改过的文本").unwrap()["id"], json!(copy));
        assert_eq!(search_clipboard_records(&f.state, "", "text", 20, 0).unwrap().len(), 2);

        assert_eq!(
            edited_copy(&f.state, original, "   ").unwrap()["reason"],
            json!("编辑后的内容不能为空")
        );
        database(&f.state)
            .unwrap()
            .execute(
                "INSERT INTO clipboard_records(kind,hash,file_paths,size,created_at,last_seen_at) VALUES ('file','f','[\"/tmp/a\"]',1,'now','now')",
                [],
            )
            .unwrap();
        let file: i64 = database(&f.state)
            .unwrap()
            .query_row("SELECT id FROM clipboard_records WHERE kind='file'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            edited_copy(&f.state, file, "x").unwrap()["reason"],
            json!("只有文本记录可以编辑副本")
        );
        assert_eq!(
            edited_copy(&f.state, 9999, "x").unwrap()["reason"],
            json!("只有文本记录可以编辑副本")
        );
    }

    #[test]
    fn blocked_capture_writes_no_row_and_no_thumbnail() {
        let f = Fixture::new();
        let privacy = Arc::new(Mutex::new(crate::clipboard::privacy::Gate::new()));
        for config in [
            json!({"plugins": {"clipboard": {"settings": {"capturePaused": true}}}}),
            json!({"plugins": {"clipboard": {"settings": {"excludedApps": ["com.example.app"]}}}}),
            json!({"plugins": {"clipboard": {"enabled": false}}}),
        ] {
            let mut gate = privacy.lock().unwrap();
            gate.replace(crate::clipboard::privacy::Policy::from_config(&config), Some(1));
            let generation = gate.generation;
            drop(gate);
            let hash = sha256(config.to_string().as_bytes());
            let wrote = with_authorized_job(&privacy, generation, || {
                add_image(&f.state, b"png", &hash, "2026-09-09T00:00:00Z").unwrap();
            });
            assert!(wrote.is_none(), "被阻止的采集不执行写入");
            let count: i64 = database(&f.state)
                .unwrap()
                .query_row("SELECT count(*) FROM clipboard_records", [], |row| row.get(0))
                .unwrap();
            assert_eq!(count, 0, "数据库里没有记录");
            assert!(!f.state.paths().storage_dir.join("images").join(format!("{hash}.png")).exists(), "没有缩略图文件");
        }
        // 允许采集时同一路径会真的写入。
        let mut gate = privacy.lock().unwrap();
        gate.replace(crate::clipboard::privacy::Policy::from_config(&json!({})), Some(2));
        let generation = gate.generation;
        drop(gate);
        assert!(with_authorized_job(&privacy, generation, || add_image(&f.state, b"png", &sha256(b"allowed"), "now").unwrap()).is_some());
        assert_eq!(
            database(&f.state).unwrap().query_row("SELECT count(*) FROM clipboard_records", [], |row| row.get::<_, i64>(0)).unwrap(),
            1
        );
    }

    #[test]
    fn startup_migrates_an_existing_store_so_clipboard_queries_keep_working() {
        let f = fixture();
        let path = f.state.paths().db_path;
        // 造一个没有 pinned_at 的旧库（真实用户升级前的状态）。
        {
            let db = rusqlite::Connection::open(&path).unwrap();
            db.execute_batch(
                "DROP TABLE clipboard_records;
                 CREATE TABLE clipboard_records (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   kind TEXT NOT NULL,
                   hash TEXT NOT NULL,
                   content TEXT,
                   file_name TEXT,
                   source_name TEXT,
                   file_paths TEXT,
                   file_types TEXT,
                   size INTEGER NOT NULL DEFAULT 0,
                   created_at TEXT NOT NULL,
                   last_seen_at TEXT NOT NULL,
                   copy_count INTEGER NOT NULL DEFAULT 1,
                   UNIQUE(kind, hash)
                 );
                 INSERT INTO clipboard_records(kind,hash,content,size,created_at,last_seen_at)
                 VALUES ('text','old','旧记录',9,'2026-09-01T00:00:00Z','2026-09-01T00:00:00Z');",
            )
            .unwrap();
        }
        // 已有库的启动路径必须补齐列，否则这里会以 no such column: pinned_at 失败。
        crate::storage::initialize_startup_catalog(&f.state, true).unwrap();
        let listed = search_clipboard_records(&f.state, "", "all", 10, 0).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["content"], json!("旧记录"));
        assert_eq!(listed[0]["pinnedAt"], json!(""));
        assert_eq!(set_pinned(&f.state, listed[0]["id"].as_i64().unwrap(), true).unwrap()["ok"], json!(true));
    }

    #[test]
    fn plain_text_uses_paths_for_files_and_refuses_images() {
        let f = Fixture::new();
        let text = insert_text(&f, "text", "hello", "2026-09-09T00:00:00Z");
        assert!(matches!(plain_text(&f.state, text).unwrap(), PlainText::Text(value) if value == "hello"));

        let blank = insert_text(&f, "blank", "   ", "2026-09-09T00:00:00Z");
        assert!(matches!(plain_text(&f.state, blank).unwrap(), PlainText::Unavailable(reason) if reason.contains("没有可粘贴的文本")));

        database(&f.state)
            .unwrap()
            .execute(
                "INSERT INTO clipboard_records(kind,hash,file_paths,size,created_at,last_seen_at) VALUES ('file','f','[\"/tmp/a.txt\",\"/tmp/b.txt\"]',2,'now','now')",
                [],
            )
            .unwrap();
        let file: i64 = database(&f.state)
            .unwrap()
            .query_row("SELECT id FROM clipboard_records WHERE kind='file'", [], |row| row.get(0))
            .unwrap();
        assert!(matches!(plain_text(&f.state, file).unwrap(), PlainText::Text(value) if value == "/tmp/a.txt\n/tmp/b.txt"));

        database(&f.state)
            .unwrap()
            .execute(
                "INSERT INTO clipboard_records(kind,hash,file_name,size,created_at,last_seen_at) VALUES ('image','i','i.png',3,'now','now')",
                [],
            )
            .unwrap();
        let image: i64 = database(&f.state)
            .unwrap()
            .query_row("SELECT id FROM clipboard_records WHERE kind='image'", [], |row| row.get(0))
            .unwrap();
        assert!(matches!(plain_text(&f.state, image).unwrap(), PlainText::Unavailable(reason) if reason.contains("图片记录")));
        assert!(matches!(plain_text(&f.state, 9999).unwrap(), PlainText::Unavailable(reason) if reason.contains("不存在")));
    }
}
