//! Native, behind-window glass. Shared surfaces use one AppKit backdrop.
//! NSVisualEffectView samples the desktop and honors Reduce transparency.
use tauri::{Manager, WebviewWindow};
use objc2::{AnyThread, MainThreadMarker, MainThreadOnly, rc::Retained};
use objc2_app_kit::{
    NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua,
    NSApplication, NSBezierPath, NSColor, NSImage, NSImageView, NSView, NSVisualEffectView,
    NSWindow,
};
use objc2_foundation::{NSRect, NSPoint, NSSize};
#[path = "canvas_glass.rs"]
mod backdrop;
#[path = "wallpaper_luminance.rs"]
mod wallpaper_luminance;
pub(crate) use backdrop::{attach_window, sync as sync_regions, Pane};

pub(crate) fn resolve_widget_appearance(mode: &str) -> &'static str {
    match mode {
        "dark" => "dark",
        "light-silver" => "light-silver",
        "auto-wallpaper" => wallpaper_luminance::detect_wallpaper_appearance(),
        _ => "follow",
    }
}

pub(crate) fn set_widget_appearance(mode: &str) -> &'static str {
    let resolved = resolve_widget_appearance(mode);
    backdrop::set_appearance(resolved);
    resolved
}

pub(crate) fn set_transparency(value: u8) {
    backdrop::set_transparency(value);
    super::item_submenu::refresh_material();
}

fn sync_preference(window: &WebviewWindow, enabled: bool, transparency: u8) {
    let _ = window.eval(format!(
        "document.documentElement.dataset.fhTransparency='{transparency}';document.documentElement.style.setProperty('--fh-card-transparency','{transparency}%');document.documentElement.toggleAttribute('data-fh-glass-window',{enabled});"
    ));
}

pub(crate) fn preference_changed(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let (enabled, transparency) = crate::plugin::canvas::glass_preference(&handle);
        super::item_submenu::refresh_material();
        for (label, window) in handle.webview_windows() {
            if shared_radius(&label).is_some() {
                sync_preference(&window, enabled, transparency);
            }
        }
    });
}

pub(super) fn rounded_mask(size: NSSize, radius: f64) -> Retained<NSImage> {
    rounded_fill(size, radius, &NSColor::whiteColor())
}

fn rounded_fill(size: NSSize, radius: f64, color: &NSColor) -> Retained<NSImage> {
    let image = NSImage::initWithSize(NSImage::alloc(), size);
    #[allow(deprecated)]
    image.lockFocus();
    color.setFill();
    let bounds = NSRect::new(NSPoint::new(0., 0.), size);
    NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(bounds, radius, radius).fill();
    #[allow(deprecated)]
    image.unlockFocus();
    image
}

// Native menus have no WebView to paint a solid fallback. Keep the background
// and interactive rows as siblings so opacity never applies to menu contents.
pub(super) struct MenuBackdrop {
    glass: Retained<NSVisualEffectView>,
    solid: Retained<NSImageView>,
}

impl MenuBackdrop {
    pub(super) fn new(mtm: MainThreadMarker, bounds: NSRect) -> Self {
        let glass = backdrop::backdrop(mtm, bounds, 0);
        glass.setMaskImage(Some(&rounded_mask(bounds.size, 8.)));
        let solid = NSImageView::initWithFrame(NSImageView::alloc(mtm), bounds);
        solid.setImage(Some(&rounded_fill(bounds.size, 8., &NSColor::windowBackgroundColor())));
        Self { glass, solid }
    }

    pub(super) fn install(&self, container: &NSView) {
        container.addSubview(&self.glass);
        container.addSubview(&self.solid);
    }

    pub(super) fn refresh(&self, app: &tauri::AppHandle) {
        let (enabled, transparency) = crate::plugin::canvas::glass_preference(app);
        let glass = enabled && !needs_solid_background();
        self.glass.setHidden(!glass);
        self.glass.setAlphaValue(backdrop::material_alpha(transparency));
        self.solid.setHidden(glass);
    }
}

// Match the CSS shell radius for borderless windows. AppKit clips titled windows.
pub(crate) fn shared_radius(label: &str) -> Option<f64> {
    match label {
        "main" => Some(20.0),
        "plugin-dock" => Some(30.0),
        "plugin-panel" => Some(16.0),
        "menu-bar-panel" => Some(18.0),
        "script-source-alert" => Some(14.0),
        "settings" | "local-overview" => Some(0.0),
        _ if label.starts_with("plugin-status-") => Some(0.0),
        _ => None,
    }
}

/// Mirror the web layer's light/dark choice onto AppKit.
///
/// macOS 27 refreshes an existing NSVisualEffectView when NSApp.appearance
/// changes, but macOS 26 keeps painting it in the old (light) material. The
/// settings page is transparent in glass mode, so a light material under the
/// dark theme's light text leaves it unreadable. Setting the appearance before
/// a view exists is honored on both systems, so rebuild the backdrops after
/// every theme switch instead of relying on AppKit to repaint them.
fn theme_is_dark(theme: Option<&str>) -> Option<bool> {
    match theme {
        Some("dark") => Some(true),
        Some("light") => Some(false),
        _ => None,
    }
}

pub(crate) fn apply_native_theme(app: &tauri::AppHandle, theme: Option<&str>) {
    let appearance = theme_is_dark(theme);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else { return };
        let application = NSApplication::sharedApplication(mtm);
        let named = appearance.and_then(|dark| unsafe {
            NSAppearance::appearanceNamed(if dark { NSAppearanceNameDarkAqua } else { NSAppearanceNameAqua })
        });
        application.setAppearance(named.as_deref());
        let (_, transparency) = crate::plugin::canvas::glass_preference(&handle);
        for (label, window) in handle.webview_windows() {
            if shared_radius(&label).is_none() && !label.starts_with("widget-detail-") { continue; }
            if let Ok(raw) = window.ns_window() {
                // Borrow the live window only for this main-thread call.
                let native = unsafe { &*raw.cast::<NSWindow>() };
                native.setAppearance(named.as_deref());
            }
            if let Err(error) = attach_window(&window, transparency) {
                eprintln!("[flowhub-tauri] 原生窗口材质刷新失败：{error}");
            }
        }
    });
}

pub(crate) fn page_ready(window: &WebviewWindow) {
    let result = match window.label() {
        // The full canvas and the compact bar are both measured by the page.
        // A window-sized view here would also blur the space around them.
        "plugin-canvas" => Ok(()),
        label if shared_radius(label).is_some() || label.starts_with("widget-detail-") =>
            crate::plugin::canvas::sync_window_backdrop(window),
        _ => return,
    };
    if let Err(error) = &result { eprintln!("[flowhub-tauri] 原生窗口材质：{error}"); }
    if result.is_ok() && shared_radius(window.label()).is_some() {
        let (enabled, transparency) = crate::plugin::canvas::glass_preference(window.app_handle());
        sync_preference(window, enabled, transparency);
    }
    // Only expose translucent CSS after the native layer has been installed.
    // Other platforms and failed native effects retain solid, readable panes.
    let installed = result.is_ok();
    let available = installed && !needs_solid_background();
    let _ = window.eval(format!("document.documentElement.dataset.nativeWindow = 'macos'; document.documentElement.toggleAttribute('data-native-material-ready', {installed}); document.documentElement.dataset.nativeGlass = '{available}';"));
}

// WKWebView may not expose prefers-reduced-transparency. Keep AppKit as
// the source of truth even when the web engine doesn't recognize the query.
pub(crate) fn needs_solid_background() -> bool {
    let workspace = objc2_app_kit::NSWorkspace::sharedWorkspace();
    workspace.accessibilityDisplayShouldReduceTransparency()
        || workspace.accessibilityDisplayShouldIncreaseContrast()
}

pub(crate) fn display_options_changed(app: &tauri::AppHandle) {
    super::item_submenu::refresh_material();
    let allowed = !needs_solid_background();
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
        for (label, radius) in [("main", 20.), ("plugin-dock", 30.), ("plugin-panel", 16.), ("settings", 0.), ("menu-bar-panel", 18.), ("local-overview", 0.), ("plugin-status-docker", 0.), ("script-source-alert", 14.)] {
            assert_eq!(shared_radius(label), Some(radius));
        }
        for label in ["plugin-canvas", "plugin-panel-copy", "plugin-status", "widget-detail-1"] {
            assert_eq!(shared_radius(label), None);
        }
    }

    #[test]
    fn native_theme_maps_resolved_light_and_dark_only() {
        assert_eq!(theme_is_dark(Some("dark")), Some(true));
        assert_eq!(theme_is_dark(Some("light")), Some(false));
        assert_eq!(theme_is_dark(Some("system")), None);
        assert_eq!(theme_is_dark(None), None);
    }
}
