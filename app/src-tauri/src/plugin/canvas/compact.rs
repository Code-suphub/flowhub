use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, path::{Path, PathBuf}, sync::Mutex};
use tauri::Manager;

#[cfg(all(target_os="macos",feature="ui-test"))]
#[path="screen_smoke.rs"]
pub(crate) mod screen_smoke;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all="camelCase", deny_unknown_fields)]
pub(super) struct Favorite { pub board_id:String, pub card_id:String }
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub(super) struct Presentation { pub enabled:bool, pub collapsed:bool, pub favorites:Vec<Favorite>, pub revision:u64 }
impl Presentation { fn compact(&self)->bool {self.enabled && self.collapsed} }
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all="lowercase")]
pub(super) enum Edge { Left, Right, Top, Bottom }
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
struct Geometry { x:i32, y:i32, width:u32, height:u32, scale:f64, nx:f64, ny:f64, edge:Option<Edge> }
#[derive(Clone, Debug)]
struct Display { key:String, x:i32, y:i32, width:u32, height:u32, scale:f64, built_in:bool }
#[derive(Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
struct Saved { #[serde(flatten)] presentation:Presentation, geometries:HashMap<String,Geometry>, displays:HashMap<String,String> }
struct StartupDisplay { key:String, corrected:bool }
struct Inner { saved:Saved, generation:u64, transitioning:bool, window_geometry_restored:bool, window_session_started:bool, topology_token:Option<usize>, startup_display:Option<StartupDisplay>, screens:Vec<Display> }
pub(super) struct Store { path:PathBuf, inner:Mutex<Inner> }
fn mode(compact:bool)->&'static str {if compact {"compact"} else {"full"}}
fn slot(display:&str,compact:bool)->String {format!("{}:{display}",mode(compact))}
fn bounds(compact:bool)->(f64,f64,f64,f64) {if compact {(520.,64.,320.,64.)}else{(1040.,720.,360.,200.)}}

impl Store {
    pub fn new(root:&Path)->Result<Self,String> {
        let path=root.join("canvas-presentation.json");
        let saved:Saved=match std::fs::read(&path) {
            Ok(bytes)=>serde_json::from_slice(&bytes).map_err(|e|e.to_string())?,
            Err(e) if e.kind()==std::io::ErrorKind::NotFound=>Saved::default(),Err(e)=>return Err(e.to_string())
        };
        if saved.presentation.favorites.len()>384 || saved.geometries.len()>128 || saved.geometries.values().any(|g| !g.scale.is_finite() || g.scale<=0. || !g.nx.is_finite() || !g.ny.is_finite() || g.width==0 || g.height==0) {return Err("紧凑入口配置无效".into());}
        let mut saved=saved;if !saved.presentation.enabled {saved.presentation.collapsed=false;}
        Ok(Self{path,inner:Mutex::new(Inner{saved,generation:0,transitioning:false,window_geometry_restored:false,window_session_started:false,topology_token:None,startup_display:None,screens:Vec::new()})})
    }
    pub fn presentation(&self,layout:&super::Layout)->Presentation {
        let mut p=self.inner.lock().unwrap().saved.presentation.clone();
        p.favorites.retain(|f|valid_favorite(f,layout));p
    }
    pub fn busy_or_compact(&self)->bool {let inner=self.inner.lock().unwrap();inner.transitioning || inner.saved.presentation.compact()}
    pub fn window_geometry_restored(&self)->bool {self.inner.lock().unwrap().window_geometry_restored}
    fn start_window_session(&self) {
        let mut inner=self.inner.lock().unwrap();
        if !inner.window_session_started {
            inner.window_geometry_restored=!inner.saved.presentation.compact() && inner.saved.geometries.keys().any(|key|key.starts_with("full:"));
            let compact=inner.saved.presentation.compact();
            inner.startup_display=inner.saved.displays.get(mode(compact))
                .filter(|id|inner.saved.geometries.contains_key(&slot(id,compact)))
                .map(|id|StartupDisplay{key:id.clone(),corrected:false});
            inner.window_session_started=true;
        }
    }
    fn end_window_session(&self) {let mut inner=self.inner.lock().unwrap();inner.window_session_started=false;inner.window_geometry_restored=false;inner.startup_display=None;inner.screens.clear();}
    pub(super) fn user_control(&self) {self.inner.lock().unwrap().startup_display=None;}
    fn begin(&self)->Result<(Saved,u64),String> {
        let mut inner=self.inner.lock().unwrap();
        if inner.transitioning {return Err("窗口模式正在切换，请稍后重试".into());}
        inner.transitioning=true;inner.generation+=1;Ok((inner.saved.clone(),inner.generation))
    }
    fn finish(&self,generation:u64,next:Option<Saved>)->Result<(),String> {
        let mut inner=self.inner.lock().unwrap();
        if generation!=inner.generation {return Err("窗口模式已变化".into());}
        let result=if let Some(mut next)=next {
            // A temporary fallback screen (for example at login) must not
            // become the preferred screen until the user takes control.
            if let Some(target)=&inner.startup_display {
                next.displays.insert(mode(next.presentation.compact()).into(),target.key.clone());
            }
            crate::storage::write_json_atomic(&self.path,&json!(next)).map(|_|inner.saved=next)
        } else {Ok(())};
        if result.is_ok(){inner.transitioning=false;}result
    }
    fn record(&self,generation:u64,display:&Display,geometry:Geometry)->Result<bool,String> {
        let mut inner=self.inner.lock().unwrap();
        if inner.transitioning || generation!=inner.generation {return Ok(false);}
        if inner.startup_display.as_ref().is_some_and(|target|target.key!=display.key) {return Ok(false);}
        let compact=inner.saved.presentation.compact();let mut next=inner.saved.clone();
        next.remember(display,compact,geometry);
        // Dragging on a temporary screen updates its own slot. A deliberate
        // cross-screen move while the original is connected changes preference.
        if inner.screens.is_empty() || target_display(&inner.saved,&inner.screens,compact,display).key!=display.key {
            next.displays.insert(mode(compact).into(),display.key.clone());
        }
        if next==inner.saved {return Ok(true);}
        crate::storage::write_json_atomic(&self.path,&json!(next))?;inner.saved=next;Ok(true)
    }
}
fn valid_favorite(f:&Favorite,layout:&super::Layout)->bool {layout.boards.iter().find(|b|b.id==f.board_id).is_some_and(|b|b.cards.iter().any(|c|c.id==f.card_id))}

// All native presentation operations, including creation and event sampling, run
// on the UI thread. No store mutex is held while invoking a window operation.
pub(super) fn on_main<T:Send+'static>(app:&tauri::AppHandle,work:impl FnOnce(&tauri::AppHandle)->Result<T,String>+Send+'static)->Result<T,String> {
    let (tx,rx)=std::sync::mpsc::sync_channel(1);let handle=app.clone();
    app.run_on_main_thread(move||{let _=tx.send(work(&handle));}).map_err(|e|e.to_string())?;
    rx.recv().map_err(|_|"窗口操作中断".to_string())?
}

#[cfg(target_os="macos")]
fn display_uuid(id:u32)->Option<String> {
    use core_foundation::{base::TCFType,string::CFString,uuid::{CFUUID,CFUUIDCreateString,CFUUIDRef}};
    extern "C" {fn CGDisplayCreateUUIDFromDisplayID(display:u32)->CFUUIDRef;}
    unsafe {
        let uuid=CGDisplayCreateUUIDFromDisplayID(id);if uuid.is_null(){return None;}
        let uuid=CFUUID::wrap_under_create_rule(uuid);
        let text=CFUUIDCreateString(std::ptr::null(),uuid.as_concrete_TypeRef());if text.is_null(){return None;}
        Some(format!("cg:{}",CFString::wrap_under_create_rule(text)))
    }
}
#[cfg(any(target_os="macos",test))]
fn appkit_work_area(key:String, visible:(f64,f64,f64,f64), primary_top:f64, scale:f64)->Option<Display> {
    let (x,y,width,height)=visible;
    if width<=0. || height<=0. || !scale.is_finite() || scale<=0. {return None;}
    // AppKit frames use a bottom-left origin. Canvas geometry uses top-left
    // physical coordinates scaled separately for each display, as Tao does.
    Some(Display{key,x:(x*scale).round() as i32,y:((primary_top-y-height)*scale).round() as i32,
        width:(width*scale).round() as u32,height:(height*scale).round() as u32,scale,built_in:false})
}
#[cfg(target_os="macos")]
fn displays(_app:&tauri::AppHandle)->Result<Vec<Display>,String> {
    use objc2_app_kit::NSScreen;
    use objc2_foundation::{NSNumber, NSString};
    let mtm=objc2::MainThreadMarker::new().ok_or("显示器只能在主线程读取")?;
    let screens=NSScreen::screens(mtm);
    let primary=screens.firstObject().ok_or("当前没有可用显示器")?.frame();
    let primary_top=primary.origin.y+primary.size.height;
    let number=NSString::from_str("NSScreenNumber");
    let mut names:HashMap<String,usize>=HashMap::new();
    let output:Vec<_>=screens.iter().filter_map(|screen|{
        let name=screen.localizedName().to_string();
        let ordinal=names.entry(name.clone()).or_default();
        let fallback=format!("monitor:{name}:{}",*ordinal);
        *ordinal+=1;
        let id=screen.deviceDescription().objectForKey(&number)
            .and_then(|value|value.downcast::<NSNumber>().ok())
            .map(|id|id.unsignedIntValue());
        let key=id.and_then(display_uuid).unwrap_or(fallback);
        let frame=screen.visibleFrame();
        let mut display=appkit_work_area(key,(frame.origin.x,frame.origin.y,frame.size.width,frame.size.height),
            primary_top,screen.backingScaleFactor())?;
        display.built_in=id.is_some_and(|id|core_graphics::display::CGDisplay::new(id).is_builtin());
        Some(display)
    }).collect();
    if output.is_empty(){return Err("当前没有可用显示器".into());}Ok(output)
}
#[cfg(not(target_os="macos"))]
fn displays(app:&tauri::AppHandle)->Result<Vec<Display>,String> {
    let monitors=app.available_monitors().map_err(|e|e.to_string())?;let mut names:HashMap<String,usize>=HashMap::new();
    let mut output=vec![];
    for m in monitors {
        let name=m.name().cloned().unwrap_or_else(||"unnamed".into());let ordinal=names.entry(name.clone()).or_default();
        // Fallback on platforms without stable IDs: same-name enumeration ordinal.
        // Identical displays can exchange that ordinal after reconnection.
        let fallback=format!("monitor:{name}:{}",*ordinal);*ordinal+=1;
        let key=fallback;
        let area=m.work_area();let scale=m.scale_factor();
        if area.size.width>0 && area.size.height>0 && scale.is_finite() && scale>0. {
            output.push(Display{key,x:area.position.x,y:area.position.y,width:area.size.width,height:area.size.height,scale,built_in:false});
        }
    }
    if output.is_empty(){return Err("当前没有可用显示器".into());}Ok(output)
}
pub(super) fn ensure_display_available(app:&tauri::AppHandle)->Result<(),String> {
    displays(app).map(|_|())
}
fn sampled(window:&tauri::WebviewWindow,displays:&[Display])->Result<(Display,Geometry),String> {
    let p=window.outer_position().map_err(|e|e.to_string())?;let s=window.inner_size().map_err(|e|e.to_string())?;
    let scale=window.scale_factor().map_err(|e|e.to_string())?;
    let display=displays.iter().filter(|d|(d.scale-scale).abs()<0.01).min_by_key(|d|{
        let dx=(p.x as i64-d.x as i64).abs();let dy=(p.y as i64-d.y as i64).abs();
        if p.x>=d.x && p.y>=d.y && (p.x as i64)<d.x as i64+d.width as i64 && (p.y as i64)<d.y as i64+d.height as i64 {0}else{dx+dy+1}
    }).or_else(||displays.first()).ok_or("当前没有可用显示器")?.clone();
    let mut actual=geometry(&display,p.x,p.y,s.width,s.height,None);actual.scale=scale;
    Ok((display,actual))
}
fn geometry(display:&Display,x:i32,y:i32,width:u32,height:u32,edge:Option<Edge>)->Geometry {
    Geometry{x,y,width,height,scale:display.scale,nx:((x as f64-display.x as f64)/(display.width.saturating_sub(width).max(1) as f64)).clamp(0.,1.),ny:((y as f64-display.y as f64)/(display.height.saturating_sub(height).max(1) as f64)).clamp(0.,1.),edge}
}
fn restore(saved:Option<&Geometry>,display:&Display,compact:bool)->Geometry {
    let (w,h,minw,minh)=bounds(compact);let scale=display.scale;
    let width=((saved.map(|g|g.width as f64/g.scale).unwrap_or(w)).max(minw)*scale).round().clamp(1.,display.width as f64) as u32;
    let height=((saved.map(|g|g.height as f64/g.scale).unwrap_or(h)).max(minh)*scale).round().clamp(1.,display.height as f64) as u32;
    let edge=saved.and_then(|g|g.edge);
    let nx=if edge==Some(Edge::Left){0.}else if edge==Some(Edge::Right){1.}else{saved.map(|g|g.nx).unwrap_or(0.5)};
    let ny=if edge==Some(Edge::Top){0.}else if edge==Some(Edge::Bottom){1.}else{saved.map(|g|g.ny).unwrap_or(0.5)};
    geometry(display,(display.x as f64+nx*(display.width-width) as f64).round() as i32,(display.y as f64+ny*(display.height-height) as f64).round() as i32,width,height,edge)
}
fn apply(window:&tauri::WebviewWindow,g:&Geometry,d:&Display,compact:bool)->Result<(),String> {
    let (_,_,minw,minh)=bounds(compact);
    #[cfg(target_os="macos")]
    {
        // Tao's macOS position/size setters enqueue GCD work even on the UI
        // thread. Apply a complete frame synchronously before sampling/commit.
        let native=super::native_window(window)?;
        native.setContentMinSize(objc2_foundation::NSSize::new(minw.min(d.width as f64/d.scale),minh.min(d.height as f64/d.scale)));
        let (x,y,w,h)=appkit_rect(g,core_graphics::display::CGDisplay::main().pixels_high() as f64);
        native.setFrame_display(objc2_foundation::NSRect::new(objc2_foundation::NSPoint::new(x,y),objc2_foundation::NSSize::new(w,h)),true);
        Ok(())
    }
    #[cfg(not(target_os="macos"))]
    {
    // Clear the previous mode's minimum before shrinking. Work areas smaller
    // than the preferred minimum still win, keeping every edge reachable.
    window.set_min_size(Some(tauri::LogicalSize::new(minw.min(d.width as f64/d.scale),minh.min(d.height as f64/d.scale)))).map_err(|e|e.to_string())?;
    window.set_position(tauri::PhysicalPosition::new(g.x,g.y)).map_err(|e|e.to_string())?;
    window.set_size(tauri::LogicalSize::new(g.width as f64/d.scale,g.height as f64/d.scale)).map_err(|e|e.to_string())?;
    Ok(())
    }
}
#[cfg(any(target_os="macos",test))]
fn appkit_rect(g:&Geometry,primary_height:f64)->(f64,f64,f64,f64) {
    let (x,top,w,h)=(g.x as f64/g.scale,g.y as f64/g.scale,g.width as f64/g.scale,g.height as f64/g.scale);
    (x,primary_height-top-h,w,h)
}
fn ensure_applied(expected:&Geometry,actual:&Geometry)->Result<(),String> {
    if (expected.x as i64-actual.x as i64).abs()>2 || (expected.y as i64-actual.y as i64).abs()>2 || (expected.width as i64-actual.width as i64).abs()>2 || (expected.height as i64-actual.height as i64).abs()>2 || (expected.scale-actual.scale).abs()>0.01 {return Err("窗口几何尚未完成，请重试".into());}Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Configure {enabled:bool,favorites:Vec<Favorite>}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Collapse {collapsed:bool}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Snap {edge:Edge}
fn plan(old:&Presentation,layout:&super::Layout,action:&str,payload:Value)->Result<(Presentation,Option<Edge>),String> {
        let mut next=old.clone();
        let mut snap=None;
        match action {
            "configureCompact"=>{
                let request:Configure=serde_json::from_value(payload).map_err(|e|e.to_string())?;
                let unique:std::collections::HashSet<_>=request.favorites.iter().collect();
                if request.favorites.len()>384 || unique.len()!=request.favorites.len() || request.favorites.iter().any(|f|!valid_favorite(f,layout)){return Err("关注组件无效".into());}
                next.enabled=request.enabled;next.favorites=request.favorites;
                if !request.enabled {next.collapsed=false;}
            }
            "setCompact"=>{
                let request:Collapse=serde_json::from_value(payload).map_err(|e|e.to_string())?;
                if request.collapsed && !next.enabled {return Err("请先启用紧凑入口".into());}
                next.collapsed=request.collapsed;
            }
            "snapCompact"=>{
                if !next.compact(){return Err("仅可将紧凑入口贴边".into());}
                snap=Some(serde_json::from_value::<Snap>(payload).map_err(|e|e.to_string())?.edge);
            }
            _=>return Err("未知紧凑入口操作".into())
        }
        next.favorites.retain(|f|valid_favorite(f,layout));
        next.revision=next.revision.checked_add(1).ok_or("紧凑入口版本超出范围")?;
        Ok((next,snap))
}
fn allowed(origin:&str,action:&str)->bool {["settings","plugin-canvas"].contains(&origin) && (action=="configureCompact" || origin=="plugin-canvas")}
pub(super) fn action(app:&tauri::AppHandle,origin:&str,action:&str,payload:Value)->Result<Presentation,String> {
    if !allowed(origin,action) {return Err("紧凑入口来源无效".into());}
    let state=app.state::<super::State>();let store=&state.compact;
    let (old,generation)=store.begin()?;let mut next=old.clone();let mut rollback=old.clone();let mut changed=false;
    let result=(||->Result<(),String>{
        let layout=state.layout.lock().unwrap().clone();
        let (presentation,snap)=plan(&old.presentation,&layout,action,payload)?;next.presentation=presentation;
        store.user_control();
        if let Some(window)=app.get_webview_window("plugin-canvas") {
            let available=displays(app)?;let (display,mut actual)=sampled(&window,&available)?;let was=old.presentation.compact();
            actual.edge=old.geometries.get(&slot(&display.key,was)).and_then(|g|g.edge);
            rollback.geometries.insert(slot(&display.key,was),actual);rollback.displays.insert(mode(was).into(),display.key);
            changed=was!=next.presentation.compact() || snap.is_some();
            transition(&window,app,&old,&mut next,snap)?;
        }
        store.finish(generation,Some(next.clone()))
    })();
    if let Err(error)=result {
        // The old saved state remains authoritative on any failed native or
        // persistence operation. Restore actual geometry before releasing mode.
        let rollback_error=if changed {app.get_webview_window("plugin-canvas").and_then(|window|restore_saved(&window,app,&rollback).err())} else {None};
        let _=store.finish(generation,None);return Err(if let Some(rollback)=rollback_error {format!("{error}；恢复窗口失败：{rollback}")}else{error});
    }
    publish(app,&next.presentation);
    Ok(next.presentation)
}
impl Saved {
    // Slot contents and the preferred UUID are independent. A fit, mode
    // change or system relocation can initialize a mode but never retarget it.
    fn remember(&mut self, display:&Display, compact:bool, frame:Geometry) {
        self.geometries.insert(slot(&display.key,compact),frame);
        self.displays.entry(mode(compact).into()).or_insert_with(||display.key.clone());
    }

    fn preferred<'a>(&self, screens:&'a [Display], compact:bool)->Option<&'a Display> {
        let key=self.displays.get(mode(compact))?;
        screens.iter().find(|screen|screen.key==*key)
    }

    fn placement(&self, screen:&Display, compact:bool)->Geometry {
        if let Some(frame)=self.geometries.get(&slot(&screen.key,compact)) {
            return restore(Some(frame),screen,compact);
        }
        // On a new screen retain the logical size, without inheriting offsets.
        let centered=self.displays.get(mode(compact))
            .and_then(|key|self.geometries.get(&slot(key,compact)))
            .map(|frame|Geometry{nx:0.5,ny:0.5,..frame.clone()});
        restore(centered.as_ref(),screen,compact)
    }
}

fn target_display<'a>(saved:&Saved,available:&'a [Display],compact:bool,current:&Display)->&'a Display {
    if let Some(preferred)=saved.preferred(available,compact) {return preferred;}
    if saved.displays.contains_key(mode(compact)) {
        // At another desk reuse that monitor's own coordinates. Never apply
        // a disconnected monitor's absolute position to an unknown display.
        if let Some(known)=available.iter().find(|d|!d.built_in && saved.geometries.contains_key(&slot(&d.key,compact))) {
            return known;
        }
        if let Some(internal)=available.iter().find(|d|d.built_in) {return internal;}
    }
    available.iter().find(|d|d.key==current.key).unwrap_or(&available[0])
}

fn screens_changed(previous:&[Display],available:&[Display])->bool {
    !previous.is_empty() && (previous.len()!=available.len() ||
        previous.iter().any(|old|!available.iter().any(|d|d.key==old.key && d.scale==old.scale)))
}
fn transition(window:&tauri::WebviewWindow,app:&tauri::AppHandle,old:&Saved,next:&mut Saved,snap:Option<Edge>)->Result<(),String> {
    let available=displays(app)?;let (current,actual)=sampled(window,&available)?;let was=old.presentation.compact();let compact=next.presentation.compact();
    let oldedge=old.geometries.get(&slot(&current.key,was)).and_then(|g|g.edge);
    let actual=Geometry{edge:oldedge,..actual};
    next.remember(&current,was,actual.clone());
    if was==compact && snap.is_none(){return Ok(());}
    let target=if snap.is_some(){&current}else{target_display(next,&available,compact,&current)};
    let target_geometry=match snap {
        Some(edge)=>restore(Some(&Geometry{edge:Some(edge),..actual}),target,compact),
        None=>next.placement(target,compact),
    };
    apply(window,&target_geometry,target,compact)?;
    let (display,mut applied)=sampled(window,&available)?;applied.edge=target_geometry.edge;
    ensure_applied(&target_geometry,&applied)?;
    next.remember(&display,compact,applied);
    Ok(())
}
fn restore_saved(window:&tauri::WebviewWindow,app:&tauri::AppHandle,saved:&Saved)->Result<(),String> {
    let available=displays(app)?;let (current,_)=sampled(window,&available)?;let compact=saved.presentation.compact();
    let display=target_display(saved,&available,compact,&current);
    let geometry=saved.placement(display,compact);
    apply(window,&geometry,display,compact)?;
    ensure_applied(&geometry,&sampled(window,&available)?.1)
}
pub(super) fn restore_window(app:&tauri::AppHandle,window:&tauri::WebviewWindow,legacy:Option<super::Layout>)->Result<(),String> {
    let state=app.state::<super::State>();let store=&state.compact;store.start_window_session();let (mut saved,generation)=store.begin()?;
    let result=(||->Result<(),String>{
        if !saved.presentation.compact() && saved.geometries.is_empty() {
            #[cfg(target_os="macos")]
            if let Some(layout)=legacy.filter(|layout|layout.window_position_appkit.is_some() || layout.window_position.is_some()) {
                // Migrate the legacy AppKit position in native points first.
                // Sampling then seeds the per-display full geometry without
                // guessing a physical origin on mixed-scale monitors.
                super::restore_canvas_position(window,layout)?;
                let available=displays(app)?;
                let (display,actual)=sampled(window,&available)?;
                saved.geometries.insert(slot(&display.key,false),actual);
                saved.displays.insert("full".into(),display.key);
            }
            #[cfg(not(target_os="macos"))]
            if let Some((x,y))=legacy.and_then(|layout|layout.window_position) {
                let available=displays(app)?;
                if let Some(display)=available.iter().find(|d|x>=d.x&&y>=d.y&&(x as i64)<d.x as i64+d.width as i64&&(y as i64)<d.y as i64+d.height as i64) {
                    saved.geometries.insert(slot(&display.key,false),geometry(display,x,y,(1040.*display.scale) as u32,(720.*display.scale) as u32,None));saved.displays.insert("full".into(),display.key.clone());
                }
            }
        }
        restore_saved(window,app,&saved)?;
        let available=displays(app)?;let (display,mut actual)=sampled(window,&available)?;let compact=saved.presentation.compact();
        actual.edge=saved.geometries.get(&slot(&display.key,compact)).and_then(|g|g.edge);
        saved.remember(&display,compact,actual);
        store.finish(generation,Some(saved))?;
        #[cfg(target_os="macos")]
        {store.inner.lock().unwrap().screens=available;}
        Ok(())
    })();
    if result.is_err(){let _=store.finish(generation,None);}result
}
// AppKit may move a newly ordered, non-key window again after setFrame.
// Correct at most once, before a passive move can overwrite either position.
fn startup_correction(inner:&mut Inner,available:&[Display],display:&Display,actual:&Geometry)->bool {
    let Some(guard)=inner.startup_display.as_mut() else{return false;};
    if inner.transitioning || guard.corrected || display.key==guard.key {return false;}
    let Some(target)=available.iter().find(|d|d.key==guard.key) else{return false;};
    if intersects_workarea(actual,target) {return false;}
    guard.corrected=true;
    true
}
fn reconcile_startup(app:&tauri::AppHandle,window:&tauri::WebviewWindow,available:&[Display],display:&Display,actual:&Geometry)->Result<bool,String> {
    let state=app.state::<super::State>();let store=&state.compact;
    if !startup_correction(&mut store.inner.lock().unwrap(),available,display,actual) {return Ok(false);}
    let (saved,generation)=store.begin()?;
    let result=restore_saved(window,app,&saved);
    store.finish(generation,None)?;
    result.map(|_|true)
}
pub(super) fn record_window(app:&tauri::AppHandle,window:&tauri::WebviewWindow) -> bool {
    let state=app.state::<super::State>();let store=&state.compact;
    let generation={let inner=store.inner.lock().unwrap();if inner.transitioning{return false;}inner.generation};
    // Delayed Moved/Resized payloads are intentionally ignored: sample the
    // current native frame after any queued transition, then check generation.
    if let Ok(available)=displays(app) {if let Ok((display,mut actual))=sampled(window,&available) {
        if entirely_offscreen(&actual,&available) || store.reconfiguring(&available){return false;}
        match reconcile_startup(app,window,&available,&display,&actual) {
            Ok(true)=>return true,
            Err(error)=>{crate::diagnostics::record_event(app,"canvas_position_recovery_failed",json!({"error":error}));return false;},
            Ok(false)=>{}
        }
        let edge={let inner=store.inner.lock().unwrap();inner.saved.geometries.get(&slot(&display.key,inner.saved.presentation.compact())).and_then(|g|g.edge)};
        actual.edge=edge;return store.record(generation,&display,actual).unwrap_or(false);
    }}
    false
}
pub(super) fn prepare_drag(app:&tauri::AppHandle,window:&tauri::WebviewWindow)->Result<(),String> {
    let state=app.state::<super::State>();let store=&state.compact;
    let generation={let inner=store.inner.lock().unwrap();if inner.transitioning{return Err("窗口模式正在切换".into());}inner.generation};
    let available=displays(app)?;let (display,actual)=sampled(window,&available)?;
    if store.reconfiguring(&available) {return Err("显示器正在切换，请稍后重试".into());}
    // Starting a free drag explicitly releases a previous snap. Delayed native
    // events then sample the actual frame instead of reinstating the old edge.
    store.user_control();
    store.record(generation,&display,actual).map(|_|())
}
/// 将窗口几何夹紧到目标显示器可见区域内，保留当前宽高。
/// 当窗口超出显示器宽或高时，优先对齐左上角以确保工具栏与拖动区可见。
fn clamp_to_display(actual: &Geometry, display: &Display, compact: bool) -> Geometry {
    let (_, _, minw, minh) = bounds(compact);
    let scale = display.scale;
    let width = ((actual.width as f64 / actual.scale).max(minw) * scale)
        .round()
        .clamp(1., display.width as f64) as u32;
    let height = ((actual.height as f64 / actual.scale).max(minh) * scale)
        .round()
        .clamp(1., display.height as f64) as u32;
    let max_x = display.x + display.width.saturating_sub(width) as i32;
    let max_y = display.y + display.height.saturating_sub(height) as i32;
    let x = actual.x.clamp(display.x, max_x.max(display.x));
    let y = actual.y.clamp(display.y, max_y.max(display.y));
    geometry(display, x, y, width, height, None)
}

/// 将桌面组件窗口拉回当前显示器可见区域内并保存位置。
pub(super) fn recenter_window(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
) -> Result<(), String> {
    if window.label() != "plugin-canvas" {
        return Err("仅可调整桌面组件窗口".into());
    }
    let state = app.state::<super::State>();
    let store = &state.compact;
    let available = displays(app)?;
    if store.reconfiguring(&available) {
        return Err("显示器正在切换，请稍后重试".into());
    }
    let compact = store.inner.lock().unwrap().saved.presentation.compact();
    let (mut next, generation) = store.begin()?;
    let mut rollback = None;
    let result = (|| -> Result<(), String> {
        let (display, actual) = sampled(window, &available)?;
        rollback = Some((display.clone(), actual.clone()));
        let target = clamp_to_display(&actual, &display, compact);
        store.user_control();
        apply(window, &target, &display, compact)?;
        let (display, applied) = sampled(window, &available)?;
        ensure_applied(&target, &applied)?;
        next.remember(&display, compact, applied);
        store.finish(generation, Some(next))
    })();
    if let Err(error) = result {
        let rollback_error = rollback
            .and_then(|(display, actual)| apply(window, &actual, &display, compact).err());
        let _ = store.finish(generation, None);
        return Err(if let Some(rollback) = rollback_error {
            format!("{error}；恢复窗口失败：{rollback}")
        } else {
            error
        });
    }
    Ok(())
}

pub(super) fn fit_full(app:&tauri::AppHandle,window:&tauri::WebviewWindow,width:f64,height:f64)->Result<(),String> {
    if window.label()!="plugin-canvas" {return Err("仅可调整桌面组件窗口".into());}
    let state=app.state::<super::State>();let store=&state.compact;
    if store.busy_or_compact(){return Err("紧凑入口不能调整画布尺寸".into());}
    let available=displays(app)?;
    if store.reconfiguring(&available) {return Err("显示器正在切换，请稍后重试".into());}
    if store.inner.lock().unwrap().startup_display.is_some() {
        let (display,actual)=sampled(window,&available)?;
        reconcile_startup(app,window,&available,&display,&actual)?;
    }
    let (mut next,generation)=store.begin()?;let mut rollback=None;
    let result=(||->Result<(),String>{
        let (display,actual)=sampled(window,&available)?;rollback=Some((display.clone(),actual.clone()));
        let width=(width.max(360.)*display.scale).round().clamp(1.,display.width as f64) as u32;
        let height=(height.max(200.)*display.scale).round().clamp(1.,display.height as f64) as u32;
        let target=restore(Some(&geometry(&display,actual.x,actual.y,width,height,None)),&display,false);
        apply(window,&target,&display,false)?;
        let (display,applied)=sampled(window,&available)?;ensure_applied(&target,&applied)?;
        next.remember(&display,false,applied);
        store.finish(generation,Some(next))
    })();
    if let Err(error)=result {
        let rollback_error=rollback.and_then(|(display,actual)|apply(window,&actual,&display,false).err());
        let _=store.finish(generation,None);
        return Err(if let Some(rollback)=rollback_error {format!("{error}；恢复窗口失败：{rollback}")}else{error});
    }
    Ok(())
}
pub(super) fn popup(app:&tauri::AppHandle,origin:&str)->Result<Presentation,String> {
    use tauri::menu::{CheckMenuItem,ContextMenu,MenuBuilder};
    if origin!="plugin-canvas" {return Err("紧凑入口来源无效".into());}
    let state=app.state::<super::State>();let layout=state.layout.lock().unwrap().clone();let presentation=state.compact.presentation(&layout);
    if !presentation.compact(){return Err("仅可打开紧凑入口菜单".into());}
    let window=app.get_webview_window("plugin-canvas").ok_or("桌面组件窗口已关闭")?;
    let pinned=CheckMenuItem::with_id(app,"canvas-compact:pin","窗口置顶",true,layout.pinned,None::<&str>).map_err(|e|e.to_string())?;
    let menu=MenuBuilder::new(app).text("canvas-compact:left","贴左边").text("canvas-compact:right","贴右边")
        .text("canvas-compact:top","贴上边").text("canvas-compact:bottom","贴下边").separator().item(&pinned).text("canvas-compact:hide","隐藏状态条").build().map_err(|e|e.to_string())?;
    menu.popup(window.as_ref().window()).map_err(|e|e.to_string())?;
    let presentation=state.compact.presentation(&state.layout.lock().unwrap());Ok(presentation)
}
pub(super) fn install_menu(window:&tauri::WebviewWindow) {
    window.on_menu_event(|window,event|{
        if window.label()!="plugin-canvas" {return;}
        let Some(command)=event.id().0.strip_prefix("canvas-compact:") else{return;};
        let command=command.to_string();let app=window.app_handle().clone();
        let result=on_main(&app,move|app|{
            let state=app.state::<super::State>();
            if !state.compact.presentation(&state.layout.lock().unwrap()).compact(){return Err("状态条模式已变化，请重新打开菜单".into());}
            let window=app.get_webview_window("plugin-canvas").ok_or("桌面组件窗口已关闭")?;
            if ["left","right","top","bottom"].contains(&command.as_str()) {
                action(app,"plugin-canvas","snapCompact",json!({"edge":command}))?;
            } else if command=="pin" {
                let old=state.layout.lock().unwrap().pinned;let pinned=!old;
                window.set_always_on_top(pinned).map_err(|e|e.to_string())?;
                if let Err(error)=state.update(|layout|layout.pinned=pinned){let _=window.set_always_on_top(old);return Err(error);}
                for label in ["plugin-canvas","settings"] {if let Some(w)=app.get_webview_window(label) {
                    let _=w.eval(&format!("window.dispatchEvent(new CustomEvent('flowhub:canvas-pinned',{{detail:{pinned}}}))"));
                }}
            } else if command=="hide" {
                state.startup.cancel();crate::diagnostics::record_event(&app,"canvas_hide_requested",json!({"source":"compact-menu"}));
                state.update(|layout|layout.desktop=true)?;window.hide().map_err(|e|e.to_string())?;super::lifecycle::sample(app,&window);
            }
            Ok(())
        });
        if let Err(error)=result {if let Some(window)=app.get_webview_window("plugin-canvas") {
            let _=window.eval(&format!("window.dispatchEvent(new CustomEvent('flowhub:canvas-error',{{detail:{}}}))",json!(error)));
        }}
    });
}
fn publish(app:&tauri::AppHandle,presentation:&Presentation) {
    for label in ["plugin-canvas","settings"] {if let Some(window)=app.get_webview_window(label) {
        let _=window.eval(&format!("window.dispatchEvent(new CustomEvent('flowhub:canvas-presentation',{{detail:{}}}))",json!(presentation)));
    }}
}

fn intersects_workarea(frame:&Geometry,display:&Display)->bool {
    // Each monitor's "physical" global coordinates use its own scale on macOS.
    // Compare in one logical global space, including negative monitor origins.
    let (x,y,w,h)=(frame.x as f64/frame.scale,frame.y as f64/frame.scale,frame.width as f64/frame.scale,frame.height as f64/frame.scale);
    let (left,top,width,height)=(display.x as f64/display.scale,display.y as f64/display.scale,display.width as f64/display.scale,display.height as f64/display.scale);
    x<left+width && x+w>left && y<top+height && y+h>top
}
fn entirely_offscreen(frame:&Geometry,available:&[Display])->bool {!available.is_empty() && available.iter().all(|display|!intersects_workarea(frame,display))}

impl Store {
    // AppKit can send Moved before the final CG display callback, or after
    // the callback but before NSScreen has returned its settled list.
    fn reconfiguring(&self, available:&[Display])->bool {
        #[cfg(target_os="macos")]
        {
            let (changed,token)={
                let inner=self.inner.lock().unwrap();
                (screens_changed(&inner.screens,available),inner.topology_token)
            };
            let Some(watch)=token.and_then(|id|topology_registry().get(id)) else{return false;};
            if watch.epoch.pending() {return true;}
            if changed {
                let revision=watch.epoch.changed();
                schedule_reconcile(watch,revision,150,2);
            }
            changed
        }
        #[cfg(not(target_os="macos"))]
        {let _=available;false}
    }
}

#[cfg(any(target_os="macos",test))]
fn recovery_frame<'a>(saved:&Saved,previous:&[Display],available:&'a [Display],current:&Display,actual:&Geometry)->Option<(&'a Display,Geometry)> {
    if available.is_empty() {return None;}
    let compact=saved.presentation.compact();
    let target=target_display(saved,available,compact,current);
    let switched=!previous.is_empty() && target_display(saved,previous,compact,current).key!=target.key;
    // macOS may already have made the window visible, even on the right
    // monitor, at a generic position. Restore its slot on both halves of a swap.
    if !switched && !entirely_offscreen(actual,available) &&
        (current.key==target.key || intersects_workarea(actual,target)) {return None;}
    let frame=saved.placement(target,compact);
    Some((target,frame))
}

#[cfg(target_os="macos")]
fn reconcile_displays(app:&tauri::AppHandle,epoch:&TopologyEpoch,revision:u64)->Result<(),String> {
    if !epoch.current(revision){return Ok(());}
    let Some(window)=app.get_webview_window("plugin-canvas") else{return Ok(());};
    let available=displays(app)?;let (display,actual)=sampled(&window,&available)?;
    if !epoch.current(revision){return Ok(());}
    let state=app.state::<super::State>();let store=&state.compact;
    let plan={
        let inner=store.inner.lock().unwrap();
        recovery_frame(&inner.saved,&inner.screens,&available,&display,&actual)
    };
    if let Some((target,frame))=plan {
        let (saved,generation)=store.begin()?;
        let result=(||->Result<(),String>{
            if !epoch.current(revision){return Ok(());}
            apply(&window,&frame,target,saved.presentation.compact())?;
            ensure_applied(&frame,&sampled(&window,&available)?.1)
        })();
        // Automatic placement never rewrites the user's chosen UUID or slots.
        store.finish(generation,None)?;
        result?;
    }
    if epoch.current(revision) {store.inner.lock().unwrap().screens=available;}
    Ok(())
}

#[cfg(any(target_os="macos",test))]
struct CallbackRegistry<T> { next:std::sync::atomic::AtomicUsize, entries:Mutex<HashMap<usize,std::sync::Arc<T>>> }
#[cfg(any(target_os="macos",test))]
impl<T> CallbackRegistry<T> {
    fn new()->Self {Self{next:std::sync::atomic::AtomicUsize::new(1),entries:Mutex::new(HashMap::new())}}
    fn insert(&self,value:std::sync::Arc<T>)->usize {let id=self.next.fetch_add(1,std::sync::atomic::Ordering::Relaxed);self.entries.lock().unwrap().insert(id,value);id}
    fn get(&self,id:usize)->Option<std::sync::Arc<T>> {self.entries.lock().unwrap().get(&id).cloned()}
    fn remove(&self,id:usize)->Option<std::sync::Arc<T>> {self.entries.lock().unwrap().remove(&id)}
}
#[cfg(any(target_os="macos",test))]
struct TopologyEpoch { active:std::sync::atomic::AtomicBool, revision:std::sync::atomic::AtomicU64, settled:std::sync::atomic::AtomicU64 }
#[cfg(any(target_os="macos",test))]
impl TopologyEpoch {
    fn new()->Self {Self{active:std::sync::atomic::AtomicBool::new(true),revision:std::sync::atomic::AtomicU64::new(0),settled:std::sync::atomic::AtomicU64::new(0)}}
    fn pending(&self)->bool {self.revision.load(std::sync::atomic::Ordering::SeqCst)!=self.settled.load(std::sync::atomic::Ordering::SeqCst)}
    fn settle(&self,revision:u64) {self.settled.fetch_max(revision,std::sync::atomic::Ordering::SeqCst);}
    fn changed(&self)->u64 {
        self.revision.fetch_add(1,std::sync::atomic::Ordering::SeqCst)+1
    }
    fn current(&self,revision:u64)->bool {self.active.load(std::sync::atomic::Ordering::SeqCst) && self.revision.load(std::sync::atomic::Ordering::SeqCst)==revision}
    fn stop(&self) {self.active.store(false,std::sync::atomic::Ordering::SeqCst);self.revision.fetch_add(1,std::sync::atomic::Ordering::SeqCst);}
}
#[cfg(target_os="macos")]
struct TopologyWatch { app:tauri::AppHandle, epoch:TopologyEpoch }
#[cfg(target_os="macos")]
fn topology_registry()->&'static CallbackRegistry<TopologyWatch> {
    static REGISTRY:std::sync::OnceLock<CallbackRegistry<TopologyWatch>>=std::sync::OnceLock::new();REGISTRY.get_or_init(CallbackRegistry::new)
}
#[cfg(target_os="macos")]
unsafe extern "C" fn topology_changed(_:u32,flags:u32,context:*const std::ffi::c_void) {
    // The opaque context is an integer token, never a dereferenced pointer. An
    // in-flight callback keeps its Arc; unregister can safely remove the token.
    let Some(watch)=topology_registry().get(context as usize) else{return;};
    let begin=flags & core_graphics::display::CGDisplayChangeSummaryFlags::kCGDisplayBeginConfigurationFlag.bits()!=0;
    let revision=watch.epoch.changed();
    // Some aborted reconfigurations have no matching end notification.
    // A later change invalidates this fallback just like a normal debounce.
    schedule_reconcile(watch,revision,if begin {1200}else{150},2);
}
#[cfg(target_os="macos")]
fn schedule_reconcile(watch:std::sync::Arc<TopologyWatch>,revision:u64,delay:u64,retries:u8) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        if !watch.epoch.current(revision){return;}
        let app=watch.app.clone();let handle=app.clone();
        let _=app.run_on_main_thread(move||{
            if !watch.epoch.current(revision){return;}
            let result=reconcile_displays(&handle,&watch.epoch,revision);
            if !watch.epoch.current(revision){return;}
            if result.is_err() && retries>0 {
                schedule_reconcile(watch,revision,350,retries-1);
                return;
            }
            if result.is_err() {
                // A failed setFrame must not leave dragging and fitting blocked.
                if let Ok(available)=displays(&handle) {
                    handle.state::<super::State>().compact.inner.lock().unwrap().screens=available;
                }
            }
            watch.epoch.settle(revision);
            if let Err(error)=result {if watch.epoch.current(revision) {if let Some(window)=handle.get_webview_window("plugin-canvas") {
                let _=window.eval(&format!("window.dispatchEvent(new CustomEvent('flowhub:canvas-error',{{detail:{}}}))",json!(error)));
            }}}
        });
    });
}
pub(super) fn watch_displays(app:&tauri::AppHandle)->Result<(),String> {
    #[cfg(target_os="macos")]
    {
        let state=app.state::<super::State>();
        if state.compact.inner.lock().unwrap().topology_token.is_some(){return Ok(());}
        let watch=std::sync::Arc::new(TopologyWatch{app:app.clone(),epoch:TopologyEpoch::new()});
        let id=topology_registry().insert(watch);
        let result=unsafe{core_graphics::display::CGDisplayRegisterReconfigurationCallback(topology_changed,id as *const std::ffi::c_void)};
        if result!=0 {if let Some(watch)=topology_registry().remove(id){watch.epoch.stop();}return Err(format!("无法监听显示器变化：{result}"));}
        state.compact.inner.lock().unwrap().topology_token=Some(id);
    }
    #[cfg(not(target_os="macos"))]
    let _=app; // Other platforms currently recover on explicit reopen only.
    Ok(())
}
pub(super) fn window_destroyed(app:&tauri::AppHandle) {
    let state=app.state::<super::State>();
    let id=state.compact.inner.lock().unwrap().topology_token.take();
    #[cfg(target_os="macos")]
    if let Some(id)=id {
        if let Some(watch)=topology_registry().remove(id){watch.epoch.stop();}
        let _=unsafe{core_graphics::display::CGDisplayRemoveReconfigurationCallback(topology_changed,id as *const std::ffi::c_void)};
    }
    #[cfg(not(target_os="macos"))]
    let _=id;
    state.compact.end_window_session();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn root()->PathBuf {
        // Parallel tests can observe the same clock tick.
        static NEXT_ROOT: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "canvas-compact-{}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed),
        ));
        std::fs::create_dir(&root).unwrap();
        root
    }
    fn display()->Display {Display{key:"cg:stable-display".into(),x:-1920,y:-900,width:1920,height:1080,scale:1.,built_in:false}}
    fn layout()->super::super::Layout {
        let mut layout=super::super::Layout::default();
        layout.boards[0].cards.push(serde_json::from_value(json!({"id":"card","plugin":"machines","title":"CPU","view":"widget","size":"small"})).unwrap());layout
    }
    #[test]
    fn independent_presentation_survives_legacy_and_stale_layout_saves() {
        let root=root();let state=super::super::State::new(&root).unwrap();
        assert_eq!(state.compact.presentation(&layout()),Presentation::default());
        assert!(!root.join("canvas-presentation.json").exists());
        let (mut saved,generation)=state.compact.begin().unwrap();
        saved.presentation=Presentation{enabled:true,collapsed:true,favorites:vec![Favorite{board_id:"default".into(),card_id:"card".into()}],revision:4};
        let d=display();saved.geometries.insert(slot(&d.key,true),restore(None,&d,true));
        state.compact.finish(generation,Some(saved)).unwrap();
        let before=std::fs::read(root.join("canvas-presentation.json")).unwrap();
        let mut legacy=layout();legacy.layout_locked=true;legacy.view_only=true;state.save(legacy.clone()).unwrap();
        state.save_from_canvas(legacy.clone()).unwrap();
        assert_eq!(std::fs::read(root.join("canvas-presentation.json")).unwrap(),before);
        let reopened=super::super::State::new(&root).unwrap();
        assert!(reopened.compact.presentation(&legacy).compact());assert_eq!(reopened.compact.presentation(&legacy).revision,4);
        let persisted:Value=serde_json::from_slice(&std::fs::read(root.join("plugin-canvas.json")).unwrap()).unwrap();
        assert!(persisted.get("presentation").is_none());assert!(persisted.get("collapsed").is_none());
        legacy.boards[0].cards.clear();assert!(reopened.compact.presentation(&legacy).favorites.is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn appkit_full_position_and_compact_geometry_survive_stale_canvas_saves() {
        let root=root();let state=super::super::State::new(&root).unwrap();
        state.remember_appkit_position((472.5,1902.)).unwrap();
        let d=display();let compact=restore(None,&d,true);
        let (mut saved,generation)=state.compact.begin().unwrap();
        saved.presentation.enabled=true;saved.presentation.collapsed=true;
        saved.geometries.insert(slot(&d.key,true),compact.clone());
        state.compact.finish(generation,Some(saved)).unwrap();
        let mut stale=layout();stale.window_position_appkit=Some((0.,900.));
        state.save_from_canvas(stale).unwrap();
        let reopened=super::super::State::new(&root).unwrap();
        assert_eq!(reopened.layout.lock().unwrap().window_position_appkit,Some((472.5,1902.)));
        assert!(reopened.compact.presentation(&layout()).compact());
        assert_eq!(reopened.compact.inner.lock().unwrap().saved.geometries.get(&slot(&d.key,true)),Some(&compact));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn geometry_preserves_logical_size_and_relative_position_across_scale_and_workarea_changes() {
        let d=Display{scale:2.,width:2880,height:1800,x:0,y:46,..display()};
        let g=geometry(&d,700,800,1040,128,Some(Edge::Right));
        let changed=Display{scale:1.,x:-1800,y:-1080,width:1800,height:1000,..d.clone()};
        let restored=restore(Some(&g),&changed,true);
        assert_eq!((restored.width,restored.height),(520,64));
        assert_eq!(restored.x,changed.x+changed.width as i32-520);
        assert!(restored.y>=changed.y&&restored.y+64<=changed.y+changed.height as i32);
        let full=restore(None,&changed,false);assert_eq!((full.width,full.height),(1040,720));
        let tiny=Display{width:250,height:50,..changed};let fit=restore(Some(&g),&tiny,true);
        assert_eq!((fit.x,fit.y,fit.width,fit.height),(tiny.x,tiny.y,250,50));
        for edge in [Edge::Left,Edge::Right,Edge::Top,Edge::Bottom] {
            let g=Geometry{edge:Some(edge),..g.clone()};let r=restore(Some(&g),&d,true);
            match edge {Edge::Left=>assert_eq!(r.x,d.x),Edge::Right=>assert_eq!(r.x+r.width as i32,d.x+d.width as i32),Edge::Top=>assert_eq!(r.y,d.y),Edge::Bottom=>assert_eq!(r.y+r.height as i32,d.y+d.height as i32)}
        }
    }
    #[test]
    fn background_restore_keeps_retina_position_until_user_moves_to_external_screen() {
        let root=root();
        let store=Store::new(&root).unwrap();
        let retina=appkit_work_area("builtin".into(),(0.,70.,1512.,874.),982.,2.).unwrap();
        let dell=appkit_work_area("external".into(),(-202.,982.,1920.,1080.),982.,1.).unwrap();
        let screens=[dell.clone(),retina.clone()];
        let original=geometry(&retina,88,76,2284,1744,None);
        let shifted=geometry(&dell,86,-914,1142,868,None);
        let external=geometry(&dell,532,-972,1142,868,None);
        store.record(0,&dell,external.clone()).unwrap();
        store.record(0,&retina,original.clone()).unwrap();
        let store=Store::new(&root).unwrap();
        store.start_window_session();
        {
            let mut inner=store.inner.lock().unwrap();
            assert!(!startup_correction(&mut inner,&screens,&retina,&original));
            assert!(!startup_correction(&mut inner,&screens,&dell,&Geometry{y:-100,..shifted.clone()}));
            assert!(startup_correction(&mut inner,&screens,&dell,&shifted));
            assert!(!startup_correction(&mut inner,&screens,&dell,&shifted),"do not loop on native events");
        }
        assert!(!store.record(0,&dell,shifted).unwrap());
        {
            let saved=Store::new(&root).unwrap().inner.into_inner().unwrap().saved;
            let target=target_display(&saved,&screens,false,&dell);
            assert_eq!(target.key,retina.key);
            let frame=restore(saved.geometries.get(&slot(&target.key,false)),target,false);
            assert_eq!(appkit_rect(&frame,982.),(44.,72.,1142.,872.));
            assert_eq!(saved.geometries[&slot(&dell.key,false)],external);
        }
        store.user_control();
        assert!(store.record(0,&dell,external).unwrap());
        let saved=Store::new(&root).unwrap().inner.into_inner().unwrap().saved;
        assert_eq!(target_display(&saved,&screens,false,&retina).key,dell.key);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn temporary_startup_fallback_does_not_replace_the_missing_display() {
        let root=root();
        let store=Store::new(&root).unwrap();
        let preferred=display();
        let fallback=Display{key:"fallback".into(),x:0,y:0,..display()};
        store.record(0,&preferred,restore(None,&preferred,false)).unwrap();
        store.start_window_session();
        let (mut next,generation)=store.begin().unwrap();
        next.displays.insert("full".into(),fallback.key.clone());
        store.finish(generation,Some(next)).unwrap();
        let actual=restore(None,&fallback,false);
        assert!(!startup_correction(&mut store.inner.lock().unwrap(),std::slice::from_ref(&fallback),&fallback,&actual));
        assert!(!store.record(generation,&fallback,actual.clone()).unwrap());
        let saved=Store::new(&root).unwrap().inner.into_inner().unwrap().saved;
        assert_eq!(saved.displays["full"],preferred.key);
        store.user_control();
        assert!(!startup_correction(&mut store.inner.lock().unwrap(),&[preferred],&fallback,&actual));
        assert!(store.record(generation,&fallback,actual).unwrap());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn unplug_and_reconnect_restore_each_slot_even_if_macos_already_moved_the_window() {
        let root=root();
        let store=Store::new(&root).unwrap();
        let laptop=Display{built_in:true,..appkit_work_area("laptop".into(),(0.,70.,1512.,874.),982.,2.).unwrap()};
        let external=appkit_work_area("office".into(),(-202.,982.,1920.,1080.),982.,1.).unwrap();
        let both=[laptop.clone(),external.clone()];
        let alone=std::slice::from_ref(&laptop);
        let home=geometry(&laptop,88,76,2284,1744,None);
        let office=geometry(&external,-167,-882,1142,872,None);
        store.inner.lock().unwrap().screens=both.to_vec();
        store.record(0,&laptop,home.clone()).unwrap();
        store.record(0,&external,office.clone()).unwrap();
        let saved=store.inner.lock().unwrap().saved.clone();
        assert!(screens_changed(&both,alone));
        assert!(!screens_changed(&both,&[external.clone(),laptop.clone()]));
        let automatic=geometry(&laptop,380,122,2100,1500,None);
        let (screen,frame)=recovery_frame(&saved,&both,alone,&laptop,&automatic).unwrap();
        assert_eq!(screen.key,laptop.key);
        assert_eq!(frame,home);
        store.inner.lock().unwrap().screens=alone.to_vec();
        let moved=geometry(&laptop,240,92,2000,1400,None);
        store.record(0,&laptop,moved.clone()).unwrap();
        // Restart while unplugged and resize on the temporary screen.
        let store=Store::new(&root).unwrap();
        store.start_window_session();
        store.user_control();
        let (mut saved,generation)=store.begin().unwrap();
        saved.remember(&laptop,false,moved.clone());
        store.finish(generation,Some(saved)).unwrap();
        let saved=store.inner.lock().unwrap().saved.clone();
        assert_eq!(saved.displays["full"],external.key);
        assert_eq!(saved.geometries[&slot(&laptop.key,false)],moved);
        // JSON may round a normalized fraction by one ULP. The restored
        // physical frame must still match exactly, including negative origins.
        assert_eq!(saved.placement(&external,false),office);
        let (screen,frame)=recovery_frame(&saved,alone,&both,&laptop,&moved).unwrap();
        assert_eq!(screen.key,external.key);
        assert_eq!(frame,office);
        assert!(recovery_frame(&saved,&both,&both,&external,&office).is_none());
        // A deliberate move to the laptop while both displays are attached wins.
        store.inner.lock().unwrap().screens=both.to_vec();
        store.record(generation,&laptop,moved.clone()).unwrap();
        let saved=store.inner.lock().unwrap().saved.clone();
        assert_eq!(saved.displays["full"],laptop.key);
        assert!(recovery_frame(&saved,alone,&both,&laptop,&moved).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn another_desk_uses_its_uuid_and_compact_snap_without_mixing_modes() {
        let laptop=Display{built_in:true,key:"laptop".into(),x:0,y:0,..display()};
        let office=Display{key:"office".into(),..display()};
        let home=Display{key:"home".into(),x:1920,y:0,..display()};
        let unknown=Display{key:"new".into(),..home.clone()};
        let mut saved=Saved::default();
        let full=geometry(&laptop,50,20,1000,700,None);
        saved.remember(&laptop,false,full.clone());
        let centered=saved.placement(&unknown,false);
        assert_eq!((centered.width,centered.height,centered.x,centered.y),(1000,700,2380,190));
        saved.remember(&office,true,geometry(&office,-1920,-680,520,64,Some(Edge::Left)));
        let bar=geometry(&home,3320,123,520,64,Some(Edge::Right));
        saved.remember(&home,true,bar.clone());
        let previous=[laptop.clone(),office.clone()];
        let now=[laptop.clone(),home.clone()];
        assert!(recovery_frame(&saved,&previous,&now,&laptop,&full).is_none());
        saved.presentation.enabled=true;
        saved.presentation.collapsed=true;
        let (screen,frame)=recovery_frame(&saved,&previous,&now,&laptop,&full).unwrap();
        assert_eq!(screen.key,home.key);
        assert_eq!(frame,bar);
        assert_eq!(target_display(&saved,&[unknown.clone(),laptop.clone()],true,&unknown).key,laptop.key);
        assert!(recovery_frame(&saved,&previous,&[],&laptop,&full).is_none());
        let (screen,frame)=recovery_frame(&saved,&now,&previous,&laptop,&full).unwrap();
        assert_eq!(screen.key,office.key);
        assert_eq!(frame.edge,Some(Edge::Left));
        assert_eq!(frame.x,office.x);
    }
    #[test]
    fn display_and_mode_slots_survive_rearrangement_and_disconnection() {
        let a=display();let b=Display{key:"cg:second".into(),x:0,y:0,scale:2.,..a.clone()};
        let mut saved=Saved::default();saved.displays.insert("compact".into(),a.key.clone());saved.displays.insert("full".into(),b.key.clone());
        let moved=Display{x:1000,y:-1800,scale:2.,..a.clone()};let available=vec![b.clone(),moved.clone()];
        assert_eq!(target_display(&saved,&available,true,&b).key,a.key);
        assert_eq!(target_display(&saved,&available,false,&moved).key,b.key);
        assert_eq!(target_display(&saved,&[b.clone()],true,&a).key,b.key);
        assert_ne!(slot(&a.key,true),slot(&a.key,false));
    }
    #[test]
    fn native_origin_config_and_disabled_mode_validation_is_authoritative() {
        let layout=layout();let p=Presentation::default();
        assert!(plan(&p,&layout,"setCompact",json!({"collapsed":true})).is_err());
        assert!(plan(&p,&layout,"snapCompact",json!({"edge":"left"})).is_err());
        let favorite=json!({"boardId":"default","cardId":"card"});
        let (enabled,_)=plan(&p,&layout,"configureCompact",json!({"enabled":true,"favorites":[favorite]})).unwrap();
        assert!(enabled.enabled);assert!(!enabled.collapsed);assert_eq!(enabled.revision,1);
        let (collapsed,_)=plan(&enabled,&layout,"setCompact",json!({"collapsed":true})).unwrap();
        let (disabled,_)=plan(&collapsed,&layout,"configureCompact",json!({"enabled":false,"favorites":[]})).unwrap();
        assert!(!disabled.enabled);assert!(!disabled.collapsed);assert_eq!(disabled.revision,3);
        for bad in [json!({"enabled":true,"favorites":[favorite,favorite]}),json!({"enabled":true,"favorites":[{"boardId":"other","cardId":"card"}]}),json!({"enabled":true,"favorites":[],"collapsed":true})] {
            assert!(plan(&p,&layout,"configureCompact",bad).is_err());
        }
        assert!(allowed("settings","configureCompact"));assert!(!allowed("settings","setCompact"));
        for label in ["widget-detail-1","plugin-machines","other"] {for action in ["configureCompact","setCompact","snapCompact"] {assert!(!allowed(label,action));}}
    }
    #[test]
    fn generations_suppress_delayed_events_and_failed_commits_release_the_reservation() {
        let root=root();let store=Store::new(&root).unwrap();let d=display();
        let (mut first,oldgen)=store.begin().unwrap();assert!(store.begin().is_err());
        store.record(oldgen,&d,restore(None,&d,false)).unwrap();assert!(store.inner.lock().unwrap().saved.geometries.is_empty());
        first.presentation.enabled=true;first.presentation.collapsed=true;first.presentation.revision=1;
        // Force the real atomic rename to fail, without changing user files.
        std::fs::create_dir(&store.path).unwrap();assert!(store.finish(oldgen,Some(first.clone())).is_err());
        assert!(!store.inner.lock().unwrap().saved.presentation.enabled);assert!(store.busy_or_compact());
        store.finish(oldgen,None).unwrap();assert!(!store.busy_or_compact());std::fs::remove_dir(&store.path).unwrap();
        let (_,newgen)=store.begin().unwrap();assert!(newgen>oldgen);store.finish(newgen,Some(first)).unwrap();
        store.record(oldgen,&d,restore(None,&d,false)).unwrap();assert!(store.inner.lock().unwrap().saved.geometries.is_empty());
        let compact=restore(None,&d,true);store.record(newgen,&d,compact.clone()).unwrap();
        let inner=store.inner.lock().unwrap();assert_eq!(inner.saved.geometries.get(&slot(&d.key,true)),Some(&compact));assert!(!inner.saved.geometries.contains_key(&slot(&d.key,false)));drop(inner);
        assert_eq!(Store::new(&root).unwrap().inner.lock().unwrap().saved.presentation.revision,1);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn unapplied_or_deferred_frame_is_rejected_before_mode_commit() {
        let root=root();let store=Store::new(&root).unwrap();let d=display();
        let (mut next,generation)=store.begin().unwrap();next.presentation.enabled=true;next.presentation.collapsed=true;next.presentation.revision=1;
        let compact=restore(None,&d,true);let old_actual=restore(None,&d,false);
        assert!(ensure_applied(&compact,&old_actual).is_err());
        // This is the failure path used by transition(): no compact snapshot is
        // published or persisted until actual native geometry matches the plan.
        store.finish(generation,None).unwrap();assert!(!store.inner.lock().unwrap().saved.presentation.collapsed);
        assert!(!store.path.exists());
        let (_,generation)=store.begin().unwrap();ensure_applied(&compact,&compact).unwrap();
        next.geometries.insert(slot(&d.key,true),compact);store.finish(generation,Some(next)).unwrap();
        assert_eq!(store.inner.lock().unwrap().saved.geometries.get(&slot(&d.key,true)).unwrap().height,64);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn appkit_work_area_preserves_mixed_scale_and_external_screen_above_primary() {
        let primary=appkit_work_area("internal".into(),(0.,0.,1512.,944.),982.,2.).unwrap();
        let external=appkit_work_area("external".into(),(-202.,1069.,1920.,993.),982.,1.).unwrap();
        assert_eq!((primary.x,primary.y,primary.width,primary.height),(0,76,3024,1888));
        assert_eq!((external.x,external.y,external.width,external.height),(-202,-1080,1920,993));
        let previous=geometry(&external,-134,-999,812,845,None);
        let restored=restore(Some(&previous),&external,false);
        assert_eq!(appkit_rect(&restored,982.),(-134.,1136.,812.,845.));
        assert!(appkit_work_area("offline".into(),(0.,0.,0.,0.),982.,2.).is_none());
    }
    #[test]
    fn appkit_conversion_and_free_drag_release_snap_without_reusing_full_geometry() {
        let root=root();let store=Store::new(&root).unwrap();let d=display();
        let (mut saved,generation)=store.begin().unwrap();saved.presentation.enabled=true;saved.presentation.collapsed=true;
        let snapped=Geometry{edge:Some(Edge::Right),..restore(None,&d,true)};
        saved.geometries.insert(slot(&d.key,true),snapped.clone());store.finish(generation,Some(saved)).unwrap();
        let moved=geometry(&d,-1700,-700,520,64,None);store.record(generation,&d,moved.clone()).unwrap();
        let stored=store.inner.lock().unwrap().saved.geometries.get(&slot(&d.key,true)).cloned().unwrap();
        assert_eq!(stored.edge,None);assert_eq!(restore(Some(&stored),&d,true).x,moved.x);
        let scaled=Geometry{x:1000,y:-1200,width:1040,height:128,scale:2.,nx:0.,ny:0.,edge:None};
        assert_eq!(appkit_rect(&scaled,900.),(500.,1436.,520.,64.));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn disabled_persisted_config_cannot_restore_collapsed_mode() {
        let root=root();std::fs::write(root.join("canvas-presentation.json"),r#"{"enabled":false,"collapsed":true,"favorites":[],"revision":7}"#).unwrap();
        let store=Store::new(&root).unwrap();let p=store.presentation(&layout());assert!(!p.enabled);assert!(!p.collapsed);assert_eq!(p.revision,7);
        assert!(!store.busy_or_compact());std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn initial_fit_marker_requires_full_geometry_saved_before_this_full_window_session() {
        let root=root();let store=Store::new(&root).unwrap();let d=display();
        store.start_window_session();assert!(!store.window_geometry_restored());
        let (mut saved,generation)=store.begin().unwrap();saved.geometries.insert(slot(&d.key,false),restore(None,&d,false));store.finish(generation,Some(saved)).unwrap();
        store.start_window_session();assert!(!store.window_geometry_restored(),"new/default geometry written during startup must not retroactively suppress initial fit");
        store.end_window_session();store.start_window_session();assert!(store.window_geometry_restored());
        assert!(store.window_geometry_restored(),"get/poll reads do not consume the session flag");
        store.end_window_session();
        let (mut saved,generation)=store.begin().unwrap();saved.presentation.enabled=true;saved.presentation.collapsed=true;store.finish(generation,Some(saved)).unwrap();
        store.start_window_session();assert!(!store.window_geometry_restored(),"compact startup must not suppress a later full-mode content resize");
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn offscreen_detection_uses_common_logical_space_and_preserves_partial_visibility() {
        let primary=Display{key:"primary".into(),x:0,y:76,width:3024,height:1888,scale:2.,built_in:true};
        let above=Display{key:"above".into(),x:-202,y:-1080,width:1920,height:993,scale:1.,built_in:false};
        let screens=vec![primary.clone(),above.clone()];
        let above_frame=Geometry{x:-300,y:-2000,width:1040,height:128,scale:2.,nx:0.,ny:0.,edge:None};
        assert!(!entirely_offscreen(&above_frame,&screens),"window scale can differ from a surviving display; compare after dividing each independently");
        let one_pixel=Geometry{x:3022,y:80,width:1040,height:128,scale:2.,..above_frame.clone()};
        assert!(!entirely_offscreen(&one_pixel,&screens));
        let outside=Geometry{x:8000,y:8000,..one_pixel};assert!(entirely_offscreen(&outside,&screens));
        assert!(!entirely_offscreen(&outside,&[]),"an intermediate zero-screen topology must not trigger recovery");
    }
    #[test]
    fn topology_tokens_and_epochs_cancel_begin_notifications_and_inflight_destroyed_callbacks() {
        let registry=CallbackRegistry::new();let epoch=std::sync::Arc::new(TopologyEpoch::new());let weak=std::sync::Arc::downgrade(&epoch);
        let id=registry.insert(epoch.clone());let callback=registry.get(id).unwrap();
        let first=callback.changed();assert!(callback.current(first));
        let begin=callback.changed();assert!(!callback.current(first));
        let end=callback.changed();assert!(callback.current(end),"flags=0 end notification remains valid");
        assert!(!callback.current(begin));callback.settle(first);assert!(callback.pending());
        callback.settle(end);assert!(!callback.pending());
        let removed=registry.remove(id).unwrap();removed.stop();drop(removed);drop(epoch);
        assert!(registry.get(id).is_none());assert!(!callback.current(end));assert!(weak.upgrade().is_some(),"in-flight callback owns a safe Arc after unregister");
        let new_id=registry.insert(std::sync::Arc::new(TopologyEpoch::new()));assert_ne!(id,new_id);assert!(registry.get(id).is_none());
        drop(callback);assert!(weak.upgrade().is_none(),"callback state is freed after its final in-flight operation ends");
    }
    #[test]
    fn clamp_to_display_pulls_out_of_bounds_window_into_work_area() {
        let above = Display {
            key: "above".into(),
            x: -202,
            y: -1080,
            width: 1920,
            height: 1080,
            scale: 1.,
            built_in: false,
        };
        let left_clipped = Geometry {
            x: -276,
            y: -837,
            width: 1142,
            height: 1015,
            scale: 1.,
            nx: 0.,
            ny: 1.,
            edge: None,
        };
        let fixed = clamp_to_display(&left_clipped, &above, false);
        assert_eq!(fixed.x, -202);
        assert_eq!(fixed.y, -1015);
        assert_eq!(fixed.width, 1142);
        assert_eq!(fixed.height, 1015);

        // 窗口超出屏幕右侧和底部时同样夹回可见区域
        let right_clipped = Geometry {
            x: 1200,
            y: 100,
            width: 1142,
            height: 1015,
            ..left_clipped.clone()
        };
        let fixed_right = clamp_to_display(&right_clipped, &above, false);
        assert_eq!(fixed_right.x, -202 + 1920 - 1142);
        assert_eq!(fixed_right.y, -1080 + 1080 - 1015);

        // 窗口比屏幕还宽/高时，优先对齐左上角保证工具栏与拖动手柄可见
        let small = Display {
            key: "small".into(),
            x: 10,
            y: 20,
            width: 800,
            height: 600,
            scale: 1.,
            built_in: true,
        };
        let oversized = Geometry {
            x: -100,
            y: -100,
            width: 1200,
            height: 900,
            ..left_clipped
        };
        let fixed_small = clamp_to_display(&oversized, &small, false);
        assert_eq!((fixed_small.x, fixed_small.y, fixed_small.width, fixed_small.height), (10, 20, 800, 600));
    }
}
