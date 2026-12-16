//! NSPanel key status and DOM focus are separate from WKWebView's first responder.
use dispatch2::MainThreadBound;
use objc2::{rc::Retained, MainThreadMarker};
use objc2_web_kit::WKWebView;
use tauri::WebviewWindow;

fn native_view(window: &WebviewWindow) -> Result<Retained<WKWebView>, String> {
    let mtm = MainThreadMarker::new().ok_or("只能在主线程恢复启动器焦点")?;
    // Tauri dispatches inline on main and holds its dispatcher mutex throughout
    // the callback. Only retain the view here. Never wait on the UI thread.
    let (tx, rx) = std::sync::mpsc::channel();
    window
        .with_webview(move |webview| {
            let Some(main) = MainThreadMarker::new() else {
                return;
            };
            // SAFETY: Tauri provides a live WKWebView for the duration of this callback.
            if let Some(view) = unsafe { Retained::retain(webview.inner().cast::<WKWebView>()) } {
                let _ = tx.send(MainThreadBound::new(view, main));
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(rx
        .try_recv()
        .map_err(|_| "启动器 WebView 已关闭")?
        .into_inner(mtm))
}

pub(crate) fn restore(window: &WebviewWindow, prepare: bool) {
    let Some(session) = crate::MAIN_VISIBILITY.lock().unwrap().active_session() else {
        return;
    };
    let result = restore_if(window, prepare, |panel| {
        panel.isVisible()
            && panel.isKeyWindow()
            && crate::MAIN_VISIBILITY
                .lock()
                .unwrap()
                .is_current_show(session)
    });
    if let Err(error) = result {
        eprintln!("[flowhub-tauri] 恢复启动器 WebView 焦点失败：{error}");
    }
}

fn restore_if(
    window: &WebviewWindow,
    prepare: bool,
    eligible: impl Fn(&objc2_app_kit::NSWindow) -> bool,
) -> Result<bool, String> {
    let view = native_view(window)?;
    let Some(panel) = view.window() else {
        return Ok(false);
    };
    if !eligible(&panel) {
        return Ok(false);
    }
    // AppKit can synchronously change focus or dismiss the launcher here.
    let restored = panel.makeFirstResponder(Some(&view));
    crate::diagnostics::focus::record(
        "native-input-focus",
        serde_json::json!({
            "restored": restored, "prepare": prepare,
        }),
    );
    if !restored || !eligible(&panel) {
        return Ok(false);
    }
    let script = if prepare {
        "window.prepareForShow?.(); window.restoreLauncherFocus?.();"
    } else {
        "window.restoreLauncherFocus?.();"
    };
    window.eval(script).map_err(|e| e.to_string())?;
    Ok(true)
}

#[cfg(feature = "ui-test")]
pub(crate) fn smoke(window: &WebviewWindow) -> Result<(), String> {
    // A hidden test window can change its own responder without taking keyboard
    // focus from another app. Reenter the dispatcher at the point of focus.
    for prepare in [true, false, true, false] {
        let checks = std::cell::Cell::new(0);
        let restored = restore_if(window, prepare, |panel| {
            checks.set(checks.get() + 1);
            !panel.isVisible() && window.with_webview(|_| {}).is_ok()
        })?;
        if !restored || checks.get() != 2 {
            return Err("焦点交接未完成".into());
        }
    }
    let current = std::cell::Cell::new(true);
    if restore_if(window, true, |_| current.replace(false))? || current.get() {
        return Err("焦点交接未取消过期请求".into());
    }
    Ok(())
}
