//! macOS 27 keeps per-app menu bar permissions in System Settings. Only
//! operate on the explicitly requested switch in its Menu Bar Controls sheet.
//! The separate overflow button never writes these permissions.
use super::system_overflow;
use crate::macos::accessibility::{ax_application, ax_attribute, is_trusted};
use core_foundation::{
    array::CFArray,
    base::{CFType, CFTypeRef, TCFType},
    boolean::CFBoolean,
    number::CFNumber,
    string::CFString,
};
use objc2::rc::autoreleasepool;
use objc2_app_kit::NSRunningApplication;
use objc2_foundation::NSString;
use serde::Serialize;
use std::{
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

const SETTINGS: &str = "/System/Applications/System Settings.app/Contents/MacOS/System Settings";
const PANE: &str = "/System/Library/ExtensionKit/Extensions/ControlCenterSettings.appex/Contents/MacOS/ControlCenterSettings";
const HEADINGS: &[&str] = &["菜单栏控制", "選單列控制項目", "Menu Bar Controls"];
const REFRESH: &str = "未找到系统的菜单栏控制列表。请打开系统设置中的「菜单栏控制」后重新读取。";
const AMBIGUOUS: &str = "应用名称重复或列表已变化，请在系统设置中确认。";
static OPERATION: Mutex<()> = Mutex::new(());

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXUIElementGetPid(element: CFTypeRef, pid: *mut i32) -> i32;
}

#[derive(Debug, Serialize)]
pub(crate) struct AppItem {
    name: String,
    hidden: bool,
    editable: bool,
}

struct Row {
    item: AppItem,
    control: CFType,
}

fn children(e: &CFType, key: &str) -> Vec<CFType> {
    let Some(list) = ax_attribute(e.as_CFTypeRef(), key).and_then(CFType::downcast_into::<CFArray>)
    else {
        return vec![];
    };
    list.get_all_values()
        .into_iter()
        .map(|p| unsafe { CFType::wrap_under_get_rule(p) })
        .collect()
}
fn string(e: &CFType, key: &str) -> Option<String> {
    ax_attribute(e.as_CFTypeRef(), key)?
        .downcast_into::<CFString>()
        .map(|s| s.to_string())
}
fn role(e: &CFType, kind: &str) -> bool {
    string(e, "AXRole").as_deref() == Some(kind)
}
fn name(e: &CFType) -> Option<String> {
    ["AXTitle", "AXValue", "AXDescription"]
        .iter()
        .find_map(|key| string(e, key).filter(|v| !v.trim().is_empty()))
}
fn flag(e: &CFType, key: &str) -> Option<bool> {
    let value = ax_attribute(e.as_CFTypeRef(), key)?;
    if let Some(b) = value.downcast::<CFBoolean>() {
        return Some(bool::from(b));
    }
    match value.downcast_into::<CFNumber>()?.to_i64()? {
        1 => Some(true),
        0 => Some(false),
        _ => None,
    }
}
fn settings() -> Option<CFType> {
    let pid = autoreleasepool(|_| {
        let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(
            &NSString::from_str("com.apple.systempreferences"),
        );
        apps.iter().find_map(|app| {
            let path = app.executableURL()?.path()?;
            (!app.isTerminated() && path.to_string() == SETTINGS).then(|| app.processIdentifier())
        })
    })?;
    ax_application(pid, 0.4)
}

fn pane_owned(e: &CFType) -> bool {
    let mut pid = 0;
    if unsafe { AXUIElementGetPid(e.as_CFTypeRef(), &mut pid) } != 0 || pid <= 1 {
        return false;
    }
    let mut buf = [0u8; 4096];
    let size = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    // System Settings may proxy AX elements from its extension.
    let path = buf.split(|v| *v == 0).next().unwrap_or_default();
    size > 0 && (path == PANE.as_bytes() || path == SETTINGS.as_bytes())
}

// Restrict traversal to the pane's content groups. Avoid the sidebar,
// search results and any unrelated sheets or permission prompts.
fn find(e: &CFType, kind: &str, depth: u8) -> Vec<CFType> {
    if depth == 0 {
        return vec![];
    }
    let mut found = Vec::new();
    for child in children(e, "AXChildren") {
        let r = string(&child, "AXRole").unwrap_or_default();
        if r == kind {
            found.push(child)
        } else if matches!(r.as_str(), "AXSplitGroup" | "AXGroup" | "AXScrollArea") {
            found.extend(find(&child, kind, depth - 1));
        }
    }
    found
}
fn sheet_rows(sheet: &CFType) -> Option<Vec<Row>> {
    let heading = find(sheet, "AXHeading", 4);
    if !heading
        .iter()
        .any(|h| name(h).is_some_and(|s| HEADINGS.contains(&s.as_str())) && pane_owned(h))
    {
        return None;
    }
    let mut rows = Vec::new();
    for control in find(sheet, "AXCheckBox", 5) {
        if string(&control, "AXSubrole").as_deref() != Some("AXSwitch") || !pane_owned(&control) {
            continue;
        }
        let Some(label) = ax_attribute(control.as_CFTypeRef(), "AXTitleUIElement") else {
            continue;
        };
        if !role(&label, "AXStaticText") {
            continue;
        }
        let Some(name) = string(&label, "AXValue").filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        let Some(shown) = flag(&control, "AXValue") else {
            continue;
        };
        let editable = flag(&control, "AXEnabled") == Some(true);
        rows.push(Row {
            item: AppItem {
                name,
                hidden: !shown,
                editable,
            },
            control,
        });
    }
    if rows.is_empty() {
        return None;
    }
    let mut counts = std::collections::HashMap::new();
    for row in &rows {
        *counts.entry(row.item.name.clone()).or_insert(0usize) += 1;
    }
    for row in &mut rows {
        row.item.editable &= counts[&row.item.name] == 1;
    }
    Some(rows)
}

fn scan(open: bool) -> Result<Option<Vec<Row>>, String> {
    let Some(app) = settings() else {
        return Ok(None);
    };
    let mut windows = children(&app, "AXWindows")
        .into_iter()
        .filter(|w| string(w, "AXIdentifier").as_deref() == Some("Main"));
    let Some(w) = windows.next() else {
        return Ok(None);
    };
    if windows.next().is_some() {
        return Err(REFRESH.into());
    }
    let sheets = find(&w, "AXSheet", 1);
    if !sheets.is_empty() {
        return if sheets.len() == 1 {
            Ok(sheet_rows(&sheets[0]))
        } else {
            Err(REFRESH.into())
        };
    }
    if open {
        let buttons: Vec<_> = find(&w, "AXButton", 7)
            .into_iter()
            .filter(|b| {
                name(b).is_some_and(|v| HEADINGS.contains(&v.trim_end_matches(['…', '⋯'])))
                    && pane_owned(b)
            })
            .collect();
        if buttons.len() == 1 {
            system_overflow::press_button(&buttons[0])?;
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(3) {
                thread::sleep(Duration::from_millis(120));
                if let Some(rows) = scan(false)? {
                    return Ok(Some(rows));
                }
            }
            return Err(REFRESH.into());
        }
    }
    Ok(None)
}

fn load() -> Result<Vec<Row>, String> {
    if let Some(rows) = scan(true)? {
        return Ok(rows);
    }
    // Explicit user action only. Never open System Settings during startup or a background poll.
    let status = std::process::Command::new("/usr/bin/open")
        .args(["-gj", super::SYSTEM_MENU_SETTINGS])
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(REFRESH.into());
    }
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        thread::sleep(Duration::from_millis(180));
        if let Some(rows) = scan(true)? {
            return Ok(rows);
        }
    }
    Err(REFRESH.into())
}

fn target<'a>(items: impl Iterator<Item = &'a AppItem>, name: &str) -> Result<usize, String> {
    let mut matches = items.enumerate().filter(|(_, item)| item.name == name);
    let Some((i, item)) = matches.next() else {
        return Err(AMBIGUOUS.into());
    };
    if !item.editable || matches.next().is_some() {
        return Err(AMBIGUOUS.into());
    }
    Ok(i)
}
fn apply(name: &str, hidden: bool) -> Result<Vec<Row>, String> {
    let rows = scan(false)?.ok_or(REFRESH)?;
    let row = &rows[target(rows.iter().map(|r| &r.item), name)?];
    if row.item.hidden == hidden {
        return Ok(rows);
    }
    // Revalidate the AX relationship just before the only permitted press.
    let label = ax_attribute(row.control.as_CFTypeRef(), "AXTitleUIElement").ok_or(AMBIGUOUS)?;
    if string(&label, "AXValue").as_deref() != Some(name)
        || flag(&row.control, "AXValue") != Some(hidden)
        || !pane_owned(&row.control)
    {
        return Err(AMBIGUOUS.into());
    }
    system_overflow::press_button(&row.control)?;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        thread::sleep(Duration::from_millis(100));
        if let Some(next) = scan(false)? {
            let i = target(next.iter().map(|r| &r.item), name)?;
            if next[i].item.hidden == hidden {
                return Ok(next);
            }
        }
    }
    Err("系统尚未确认变更，请在系统设置中检查后重新读取。".into())
}
pub(super) fn execute(change: Option<(String, bool)>) -> Result<Vec<AppItem>, String> {
    if !system_overflow::supported() || !is_trusted() {
        return Err("需要 macOS 27 和辅助功能权限。".into());
    }
    let _guard = OPERATION.try_lock().map_err(|_| "正在处理菜单栏设置")?;
    let rows = match change {
        Some((name, hidden)) => apply(&name, hidden)?,
        None => load()?,
    };
    Ok(rows.into_iter().map(|r| r.item).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_missing_duplicate_disabled_or_partial_names() {
        let row = |name: &str, editable| AppItem {
            name: name.into(),
            hidden: false,
            editable,
        };
        let items = [
            row("App", true),
            row("App 2", true),
            row("App", true),
            row("Locked", false),
        ];
        assert_eq!(target(items.iter(), "App 2"), Ok(1));
        for name in ["App", "Ap", "unknown", "Locked"] {
            assert!(target(items.iter(), name).is_err());
        }
    }
    #[test]
    #[ignore = "Requires an isolated FlowHubProbe accessory, System Settings and Accessibility permission"]
    fn native_app_roundtrip() {
        let read = |change| {
            execute(change)
                .unwrap()
                .into_iter()
                .find(|v| v.name == "FlowHubProbe")
                .unwrap()
                .hidden
        };
        assert!(!read(None));
        assert!(read(Some(("FlowHubProbe".into(), true))));
        assert!(read(Some(("FlowHubProbe".into(), true))));
        assert!(!read(Some(("FlowHubProbe".into(), false))));
    }
}
