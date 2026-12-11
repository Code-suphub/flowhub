use super::Position;
use crate::macos::accessibility::{
    ax_application, ax_attribute, ax_window_bounds, is_trusted, request_trust,
};
use core_foundation::{
    array::CFArray,
    base::{CFType, TCFType},
    string::CFString,
};
use core_graphics::{
    display::CGDisplay,
    event::{CGEvent, CGEventTapLocation, CGEventType, CGMouseButton, EventField},
    event_source::{CGEventSource, CGEventSourceStateID},
    geometry::{CGPoint, CGRect},
};
use objc2_app_kit::NSScreen;
use objc2_foundation::{NSNumber, NSString};
use std::{thread, time::Duration};

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightPostEventAccess() -> bool;
    fn CGRequestPostEventAccess() -> bool;
    fn CGEventSourceButtonState(state_id: CGEventSourceStateID, button: u32) -> bool;
}

pub(super) fn check_access() -> Result<(), String> {
    if !is_trusted() {
        request_trust();
    } else if unsafe { CGPreflightPostEventAccess() } {
        return Ok(());
    } else {
        unsafe { CGRequestPostEventAccess() };
    }
    Err("请在「隐私与安全性 → 辅助功能」允许 FlowHub，然后重试。".into())
}

pub(super) fn display_id(screen: &NSScreen) -> Option<u32> {
    screen
        .deviceDescription()
        .objectForKey(&NSString::from_str("NSScreenNumber"))
        .and_then(|value| value.downcast::<NSNumber>().ok())
        .map(|id| id.unsignedIntValue())
}

pub(super) fn active_bounds() -> Vec<(u32, CGRect)> {
    CGDisplay::active_displays()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|id| {
            let display = CGDisplay::new(id);
            (!display.is_in_mirror_set()).then(|| (id, display.bounds()))
        })
        .collect()
}

pub(super) fn accessibility_display(
    pid: i32,
    displays: &[(u32, CGRect)],
    position: Position,
) -> Option<u32> {
    if displays.is_empty() || !is_trusted() {
        return None;
    }
    let app = ax_application(pid, 0.1)?;
    let children = ax_attribute(app.as_CFTypeRef(), "AXChildren")?.downcast_into::<CFArray>()?;
    children.get_all_values().into_iter().find_map(|item| {
        let role = ax_attribute(item, "AXRole").and_then(CFType::downcast_into::<CFString>)?;
        if role.to_string() != "AXList" {
            return None;
        }
        display_at_dock_center(ax_window_bounds(item)?, displays, position)
    })
}

fn display_at_dock_center(
    dock: CGRect,
    displays: &[(u32, CGRect)],
    position: Position,
) -> Option<u32> {
    if dock.size.width <= 0. || dock.size.height <= 0. {
        return None;
    }
    let x = dock.origin.x + dock.size.width / 2.;
    let y = dock.origin.y + dock.size.height / 2.;
    let mut matches = displays.iter().filter(|(_, display)| {
        // A hidden Dock can sit just outside its screen. Reject a frame that
        // spills into the interior of a neighboring display.
        let distance = match position {
            Position::Bottom => {
                (display.origin.y + display.size.height) - (dock.origin.y + dock.size.height)
            }
            Position::Left => dock.origin.x - display.origin.x,
            Position::Right => {
                (display.origin.x + display.size.width) - (dock.origin.x + dock.size.width)
            }
        };
        (-24. ..=64.).contains(&distance)
            && x >= display.origin.x
            && x < display.origin.x + display.size.width
            && y >= display.origin.y
            && y < display.origin.y + display.size.height
    });
    let (id, _) = matches.next()?;
    matches.next().is_none().then_some(*id)
}

pub(super) struct Trigger {
    display: u32,
    edge: CGPoint,
    inward: (f64, f64),
}

pub(super) fn trigger(displays: &[(u32, CGRect)], id: u32, position: Position) -> Option<Trigger> {
    let (_, frame) = displays.iter().find(|(candidate, _)| *candidate == id)?;
    let left = frame.origin.x;
    let top = frame.origin.y;
    let right = left + frame.size.width;
    let bottom = top + frame.size.height;
    let (start, end) = match position {
        Position::Bottom => (left, right),
        _ => (top, bottom),
    };
    let mut exposed = vec![(start, end)];
    for (_, other) in displays.iter().filter(|(candidate, _)| *candidate != id) {
        let x = other.origin.x;
        let y = other.origin.y;
        let max_x = x + other.size.width;
        let max_y = y + other.size.height;
        let covered = match position {
            Position::Bottom if y <= bottom + 1. && max_y > bottom => (x, max_x),
            Position::Left if x < left && max_x >= left - 1. => (y, max_y),
            Position::Right if x <= right + 1. && max_x > right => (y, max_y),
            _ => continue,
        };
        // Split the edge wherever a neighbor would receive the pointer.
        exposed = exposed
            .into_iter()
            .flat_map(|(start, end)| [(start, end.min(covered.0)), (start.max(covered.1), end)])
            .filter(|(start, end)| end - start >= 16.)
            .collect();
    }

    let (start, end) = exposed
        .into_iter()
        .max_by(|a, b| (a.1 - a.0).total_cmp(&(b.1 - b.0)))?;
    if end - start < 16. {
        return None;
    }
    let along = (start + end) / 2.;
    let (edge, inward) = match position {
        Position::Bottom => (CGPoint::new(along, bottom - 1.), (0., -1.)),
        Position::Left => (CGPoint::new(left + 1., along), (1., 0.)),
        Position::Right => (CGPoint::new(right - 1., along), (-1., 0.)),
    };
    Some(Trigger {
        display: id,
        edge,
        inward,
    })
}

fn mouse_is_down() -> bool {
    (0..32).any(|button| unsafe {
        CGEventSourceButtonState(CGEventSourceStateID::HIDSystemState, button)
    })
}

fn cursor(source: &CGEventSource) -> Result<CGPoint, String> {
    CGEvent::new(source.clone())
        .map(|event| event.location())
        .map_err(|_| "无法读取鼠标位置".into())
}

fn near(a: CGPoint, b: CGPoint) -> bool {
    (a.x - b.x).abs() <= 3. && (a.y - b.y).abs() <= 3.
}

pub(super) fn summon(target: Trigger) -> Result<(), String> {
    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
        .map_err(|_| "无法创建 Dock 切换手势")?;
    let start = cursor(&source)?;
    let mut previous = start;
    let (dx, dy) = target.inward;
    let result = (|| -> Result<(), String> {
        // Approach the edge and press against it, as with the physical mouse.
        // Emit movement only. Stop immediately if the user takes over.
        for step in 0_i32..24 {
            if !CGDisplay::new(target.display).is_active() {
                return Err("目标显示器已断开".into());
            }
            if mouse_is_down() || !near(cursor(&source)?, previous) {
                return Err("鼠标正在使用，已取消切换 Dock".into());
            }
            let offset = f64::from((8 - step).max(0)) * 4.;
            let point = CGPoint::new(target.edge.x + offset * dx, target.edge.y + offset * dy);
            let event = CGEvent::new_mouse_event(
                source.clone(),
                CGEventType::MouseMoved,
                point,
                CGMouseButton::Left,
            )
            .map_err(|_| "无法创建 Dock 切换手势")?;
            if step > 0 {
                event.set_integer_value_field(EventField::MOUSE_EVENT_DELTA_X, (-4. * dx) as i64);
                event.set_integer_value_field(EventField::MOUSE_EVENT_DELTA_Y, (-4. * dy) as i64);
            }
            CGDisplay::warp_mouse_cursor_position(point).map_err(|_| "无法将指针移到目标屏幕")?;
            previous = point;
            event.post(CGEventTapLocation::HID);
            thread::sleep(Duration::from_millis(if step < 8 { 16 } else { 28 }));
        }
        Ok(())
    })();
    if !near(start, previous)
        && cursor(&source).is_ok_and(|current| near(current, previous))
        && !mouse_is_down()
    {
        CGDisplay::warp_mouse_cursor_position(start).map_err(|_| "无法恢复指针位置")?;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use core_graphics::geometry::CGSize;

    fn rect(x: f64, y: f64, width: f64, height: f64) -> CGRect {
        CGRect::new(&CGPoint::new(x, y), &CGSize::new(width, height))
    }

    #[test]
    fn chooses_an_exposed_part_of_a_stacked_display_edge() {
        let laptop = rect(0., 0., 1512., 982.);
        let dell = rect(-202., -1080., 1920., 1080.);
        let dock = trigger(&[(1, laptop), (2, dell)], 2, Position::Bottom).unwrap();
        assert_eq!(dock.edge.y, -1.);
        assert!(dock.edge.x < 0. || dock.edge.x >= 1512.);
        assert_eq!(
            trigger(&[(1, laptop), (2, dell)], 1, Position::Bottom)
                .unwrap()
                .edge
                .y,
            981.
        );
    }

    #[test]
    fn identifies_external_dock_from_its_accessibility_frame() {
        let displays = [
            (1, rect(0., 0., 1512., 982.)),
            (2, rect(-202., -1080., 1920., 1080.)),
        ];
        assert_eq!(
            display_at_dock_center(rect(-39., -97., 1594., 87.), &displays, Position::Bottom),
            Some(2)
        );
        assert_eq!(
            display_at_dock_center(rect(302., 898., 900., 84.), &displays, Position::Bottom),
            Some(1)
        );
        assert_eq!(
            display_at_dock_center(rect(302., 985., 900., 84.), &displays, Position::Bottom),
            None
        );
        assert_eq!(
            display_at_dock_center(rect(302., 3., 900., 84.), &displays, Position::Bottom),
            None
        );
    }

    #[test]
    fn skips_edges_fully_shared_with_another_display() {
        let left = rect(0., 0., 1920., 1080.);
        let right = rect(1920., 0., 1920., 1080.);
        let displays = [(1, left), (2, right)];
        assert!(trigger(&displays, 1, Position::Right).is_none());
        assert!(trigger(&displays, 2, Position::Left).is_none());
        assert!(trigger(&displays, 2, Position::Right).is_some());
        assert!(trigger(&displays, 3, Position::Bottom).is_none());
    }
}
