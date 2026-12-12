//! The canvas has transparent gaps. Each visible tile needs its own backdrop
//! below the webview, never a single material spanning the window.
use objc2::{rc::Weak, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSAutoresizingMaskOptions, NSVisualEffectBlendingMode, NSVisualEffectMaterial,
    NSVisualEffectState, NSVisualEffectView, NSWindow, NSWindowOrderingMode,
};
use objc2_foundation::{NSEdgeInsets, NSPoint, NSRect, NSSize};
use std::cell::RefCell;

// AppKit owns these views. Weak references do not keep a closed canvas alive.
thread_local! {
    static PANES: RefCell<Vec<(Weak<NSVisualEffectView>, f64)>> = const { RefCell::new(Vec::new()) };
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
// retaining some blur even at the most transparent setting.
fn material_alpha(transparency: u8) -> f64 {
    1.0 - f64::from(transparency) * 0.004
}

pub(crate) fn set_transparency(transparency: u8) {
    PANES.with_borrow(|views| {
        for (weak, _) in views {
            if let Some(view) = weak.load() {
                view.setAlphaValue(material_alpha(transparency));
            }
        }
    });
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
    let raw = window.ns_window().map_err(|e| e.to_string())?;
    let native = unsafe { &*raw.cast::<NSWindow>() };
    let parent = native.contentView().ok_or("桌面组件窗口尚未就绪")?;
    let flipped = parent.isFlipped();
    let height = parent.bounds().size.height;
    PANES.with_borrow_mut(|views| {
        for (old, _) in views.drain(panes.len().min(views.len())..) {
            if let Some(view) = old.load() {
                view.removeFromSuperview();
            }
        }
        for (index, pane) in panes.iter().enumerate() {
            let y = if flipped {
                pane.y
            } else {
                height - pane.y - pane.height
            };
            let rect = NSRect::new(
                NSPoint::new(pane.x, y),
                NSSize::new(pane.width, pane.height),
            );
            let (weak, cached) = if index < views.len() {
                &mut views[index]
            } else {
                views.push((Weak::default(), -1.));
                views.last_mut().unwrap()
            };
            let view = weak
                .load()
                // Both the retained view and the live content view are on the main thread.
                .filter(|view| unsafe { view.superview() }.as_deref() == Some(&parent))
                .unwrap_or_else(|| {
                    let view =
                        NSVisualEffectView::initWithFrame(NSVisualEffectView::alloc(mtm), rect);
                    view.setMaterial(NSVisualEffectMaterial::Popover);
                    view.setAlphaValue(material_alpha(transparency));
                    view.setState(NSVisualEffectState::Active);
                    view.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
                    view.setAutoresizingMask(if flipped {
                        NSAutoresizingMaskOptions::ViewMaxYMargin
                    } else {
                        NSAutoresizingMaskOptions::ViewMinYMargin
                    });
                    parent.addSubview_positioned_relativeTo(
                        &view,
                        NSWindowOrderingMode::Below,
                        None,
                    );
                    *weak = Weak::from_retained(&view);
                    *cached = -1.;
                    view
                });
            let r = pane.radius.min(pane.height / 2.).min(pane.width / 2.);
            if *cached != r {
                // Stretch only the centre, avoiding a full desktop-sized bitmap on every drag.
                let edge = r * 2. + 1.;
                let mask = super::material::rounded_mask(NSSize::new(edge, edge), r);
                mask.setCapInsets(NSEdgeInsets {
                    top: r,
                    bottom: r,
                    left: r,
                    right: r,
                });
                view.setMaskImage(Some(&mask));
                *cached = r;
            }
            if view.frame() != rect {
                view.setFrame(rect);
            }
        }
    });
    Ok(())
}
