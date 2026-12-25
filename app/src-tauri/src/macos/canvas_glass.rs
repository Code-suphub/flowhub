//! The canvas has transparent gaps. Each visible tile needs its own backdrop
//! below the webview, never a single material spanning the window.
use objc2::{
    msg_send,
    rc::{Retained, Weak},
    runtime::{AnyObject, NSObjectProtocol, Sel},
    MainThreadMarker, MainThreadOnly,
};
use objc2_app_kit::{
    NSAppKitVersionNumber, NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua,
    NSAppearanceNameDarkAqua, NSAutoresizingMaskOptions, NSGlassEffectView, NSGlassEffectViewStyle, NSView,
    NSVisualEffectBlendingMode, NSVisualEffectMaterial, NSVisualEffectState, NSVisualEffectView,
    NSWindowDidBecomeKeyNotification, NSWindowDidResignKeyNotification, NSWindowOrderingMode,
};
use objc2_foundation::{NSNotificationCenter, NSOperationQueue, NSPoint, NSRect, NSSize};
use std::cell::RefCell;
use std::ptr::NonNull;

// AppKit owns these views. Weak references do not keep a closed canvas alive.
thread_local! {
    static PANES: RefCell<Vec<Tile>> = const { RefCell::new(Vec::new()) };
    static WINDOW_BACKDROPS: RefCell<Vec<(String, Weak<NSVisualEffectView>)>> = const { RefCell::new(Vec::new()) };
    static OBSERVERS: RefCell<Option<[Retained<objc2::runtime::ProtocolObject<dyn NSObjectProtocol>>; 2]>> = const { RefCell::new(None) };
    static WIDGET_APPEARANCE: RefCell<String> = const { RefCell::new(String::new()) };
}

#[derive(Default)]
struct Tile {
    parent: Weak<NSView>,
    view: Weak<NSView>,
    glass: bool,
    mask: Option<(NSSize, f64)>,
}

// Never stretch a small square mask over a wide tile. Keep the aspect ratio
// and bound the backing bitmap for unusually large user-resized widgets.
fn bitmap_size(size: NSSize) -> (NSSize, f64) {
    let scale = (524_288. / (size.width * size.height)).sqrt().min(1.);
    (NSSize::new(size.width * scale, size.height * scale), scale)
}

fn supports_liquid_glass() -> bool {
    (unsafe { NSAppKitVersionNumber }) >= 2685.0
}

fn apply_clear_variant(glass: &NSGlassEffectView) -> bool {
    fn call_void(view: &NSGlassEffectView, name: &'static str) -> bool {
        let name = std::ffi::CString::new(name).unwrap();
        let selector = Sel::register(name.as_c_str());
        if !view.respondsToSelector(selector) {
            return false;
        }
        let method = match view.class().instance_method(selector) {
            Some(method) => method,
            None => return false,
        };
        type Call = unsafe extern "C-unwind" fn(&AnyObject, Sel);
        let implementation: Call = unsafe { std::mem::transmute(method.implementation()) };
        unsafe { implementation(view as &AnyObject, selector) };
        true
    }

    fn call_bool(view: &NSGlassEffectView, name: &'static str, value: bool) -> bool {
        let name = std::ffi::CString::new(name).unwrap();
        let selector = Sel::register(name.as_c_str());
        if !view.respondsToSelector(selector) {
            return false;
        }
        let method = match view.class().instance_method(selector) {
            Some(method) => method,
            None => return false,
        };
        type Call = unsafe extern "C-unwind" fn(&AnyObject, Sel, bool);
        let implementation: Call = unsafe { std::mem::transmute(method.implementation()) };
        unsafe { implementation(view as &AnyObject, selector, value) };
        true
    }

    // 使用 Apple 官方 Regular 液态玻璃风格，不再强制私有 variant 3（高透无保护模式）。
    let _ = call_bool(glass, "setEffectIsInteractive:", true);
    let _ = call_void(glass, "_windowChangedKeyState");
    true
}

fn apply_tile_appearance(glass: &NSGlassEffectView, resolved: &str) {
    match resolved {
        "dark" => {
            glass.setStyle(NSGlassEffectViewStyle::Regular);
            let appearance = unsafe { NSAppearance::appearanceNamed(NSAppearanceNameDarkAqua) };
            glass.setAppearance(appearance.as_deref());
        }
        "light-silver" => {
            // 浅色微透模式避免 Regular 的厚重乳白底，叠加 Web 层冷银磨砂。
            glass.setStyle(NSGlassEffectViewStyle::Clear);
            let appearance = unsafe { NSAppearance::appearanceNamed(NSAppearanceNameAqua) };
            glass.setAppearance(appearance.as_deref());
        }
        _ => {
            glass.setStyle(NSGlassEffectViewStyle::Regular);
            glass.setAppearance(None);
        }
    }
}

pub(super) fn set_appearance(resolved: &str) {
    WIDGET_APPEARANCE.with_borrow_mut(|current| {
        current.clear();
        current.push_str(resolved);
    });
    PANES.with_borrow(|views| {
        for tile in views {
            if !tile.glass {
                continue;
            }
            if let Some(view) = tile.view.load() {
                if let Some(glass) = view.downcast_ref::<NSGlassEffectView>() {
                    apply_tile_appearance(glass, resolved);
                    apply_clear_variant(glass);
                }
            }
        }
    });
}

fn current_appearance() -> String {
    WIDGET_APPEARANCE.with_borrow(|current| {
        if current.is_empty() {
            "follow".to_string()
        } else {
            current.clone()
        }
    })
}

fn reapply_clear_variant() {
    let resolved = current_appearance();
    PANES.with_borrow(|views| {
        for tile in views {
            if !tile.glass {
                continue;
            }
            if let Some(view) = tile.view.load() {
                if let Some(glass) = view.downcast_ref::<NSGlassEffectView>() {
                    apply_tile_appearance(glass, &resolved);
                    apply_clear_variant(glass);
                }
            }
        }
    });
}

fn install_window_key_observer() {
    if OBSERVERS.with_borrow(|observers| observers.is_some()) {
        return;
    }
    let center = NSNotificationCenter::defaultCenter();
    let callback = block2::RcBlock::new(move |_: NonNull<objc2_foundation::NSNotification>| {
        reapply_clear_variant();
    });
    let tokens = unsafe {
        [
            center.addObserverForName_object_queue_usingBlock(
                Some(NSWindowDidBecomeKeyNotification),
                None,
                Some(&NSOperationQueue::mainQueue()),
                &callback,
            ),
            center.addObserverForName_object_queue_usingBlock(
                Some(NSWindowDidResignKeyNotification),
                None,
                Some(&NSOperationQueue::mainQueue()),
                &callback,
            ),
        ]
    };
    OBSERVERS.set(Some(tokens));
}

#[derive(serde::Deserialize)]
pub(crate) struct Pane {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    radius: f64,
}

impl Pane {
    fn valid(&self) -> bool {
        self.x.abs() <= 65536.
            && self.y.abs() <= 65536.
            && (1.0..=4096.0).contains(&self.width)
            && (1.0..=2048.0).contains(&self.height)
            && (0.0..=48.0).contains(&self.radius)
    }
}

// The web content sits above these views. Fade only the native material,
// leaving text and icons at full opacity. The slider is a percentage.
pub(super) fn material_alpha(transparency: u8) -> f64 {
    let level = transparency.min(90);
    if level <= 40 {
        1.0 - f64::from(level) * 0.0025
    } else {
        0.9 - f64::from(level - 40) * 0.01
    }
}

pub(super) fn backdrop(
    mtm: MainThreadMarker,
    rect: NSRect,
    transparency: u8,
) -> Retained<NSVisualEffectView> {
    let view = NSVisualEffectView::initWithFrame(NSVisualEffectView::alloc(mtm), rect);
    view.setMaterial(NSVisualEffectMaterial::HUDWindow);
    view.setAlphaValue(material_alpha(transparency));
    view.setState(NSVisualEffectState::Active);
    view.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
    // Match the theme the process is running with, so a window opened after a
    // theme switch doesn't inherit a stale system appearance.
    if let Some(appearance) = super::theme_appearance() {
        view.setAppearance(Some(&appearance));
    }
    view
}

/// Ask existing behind-window backdrops to rebuild with the given appearance.
/// macOS 26 ignores a bare appearance swap on an existing NSVisualEffectView,
/// so toggle state and material to force AppKit to regenerate the layer.
pub(super) fn refresh_window_backdrops(appearance: Option<&NSAppearance>) {
    WINDOW_BACKDROPS.with_borrow(|views| {
        for (_, weak) in views {
            let Some(view) = weak.load() else { continue };
            view.setAppearance(appearance);
            view.setState(NSVisualEffectState::Inactive);
            view.setMaterial(NSVisualEffectMaterial::HUDWindow);
            view.setState(NSVisualEffectState::Active);
            view.setNeedsDisplay(true);
        }
    });
}

// Each host window has its own content view. Match the tile's
// behind-window material even while the user is adjusting another window.
pub(crate) fn attach_window(window: &tauri::WebviewWindow, transparency: u8) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("窗口材质只能在主线程更新")?;
    // Borrow Tauri's view for this main-thread call. Wry owns its parent
    // through window teardown. The transparent builder configures NSWindow.
    let raw = window.ns_view().map_err(|e| e.to_string())?;
    let parent = unsafe { &*raw.cast::<NSView>() };
    WINDOW_BACKDROPS.with_borrow_mut(|views| {
        views.retain(|(label, weak)| {
            let Some(view) = weak.load() else {
                return false;
            };
            if label == window.label() {
                view.removeFromSuperview();
                return false;
            }
            true
        });
        let view = backdrop(mtm, parent.bounds(), transparency);
        if let Some(radius) = super::shared_radius(window.label()).filter(|r| *r > 0.) {
            // Clip the layer so resizing the launcher or dock never stretches a bitmap mask.
            view.setWantsLayer(true);
            let layer: Option<Retained<AnyObject>> = unsafe { msg_send![&view, layer] };
            if let Some(layer) = layer {
                let _: () = unsafe { msg_send![&layer, setCornerRadius: radius] };
                let _: () = unsafe { msg_send![&layer, setMasksToBounds: true] };
            }
        }
        view.setAutoresizingMask(
            NSAutoresizingMaskOptions::ViewWidthSizable
                | NSAutoresizingMaskOptions::ViewHeightSizable,
        );
        parent.addSubview_positioned_relativeTo(&view, NSWindowOrderingMode::Below, None);
        views.push((window.label().to_owned(), Weak::from_retained(&view)));
    });
    Ok(())
}

pub(crate) fn set_transparency(transparency: u8) {
    WINDOW_BACKDROPS.with_borrow_mut(|views| {
        views.retain(|(_, weak)| {
            let Some(view) = weak.load() else {
                return false;
            };
            view.setAlphaValue(material_alpha(transparency));
            true
        })
    });
    PANES.with_borrow(|views| {
        for tile in views {
            if let Some(view) = tile.view.load() {
                if let Some(view) = view.downcast_ref::<NSVisualEffectView>() {
                    view.setAlphaValue(material_alpha(transparency));
                }
            }
        }
    });
    reapply_clear_variant();
}

pub(crate) fn sync(
    window: &tauri::WebviewWindow,
    panes: &[Pane],
    transparency: u8,
) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("桌面材质只能在主线程更新")?;
    if panes.len() > 33 || !panes.iter().all(Pane::valid) {
        return Err("桌面组件材质区域无效".into());
    }
    // The caller owns the live canvas window for this entire main-thread call.
    let raw = window.ns_view().map_err(|e| e.to_string())?;
    let parent = unsafe { &*raw.cast::<NSView>() };
    let flipped = parent.isFlipped();
    let height = parent.bounds().size.height;
    install_window_key_observer();
    PANES.with_borrow_mut(|views| {
        for old in views.drain(panes.len().min(views.len())..) {
            if let Some(view) = old.view.load() {
                view.removeFromSuperview();
            }
        }
        for (index, pane) in panes.iter().enumerate() {
            let y = if flipped {
                pane.y
            } else {
                height - pane.y - pane.height
            };
            // The web surface draws its own one-point rim. Keep AppKit's
            // antialiased mask inside that rim, including on a 1x display.
            let inset = 1_f64.min((pane.width.min(pane.height) - 1.) / 2.);
            let rect = NSRect::new(
                NSPoint::new(pane.x + inset, y + inset),
                NSSize::new(pane.width - 2. * inset, pane.height - 2. * inset),
            );
            if index == views.len() {
                views.push(Tile::default());
            }
            let tile = &mut views[index];
            let view = tile
                .view
                .load()
                .filter(|_| tile.parent.load().as_deref() == Some(parent))
                .unwrap_or_else(|| {
                    let view: Retained<NSView> = if supports_liquid_glass() {
                        let glass = NSGlassEffectView::initWithFrame(mtm.alloc(), rect);
                        let resolved = current_appearance();
                        apply_tile_appearance(&glass, &resolved);
                        apply_clear_variant(&glass);
                        glass.setCornerRadius(pane.radius);
                        glass.setAutoresizingMask(if flipped {
                            NSAutoresizingMaskOptions::ViewMaxYMargin
                        } else {
                            NSAutoresizingMaskOptions::ViewMinYMargin
                        });
                        glass.into_super()
                    } else {
                        let view = backdrop(mtm, rect, transparency);
                        view.setWantsLayer(true);
                        view.setAutoresizingMask(if flipped {
                            NSAutoresizingMaskOptions::ViewMaxYMargin
                        } else {
                            NSAutoresizingMaskOptions::ViewMinYMargin
                        });
                        view.into_super()
                    };
                    parent.addSubview_positioned_relativeTo(
                        &view,
                        NSWindowOrderingMode::Below,
                        None,
                    );
                    tile.parent = Weak::new(parent);
                    tile.view = Weak::from_retained(&view);
                    tile.glass = supports_liquid_glass();
                    tile.mask = None;
                    view
                });
            if tile.glass {
                if let Some(glass) = view.downcast_ref::<NSGlassEffectView>() {
                    let resolved = current_appearance();
                    apply_tile_appearance(glass, &resolved);
                    apply_clear_variant(glass);
                }
            }
            let r = (pane.radius.min(pane.height / 2.).min(pane.width / 2.) - inset).max(0.);
            if view.frame() != rect {
                view.setFrame(rect);
            }
            if tile.mask != Some((rect.size, r)) {
                let (size, scale) = bitmap_size(rect.size);
                let mask = super::rounded_mask(size, r * scale);
                if scale < 1. {
                    mask.setSize(rect.size);
                }
                if let Some(view) = view.downcast_ref::<NSVisualEffectView>() {
                    view.setMaskImage(Some(&mask));
                }
                // The image shapes the blur. Clip the composited layer too,
                // otherwise its tint can still bleed into the square corners.
                // NSView.layer returns a CALayer when layer backing is enabled.
                let layer: Option<Retained<AnyObject>> = unsafe { msg_send![&view, layer] };
                if let Some(layer) = layer {
                    let _: () = unsafe { msg_send![&layer, setCornerRadius: r] };
                    let _: () = unsafe { msg_send![&layer, setMasksToBounds: true] };
                }
                tile.mask = Some((rect.size, r));
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slider_percent_is_the_transparency_of_every_native_backdrop() {
        for (level, alpha) in [(0, 1.), (15, 0.9625), (40, 0.9), (50, 0.8), (90, 0.4)] {
            assert_eq!(material_alpha(level), alpha);
        }
    }

    #[test]
    fn wide_masks_keep_tile_geometry_and_bound_large_bitmaps() {
        for (w, h) in [(218., 128.), (218., 24.), (432., 42.)] {
            let size = NSSize::new(w, h);
            assert_eq!(bitmap_size(size), (size, 1.));
        }
        let (size, scale) = bitmap_size(NSSize::new(4096., 2048.));
        assert!(size.width * size.height <= 524_288.);
        assert_eq!(size.width / size.height, 2.);
        assert_eq!(size.width / scale, 4096.);
    }
}
