//! 本机音频设备与音量概览：读取/切换默认输出与输入设备，调节音量与静音，并持久化最近变化事件。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// 事件历史最大保留条数。
pub(crate) const MAX_EVENTS: usize = 50;
/// 连续音量变化合并窗口（毫秒），避免拖动滑块或连按音量键刷屏。
pub(crate) const VOLUME_MERGE_WINDOW_MS: i64 = 600;
/// 事件持久化文件名。
const EVENTS_FILE: &str = "audio-events.json";
/// 按设备 UID 持久化的输出音量上限文件名。
const LIMITS_FILE: &str = "audio-volume-limits.json";
/// 拦截触发容差，避免浮点舍入误差导致重复拉回。
const LIMIT_EPSILON: f32 = 0.005;
/// 蓝牙 HFP 通话模式采样率阈值（Hz）：不高于该值视为通话模式。
pub(crate) const HFP_SAMPLE_RATE_THRESHOLD: f64 = 24_000.0;

/// 事件来源分类：播放输出、麦克风输入或 Dock。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AudioKind {
    Output,
    Input,
    Dock,
}

impl AudioKind {
    /// 从前端参数解析音频控制方向（仅允许输出/输入）。
    pub(crate) fn parse(value: &str) -> Result<Self, String> {
        match value {
            "output" => Ok(Self::Output),
            "input" => Ok(Self::Input),
            _ => Err("音频设备类型无效".into()),
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Output => "输出",
            Self::Input => "输入",
            Self::Dock => "Dock",
        }
    }
}

/// 单个音频设备信息。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioDevice {
    pub id: u32,
    pub uid: String,
    pub name: String,
    pub transport: String,
    pub is_default: bool,
    pub volume_supported: bool,
    pub mute_supported: bool,
    /// 该设备单独设置的输出音量上限百分比（1–99）；未设置表示不限。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume_limit: Option<u8>,
    /// 该设备在蓝牙 HFP 通话模式（采样率 <= 24kHz）下的独立音量上限百分比（1–99）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hfp_volume_limit: Option<u8>,
    /// 当前标称采样率（Hz）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_rate: Option<f64>,
    /// 当前是否处于蓝牙 HFP 通话模式（采样率 <= 24kHz）。
    #[serde(default)]
    pub hfp_mode: bool,
}

/// 单方向（输出或输入）的实时状态。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioChannelState {
    pub device: Option<AudioDevice>,
    pub volume: Option<f32>,
    pub muted: Option<bool>,
    pub devices: Vec<AudioDevice>,
    pub error: Option<String>,
}

/// 一条音量/静音/设备变化事件。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioEvent {
    pub id: u64,
    pub at: i64,
    pub kind: AudioKind,
    #[serde(rename = "type")]
    pub event_type: String,
    pub device_name: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<Value>,
}

/// 音频概览完整快照。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioSnapshot {
    pub at: i64,
    pub output: AudioChannelState,
    pub input: AudioChannelState,
    pub events: Vec<AudioEvent>,
    #[serde(default)]
    pub volume_limits: BTreeMap<String, u8>,
    #[serde(default)]
    pub hfp_volume_limits: BTreeMap<String, u8>,
    pub error: Option<String>,
}

/// 根据采样率判断当前是否处于蓝牙 HFP 通话模式。
pub(crate) fn is_hfp_sample_rate(sample_rate: Option<f64>) -> bool {
    sample_rate.is_some_and(|sr| sr.is_finite() && sr > 0.0 && sr <= HFP_SAMPLE_RATE_THRESHOLD)
}

/// 计算当前实际生效的输出音量上限与是否处于通话模式。
/// 通话模式下若未单独设置 HFP 上限，则回退沿用媒体上限以避免意外放开。
pub(crate) fn effective_limit(
    media_limit: Option<u8>,
    hfp_limit: Option<u8>,
    sample_rate: Option<f64>,
) -> (Option<u8>, bool) {
    let hfp = is_hfp_sample_rate(sample_rate);
    if hfp {
        (hfp_limit.or(media_limit), true)
    } else {
        (media_limit, false)
    }
}

/// 将音量标量安全裁剪到 `[0.0, 1.0]`。
pub(crate) fn clamp_volume(volume: f32) -> f32 {
    if !volume.is_finite() {
        return 0.0;
    }
    volume.clamp(0.0, 1.0)
}

/// 校验并归一化单个设备的输出音量上限（1–99 有效，100 或 None 表示取消上限）。
pub(crate) fn normalize_volume_limit(limit: Option<u8>) -> Result<Option<u8>, String> {
    match limit {
        None | Some(100) => Ok(None),
        Some(v) if (1..=99).contains(&v) => Ok(Some(v)),
        Some(_) => Err("音量上限须在 1% 到 100% 之间".into()),
    }
}

/// 将目标音量同时裁剪到 `[0.0, 1.0]` 与设备上限以内。
pub(crate) fn clamp_to_limit(volume: f32, limit: Option<u8>) -> f32 {
    let clamped = clamp_volume(volume);
    match limit {
        Some(percent) if (1..=99).contains(&percent) => clamped.min(percent as f32 / 100.0),
        _ => clamped,
    }
}

/// 将音量标量格式化为整数百分比（0–100）。
pub(crate) fn volume_percent(volume: f32) -> u8 {
    (clamp_volume(volume) * 100.0).round() as u8
}

/// 将 CoreAudio `transportType` FourCC 映射为语义标签。
pub(crate) fn transport_label(fourcc: u32) -> &'static str {
    match &fourcc.to_be_bytes() {
        b"bltn" => "built-in",
        b"usb " => "usb",
        b"blue" | b"blth" => "bluetooth",
        b"dp  " => "displayport",
        b"hdmi" => "hdmi",
        b"virt" | b"aggr" | b"stap" => "virtual",
        b"airp" => "airplay",
        b"thun" => "thunderbolt",
        _ => "other",
    }
}

/// 持久化文件结构。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedEvents {
    next_id: u64,
    events: Vec<AudioEvent>,
}

/// 内存环形缓冲 + 防抖合并的本机变化事件日志（音频输出、输入与 Dock）。
#[derive(Debug, Default)]
pub(crate) struct AudioEventLog {
    next_id: u64,
    events: VecDeque<AudioEvent>,
    last_snapshot: Option<TrackedState>,
    last_dock: Option<TrackedDock>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TrackedDock {
    position: Option<String>,
    auto_hide: Option<bool>,
    display_name: Option<String>,
}

fn dock_position_label(position: &str) -> &str {
    match position {
        "left" => "左侧",
        "bottom" => "底部",
        "right" => "右侧",
        other => other,
    }
}

#[derive(Clone, Debug, Default)]
struct TrackedState {
    output_uid: Option<String>,
    output_name: Option<String>,
    output_volume: Option<u8>,
    output_muted: Option<bool>,
    input_uid: Option<String>,
    input_name: Option<String>,
    input_volume: Option<u8>,
    input_muted: Option<bool>,
    output_devices: BTreeMap<String, String>,
    input_devices: BTreeMap<String, String>,
}

impl AudioEventLog {
    /// 从磁盘文件加载历史事件；文件不存在时返回空日志，损坏时记录告警并返回空日志。
    pub(crate) fn load_from(path: &Path) -> Self {
        let content = match std::fs::read_to_string(path) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Self::default(),
            Err(err) => {
                eprintln!("读取音频事件历史失败 ({}): {err}", path.display());
                return Self::default();
            }
        };
        match serde_json::from_str::<PersistedEvents>(&content) {
            Ok(mut persisted) => {
                if persisted.events.len() > MAX_EVENTS {
                    let drain = persisted.events.len() - MAX_EVENTS;
                    persisted.events.drain(0..drain);
                }
                let max_existing = persisted.events.iter().map(|e| e.id).max().unwrap_or(0);
                Self {
                    next_id: persisted.next_id.max(max_existing),
                    events: persisted.events.into_iter().collect(),
                    last_snapshot: None,
                    last_dock: None,
                }
            }
            Err(err) => {
                eprintln!("解析音频事件历史失败 ({}): {err}", path.display());
                Self::default()
            }
        }
    }

    /// 原子写入最近 `MAX_EVENTS` 条事件到磁盘。
    pub(crate) fn save_to(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建音频事件目录失败 ({}): {e}", parent.display()))?;
        }
        let persisted = PersistedEvents {
            next_id: self.next_id,
            events: self.events.iter().cloned().collect(),
        };
        let bytes = serde_json::to_vec(&persisted)
            .map_err(|e| format!("序列化音频事件失败: {e}"))?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, bytes)
            .map_err(|e| format!("写入音频事件临时文件失败 ({}): {e}", tmp.display()))?;
        std::fs::rename(&tmp, path)
            .map_err(|e| format!("替换音频事件文件失败 ({}): {e}", path.display()))?;
        Ok(())
    }

    /// 清空全部事件历史。
    pub(crate) fn clear(&mut self) {
        self.events.clear();
    }

    /// 返回按时间倒序排列的事件列表（最新在前）。
    pub(crate) fn recent(&self) -> Vec<AudioEvent> {
        self.events.iter().rev().cloned().collect()
    }

    fn push_event(
        &mut self,
        at: i64,
        kind: AudioKind,
        event_type: &str,
        device_name: &str,
        summary: String,
        from: Option<Value>,
        to: Option<Value>,
    ) {
        self.next_id = self.next_id.saturating_add(1);
        self.events.push_back(AudioEvent {
            id: self.next_id,
            at,
            kind,
            event_type: event_type.into(),
            device_name: device_name.into(),
            summary,
            from,
            to,
        });
        while self.events.len() > MAX_EVENTS {
            self.events.pop_front();
        }
    }

    /// 记录音量变化；同方向 600ms 内的连续变化自动合并为一条。
    pub(crate) fn record_volume(&mut self, at: i64, kind: AudioKind, device_name: &str, from: u8, to: u8) {
        if from == to {
            return;
        }
        if let Some(last) = self.events.back_mut() {
            if last.kind == kind
                && last.event_type == "volume"
                && last.device_name == device_name
                && (at - last.at).abs() <= VOLUME_MERGE_WINDOW_MS
            {
                let start = last.from.as_ref().and_then(|v| v.as_u64()).unwrap_or(from as u64) as u8;
                last.at = at;
                last.to = Some(json!(to));
                last.summary = format!("{}音量 {}% → {}%", kind.label(), start, to);
                return;
            }
        }
        self.push_event(
            at,
            kind,
            "volume",
            device_name,
            format!("{}音量 {}% → {}%", kind.label(), from, to),
            Some(json!(from)),
            Some(json!(to)),
        );
    }

    /// 记录一次输出音量上限拦截事件，同一设备在合并窗口内复用最新结果。
    pub(crate) fn record_limit_hit(&mut self, at: i64, device_name: &str, from: u8, to: u8, limit: u8, hfp: bool) {
        let mode_label = if hfp { "通话上限" } else { "上限" };
        if let Some(last) = self.events.back_mut() {
            if last.kind == AudioKind::Output
                && last.event_type == "volumeLimitHit"
                && last.device_name == device_name
                && at.saturating_sub(last.at) <= VOLUME_MERGE_WINDOW_MS
            {
                let origin = last.from.as_ref().and_then(Value::as_u64).unwrap_or(from as u64) as u8;
                last.at = at;
                last.to = Some(json!(to));
                last.summary = format!("输出音量 {origin}% → {to}%（{device_name} {mode_label} {limit}%）");
                return;
            }
        }
        self.push_event(
            at,
            AudioKind::Output,
            "volumeLimitHit",
            device_name,
            format!("输出音量 {from}% → {to}%（{device_name} {mode_label} {limit}%）"),
            Some(json!(from)),
            Some(json!(to)),
        );
    }

    /// 记录设备输出音量上限的修改或取消。
    pub(crate) fn record_limit_change(&mut self, at: i64, device_name: &str, limit: Option<u8>, hfp: bool) {
        let mode_label = if hfp { "通话上限" } else { "输出上限" };
        let summary = match limit {
            Some(value) => format!("已设{mode_label} {value}%：{device_name}"),
            None => format!("已取消{mode_label}：{device_name}"),
        };
        self.push_event(
            at,
            AudioKind::Output,
            "volumeLimit",
            device_name,
            summary,
            None,
            limit.map(|v| json!(v)),
        );
    }

    /// 记录静音状态变化。
    pub(crate) fn record_mute(&mut self, at: i64, kind: AudioKind, device_name: &str, from: bool, to: bool) {
        if from == to {
            return;
        }
        let summary = if to {
            format!("{}已静音（{}）", kind.label(), device_name)
        } else {
            format!("{}取消静音（{}）", kind.label(), device_name)
        };
        self.push_event(at, kind, "mute", device_name, summary, Some(json!(from)), Some(json!(to)));
    }

    /// 记录默认设备切换。
    pub(crate) fn record_device(&mut self, at: i64, kind: AudioKind, from_name: &str, to_name: &str) {
        if from_name == to_name {
            return;
        }
        self.push_event(
            at,
            kind,
            "device",
            to_name,
            format!("{}切换至 {}", kind.label(), to_name),
            Some(json!(from_name)),
            Some(json!(to_name)),
        );
    }

    /// 对比 Dock 状态快照，记录停靠位置、自动隐藏及所在屏幕的变化；首次采样只建立基线。
    pub(crate) fn reconcile_dock(
        &mut self,
        at: i64,
        position: Option<&str>,
        auto_hide: Option<bool>,
        display_name: Option<&str>,
    ) -> bool {
        let next = TrackedDock {
            position: position.map(str::to_string),
            auto_hide,
            display_name: display_name.map(str::to_string),
        };
        let Some(prev) = self.last_dock.replace(next.clone()) else {
            return false;
        };
        let before_count = self.events.len();
        if let (Some(from), Some(to)) = (prev.position.as_deref(), next.position.as_deref()) {
            if from != to {
                self.push_event(
                    at,
                    AudioKind::Dock,
                    "dockPosition",
                    "Dock",
                    format!("Dock 停靠位置 {} → {}", dock_position_label(from), dock_position_label(to)),
                    Some(json!(from)),
                    Some(json!(to)),
                );
            }
        }
        if let (Some(from), Some(to)) = (prev.auto_hide, next.auto_hide) {
            if from != to {
                let summary = if to {
                    "Dock 已开启自动隐藏".to_string()
                } else {
                    "Dock 已关闭自动隐藏".to_string()
                };
                self.push_event(at, AudioKind::Dock, "dockAutoHide", "Dock", summary, Some(json!(from)), Some(json!(to)));
            }
        }
        if prev.display_name != next.display_name {
            if let Some(to) = next.display_name.as_deref() {
                self.push_event(
                    at,
                    AudioKind::Dock,
                    "dockDisplay",
                    to,
                    format!("Dock 移至屏幕 {to}"),
                    prev.display_name.as_deref().map(|s| json!(s)),
                    Some(json!(to)),
                );
            }
        }
        self.events.len() != before_count
    }

    /// 根据最新状态快照与上次状态对比，生成新增事件；返回是否有变化需要落盘。
    pub(crate) fn reconcile(&mut self, at: i64, output: &AudioChannelState, input: &AudioChannelState) -> bool {
        let next = TrackedState {
            output_uid: output.device.as_ref().map(|d| d.uid.clone()),
            output_name: output.device.as_ref().map(|d| d.name.clone()),
            output_volume: output.volume.map(volume_percent),
            output_muted: output.muted,
            input_uid: input.device.as_ref().map(|d| d.uid.clone()),
            input_name: input.device.as_ref().map(|d| d.name.clone()),
            input_volume: input.volume.map(volume_percent),
            input_muted: input.muted,
            output_devices: output.devices.iter().map(|d| (d.uid.clone(), d.name.clone())).collect(),
            input_devices: input.devices.iter().map(|d| (d.uid.clone(), d.name.clone())).collect(),
        };
        let Some(prev) = self.last_snapshot.replace(next.clone()) else {
            // 首次采样只建立基线，不产生伪变化事件。
            return false;
        };
        let before_count = self.events.len();
        let before_at = self.events.back().map(|e| (e.id, e.at));

        self.reconcile_channel(
            at,
            AudioKind::Output,
            prev.output_uid.as_deref(),
            prev.output_name.as_deref(),
            prev.output_volume,
            prev.output_muted,
            &prev.output_devices,
            next.output_uid.as_deref(),
            next.output_name.as_deref(),
            next.output_volume,
            next.output_muted,
            &next.output_devices,
        );
        self.reconcile_channel(
            at,
            AudioKind::Input,
            prev.input_uid.as_deref(),
            prev.input_name.as_deref(),
            prev.input_volume,
            prev.input_muted,
            &prev.input_devices,
            next.input_uid.as_deref(),
            next.input_name.as_deref(),
            next.input_volume,
            next.input_muted,
            &next.input_devices,
        );

        self.events.len() != before_count || self.events.back().map(|e| (e.id, e.at)) != before_at
    }

    #[allow(clippy::too_many_arguments)]
    fn reconcile_channel(
        &mut self,
        at: i64,
        kind: AudioKind,
        prev_uid: Option<&str>,
        prev_name: Option<&str>,
        prev_vol: Option<u8>,
        prev_mute: Option<bool>,
        prev_devices: &BTreeMap<String, String>,
        next_uid: Option<&str>,
        next_name: Option<&str>,
        next_vol: Option<u8>,
        next_mute: Option<bool>,
        next_devices: &BTreeMap<String, String>,
    ) {
        // 1. 设备接入/拔出
        for (uid, name) in next_devices {
            if !prev_devices.contains_key(uid) {
                self.push_event(
                    at,
                    kind,
                    "deviceAdded",
                    name,
                    format!("{}设备已连接：{}", kind.label(), name),
                    None,
                    Some(json!(name)),
                );
            }
        }
        for (uid, name) in prev_devices {
            if !next_devices.contains_key(uid) {
                self.push_event(
                    at,
                    kind,
                    "deviceRemoved",
                    name,
                    format!("{}设备已断开：{}", kind.label(), name),
                    Some(json!(name)),
                    None,
                );
            }
        }

        // 2. 默认设备切换
        if prev_uid != next_uid {
            if let Some(to) = next_name {
                self.record_device(at, kind, prev_name.unwrap_or("无"), to);
            }
            // 切换设备时不同设备的音量基准不同，不误报为音量变化。
            return;
        }

        // 3. 同设备的音量/静音变化
        let device_name = next_name.unwrap_or("默认设备");
        if let (Some(from), Some(to)) = (prev_mute, next_mute) {
            self.record_mute(at, kind, device_name, from, to);
        }
        if let (Some(from), Some(to)) = (prev_vol, next_vol) {
            self.record_volume(at, kind, device_name, from, to);
        }
    }
}

/// 按设备 UID 保存的输出音量上限映射（兼容媒体默认上限与蓝牙 HFP 通话上限）。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VolumeLimits {
    #[serde(default)]
    limits: BTreeMap<String, u8>,
    #[serde(default)]
    hfp_limits: BTreeMap<String, u8>,
}

impl VolumeLimits {
    fn load_from(path: &Path) -> Self {
        let Ok(bytes) = std::fs::read(path) else {
            return Self::default();
        };
        match serde_json::from_slice::<Self>(&bytes) {
            Ok(mut parsed) => {
                parsed.limits.retain(|uid, limit| !uid.trim().is_empty() && (1..=99).contains(limit));
                parsed.hfp_limits.retain(|uid, limit| !uid.trim().is_empty() && (1..=99).contains(limit));
                parsed
            }
            Err(err) => {
                eprintln!("[flowhub-tauri] 读取音量上限配置失败，已回退为空：{err}");
                Self::default()
            }
        }
    }

    fn save_to(&self, path: &Path) -> Result<(), String> {
        let value = serde_json::to_value(self).map_err(|e| format!("序列化音量上限失败: {e}"))?;
        crate::storage::write_json_atomic(path, &value)
    }

    fn get(&self, uid: &str, hfp: bool) -> Option<u8> {
        let map = if hfp { &self.hfp_limits } else { &self.limits };
        map.get(uid).copied()
    }

    fn set(&mut self, uid: &str, limit: Option<u8>, hfp: bool) {
        let map = if hfp { &mut self.hfp_limits } else { &mut self.limits };
        match limit {
            Some(value) => {
                map.insert(uid.to_string(), value);
            }
            None => {
                map.remove(uid);
            }
        }
    }

    fn effective(&self, uid: &str, sample_rate: Option<f64>) -> (Option<u8>, bool) {
        effective_limit(self.get(uid, false), self.get(uid, true), sample_rate)
    }
}

struct AudioState {
    path: Option<PathBuf>,
    limits_path: Option<PathBuf>,
    log: AudioEventLog,
    limits: VolumeLimits,
}

static STATE: OnceLock<Mutex<AudioState>> = OnceLock::new();

fn state() -> &'static Mutex<AudioState> {
    STATE.get_or_init(|| {
        Mutex::new(AudioState {
            path: None,
            limits_path: None,
            log: AudioEventLog::default(),
            limits: VolumeLimits::default(),
        })
    })
}

/// 绑定音频事件与音量上限持久化目录并按需加载历史记录（仅首次初始化生效）。
pub(crate) fn ensure_store(data_dir: &Path) {
    let target = data_dir.join(EVENTS_FILE);
    let limits_target = data_dir.join(LIMITS_FILE);
    let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
    if guard.path.is_none() {
        guard.log = AudioEventLog::load_from(&target);
        guard.path = Some(target);
    }
    if guard.limits_path.is_none() {
        guard.limits = VolumeLimits::load_from(&limits_target);
        guard.limits_path = Some(limits_target);
    }
}

fn persist_limits_locked(guard: &AudioState) -> Result<(), String> {
    if let Some(path) = guard.limits_path.as_deref() {
        guard.limits.save_to(path)?;
    }
    Ok(())
}

fn attach_limits(
    channel: &mut AudioChannelState,
    limits: &BTreeMap<String, u8>,
    hfp_limits: &BTreeMap<String, u8>,
) {
    if let Some(dev) = channel.device.as_mut() {
        dev.volume_limit = limits.get(&dev.uid).copied();
        dev.hfp_volume_limit = hfp_limits.get(&dev.uid).copied();
    }
    for dev in &mut channel.devices {
        dev.volume_limit = limits.get(&dev.uid).copied();
        dev.hfp_volume_limit = hfp_limits.get(&dev.uid).copied();
    }
}

fn persist_locked(guard: &AudioState) {
    if let Some(path) = guard.path.as_deref() {
        if let Err(err) = guard.log.save_to(path) {
            eprintln!("{err}");
        }
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 根据 `desktop()` 返回的 JSON 快照同步 Dock 变化事件（位置、自动隐藏、所在屏幕）。
pub(crate) fn record_dock_snapshot(data_dir: &Path, desktop: &Value) {
    ensure_store(data_dir);
    let position = desktop["dock"]["position"].as_str();
    let auto_hide = desktop["dock"]["autoHide"].as_bool();
    let display_name = desktop["dockDisplay"]
        .as_u64()
        .and_then(|idx| desktop["displays"].get(idx as usize))
        .and_then(|d| d["name"].as_str());
    let at = now_ms();
    let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
    if guard.log.reconcile_dock(at, position, auto_hide, display_name) {
        persist_locked(&guard);
    }
}

/// 读取当前音频概览快照并同步变化事件。
pub(crate) fn snapshot(data_dir: &Path) -> Result<Value, String> {
    ensure_store(data_dir);
    let (mut output, input, err) = platform::read_channels();
    let at = now_ms();
    let (events, volume_limits, hfp_volume_limits) = {
        let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
        let changed = guard.log.reconcile(at, &output, &input);
        if changed {
            persist_locked(&guard);
        }
        (
            guard.log.recent(),
            guard.limits.limits.clone(),
            guard.limits.hfp_limits.clone(),
        )
    };
    attach_limits(&mut output, &volume_limits, &hfp_volume_limits);
    serde_json::to_value(AudioSnapshot {
        at,
        output,
        input,
        events,
        volume_limits,
        hfp_volume_limits,
        error: err,
    })
    .map_err(|e| format!("序列化音频快照失败: {e}"))
}

/// 切换默认输出或输入设备，并返回更新后的快照。
pub(crate) fn set_device(data_dir: &Path, kind: AudioKind, device_id: u32) -> Result<Value, String> {
    ensure_store(data_dir);
    platform::set_default_device(kind, device_id)?;
    if kind == AudioKind::Output {
        platform::notify_guard();
    }
    snapshot(data_dir)
}

/// 设置当前默认输出或输入设备音量（输出方向受该设备当前模式上限约束），并返回更新后的快照。
pub(crate) fn set_volume(data_dir: &Path, kind: AudioKind, volume: f32) -> Result<Value, String> {
    ensure_store(data_dir);
    let limit = if kind == AudioKind::Output {
        platform::default_output_state().and_then(|(uid, _, _, sample_rate)| {
            let guard = state().lock().unwrap_or_else(|e| e.into_inner());
            guard.limits.effective(&uid, sample_rate).0
        })
    } else {
        None
    };
    let clamped = clamp_to_limit(volume, limit);
    platform::set_default_volume(kind, clamped)?;
    snapshot(data_dir)
}

/// 解析上限模式参数（`"media"` 或缺省为媒体上限，`"hfp"` 为蓝牙通话上限）。
pub(crate) fn parse_limit_mode(mode: Option<&str>) -> Result<bool, String> {
    match mode.unwrap_or("media") {
        "media" => Ok(false),
        "hfp" => Ok(true),
        _ => Err("音量上限模式无效".into()),
    }
}

/// 按设备 UID 设置或取消输出音量上限（支持媒体默认上限与蓝牙 HFP 通话上限），并立即执行一次拦截。
pub(crate) fn set_volume_limit(
    data_dir: &Path,
    device_uid: &str,
    limit: Option<u8>,
    hfp: bool,
) -> Result<Value, String> {
    ensure_store(data_dir);
    let uid = device_uid.trim();
    if uid.is_empty() || uid.len() > 256 {
        return Err("音频设备标识无效".into());
    }
    let normalized = normalize_volume_limit(limit)?;
    let current = platform::default_output_state();
    let device_name = current
        .as_ref()
        .filter(|(active_uid, _, _, _)| active_uid == uid)
        .map(|(_, name, _, _)| name.clone())
        .or_else(|| platform::output_device_name_by_uid(uid))
        .unwrap_or_else(|| uid.to_string());
    {
        let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
        let previous = guard.limits.get(uid, hfp);
        if previous != normalized {
            guard.limits.set(uid, normalized, hfp);
            if let Err(err) = persist_limits_locked(&guard) {
                guard.limits.set(uid, previous, hfp);
                return Err(err);
            }
            guard.log.record_limit_change(now_ms(), &device_name, normalized, hfp);
            persist_locked(&guard);
        }
    }
    enforce_output_limit();
    platform::notify_guard();
    snapshot(data_dir)
}

/// 检查当前默认输出设备是否超出当前模式（媒体 / HFP 通话）的已配置上限，若超出则立即拉回并记录拦截事件。
fn enforce_output_limit() {
    let Some((uid, name, Some(volume), sample_rate)) = platform::default_output_state() else {
        return;
    };
    let (limit, hfp) = {
        let guard = state().lock().unwrap_or_else(|e| e.into_inner());
        guard.limits.effective(&uid, sample_rate)
    };
    let Some(limit_percent) = limit else {
        return;
    };
    let target = limit_percent as f32 / 100.0;
    if volume <= target + LIMIT_EPSILON {
        return;
    }
    if let Err(err) = platform::set_default_volume(AudioKind::Output, target) {
        eprintln!("[flowhub-tauri] 按上限压低输出音量失败（{name}）：{err}");
        return;
    }
    let from = volume_percent(volume);
    let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
    guard
        .log
        .record_limit_hit(now_ms(), &name, from, limit_percent, limit_percent, hfp);
    persist_locked(&guard);
}

/// 启动后台输出音量上限监听（事件驱动，仅在 macOS 注册 CoreAudio 属性监听）。
pub(crate) fn start_guard(data_dir: &Path) {
    ensure_store(data_dir);
    platform::start_guard();
}

/// 设置当前默认输出或输入设备静音状态，并返回更新后的快照。
pub(crate) fn set_mute(data_dir: &Path, kind: AudioKind, muted: bool) -> Result<Value, String> {
    ensure_store(data_dir);
    platform::set_default_mute(kind, muted)?;
    snapshot(data_dir)
}

/// 清空音频变化事件历史并同步落盘，返回更新后的快照。
pub(crate) fn clear_events(data_dir: &Path) -> Result<Value, String> {
    ensure_store(data_dir);
    {
        let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
        guard.log.clear();
        persist_locked(&guard);
    }
    snapshot(data_dir)
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{transport_label, AudioChannelState, AudioDevice, AudioKind};
    use objc2_core_foundation::CFString;
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::ptr::null;

    type AudioObjectID = u32;
    type AudioObjectPropertySelector = u32;
    type AudioObjectPropertyScope = u32;
    type AudioObjectPropertyElement = u32;
    type OSStatus = i32;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct AudioObjectPropertyAddress {
        m_selector: AudioObjectPropertySelector,
        m_scope: AudioObjectPropertyScope,
        m_element: AudioObjectPropertyElement,
    }

    const fn fourcc(bytes: &[u8; 4]) -> u32 {
        u32::from_be_bytes(*bytes)
    }

    const K_AUDIO_OBJECT_SYSTEM_OBJECT: AudioObjectID = 1;
    const K_SCOPE_GLOBAL: AudioObjectPropertyScope = fourcc(b"glob");
    const K_SCOPE_INPUT: AudioObjectPropertyScope = fourcc(b"inpt");
    const K_SCOPE_OUTPUT: AudioObjectPropertyScope = fourcc(b"outp");
    const K_ELEMENT_MAIN: AudioObjectPropertyElement = 0;

    const K_PROP_DEVICES: AudioObjectPropertySelector = fourcc(b"dev#");
    const K_PROP_DEFAULT_OUTPUT: AudioObjectPropertySelector = fourcc(b"dOut");
    const K_PROP_DEFAULT_INPUT: AudioObjectPropertySelector = fourcc(b"dIn ");
    const K_PROP_STREAMS: AudioObjectPropertySelector = fourcc(b"stm#");
    const K_PROP_NAME: AudioObjectPropertySelector = fourcc(b"lnam");
    const K_PROP_UID: AudioObjectPropertySelector = fourcc(b"uid ");
    const K_PROP_TRANSPORT: AudioObjectPropertySelector = fourcc(b"tran");
    const K_PROP_NOMINAL_SAMPLE_RATE: AudioObjectPropertySelector = fourcc(b"nsrt");
    const K_PROP_VIRTUAL_MAIN_VOLUME: AudioObjectPropertySelector = fourcc(b"vmvc");
    const K_PROP_VOLUME_SCALAR: AudioObjectPropertySelector = fourcc(b"volm");
    const K_PROP_MUTE: AudioObjectPropertySelector = fourcc(b"mute");

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioObjectHasProperty(object_id: AudioObjectID, address: *const AudioObjectPropertyAddress) -> u8;
        fn AudioObjectIsPropertySettable(
            object_id: AudioObjectID,
            address: *const AudioObjectPropertyAddress,
            out_is_settable: *mut u8,
        ) -> OSStatus;
        fn AudioObjectGetPropertyDataSize(
            object_id: AudioObjectID,
            address: *const AudioObjectPropertyAddress,
            qualifier_data_size: u32,
            qualifier_data: *const c_void,
            out_data_size: *mut u32,
        ) -> OSStatus;
        fn AudioObjectGetPropertyData(
            object_id: AudioObjectID,
            address: *const AudioObjectPropertyAddress,
            qualifier_data_size: u32,
            qualifier_data: *const c_void,
            io_data_size: *mut u32,
            out_data: *mut c_void,
        ) -> OSStatus;
        fn AudioObjectSetPropertyData(
            object_id: AudioObjectID,
            address: *const AudioObjectPropertyAddress,
            qualifier_data_size: u32,
            qualifier_data: *const c_void,
            data_size: u32,
            in_data: *const c_void,
        ) -> OSStatus;
        fn AudioObjectAddPropertyListener(
            object_id: AudioObjectID,
            address: *const AudioObjectPropertyAddress,
            listener: AudioObjectPropertyListenerProc,
            client_data: *mut c_void,
        ) -> OSStatus;
        fn AudioObjectRemovePropertyListener(
            object_id: AudioObjectID,
            address: *const AudioObjectPropertyAddress,
            listener: AudioObjectPropertyListenerProc,
            client_data: *mut c_void,
        ) -> OSStatus;
    }

    type AudioObjectPropertyListenerProc = extern "C" fn(
        object_id: AudioObjectID,
        number_addresses: u32,
        addresses: *const AudioObjectPropertyAddress,
        client_data: *mut c_void,
    ) -> OSStatus;

    static GUARD_TX: std::sync::OnceLock<std::sync::mpsc::SyncSender<()>> = std::sync::OnceLock::new();

    extern "C" fn on_audio_property_changed(
        _object_id: AudioObjectID,
        _number_addresses: u32,
        _addresses: *const AudioObjectPropertyAddress,
        _client_data: *mut c_void,
    ) -> OSStatus {
        if let Some(tx) = GUARD_TX.get() {
            let _ = tx.try_send(());
        }
        0
    }

    fn device_volume_addresses() -> [AudioObjectPropertyAddress; 5] {
        [
            addr(K_PROP_VIRTUAL_MAIN_VOLUME, K_SCOPE_OUTPUT, K_ELEMENT_MAIN),
            addr(K_PROP_VOLUME_SCALAR, K_SCOPE_OUTPUT, K_ELEMENT_MAIN),
            addr(K_PROP_VOLUME_SCALAR, K_SCOPE_OUTPUT, 1),
            addr(K_PROP_VOLUME_SCALAR, K_SCOPE_OUTPUT, 2),
            addr(K_PROP_NOMINAL_SAMPLE_RATE, K_SCOPE_GLOBAL, K_ELEMENT_MAIN),
        ]
    }

    pub(super) fn notify_guard() {
        if let Some(tx) = GUARD_TX.get() {
            let _ = tx.try_send(());
        }
    }

    pub(super) fn start_guard() {
        let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
        if GUARD_TX.set(tx).is_err() {
            return;
        }
        let spawn_result = std::thread::Builder::new()
            .name("audio-volume-guard".into())
            .spawn(move || {
                let default_addr = addr(K_PROP_DEFAULT_OUTPUT, K_SCOPE_GLOBAL, K_ELEMENT_MAIN);
                unsafe {
                    let status = AudioObjectAddPropertyListener(
                        K_AUDIO_OBJECT_SYSTEM_OBJECT,
                        &default_addr,
                        on_audio_property_changed,
                        std::ptr::null_mut(),
                    );
                    if status != 0 {
                        eprintln!("[flowhub-tauri] 注册默认输出设备监听失败（CoreAudio 状态码 {status}）");
                        return;
                    }
                }
                let mut watched_id: Option<AudioObjectID> = None;
                let attach = |id: AudioObjectID| {
                    for address in device_volume_addresses() {
                        if has_property(id, &address) {
                            unsafe {
                                let _ = AudioObjectAddPropertyListener(
                                    id,
                                    &address,
                                    on_audio_property_changed,
                                    std::ptr::null_mut(),
                                );
                            }
                        }
                    }
                };
                let detach = |id: AudioObjectID| {
                    for address in device_volume_addresses() {
                        unsafe {
                            let _ = AudioObjectRemovePropertyListener(
                                id,
                                &address,
                                on_audio_property_changed,
                                std::ptr::null_mut(),
                            );
                        }
                    }
                };
                loop {
                    let current_id = default_device_id(AudioKind::Output);
                    if current_id != watched_id {
                        if let Some(old) = watched_id {
                            detach(old);
                        }
                        if let Some(next) = current_id {
                            attach(next);
                        }
                        watched_id = current_id;
                    }
                    super::enforce_output_limit();
                    if rx.recv().is_err() {
                        break;
                    }
                    // 合并短时间内的多个属性通知，减少重复读取与写入。
                    while rx.try_recv().is_ok() {}
                }
                if let Some(old) = watched_id {
                    detach(old);
                }
                unsafe {
                    let _ = AudioObjectRemovePropertyListener(
                        K_AUDIO_OBJECT_SYSTEM_OBJECT,
                        &default_addr,
                        on_audio_property_changed,
                        std::ptr::null_mut(),
                    );
                }
            });
        if let Err(err) = spawn_result {
            eprintln!("[flowhub-tauri] 启动音量上限监听线程失败：{err}");
        }
    }

    fn read_sample_rate(id: AudioObjectID) -> Option<f64> {
        let address = addr(K_PROP_NOMINAL_SAMPLE_RATE, K_SCOPE_GLOBAL, K_ELEMENT_MAIN);
        if !has_property(id, &address) {
            return None;
        }
        let mut value: f64 = 0.0;
        let mut size = size_of::<f64>() as u32;
        let status = unsafe {
            AudioObjectGetPropertyData(
                id,
                &address,
                0,
                null(),
                &mut size,
                (&mut value as *mut f64).cast(),
            )
        };
        (status == 0 && value.is_finite() && value > 0.0).then_some(value)
    }

    pub(super) fn default_output_state() -> Option<(String, String, Option<f32>, Option<f64>)> {
        let id = default_device_id(AudioKind::Output)?;
        let uid = get_string(id, &addr(K_PROP_UID, K_SCOPE_GLOBAL, K_ELEMENT_MAIN))
            .unwrap_or_else(|| format!("id:{id}"));
        let name = get_string(id, &addr(K_PROP_NAME, K_SCOPE_GLOBAL, K_ELEMENT_MAIN))
            .unwrap_or_else(|| format!("音频设备 {id}"));
        let (vol, _) = read_volume(id, AudioKind::Output);
        let sample_rate = read_sample_rate(id);
        Some((uid, name, vol, sample_rate))
    }

    pub(super) fn output_device_name_by_uid(target_uid: &str) -> Option<String> {
        let ids = all_device_ids().ok()?;
        for id in ids {
            if !device_has_streams(id, AudioKind::Output) {
                continue;
            }
            if let Some(uid) = get_string(id, &addr(K_PROP_UID, K_SCOPE_GLOBAL, K_ELEMENT_MAIN)) {
                if uid == target_uid {
                    return get_string(id, &addr(K_PROP_NAME, K_SCOPE_GLOBAL, K_ELEMENT_MAIN));
                }
            }
        }
        None
    }

    fn scope(kind: AudioKind) -> AudioObjectPropertyScope {
        match kind {
            AudioKind::Output => K_SCOPE_OUTPUT,
            AudioKind::Input => K_SCOPE_INPUT,
            AudioKind::Dock => unreachable!("Dock 事件不对应 CoreAudio 通道"),
        }
    }

    fn default_selector(kind: AudioKind) -> AudioObjectPropertySelector {
        match kind {
            AudioKind::Output => K_PROP_DEFAULT_OUTPUT,
            AudioKind::Input => K_PROP_DEFAULT_INPUT,
            AudioKind::Dock => unreachable!("Dock 事件不对应 CoreAudio 通道"),
        }
    }

    fn addr(selector: AudioObjectPropertySelector, scope: AudioObjectPropertyScope, element: AudioObjectPropertyElement) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress { m_selector: selector, m_scope: scope, m_element: element }
    }

    fn has_property(id: AudioObjectID, address: &AudioObjectPropertyAddress) -> bool {
        unsafe { AudioObjectHasProperty(id, address) != 0 }
    }

    fn is_settable(id: AudioObjectID, address: &AudioObjectPropertyAddress) -> bool {
        if !has_property(id, address) {
            return false;
        }
        let mut settable: u8 = 0;
        unsafe { AudioObjectIsPropertySettable(id, address, &mut settable) == 0 && settable != 0 }
    }

    fn get_u32(id: AudioObjectID, address: &AudioObjectPropertyAddress) -> Option<u32> {
        if !has_property(id, address) {
            return None;
        }
        let mut val: u32 = 0;
        let mut size = size_of::<u32>() as u32;
        let status = unsafe { AudioObjectGetPropertyData(id, address, 0, null(), &mut size, (&mut val as *mut u32).cast()) };
        (status == 0 && size == size_of::<u32>() as u32).then_some(val)
    }

    fn get_f32(id: AudioObjectID, address: &AudioObjectPropertyAddress) -> Option<f32> {
        if !has_property(id, address) {
            return None;
        }
        let mut val: f32 = 0.0;
        let mut size = size_of::<f32>() as u32;
        let status = unsafe { AudioObjectGetPropertyData(id, address, 0, null(), &mut size, (&mut val as *mut f32).cast()) };
        (status == 0 && size == size_of::<f32>() as u32 && val.is_finite()).then_some(val.clamp(0.0, 1.0))
    }

    fn set_f32(id: AudioObjectID, address: &AudioObjectPropertyAddress, value: f32) -> Result<(), String> {
        let status = unsafe {
            AudioObjectSetPropertyData(
                id,
                address,
                0,
                null(),
                size_of::<f32>() as u32,
                (&value as *const f32).cast(),
            )
        };
        if status == 0 {
            Ok(())
        } else {
            Err(format!("设置音量失败（CoreAudio 状态码 {status}）"))
        }
    }

    fn get_string(id: AudioObjectID, address: &AudioObjectPropertyAddress) -> Option<String> {
        if !has_property(id, address) {
            return None;
        }
        let mut cf_str: *const CFString = null();
        let mut size = size_of::<*const CFString>() as u32;
        let status = unsafe {
            AudioObjectGetPropertyData(
                id,
                address,
                0,
                null(),
                &mut size,
                (&mut cf_str as *mut *const CFString).cast(),
            )
        };
        if status != 0 || cf_str.is_null() {
            return None;
        }
        let result = unsafe { (*cf_str).to_string() };
        unsafe { CFRelease(cf_str.cast_mut().cast()) };
        Some(result)
    }

    fn device_has_streams(id: AudioObjectID, kind: AudioKind) -> bool {
        let address = addr(K_PROP_STREAMS, scope(kind), K_ELEMENT_MAIN);
        let mut size: u32 = 0;
        let status = unsafe { AudioObjectGetPropertyDataSize(id, &address, 0, null(), &mut size) };
        status == 0 && size > 0
    }

    fn all_device_ids() -> Result<Vec<AudioObjectID>, String> {
        let address = addr(K_PROP_DEVICES, K_SCOPE_GLOBAL, K_ELEMENT_MAIN);
        let mut size: u32 = 0;
        let status = unsafe { AudioObjectGetPropertyDataSize(K_AUDIO_OBJECT_SYSTEM_OBJECT, &address, 0, null(), &mut size) };
        if status != 0 {
            return Err(format!("读取音频设备列表大小失败（CoreAudio 状态码 {status}）"));
        }
        let count = size as usize / size_of::<AudioObjectID>();
        if count == 0 {
            return Ok(Vec::new());
        }
        let mut ids = vec![0u32; count];
        let status = unsafe {
            AudioObjectGetPropertyData(
                K_AUDIO_OBJECT_SYSTEM_OBJECT,
                &address,
                0,
                null(),
                &mut size,
                ids.as_mut_ptr().cast(),
            )
        };
        if status != 0 {
            return Err(format!("读取音频设备列表失败（CoreAudio 状态码 {status}）"));
        }
        let actual = size as usize / size_of::<AudioObjectID>();
        ids.truncate(actual);
        Ok(ids)
    }

    fn default_device_id(kind: AudioKind) -> Option<AudioObjectID> {
        let address = addr(default_selector(kind), K_SCOPE_GLOBAL, K_ELEMENT_MAIN);
        get_u32(K_AUDIO_OBJECT_SYSTEM_OBJECT, &address).filter(|&id| id != 0)
    }

    fn read_volume(id: AudioObjectID, kind: AudioKind) -> (Option<f32>, bool) {
        let s = scope(kind);
        let virtual_addr = addr(K_PROP_VIRTUAL_MAIN_VOLUME, s, K_ELEMENT_MAIN);
        if let Some(v) = get_f32(id, &virtual_addr) {
            return (Some(v), is_settable(id, &virtual_addr));
        }
        let main_addr = addr(K_PROP_VOLUME_SCALAR, s, K_ELEMENT_MAIN);
        if let Some(v) = get_f32(id, &main_addr) {
            return (Some(v), is_settable(id, &main_addr));
        }
        let left_addr = addr(K_PROP_VOLUME_SCALAR, s, 1);
        let right_addr = addr(K_PROP_VOLUME_SCALAR, s, 2);
        match (get_f32(id, &left_addr), get_f32(id, &right_addr)) {
            (Some(l), Some(r)) => (
                Some(((l + r) * 0.5).clamp(0.0, 1.0)),
                is_settable(id, &left_addr) || is_settable(id, &right_addr),
            ),
            (Some(l), None) => (Some(l), is_settable(id, &left_addr)),
            (None, Some(r)) => (Some(r), is_settable(id, &right_addr)),
            (None, None) => (None, false),
        }
    }

    fn read_mute(id: AudioObjectID, kind: AudioKind) -> (Option<bool>, bool) {
        let address = addr(K_PROP_MUTE, scope(kind), K_ELEMENT_MAIN);
        match get_u32(id, &address) {
            Some(v) => (Some(v != 0), is_settable(id, &address)),
            None => (None, false),
        }
    }

    fn read_channel(kind: AudioKind, ids: &[AudioObjectID]) -> AudioChannelState {
        let default_id = default_device_id(kind);
        let mut devices = Vec::new();
        let mut current_device = None;
        let mut current_volume = None;
        let mut current_muted = None;

        for &id in ids {
            if !device_has_streams(id, kind) {
                continue;
            }
            let name = get_string(id, &addr(K_PROP_NAME, K_SCOPE_GLOBAL, K_ELEMENT_MAIN))
                .unwrap_or_else(|| format!("音频设备 {id}"));
            let uid = get_string(id, &addr(K_PROP_UID, K_SCOPE_GLOBAL, K_ELEMENT_MAIN))
                .unwrap_or_else(|| format!("id:{id}"));
            let transport = get_u32(id, &addr(K_PROP_TRANSPORT, K_SCOPE_GLOBAL, K_ELEMENT_MAIN))
                .map(transport_label)
                .unwrap_or("other")
                .to_string();
            let (vol, vol_settable) = read_volume(id, kind);
            let (muted, mute_settable) = read_mute(id, kind);
            let sample_rate = if kind == AudioKind::Output { read_sample_rate(id) } else { None };
            let hfp_mode = kind == AudioKind::Output && super::is_hfp_sample_rate(sample_rate);
            let is_default = Some(id) == default_id;
            let dev = AudioDevice {
                id,
                uid,
                name,
                transport,
                is_default,
                volume_supported: vol.is_some() && vol_settable,
                mute_supported: muted.is_some() && mute_settable,
                volume_limit: None,
                hfp_volume_limit: None,
                sample_rate,
                hfp_mode,
            };
            if is_default {
                current_device = Some(dev.clone());
                current_volume = vol;
                current_muted = muted;
            }
            devices.push(dev);
        }

        // 将当前默认设备排在最前，其余按名称排序。
        devices.sort_by(|a, b| b.is_default.cmp(&a.is_default).then_with(|| a.name.cmp(&b.name)));

        AudioChannelState {
            device: current_device,
            volume: current_volume,
            muted: current_muted,
            devices,
            error: None,
        }
    }

    pub(super) fn read_channels() -> (AudioChannelState, AudioChannelState, Option<String>) {
        match all_device_ids() {
            Ok(ids) => (read_channel(AudioKind::Output, &ids), read_channel(AudioKind::Input, &ids), None),
            Err(err) => {
                let empty = AudioChannelState {
                    device: None,
                    volume: None,
                    muted: None,
                    devices: Vec::new(),
                    error: Some(err.clone()),
                };
                (empty.clone(), empty, Some(err))
            }
        }
    }

    pub(super) fn set_default_device(kind: AudioKind, device_id: u32) -> Result<(), String> {
        let ids = all_device_ids()?;
        if !ids.contains(&device_id) || !device_has_streams(device_id, kind) {
            return Err("所选设备已断开连接或不支持当前方向".into());
        }
        let address = addr(default_selector(kind), K_SCOPE_GLOBAL, K_ELEMENT_MAIN);
        let status = unsafe {
            AudioObjectSetPropertyData(
                K_AUDIO_OBJECT_SYSTEM_OBJECT,
                &address,
                0,
                null(),
                size_of::<AudioObjectID>() as u32,
                (&device_id as *const AudioObjectID).cast(),
            )
        };
        if status == 0 {
            Ok(())
        } else {
            Err(format!("切换默认{}设备失败（CoreAudio 状态码 {status}）", kind.label()))
        }
    }

    pub(super) fn set_default_volume(kind: AudioKind, volume: f32) -> Result<(), String> {
        let id = default_device_id(kind).ok_or_else(|| format!("当前没有可用的默认{}设备", kind.label()))?;
        let s = scope(kind);
        let virtual_addr = addr(K_PROP_VIRTUAL_MAIN_VOLUME, s, K_ELEMENT_MAIN);
        if is_settable(id, &virtual_addr) {
            return set_f32(id, &virtual_addr, volume);
        }
        let main_addr = addr(K_PROP_VOLUME_SCALAR, s, K_ELEMENT_MAIN);
        if is_settable(id, &main_addr) {
            return set_f32(id, &main_addr, volume);
        }
        let left_addr = addr(K_PROP_VOLUME_SCALAR, s, 1);
        let right_addr = addr(K_PROP_VOLUME_SCALAR, s, 2);
        let mut wrote = false;
        let mut last_err = None;
        for ch_addr in [&left_addr, &right_addr] {
            if is_settable(id, ch_addr) {
                match set_f32(id, ch_addr, volume) {
                    Ok(()) => wrote = true,
                    Err(err) => last_err = Some(err),
                }
            }
        }
        if wrote {
            return Ok(());
        }
        Err(last_err.unwrap_or_else(|| "当前设备不支持系统音量调节".into()))
    }

    pub(super) fn set_default_mute(kind: AudioKind, muted: bool) -> Result<(), String> {
        let id = default_device_id(kind).ok_or_else(|| format!("当前没有可用的默认{}设备", kind.label()))?;
        let address = addr(K_PROP_MUTE, scope(kind), K_ELEMENT_MAIN);
        if !is_settable(id, &address) {
            return Err("当前设备不支持静音控制".into());
        }
        let value: u32 = if muted { 1 } else { 0 };
        let status = unsafe {
            AudioObjectSetPropertyData(
                id,
                &address,
                0,
                null(),
                size_of::<u32>() as u32,
                (&value as *const u32).cast(),
            )
        };
        if status == 0 {
            Ok(())
        } else {
            Err(format!("设置静音失败（CoreAudio 状态码 {status}）"))
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::{AudioChannelState, AudioKind};

    pub(super) fn read_channels() -> (AudioChannelState, AudioChannelState, Option<String>) {
        let msg = "当前系统暂不支持本机音频概览".to_string();
        let empty = AudioChannelState {
            device: None,
            volume: None,
            muted: None,
            devices: Vec::new(),
            error: Some(msg.clone()),
        };
        (empty.clone(), empty, Some(msg))
    }

    pub(super) fn set_default_device(_kind: AudioKind, _device_id: u32) -> Result<(), String> {
        Err("当前系统暂不支持切换音频设备".into())
    }

    pub(super) fn set_default_volume(_kind: AudioKind, _volume: f32) -> Result<(), String> {
        Err("当前系统暂不支持调节系统音量".into())
    }

    pub(super) fn set_default_mute(_kind: AudioKind, _muted: bool) -> Result<(), String> {
        Err("当前系统暂不支持静音控制".into())
    }

    pub(super) fn default_output_state() -> Option<(String, String, Option<f32>, Option<f64>)> {
        None
    }

    pub(super) fn output_device_name_by_uid(_target_uid: &str) -> Option<String> {
        None
    }

    pub(super) fn notify_guard() {}

    pub(super) fn start_guard() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device(id: u32, uid: &str, name: &str) -> AudioDevice {
        AudioDevice {
            id,
            uid: uid.into(),
            name: name.into(),
            transport: "built-in".into(),
            is_default: true,
            volume_supported: true,
            mute_supported: true,
            volume_limit: None,
            hfp_volume_limit: None,
            sample_rate: None,
            hfp_mode: false,
        }
    }

    fn channel(dev: Option<AudioDevice>, volume: Option<f32>, muted: Option<bool>, list: Vec<AudioDevice>) -> AudioChannelState {
        AudioChannelState { device: dev, volume, muted, devices: list, error: None }
    }

    #[test]
    fn volume_clamp_and_percent_handle_edge_values() {
        assert_eq!(clamp_volume(-0.5), 0.0);
        assert_eq!(clamp_volume(1.8), 1.0);
        assert_eq!(clamp_volume(f32::NAN), 0.0);
        assert_eq!(volume_percent(0.426), 43);
        assert_eq!(volume_percent(1.2), 100);
    }

    #[test]
    fn transport_fourcc_maps_known_types() {
        assert_eq!(transport_label(u32::from_be_bytes(*b"bltn")), "built-in");
        assert_eq!(transport_label(u32::from_be_bytes(*b"blue")), "bluetooth");
        assert_eq!(transport_label(u32::from_be_bytes(*b"usb ")), "usb");
        assert_eq!(transport_label(u32::from_be_bytes(*b"hdmi")), "hdmi");
        assert_eq!(transport_label(u32::from_be_bytes(*b"dp  ")), "displayport");
        assert_eq!(transport_label(u32::from_be_bytes(*b"xxxx")), "other");
    }

    #[test]
    fn event_log_merges_volume_within_window_and_caps_size() {
        let mut log = AudioEventLog::default();
        log.record_volume(1000, AudioKind::Output, "扬声器", 20, 30);
        log.record_volume(1300, AudioKind::Output, "扬声器", 30, 45);
        assert_eq!(log.recent().len(), 1);
        assert_eq!(log.recent()[0].summary, "输出音量 20% → 45%");

        // 超出合并窗口后应生成新事件
        log.record_volume(2500, AudioKind::Output, "扬声器", 45, 50);
        assert_eq!(log.recent().len(), 2);
        assert_eq!(log.recent()[0].summary, "输出音量 45% → 50%");

        // 超过上限只保留最近 MAX_EVENTS 条
        for i in 0..70u64 {
            log.record_mute(10_000 + i as i64 * 1000, AudioKind::Input, "麦克风", i % 2 == 1, i % 2 == 0);
        }
        assert_eq!(log.recent().len(), MAX_EVENTS);
    }

    #[test]
    fn reconcile_tracks_device_switch_hotplug_and_ignores_initial_baseline() {
        let mut log = AudioEventLog::default();
        let speaker = device(1, "uid-spk", "扬声器");
        let headset = device(2, "uid-air", "AirPods Pro");
        let empty = channel(None, None, None, vec![]);

        // 首次采样只建立基线
        assert!(!log.reconcile(1000, &channel(Some(speaker.clone()), Some(0.4), Some(false), vec![speaker.clone()]), &empty));
        assert!(log.recent().is_empty());

        // 同设备音量与静音变化
        assert!(log.reconcile(2000, &channel(Some(speaker.clone()), Some(0.6), Some(true), vec![speaker.clone()]), &empty));
        assert_eq!(log.recent().len(), 2);

        // 插入耳机并切换默认设备（不应误报音量变化）
        assert!(log.reconcile(3000, &channel(Some(headset.clone()), Some(0.25), Some(false), vec![speaker.clone(), headset.clone()]), &empty));
        let summaries: Vec<_> = log.recent().into_iter().map(|e| e.summary).collect();
        assert!(summaries.iter().any(|s| s.contains("已连接：AirPods Pro")));
        assert!(summaries.iter().any(|s| s.contains("切换至 AirPods Pro")));
    }

    #[test]
    fn event_log_persists_to_disk_and_recovers_from_corrupt_file() {
        let dir = std::env::temp_dir().join(format!("flowhub-audio-test-{}", chrono::Utc::now().timestamp_nanos_opt().unwrap()));
        let file = dir.join(EVENTS_FILE);
        let mut log = AudioEventLog::default();
        log.record_device(1000, AudioKind::Output, "扬声器", "耳机");
        log.record_volume(2000, AudioKind::Input, "麦克风", 50, 75);
        log.save_to(&file).unwrap();

        let loaded = AudioEventLog::load_from(&file);
        assert_eq!(loaded.recent().len(), 2);
        assert_eq!(loaded.recent()[0].summary, "输入音量 50% → 75%");

        // 损坏文件不应 panic，应安全回退为空日志
        std::fs::write(&file, "{broken json").unwrap();
        assert!(AudioEventLog::load_from(&file).recent().is_empty());

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reconcile_dock_tracks_position_autohide_and_display() {
        let mut log = AudioEventLog::default();
        assert!(!log.reconcile_dock(1000, Some("bottom"), Some(false), Some("Color LCD")));
        assert!(log.recent().is_empty());

        assert!(log.reconcile_dock(2000, Some("left"), Some(true), Some("DELL S2725QS")));
        let summaries: Vec<_> = log.recent().into_iter().map(|e| (e.kind, e.summary)).collect();
        assert_eq!(summaries.len(), 3);
        assert!(summaries.iter().all(|(kind, _)| *kind == AudioKind::Dock));
        assert!(summaries.iter().any(|(_, s)| s.contains("底部 → 左侧")));
        assert!(summaries.iter().any(|(_, s)| s.contains("已开启自动隐藏")));
        assert!(summaries.iter().any(|(_, s)| s.contains("DELL S2725QS")));
    }

    #[test]
    fn volume_limit_normalizes_clamps_persists_and_merges_hit_events() {
        assert_eq!(normalize_volume_limit(None).unwrap(), None);
        assert_eq!(normalize_volume_limit(Some(100)).unwrap(), None);
        assert_eq!(normalize_volume_limit(Some(35)).unwrap(), Some(35));
        assert!(normalize_volume_limit(Some(0)).is_err());
        assert!(normalize_volume_limit(Some(101)).is_err());

        assert!((clamp_to_limit(0.8, Some(35)) - 0.35).abs() < 1e-6);
        assert!((clamp_to_limit(0.2, Some(35)) - 0.2).abs() < 1e-6);
        assert!((clamp_to_limit(0.8, None) - 0.8).abs() < 1e-6);

        let dir = std::env::temp_dir().join(format!(
            "flowhub-audio-limit-test-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        ));
        let file = dir.join(LIMITS_FILE);
        let mut limits = VolumeLimits::default();
        limits.set("bt-m169", Some(15), false);
        limits.set("bt-m169", Some(30), true);
        limits.save_to(&file).unwrap();
        let reloaded = VolumeLimits::load_from(&file);
        assert_eq!(reloaded.get("bt-m169", false), Some(15));
        assert_eq!(reloaded.get("bt-m169", true), Some(30));
        assert_eq!(reloaded.effective("bt-m169", Some(48_000.0)), (Some(15), false));
        assert_eq!(reloaded.effective("bt-m169", Some(16_000.0)), (Some(30), true));
        // 未单独设置通话上限时，通话模式仍回退沿用媒体上限以避免放开爆音。
        limits.set("bt-m169", None, true);
        assert_eq!(limits.effective("bt-m169", Some(16_000.0)), (Some(15), true));
        limits.set("bt-m169", None, false);
        limits.save_to(&file).unwrap();
        assert_eq!(VolumeLimits::load_from(&file).get("bt-m169", false), None);
        // 兼容仅包含 limits 字段的旧格式文件。
        std::fs::write(&file, r#"{"limits":{"bt-old":20}}"#).unwrap();
        assert_eq!(VolumeLimits::load_from(&file).get("bt-old", false), Some(20));
        std::fs::write(&file, "{broken").unwrap();
        assert_eq!(VolumeLimits::load_from(&file).get("bt-m169", false), None);
        std::fs::remove_dir_all(dir).unwrap();

        let mut log = AudioEventLog::default();
        log.record_limit_hit(1000, "M169", 50, 15, 15, false);
        log.record_limit_hit(1200, "M169", 62, 15, 15, false);
        assert_eq!(log.recent().len(), 1);
        assert_eq!(log.recent()[0].summary, "输出音量 50% → 15%（M169 上限 15%）");
        log.record_limit_hit(3000, "M169", 45, 30, 30, true);
        assert_eq!(log.recent()[0].summary, "输出音量 45% → 30%（M169 通话上限 30%）");
        log.record_limit_change(4000, "M169", None, true);
        assert_eq!(log.recent()[0].summary, "已取消通话上限：M169");
        assert_eq!(parse_limit_mode(None).unwrap(), false);
        assert_eq!(parse_limit_mode(Some("media")).unwrap(), false);
        assert_eq!(parse_limit_mode(Some("hfp")).unwrap(), true);
        assert!(parse_limit_mode(Some("bad")).is_err());
    }
}
