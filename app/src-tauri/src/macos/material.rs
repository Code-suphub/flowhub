//! Native, behind-window glass. Shared surfaces use one AppKit backdrop.
//! NSVisualEffectView samples the desktop and honors Reduce transparency.
use tauri::{Manager, WebviewWindow};
use objc2::{AnyThread, rc::Retained};
use objc2_app_kit::{NSBezierPath, NSColor, NSImage};
use objc2_foundation::{NSRect, NSPoint, NSSize};
use window_vibrancy::{clear_vibrancy, apply_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};

pub(super) fn rounded_mask(size: NSSize, radius: f64) -> Retained<NSImage> {
    let image = NSImage::initWithSize(NSImage::alloc(), size);
    #[allow(deprecated)]
    image.lockFocus();
    NSColor::whiteColor().setFill();
    let bounds = NSRect::new(NSPoint::new(0., 0.), size);
    NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(bounds, radius, radius).fill();
    #[allow(deprecated)]
    image.unlockFocus();
    image
}

#[derive(Clone, Copy)]
pub(crate) enum Surface { Menu, Compact }

impl Surface {
    fn appearance(self) -> (NSVisualEffectMaterial, NSVisualEffectState, f64) {
        match self {
            Self::Menu => (NSVisualEffectMaterial::Popover, NSVisualEffectState::Active, 18.0),
            Self::Compact => (NSVisualEffectMaterial::HudWindow, NSVisualEffectState::Active, 18.0),
        }
    }
}

/// Run synchronously on AppKit's thread so compact transitions and rollback
/// restore the material together with the geometry, before publishing mode.
pub(crate) fn set(window: &WebviewWindow, surface: Option<Surface>) -> Result<(), String> {
    let native = window.clone();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    window.run_on_main_thread(move || {
        // clear_vibrancy is idempotent. In particular, returning to the full
        // canvas must remove the compact view instead of frosting its desktop.
        let result = clear_vibrancy(&native).and_then(|_| {
            if let Some(surface) = surface {
                let (material, state, radius) = surface.appearance();
                apply_vibrancy(&native, material, Some(state), Some(radius))
            } else { Ok(()) }
        }).map_err(|error| error.to_string());
        let _ = tx.send(result);
    }).map_err(|error| error.to_string())?;
    rx.recv().map_err(|_| "原生窗口材质更新中断".to_string())?
}

// Match the CSS shell radius for borderless windows. AppKit clips titled windows.
pub(crate) fn shared_radius(label: &str) -> Option<f64> {
    match label {
        "main" => Some(20.0),
        "plugin-dock" => Some(30.0),
        "plugin-panel" => Some(16.0),
        "settings" => Some(0.0),
        _ => None,
    }
}

pub(crate) fn page_ready(window: &WebviewWindow) {
    let result = match window.label() {
        "menu-bar-panel" => set(window, Some(Surface::Menu)),
        "plugin-canvas" => crate::plugin::canvas::sync_window_material(window),
        label if shared_radius(label).is_some() || label.starts_with("widget-detail-") =>
            crate::plugin::canvas::sync_window_backdrop(window),
        _ => return,
    };
    if let Err(error) = &result { eprintln!("[flowhub-tauri] 原生窗口材质：{error}"); }
    if result.is_ok() && shared_radius(window.label()).is_some() {
        crate::plugin::canvas::sync_glass_preference(window);
    }
    // Only expose translucent CSS after the native layer has been installed.
    // Other platforms and failed native effects retain solid, readable panes.
    let installed = result.is_ok();
    let available = installed && !reduce_transparency();
    let _ = window.eval(format!("document.documentElement.dataset.nativeWindow = 'macos'; document.documentElement.toggleAttribute('data-native-material-ready', {installed}); document.documentElement.dataset.nativeGlass = '{available}';"));
}

// WKWebView may not expose prefers-reduced-transparency. Keep AppKit as
// the source of truth even when the web engine doesn't recognize the query.
pub(crate) fn reduce_transparency() -> bool {
    objc2_app_kit::NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceTransparency()
}

pub(crate) fn display_options_changed(app: &tauri::AppHandle) {
    let allowed = !reduce_transparency();
    for (label, window) in app.webview_windows() {
        match label.as_str() {
            "plugin-canvas" => {
                let _ = window.eval("window.dispatchEvent(new Event('flowhub:display-options'))");
            }
            label if shared_radius(label).is_some() || label.starts_with("widget-detail-") => {
                // Keep the installed view and any open editor intact.
                let _ = window.eval(format!("if (document.documentElement.hasAttribute('data-native-material-ready')) document.documentElement.dataset.nativeGlass = '{allowed}';"));
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_glass_tracks_only_the_host_window_shells() {
        for (label, radius) in [("main", 20.), ("plugin-dock", 30.), ("plugin-panel", 16.), ("settings", 0.)] {
            assert_eq!(shared_radius(label), Some(radius));
        }
        for label in ["plugin-canvas", "plugin-panel-copy", "menu-bar-panel", "widget-detail-1"] {
            assert_eq!(shared_radius(label), None);
        }
    }
    #[test]
    fn floating_surfaces_stay_active() {
        for surface in [Surface::Menu, Surface::Compact] {
            let (_, state, radius) = surface.appearance();
            assert!(matches!(state, NSVisualEffectState::Active));
            assert!(radius >= 18.0);
        }
    }
}
