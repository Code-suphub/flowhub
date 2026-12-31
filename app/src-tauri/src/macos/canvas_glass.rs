//! The canvas has transparent gaps. Each visible tile needs its own backdrop
//! below the webview, never a single material spanning the window.
use objc2::{
    ffi, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyClass, AnyObject, Bool, Imp, NSObjectProtocol, Sel},
    MainThreadMarker, MainThreadOnly,
};
use objc2_app_kit::{
    NSAppKitVersionNumber, NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua,
    NSAppearanceNameDarkAqua, NSAutoresizingMaskOptions, NSGlassEffectView, NSGlassEffectViewStyle,
    NSView, NSVisualEffectBlendingMode, NSVisualEffectMaterial, NSVisualEffectState,
    NSVisualEffectView, NSWindow, NSWindowOrderingMode,
};
use objc2_foundation::{NSPoint, NSRect, NSSize};
use std::cell::RefCell;
use std::sync::atomic::{AtomicU8, Ordering};

/// 记录桌面组件当前透明度设置（0=最实，90=最通透），供 `NSGlassEffectView.tintColor` 使用。
static GLASS_TRANSPARENCY: AtomicU8 = AtomicU8::new(30);
/// 记录桌面组件当前玻璃风格（0 = Regular 标准，1 = Clear 通透）。
static GLASS_STYLE: AtomicU8 = AtomicU8::new(0);

// AppKit owns these views. Weak references do not keep a closed canvas alive.
thread_local! {
    static PANES: RefCell<Vec<Tile>> = const { RefCell::new(Vec::new()) };
    static WINDOW_BACKDROPS: RefCell<Vec<(String, Weak<NSVisualEffectView>)>> = const { RefCell::new(Vec::new()) };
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

    let _ = call_bool(glass, "setEffectIsInteractive:", true);
    true
}

fn call_void(obj: &AnyObject, name: &'static str) -> bool {
    let name = std::ffi::CString::new(name).unwrap();
    let selector = Sel::register(name.as_c_str());
    let class = obj.class();
    let Some(method) = class.instance_method(selector) else {
        return false;
    };
    type Call = unsafe extern "C-unwind" fn(&AnyObject, Sel);
    let implementation: Call = unsafe { std::mem::transmute(method.implementation()) };
    unsafe { implementation(obj, selector) };
    true
}

unsafe extern "C-unwind" fn always_true_bool(_this: *mut AnyObject, _cmd: Sel) -> Bool {
    Bool::YES
}

/// 仅对桌面组件 `plugin-canvas` 这一个窗口派生轻量子类，覆盖只读外观查询为激活态，
/// 让 `NSGlassEffectView` 在失焦（99% 后台时间）时仍保留完整 3D 折射与方向性高光边，
/// 同时不篡改真实的 `isKeyWindow`，避免抢焦点或破坏键盘输入语义。
fn keep_active_glass_appearance(window: &tauri::WebviewWindow) -> bool {
    if window.label() != "plugin-canvas" {
        return false;
    }
    let Ok(raw) = window.ns_window() else {
        return false;
    };
    let native_ptr = raw.cast::<AnyObject>();
    let current_class = unsafe { ffi::object_getClass(native_ptr) };
    if current_class.is_null() {
        return false;
    }
    let current_name = unsafe { std::ffi::CStr::from_ptr(ffi::class_getName(current_class)) }
        .to_string_lossy();
    // 已切换过则直接返回；遇到 KVO 派生类时保守跳过，避免破坏观察者。
    if current_name.starts_with("FlowHubCanvasGlassWindow_") {
        return false;
    }
    if current_name.starts_with("NSKVONotifying_") {
        return false;
    }
    let subclass_name = format!("FlowHubCanvasGlassWindow_{current_name}");
    let Ok(c_name) = std::ffi::CString::new(subclass_name) else {
        return false;
    };
    let existing = unsafe { ffi::objc_getClass(c_name.as_ptr()) } as *mut AnyClass;
    let subclass = if !existing.is_null() {
        existing
    } else {
        let allocated = unsafe {
            ffi::objc_allocateClassPair(current_class as *const AnyClass, c_name.as_ptr(), 0)
        };
        if allocated.is_null() {
            return false;
        }
        let native_ref = unsafe { &*raw.cast::<NSWindow>() };
        let encoding = std::ffi::CString::new("B@:").unwrap();
        let imp: Imp = unsafe {
            std::mem::transmute::<
                unsafe extern "C-unwind" fn(*mut AnyObject, Sel) -> Bool,
                Imp,
            >(always_true_bool)
        };
        for name in [
            "hasKeyAppearance",
            "_hasKeyAppearance",
            "_hasActiveAppearance",
            "_hasActiveAppearanceIgnoringKeyFocus",
        ] {
            let sel_name = std::ffi::CString::new(name).unwrap();
            let sel = Sel::register(sel_name.as_c_str());
            if native_ref.respondsToSelector(sel) {
                unsafe {
                    ffi::class_addMethod(allocated, sel, imp, encoding.as_ptr());
                }
            }
        }
        unsafe { ffi::objc_registerClassPair(allocated) };
        allocated
    };
    unsafe {
        ffi::object_setClass(native_ptr, subclass as *const AnyClass);
    }
    true
}

/// 将 UI 透明度滑块（0..=90，越大越通透）映射为 `NSGlassEffectView.tintColor` 的纯中性透明度。
/// - Clear（通透）：保留保底中性托底（深色 0.36~0.58，浅色 0.42~0.64）。
/// - Regular（标准）：浅色保持 `0.0`（原生乳白磨砂足够清晰）；深色增加纯中性暗色托底（0.28~0.50），
///   防止压在白色网页等高亮度窗口上时被采样成亮白玻璃导致白字隐身。
pub(super) fn glass_tint_alpha(transparency: u8, clear: bool, dark: bool) -> f64 {
    let level = f64::from(transparency.min(90));
    let factor = (90.0 - level) / 90.0;
    if clear {
        let base = if dark { 0.36 } else { 0.42 };
        return base + factor * 0.22;
    }
    if dark {
        0.28 + factor * 0.22
    } else {
        0.0
    }
}

fn is_dark_theme(glass: &NSGlassEffectView, resolved: &str) -> bool {
    match resolved {
        "dark" => true,
        "light-silver" => false,
        _ => super::theme_appearance()
            .map(|appearance| appearance.name().to_string().contains("Dark"))
            .unwrap_or_else(|| {
                glass
                    .effectiveAppearance()
                    .name()
                    .to_string()
                    .contains("Dark")
            }),
    }
}

fn is_clear_style() -> bool {
    GLASS_STYLE.load(Ordering::Acquire) == 1
}

/// 计算原生玻璃层与旧版 `NSVisualEffectView` 的内缩量。
/// `NSGlassEffectView` 自带方向性高光与边缘折射，不能缩进或强裁，否则会切掉原生玻璃边缘。
pub(super) fn pane_inset(use_liquid_glass: bool, width: f64, height: f64) -> f64 {
    if use_liquid_glass {
        0.0
    } else {
        1_f64.min((width.min(height) - 1.) / 2.)
    }
}

fn tint_color_for(
    glass: &NSGlassEffectView,
    resolved: &str,
    transparency: u8,
    clear: bool,
) -> Option<Retained<objc2_app_kit::NSColor>> {
    let dark = is_dark_theme(glass, resolved);
    let alpha = glass_tint_alpha(transparency, clear, dark);
    if alpha <= 0.005 {
        return None;
    }
    // 严禁传入带色相偏差的 RGB（如 0.95/0.97/0.99），macOS 26 Liquid Glass 会显著放大色偏。
    let white = if dark { 0.0 } else { 1.0 };
    Some(objc2_app_kit::NSColor::colorWithWhite_alpha(white, alpha))
}

fn apply_tile_appearance(glass: &NSGlassEffectView, resolved: &str) {
    let clear = is_clear_style();
    glass.setStyle(if clear {
        NSGlassEffectViewStyle::Clear
    } else {
        NSGlassEffectViewStyle::Regular
    });
    match resolved {
        "dark" => {
            let appearance = unsafe { NSAppearance::appearanceNamed(NSAppearanceNameDarkAqua) };
            glass.setAppearance(appearance.as_deref());
        }
        "light-silver" => {
            let appearance = unsafe { NSAppearance::appearanceNamed(NSAppearanceNameAqua) };
            glass.setAppearance(appearance.as_deref());
        }
        _ => {
            // 跟随 FlowHub 当前真实主题（theme_appearance），避免 Web 切到深色白字而玻璃仍停留在浅色。
            let appearance = super::theme_appearance();
            glass.setAppearance(appearance.as_deref());
        }
    }
    let transparency = GLASS_TRANSPARENCY.load(Ordering::Acquire);
    let tint = tint_color_for(glass, resolved, transparency, clear);
    glass.setTintColor(tint.as_deref());
}

pub(super) fn refresh_tiles() {
    reapply_clear_variant();
}

pub(super) fn set_style(mode: &str) {
    GLASS_STYLE.store(if mode == "clear" { 1 } else { 0 }, Ordering::Release);
    reapply_clear_variant();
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
    GLASS_TRANSPARENCY.store(transparency.min(90), Ordering::Release);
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
    GLASS_TRANSPARENCY.store(transparency.min(90), Ordering::Release);
    let liquid = supports_liquid_glass();
    let switched_window_class = liquid && keep_active_glass_appearance(window);
    // The caller owns the live canvas window for this entire main-thread call.
    let raw = window.ns_view().map_err(|e| e.to_string())?;
    let parent = unsafe { &*raw.cast::<NSView>() };
    let flipped = parent.isFlipped();
    let height = parent.bounds().size.height;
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
            // 旧版 NSVisualEffectView 仍内缩 1px 配合 Web 边框抗锯齿；
            // macOS 26 NSGlassEffectView 需保留完整边界以呈现原生折射与方向性高光边。
            let inset = pane_inset(liquid, pane.width, pane.height);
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
                    let view: Retained<NSView> = if liquid {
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
                    tile.glass = liquid;
                    tile.mask = None;
                    view
                });
            let r = (pane.radius.min(pane.height / 2.).min(pane.width / 2.) - inset).max(0.);
            if tile.glass {
                if let Some(glass) = view.downcast_ref::<NSGlassEffectView>() {
                    let resolved = current_appearance();
                    apply_tile_appearance(glass, &resolved);
                    apply_clear_variant(glass);
                    if (glass.cornerRadius() - r).abs() > 0.01 {
                        glass.setCornerRadius(r);
                    }
                    if switched_window_class {
                        let _ = call_void(glass as &AnyObject, "_windowChangedKeyState");
                    }
                }
            }
            if view.frame() != rect {
                view.setFrame(rect);
            }
            if !tile.glass && tile.mask != Some((rect.size, r)) {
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
    fn liquid_glass_tint_and_inset_follow_transparency_without_clipping_rim() {
        // Clear（通透）：深浅色均保留保底托底
        assert!((glass_tint_alpha(0, true, true) - 0.58).abs() < 1e-6);
        assert!((glass_tint_alpha(90, true, true) - 0.36).abs() < 1e-6);
        assert!((glass_tint_alpha(120, true, true) - 0.36).abs() < 1e-6);
        assert!((glass_tint_alpha(0, true, false) - 0.64).abs() < 1e-6);
        assert!((glass_tint_alpha(90, true, false) - 0.42).abs() < 1e-6);
        // Regular（标准）：深色保留暗色压底防白底白字，浅色保持 0.0
        assert!((glass_tint_alpha(0, false, true) - 0.50).abs() < 1e-6);
        assert!((glass_tint_alpha(90, false, true) - 0.28).abs() < 1e-6);
        assert_eq!(glass_tint_alpha(0, false, false), 0.0);
        assert_eq!(glass_tint_alpha(30, false, false), 0.0);
        assert_eq!(pane_inset(true, 320.0, 200.0), 0.0);
        assert_eq!(pane_inset(false, 320.0, 200.0), 1.0);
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
