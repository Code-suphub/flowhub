//! Opt-in, isolated native regression for synchronous AppKit screen notifications.
use super::*;
use crate::plugin::canvas::{lifecycle, State};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

pub(crate) static DEFERRED_SAMPLES: AtomicUsize = AtomicUsize::new(0);

pub(crate) fn run() -> Result<(), Box<dyn std::error::Error>> {
    let root = std::env::temp_dir().join(format!("flowhub-screen-smoke-{}", std::process::id()));
    std::fs::create_dir(&root)?;
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "cn.ac.camellia.flowhub.screen-smoke".into();
    context.config_mut().app.windows.clear();
    let mut app = tauri::Builder::default()
        .manage(State::new(&root)?)
        .manage(crate::AppState {
            root_dir: root.clone(),
            default_config_path: root.join("config.json"),
            default_storage_dir: root.clone(),
            paths: std::sync::RwLock::new(crate::AppPaths {
                config_path: root.join("config.json"),
                storage_dir: root.clone(),
                db_path: root.join("unused.db"),
            }),
            application_index_path: root.join("index.json"),
            application_icon_cache_dir: root.join("icons"),
            storage_access: Default::default(),
            config_save: Default::default(),
            application_index: Default::default(),
            application_fingerprint: Default::default(),
            application_icon_cache: Default::default(),
        })
        .build(context)?;
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    let handle = app.handle().clone();
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(20));
        eprintln!("canvas screen smoke: main thread timed out");
        std::process::exit(2);
    });
    tauri::async_runtime::spawn(async move {
        let result = exercise(&handle).await;
        let _ = std::fs::remove_dir_all(root);
        match result {
            Ok(()) => {
                println!("PASS: native canvas screen round trips and main-thread reads");
                handle.exit(0);
            }
            Err(error) => {
                eprintln!("{error}");
                handle.exit(1);
            }
        }
    });
    app.run(|_, _| {});
    Ok(())
}

async fn exercise(app: &tauri::AppHandle) -> Result<(), String> {
    let epoch = on_main(app, |app| {
        if displays(app)?.len() < 2 {
            return Err("需要两台扩展模式显示器".into());
        }
        let w = tauri::WebviewWindowBuilder::new(
            app,
            "plugin-canvas",
            tauri::WebviewUrl::External("about:blank".parse().unwrap()),
        )
        .title("FlowHub screen smoke")
        .incognito(true)
        .visible(false)
        .focused(false)
        .focusable(false)
        .decorations(false)
        .inner_size(360., 200.)
        .build()
        .map_err(|e| e.to_string())?;
        let epoch = lifecycle::install(app, &w)?;
        let native = crate::plugin::canvas::native_window(&w)?;
        native.setAlphaValue(0.01);
        native.setIgnoresMouseEvents(true);
        native.orderBack(None);
        Ok(epoch)
    })?;
    for step in 0..6 {
        let expected = on_main(app, |app| {
            let screens = displays(app)?;
            let window = app
                .get_webview_window("plugin-canvas")
                .ok_or("window closed")?;
            let (current, _) = sampled(&window, &screens)?;
            let other = screens
                .iter()
                .find(|d| d.key != current.key)
                .ok_or("second screen disconnected")?;
            let frame = geometry(
                other,
                other.x + 24,
                other.y + 24,
                (360. * other.scale) as u32,
                (200. * other.scale) as u32,
                None,
            );
            let state = app.state::<State>();
            {
                let mut inner = state.compact.inner.lock().unwrap();
                inner.screens = vec![current];
                inner
                    .saved
                    .displays
                    .insert("full".into(), other.key.clone());
                inner.saved.remember(other, false, frame);
            }
            DEFERRED_SAMPLES.store(0, Ordering::Relaxed);
            let topology = TopologyEpoch::new();
            reconcile_displays(app, &topology, topology.changed())?;
            Ok(other.key.clone())
        })?;
        tokio::time::sleep(Duration::from_millis(250)).await;
        on_main(app, move |app| {
            let window = app
                .get_webview_window("plugin-canvas")
                .ok_or("window closed")?;
            let (current, _) = sampled(&window, &displays(app)?)?;
            if current.key != expected {
                return Err("unexpected display after move".into());
            }
            let samples = DEFERRED_SAMPLES.load(Ordering::Relaxed);
            if samples == 0 {
                return Err("no deferred lifecycle observation after screen change".into());
            }
            lifecycle::visible(app)?;
            window.with_webview(|_| {}).map_err(|e| e.to_string())?;
            println!(
                "move {} complete, scale {}, observations {samples}",
                step + 1,
                current.scale
            );
            Ok(())
        })?;
    }
    on_main(app, move |app| {
        lifecycle::destroy(app, epoch);
        Ok(())
    })
}
