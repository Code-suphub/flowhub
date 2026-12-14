use objc2::{rc::autoreleasepool, MainThreadMarker};
use objc2_app_kit::{NSRunningApplication, NSScreen};
use objc2_core_foundation::{
    kCFPreferencesAnyHost, kCFPreferencesCurrentUser, CFPreferencesAppSynchronize,
    CFPreferencesAppValueIsForced, CFPreferencesCopyAppValue, CFPreferencesCopyValue,
    CFBoolean, CFPreferencesGetAppBooleanValue, CFPreferencesSetValue, CFPreferencesSynchronize, CFString,
};
use objc2_foundation::{NSRect, NSString};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    ffi::CStr,
    mem::{size_of, MaybeUninit},
    sync::Mutex,
    time::{Duration, Instant},
};

#[path = "macos/dock_screen.rs"]
mod dock_screen;

const DOCK_ID: &str = "com.apple.dock";
const DOCK_EXECUTABLE: &CStr = c"/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock";
static WRITING: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Position {
    Left,
    Bottom,
    Right,
}

impl Position {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "left" => Ok(Self::Left),
            "bottom" => Ok(Self::Bottom),
            "right" => Ok(Self::Right),
            _ => Err("Dock 位置无效".into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Bottom => "bottom",
            Self::Right => "right",
        }
    }

    fn inset(self, frame: NSRect, visible: NSRect) -> f64 {
        match self {
            Self::Left => visible.origin.x - frame.origin.x,
            Self::Bottom => visible.origin.y - frame.origin.y,
            Self::Right => {
                frame.origin.x + frame.size.width - visible.origin.x - visible.size.width
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Dock {
    position: Position,
    managed: bool,
    auto_hide: bool,
    auto_hide_managed: bool,
}

fn preference_flag(domain: &CFString, key: &str) -> bool {
    let key = CFString::from_str(key);
    unsafe { CFPreferencesGetAppBooleanValue(&key, domain, std::ptr::null_mut()) }
}

fn read_dock(domain: &CFString, key: &CFString) -> Result<Dock, String> {
    if !CFPreferencesAppSynchronize(domain) {
        return Err("无法读取 Dock 设置".into());
    }
    let position = match CFPreferencesCopyAppValue(key, domain) {
        Some(value) => Position::parse(
            &value
                .downcast_ref::<CFString>()
                .ok_or("Dock 位置格式无效")?
                .to_string(),
        )?,
        None => Position::Bottom,
    };
    Ok(Dock {
        position,
        managed: preference_flag(domain, "position-immutable")
            || CFPreferencesAppValueIsForced(key, domain),
        auto_hide: preference_flag(domain, "autohide"),
        auto_hide_managed: preference_flag(domain, "autohide-immutable")
            || CFPreferencesAppValueIsForced(&CFString::from_str("autohide"), domain),
    })
}

fn dock_display(
    dock: &Dock,
    geometry: impl IntoIterator<Item = (NSRect, NSRect)>,
) -> Option<usize> {
    if dock.auto_hide {
        return None;
    }
    // A standard Dock reserves space on its configured edge. Ambiguous or
    // full-screen layouts have no reliable current display.
    let mut candidates = geometry
        .into_iter()
        .enumerate()
        .filter(|(_, (frame, visible))| dock.position.inset(*frame, *visible) > 8.0);
    let (index, _) = candidates.next()?;
    candidates.next().is_none().then_some(index)
}

pub(super) fn desktop() -> Result<Value, String> {
    let mtm = MainThreadMarker::new().ok_or("无法读取显示器布局")?;
    let dock = read_dock(
        &CFString::from_str(DOCK_ID),
        &CFString::from_str("orientation"),
    );
    let screens = NSScreen::screens(mtm);
    let separate_spaces = NSScreen::screensHaveSeparateSpaces(mtm);
    let primary_top = screens.firstObject().map_or(0., |screen| {
        let frame = screen.frame();
        frame.origin.y + frame.size.height
    });
    let bounds = if dock.is_ok() {
        dock_screen::active_bounds()
    } else {
        Vec::new()
    };
    let displays: Vec<_> = screens.iter().enumerate().map(|(index, screen)| {
        let id = dock_screen::display_id(&screen);
        let reachable = separate_spaces && id.zip(dock.as_ref().ok()).is_some_and(|(id, dock)| {
            dock_screen::trigger(&bounds, id, dock.position).is_some()
        });
        let built_in = id.is_some_and(|id| core_graphics::display::CGDisplay::new(id).is_builtin());
        let frame = screen.frame();
        json!({
            "id": id, "name": screen.localizedName().to_string(), "primary": index == 0,
            "builtIn": built_in, "dockReachable": reachable,
            "frame": {
                "x": frame.origin.x, "y": primary_top - frame.origin.y - frame.size.height,
                "width": frame.size.width, "height": frame.size.height
            }
        })
    }).collect();
    // macOS can leave the former screen's work area inset in place after
    // moving the Dock. Its own accessibility list tracks the displayed Dock.
    let accessible_screen = dock
        .as_ref()
        .ok()
        .and_then(|dock| accessible_dock_display(&bounds, dock.position))
        .and_then(|id| {
            screens
                .iter()
                .position(|screen| dock_screen::display_id(&screen) == Some(id))
        });
    let target = accessible_screen.or_else(|| {
        dock.as_ref().ok().and_then(|dock| {
            dock_display(
                dock,
                screens
                    .iter()
                    .map(|screen| (screen.frame(), screen.visibleFrame())),
            )
        })
    });
    let (dock, error) = match dock {
        Ok(dock) => (Some(dock), None),
        Err(error) => (None, Some(error)),
    };
    Ok(
        json!({"displays": displays, "dock": dock, "dockDisplay": target,
        "separateSpaces": separate_spaces, "error": error}),
    )
}

fn accessible_dock_display(
    bounds: &[(u32, core_graphics::geometry::CGRect)],
    position: Position,
) -> Option<u32> {
    let (pid, _, _) = dock_process()?;
    dock_screen::accessibility_display(pid, bounds, position)
}

pub(super) fn dock_is_on(display: u32) -> Result<bool, String> {
    let dock = read_dock(
        &CFString::from_str(DOCK_ID),
        &CFString::from_str("orientation"),
    )?;
    Ok(accessible_dock_display(&dock_screen::active_bounds(), dock.position) == Some(display))
}

pub(super) fn authorize_dock_move(display: u32) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("无法读取显示器布局")?;
    if !NSScreen::screensHaveSeparateSpaces(mtm) {
        return Err("请开启「显示器具有单独的空间」并重新登录。".into());
    }
    let screens = NSScreen::screens(mtm);
    if screens.count() < 2
        || !screens
            .iter()
            .any(|screen| dock_screen::display_id(&screen) == Some(display))
    {
        return Err("目标显示器已断开".into());
    }
    dock_screen::check_access()
}

pub(super) fn move_dock(display: u32) -> Result<bool, String> {
    let _writer = WRITING.try_lock().map_err(|_| "正在调整 Dock")?;
    let dock = read_dock(
        &CFString::from_str(DOCK_ID),
        &CFString::from_str("orientation"),
    )?;
    let target = dock_screen::trigger(&dock_screen::active_bounds(), display, dock.position)
        .ok_or("目标屏幕的 Dock 停靠边缘不可用")?;
    dock_screen::summon(target)?;
    Ok(dock.auto_hide)
}

fn dock_process() -> Option<(i32, u64, u64)> {
    autoreleasepool(|_| {
        let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(
            &NSString::from_str(DOCK_ID),
        );
        apps.iter().find_map(|app| {
            let pid = app.processIdentifier();
            if pid <= 1 || app.isTerminated() {
                return None;
            }
            let mut info = MaybeUninit::<libc::proc_bsdinfo>::uninit();
            let size = size_of::<libc::proc_bsdinfo>() as i32;
            if unsafe {
                libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDTBSDINFO,
                    0,
                    info.as_mut_ptr().cast(),
                    size,
                )
            } != size
            {
                return None;
            }
            let info = unsafe { info.assume_init() };
            if info.pbi_uid != unsafe { libc::geteuid() } || info.pbi_status == libc::SZOMB {
                return None;
            }
            let mut path = [0_i8; 4096];
            let size =
                unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
            if size <= 0 || unsafe { CStr::from_ptr(path.as_ptr()) } != DOCK_EXECUTABLE {
                return None;
            }
            Some((pid, info.pbi_start_tvsec, info.pbi_start_tvusec))
        })
    })
}

pub(super) fn set_dock(position: Option<&str>, auto_hide: Option<bool>) -> Result<Value, String> {
    let position = position.map(Position::parse).transpose()?;
    if position.is_some() == auto_hide.is_some() {
        return Err("一次只能修改一项 Dock 设置".into());
    }
    let _writer = WRITING.try_lock().map_err(|_| "正在更新 Dock 设置")?;
    let domain = CFString::from_str(DOCK_ID);
    let orientation = CFString::from_str("orientation");
    let current = read_dock(&domain, &orientation)?;
    let managed = |d: &Dock| if position.is_some() { d.managed } else { d.auto_hide_managed };
    let matches = |d: &Dock| position == Some(d.position) || auto_hide == Some(d.auto_hide);
    if managed(&current) {
        return Err("此项 Dock 设置由系统策略管理".into());
    }
    if matches(&current) {
        return Ok(json!({}));
    }
    if unsafe { libc::geteuid() } == 0 {
        return Err("请从自己的 macOS 桌面会话切换 Dock 位置".into());
    }
    let dock = dock_process().ok_or("当前桌面会话中未找到 Dock")?;
    let key = CFString::from_str(if position.is_some() { "orientation" } else { "autohide" });
    let (user, host) = unsafe { (kCFPreferencesCurrentUser, kCFPreferencesAnyHost) };
    let previous = CFPreferencesCopyValue(&key, &domain, user, host);
    if let Some(value) = auto_hide {
        unsafe { CFPreferencesSetValue(&key, Some(CFBoolean::new(value)), &domain, user, host) };
    } else if let Some(position) = position {
        let value = CFString::from_str(position.as_str());
        unsafe { CFPreferencesSetValue(&key, Some(&value), &domain, user, host) };
    }
    let result = (|| {
        if !CFPreferencesSynchronize(&domain, user, host) {
            return Err("无法保存 Dock 设置");
        }
        let saved = read_dock(&domain, &orientation).map_err(|_| "无法确认 Dock 设置")?;
        if !matches(&saved) || managed(&saved) {
            return Err("macOS 未接受所选 Dock 设置");
        }
        if dock_process() != Some(dock) || unsafe { libc::kill(dock.0, libc::SIGTERM) } != 0 {
            return Err("无法重新载入 Dock");
        }
        Ok(())
    })();
    if let Err(error) = result {
        unsafe { CFPreferencesSetValue(&key, previous.as_deref(), &domain, user, host) };
        if !CFPreferencesSynchronize(&domain, user, host) {
            return Err(format!("{error}，恢复原设置失败，请在系统设置核对"));
        }
        return Err(error.into());
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if dock_process().is_some_and(|next| next != dock) {
            return Ok(json!({}));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(json!({"warning":"设置已保存，尚未确认 Dock 已重新载入。"}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_foundation::{NSPoint, NSSize};

    fn rect(x: f64, y: f64, width: f64, height: f64) -> NSRect {
        NSRect::new(NSPoint::new(x, y), NSSize::new(width, height))
    }

    #[test]
    fn dock_display_follows_the_configured_edge_and_reports_uncertainty() {
        let built_in = rect(0., 0., 1512., 982.);
        let external = rect(-202., 982., 1920., 1080.);
        let displays = [
            (built_in, rect(0., 0., 1512., 944.)),
            (external, rect(-202., 1069., 1920., 993.)),
        ];
        let dock = Dock {
            position: Position::Bottom,
            managed: false,
            auto_hide: false,
            auto_hide_managed: false,
        };
        assert_eq!(dock_display(&dock, displays), Some(1));
        assert_eq!(
            dock_display(
                &Dock {
                    auto_hide: true,
                    ..dock
                },
                displays
            ),
            None
        );
        assert_eq!(
            dock_display(&dock, [(built_in, built_in), (external, external)]),
            None
        );
        assert_eq!(
            dock_display(&dock, [(built_in, rect(0., 40., 1512., 900.)), displays[1]]),
            None
        );
        assert_eq!(
            dock_display(
                &Dock {
                    position: Position::Left,
                    ..dock
                },
                [(built_in, rect(47., 0., 1465., 944.)), displays[1]]
            ),
            Some(0)
        );
        assert_eq!(
            dock_display(
                &Dock {
                    position: Position::Right,
                    ..dock
                },
                [(external, rect(-202., 982., 1850., 1080.))]
            ),
            Some(0)
        );
    }
}
