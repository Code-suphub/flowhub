//! macOS 27 renders a single menu-bar window per display. The system owns
//! overflow membership. Only press its identified button, never drag by position.
use crate::macos::accessibility::{ax_application, ax_attribute, is_trusted};
use core_foundation::{
    array::CFArray,
    base::{CFType, CFTypeRef, TCFType},
    string::{CFString, CFStringRef},
};
use objc2::rc::autoreleasepool;
use objc2_app_kit::NSRunningApplication;
use objc2_foundation::{NSProcessInfo, NSString};
use std::{sync::Mutex, thread, time::Duration};

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXUIElementPerformAction(element: CFTypeRef, action: CFStringRef) -> i32;
}

pub(crate) fn supported() -> bool {
    NSProcessInfo::processInfo()
        .operatingSystemVersion()
        .majorVersion
        >= 27
}

fn collapsed(role: &str, id: &str) -> Option<bool> {
    match (role, id) {
        ("AXButton", "menu-bar-overflow-indicator") => Some(true),
        ("AXButton", "menu-bar-overflow-indicator-expanded") => Some(false),
        _ => None,
    }
}

fn agent_pid() -> Option<i32> {
    autoreleasepool(|_| {
        let agents = NSRunningApplication::runningApplicationsWithBundleIdentifier(
            &NSString::from_str("com.apple.MenuBarAgent"),
        );
        agents.iter().find_map(|app| {
            let pid = app.processIdentifier();
            let path = app.executableURL()?.path()?;
            (pid > 1
                && !app.isTerminated()
                && path.to_string()
                    == "/System/Library/CoreServices/MenuBarAgent.app/Contents/MacOS/MenuBarAgent")
                .then_some(pid)
        })
    })
}

fn button() -> Option<(CFType, bool)> {
    if !is_trusted() {
        return None;
    }
    let app = ax_application(agent_pid()?, 0.25)?;
    let bar = ax_attribute(app.as_CFTypeRef(), "AXExtrasMenuBar")?;
    let items = ax_attribute(bar.as_CFTypeRef(), "AXChildren")?.downcast_into::<CFArray>()?;
    let mut found = None;
    for element in items.get_all_values() {
        let string = |key| {
            ax_attribute(element, key)?
                .downcast_into::<CFString>()
                .map(|s| s.to_string())
        };
        if string("AXRole").as_deref() != Some("AXButton") {
            continue;
        }
        if let Some(state) = string("AXIdentifier").and_then(|id| collapsed("AXButton", &id)) {
            if found.is_some() {
                return None;
            }
            // Retain the element beyond the AXChildren array's lifetime.
            found = Some((unsafe { CFType::wrap_under_get_rule(element) }, state));
        }
    }
    found
}

pub(super) fn state() -> Option<bool> {
    button().map(|(_, state)| state)
}

fn confirm_change(before: bool, mut observe: impl FnMut() -> Option<bool>) -> Result<bool, String> {
    for _ in 0..8 {
        if observe() == Some(!before) {
            return Ok(!before);
        }
    }
    Err("未能确认系统菜单栏状态，请刷新查看。".into())
}

pub(super) fn press_button(element: &CFType) -> Result<(), String> {
    let action = CFString::new("AXPress");
    // Never retry the press, even if the response times out.
    let result =
        unsafe { AXUIElementPerformAction(element.as_CFTypeRef(), action.as_concrete_TypeRef()) };
    if result != 0 {
        return Err("系统未确认菜单栏操作，请刷新查看。".into());
    }
    Ok(())
}

fn press(expected: Option<bool>) -> Result<bool, String> {
    static PENDING: Mutex<()> = Mutex::new(());
    let _guard = PENDING.try_lock().map_err(|_| "正在切换系统菜单栏")?;
    if !is_trusted() {
        return Err("请先授予 FlowHub 辅助功能权限。".into());
    }
    let (element, before) = button().ok_or("未找到系统菜单栏箭头，当前可能没有隐藏项目。")?;
    if expected.is_some_and(|state| state != before) {
        // The user already toggled it from the menu bar since opening settings.
        return Ok(before);
    }
    press_button(&element)?;
    confirm_change(before, || {
        thread::sleep(Duration::from_millis(80));
        state()
    })
}

pub(super) async fn toggle(expected: Option<bool>) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || press(expected))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accept_system_overflow_identifiers_on_buttons() {
        assert_eq!(
            collapsed("AXButton", "menu-bar-overflow-indicator"),
            Some(true)
        );
        assert_eq!(
            collapsed("AXButton", "menu-bar-overflow-indicator-expanded"),
            Some(false)
        );
        assert_eq!(
            collapsed("AXButton", "menu-bar-overflow-indicator-other"),
            None
        );
        assert_eq!(
            collapsed("AXMenuBarItem", "menu-bar-overflow-indicator"),
            None
        );
    }

    #[test]
    fn disappearing_or_unchanged_button_does_not_confirm_a_toggle() {
        let mut states = [None, Some(true), Some(false)].into_iter();
        assert_eq!(confirm_change(true, || states.next().flatten()), Ok(false));
        assert!(confirm_change(false, || None).is_err());
        assert!(confirm_change(false, || Some(false)).is_err());
    }

    #[test]
    #[ignore = "Requires the system overflow arrow and Accessibility permission. Restores the original state."]
    fn native_round_trip() {
        assert!(supported());
        let initial = state().expect("no system overflow arrow");
        assert_eq!(press(Some(initial)), Ok(!initial));
        assert_eq!(press(Some(initial)), Ok(!initial));
        assert_eq!(press(Some(!initial)), Ok(initial));
    }
}
