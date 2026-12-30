use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Mutex};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

pub(crate) fn glass_preference(app:&tauri::AppHandle)->(bool,u8) {
    let state=app.state::<State>();
    let layout=state.layout.lock().unwrap();
    (layout.glass,layout.glass_transparency)
}
#[cfg(target_os = "macos")]
pub(crate) fn sync_window_backdrop(window: &tauri::WebviewWindow) -> Result<(), String> {
    let target = window.clone();
    compact::on_main(window.app_handle(), move |app| {
        let (_,transparency) = glass_preference(app);
        crate::macos::material::attach_window(&target, transparency)
    })
}

#[path = "detail.rs"]
mod detail;
#[path = "canvas/compact.rs"]
mod compact;
#[cfg(all(target_os="macos",feature="ui-test"))]
pub(crate) use compact::screen_smoke;
#[path = "canvas/lifecycle.rs"]
mod lifecycle;
#[path = "canvas/passthrough.rs"]
mod passthrough;
#[path = "canvas/startup.rs"]
mod startup;

#[cfg(any(target_os="macos",test))]
fn viewport_point(x:f64,y:f64,left:f64,bottom:f64,height:f64,flipped:bool)->(f64,f64){
    (x-left,if flipped{y-bottom}else{height-(y-bottom)})
}
#[cfg(test)]
fn position_is_visible((x,y):(i32,i32),monitors:&[(i32,i32,u32,u32)])->bool {
    monitors.iter().any(|&(left,top,width,height)| {
        let (x,y,left,top)=(x as i64,y as i64,left as i64,top as i64);
        x>=left && y>=top && x+80<=left+width as i64 && y+80<=top+height as i64
    })
}
#[cfg(any(target_os="macos",test))]
fn appkit_position_is_visible((x,y):(f64,f64),frames:&[(f64,f64,f64,f64)])->bool {
    x.is_finite() && y.is_finite() && frames.iter().any(|&(left,bottom,width,height)|
        x>=left && x+80.<=left+width && y-80.>=bottom && y<=bottom+height)
}
#[cfg(any(target_os="macos",test))]
fn legacy_appkit_position((x,y):(i32,i32),primary_height:f64,screens:&[(f64,f64,f64,f64,f64)])->Option<(f64,f64)> {
    screens.iter().find_map(|&(left,bottom,width,height,scale)|{
        let point=(x as f64/scale,primary_height-y as f64/scale);
        appkit_position_is_visible(point,&[(left,bottom,width,height)]).then_some(point)
    })
}
#[cfg(test)]
mod cursor_tests {
    use super::viewport_point;
    #[test]
    fn appkit_local_points_map_to_top_left_without_screen_scale(){
        assert_eq!(viewport_point(30.,370.,0.,0.,400.,false),(30.,30.));
        assert_eq!(viewport_point(30.,30.,0.,0.,400.,true),(30.,30.));
        assert_eq!(viewport_point(40.,380.,10.,10.,400.,false),(30.,30.));
        assert_eq!(viewport_point(-20.,450.,0.,0.,400.,false),(-20.,-50.));
        assert_eq!(viewport_point(640.,-10.,0.,0.,400.,false),(640.,410.));
    }
}
#[cfg(target_os="macos")]
async fn canvas_cursor(window:&tauri::WebviewWindow)->Result<Value,String>{
    let (tx,rx)=tokio::sync::oneshot::channel();
    window.with_webview(move |webview|{
        // AppKit provides window-local points, independent of screen origins and DPI.
        // with_webview runs on the main thread; WKWebView inherits NSView.
        let result=unsafe{
            let native=&*webview.ns_window().cast::<objc2_app_kit::NSWindow>();
            let view=&*webview.inner().cast::<objc2_app_kit::NSView>();
            let point=view.convertPoint_fromView(native.mouseLocationOutsideOfEventStream(),None);
            let bounds=view.bounds();
            let (x,y)=viewport_point(point.x,point.y,bounds.origin.x,bounds.origin.y,bounds.size.height,view.isFlipped());
            let frontmost=objc2_app_kit::NSWorkspace::sharedWorkspace().frontmostApplication()
                .is_some_and(|application| application.processIdentifier()==std::process::id() as i32);
            json!({"x":x,"y":y,"frontmost":frontmost})
        };
        let _=tx.send(result);
    }).map_err(|e|e.to_string())?;
    rx.await.map_err(|_|"无法读取画布鼠标位置".into())
}
#[cfg(not(target_os="macos"))]
async fn canvas_cursor(window:&tauri::WebviewWindow)->Result<Value,String>{
    let cursor=window.cursor_position().map_err(|e|e.to_string())?;
    let origin=window.inner_position().map_err(|e|e.to_string())?;
    let scale=window.scale_factor().map_err(|e|e.to_string())?;
    Ok(json!({"x":(cursor.x-origin.x as f64)/scale,"y":(cursor.y-origin.y as f64)/scale,"frontmost":true}))
}
#[tauri::command]
pub async fn plugin_widget_rpc(window:tauri::WebviewWindow,app:tauri::AppHandle,id:String,params:Value)->Result<Value,String>{
    if window.label()!="plugin-canvas" {
        let state=app.state::<State>();
        let details=state.details.lock().unwrap();
        if !details.owns(window.label(),&id){return Err("组件调用来源无效".into());}
    }
    let runtime=app.state::<crate::plugin::runtime::Runtime>();
    if params["action"]=="management" && params["method"]=="application_metadata" {
        if params.to_string().len()>65536{return Err("组件请求过大".into());}
        runtime.widget(&id)?;
        return runtime.application_metadata(&app,&id,&params["params"]).await;
    }
    runtime.widget_call(&window,&id,params).await
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Card { id:String, plugin:String, title:String, view:String, size:String, #[serde(default)] row:Option<String>, #[serde(default)] width:Option<u32>, #[serde(default)] height:Option<u32>, #[serde(default)] break_before:bool, #[serde(default)] x:Option<u32>, #[serde(default)] y:Option<u32>, #[serde(default)] metrics:Option<Vec<String>>, #[serde(default)] config:Value }
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Board { id:String, title:String, cards:Vec<Card> }
#[derive(Clone, Serialize, Deserialize)]
pub struct Layout { boards:Vec<Board>, active:String, pinned:bool, #[serde(default)] glass:bool, #[serde(default="default_glass_transparency",rename="glassTransparency")] glass_transparency:u8, #[serde(default="default_glass_appearance",rename="glassAppearance")] glass_appearance:String, #[serde(default="default_glass_style",rename="glassStyle")] glass_style:String, #[serde(default,rename="viewOnly")] view_only:bool, #[serde(default,rename="layoutLocked")] layout_locked:bool, #[serde(default)] desktop:bool, #[serde(default,rename="windowPosition",skip_serializing_if="Option::is_none")] window_position:Option<(i32,i32)>, #[serde(default,rename="windowPositionAppKit",skip_serializing_if="Option::is_none")] window_position_appkit:Option<(f64,f64)>, #[serde(default)] version:u32 }
fn default_glass_transparency()->u8 {30}
fn default_glass_appearance()->String {"follow".into()}
fn default_glass_style()->String {"regular".into()}
pub(crate) fn valid_glass_appearance(mode:&str)->bool {
    matches!(mode,"follow"|"dark"|"light-silver"|"auto-wallpaper")
}
pub(crate) fn valid_glass_style(mode:&str)->bool {
    matches!(mode,"regular"|"clear")
}
impl Default for Layout {fn default()->Self{Self{boards:vec![Board{id:"default".into(),title:"我的工作台".into(),cards:vec![]}],active:"default".into(),pinned:false,glass:false,glass_transparency:default_glass_transparency(),glass_appearance:default_glass_appearance(),glass_style:default_glass_style(),view_only:false,layout_locked:false,desktop:false,window_position:None,window_position_appkit:None,version:2}}}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Presentation { active:String, pinned:bool }
impl Layout {
    fn validate(&self)->Result<(),String>{
        if self.glass_transparency>90 {return Err("背景透明度应在 0% 到 90% 之间".into());}
        if !valid_glass_appearance(&self.glass_appearance) {return Err("小组件玻璃外观模式无效".into());}
        if !valid_glass_style(&self.glass_style) {return Err("小组件玻璃风格无效".into());}
        if self.window_position_appkit.is_some_and(|(x,y)|!x.is_finite()||!y.is_finite()){return Err("窗口位置无效".into());}
        if self.boards.is_empty() || self.boards.len()>12 || !self.boards.iter().any(|b|b.id==self.active){return Err("画布数量或当前画布无效".into());}
        let mut ids=std::collections::HashSet::new();
        for b in &self.boards {
            if b.id.is_empty()||b.id.len()>80||!ids.insert(&b.id)||b.title.trim().is_empty()||b.title.len()>120||b.cards.len()>32{return Err("画布配置无效".into());}
            let mut cards=std::collections::HashSet::new();
            for c in &b.cards { if !c.config.is_null() && (!c.config.is_object() || c.config.to_string().len()>65536){return Err("组件配置无效".into());} if c.metrics.as_ref().is_some_and(|m|m.len()>64||m.iter().any(|v|v.len()>80)){return Err("显示指标无效".into());} if c.x.is_some_and(|v|v>52000)||c.y.is_some_and(|v|v>52000){return Err("组件位置超出范围".into());} if c.width.is_some_and(|v| !(160..=1600).contains(&v)) || c.height.is_some_and(|v| !(120..=1200).contains(&v)) { return Err("组件尺寸超出范围".into()); } }
            for c in &b.cards{if c.id.is_empty()||c.id.len()>80||!cards.insert(&c.id)||c.plugin.is_empty()||c.plugin.len()>128||c.title.len()>120||c.row.as_ref().is_some_and(|r|r.len()>128)||c.view.is_empty()||c.view.len()>80||!["small","medium","large"].contains(&c.size.as_str()){return Err("组件配置无效".into());}}
        } Ok(())
    }
}
pub struct State { path:PathBuf, layout:Mutex<Layout>, details:Mutex<detail::Registry>, return_target:Mutex<Option<detail::ReturnTarget>>, compact:compact::Store, lifecycle:lifecycle::Store, passthrough:passthrough::Store, startup:startup::Recovery }
impl State {
    pub fn new(root:&std::path::Path)->Result<Self,String>{let path=root.join("plugin-canvas.json");let layout=match std::fs::read(&path){Ok(b)=>serde_json::from_slice::<Layout>(&b).map_err(|e|e.to_string())?,Err(e) if e.kind()==std::io::ErrorKind::NotFound=>Layout::default(),Err(e)=>return Err(e.to_string())};layout.validate()?;Ok(Self{path,layout:Mutex::new(layout),details:Mutex::new(detail::Registry::default()),return_target:Mutex::new(None),compact:compact::Store::new(root)?,lifecycle:lifecycle::Store::default(),passthrough:passthrough::Store::default(),startup:startup::Recovery::default()})}
    fn try_update(&self, change:impl FnOnce(&mut Layout)->Result<(),String>)->Result<(),String>{let mut layout=self.layout.lock().unwrap();let mut next=layout.clone();change(&mut next)?;next.validate()?;crate::storage::write_json_atomic(&self.path,&json!(next))?;*layout=next;Ok(())}
    fn update(&self, change:impl FnOnce(&mut Layout))->Result<(),String>{self.try_update(|layout|{change(layout);Ok(())})}
    #[cfg(test)]
    fn save(&self, next:Layout)->Result<(),String>{self.update(|layout|*layout=next)}
    fn save_from_canvas(&self,mut next:Layout)->Result<(),String>{
        self.try_update(|layout|{
            if (layout.layout_locked || layout.view_only) && layout.boards!=next.boards {return Err("布局已锁定，无法编辑组件或布局".into());}
            // Frontend snapshots may predate a native move or mode change.
            next.glass=layout.glass;
            next.glass_transparency=layout.glass_transparency;
            next.glass_appearance=layout.glass_appearance.clone();
            next.glass_style=layout.glass_style.clone();
            let owned=(layout.view_only,layout.layout_locked,layout.desktop,layout.window_position,layout.window_position_appkit);
            *layout=next;
            layout.view_only=owned.0;layout.layout_locked=owned.1;layout.desktop=owned.2;layout.window_position=owned.3;layout.window_position_appkit=owned.4;
            Ok(())
        })
    }
    fn save_presentation(&self,presentation:Presentation)->Result<(),String>{
        self.update(|layout|{layout.active=presentation.active;layout.pinned=presentation.pinned;})
    }
    fn return_to_source(&self,request:&detail::Request)->Result<(),String>{
        self.try_update(|layout|{
            detail::validate_source(layout,&request.board_id,&request.card_id,request.canvas_plugin())?;
            layout.active=request.board_id.clone();
            Ok(())
        })
    }
    fn prepare_open(&self,plugin:&str)->Result<bool,String>{
        let mut added=false;
        self.update(|layout|{
            if !layout.layout_locked && !layout.view_only && !plugin.is_empty() && !layout.boards.iter().any(|b|b.cards.iter().any(|c|c.plugin==plugin)) {
                let board=layout.boards.iter_mut().find(|b|b.id==layout.active).unwrap();
                if board.cards.len()<32{board.cards.push(Card{id:format!("widget-{}",chrono::Utc::now().timestamp_millis()),plugin:plugin.into(),title:String::new(),view:"widget".into(),size:"small".into(),row:None,width:None,height:None,break_before:false,x:None,y:None,metrics:None,config:Value::Null});added=true;}
            }
            layout.desktop=true;
        })?;
        Ok(added)
    }
    #[cfg(test)]
    fn remember_position(&self,position:(i32,i32))->Result<(),String>{
        if self.layout.lock().unwrap().window_position==Some(position){return Ok(());}
        self.update(|layout|layout.window_position=Some(position))
    }
    #[cfg(any(target_os="macos",test))]
    fn remember_appkit_position(&self,position:(f64,f64))->Result<(),String>{
        if self.layout.lock().unwrap().window_position_appkit==Some(position){return Ok(());}
        self.update(|layout|layout.window_position_appkit=Some(position))
    }
}
#[cfg(target_os="macos")]
fn native_window(window:&tauri::WebviewWindow)->Result<objc2::rc::Retained<objc2_app_kit::NSWindow>,String>{
    objc2::MainThreadMarker::new().ok_or("桌面组件窗口只能在主线程访问")?;
    // Release Tauri's dispatcher lock before AppKit can synchronously notify
    // observers. Keep the native window alive for the duration of the call.
    let raw=window.ns_window().map_err(|e|e.to_string())?;
    unsafe {objc2::rc::Retained::retain(raw.cast::<objc2_app_kit::NSWindow>())}
        .ok_or_else(||"桌面组件窗口已关闭".into())
}
#[cfg(target_os="macos")]
fn capture_canvas_position(window:&tauri::WebviewWindow) {
    let state=window.app_handle().state::<State>();
    if state.compact.busy_or_compact(){return;}
    if let Ok(native)=native_window(window){
        let frame=native.frame();
        let _=state.remember_appkit_position((frame.origin.x,frame.origin.y+frame.size.height));
    }
}
#[cfg(target_os="macos")]
fn restore_canvas_position(window:&tauri::WebviewWindow,layout:Layout)->Result<(),String>{
    let native=native_window(window)?;
    let mtm=objc2::MainThreadMarker::new().ok_or("窗口位置只能在主线程恢复")?;
    let screens=objc2_app_kit::NSScreen::screens(mtm);
    let frames:Vec<_>=screens.iter().map(|s|{let f=s.frame();(f.origin.x,f.origin.y,f.size.width,f.size.height)}).collect();
    let legacy_screens:Vec<_>=screens.iter().map(|s|{let f=s.frame();(f.origin.x,f.origin.y,f.size.width,f.size.height,s.backingScaleFactor())}).collect();
    let restored=layout.window_position_appkit.filter(|p|appkit_position_is_visible(*p,&frames))
        .or_else(||if layout.window_position_appkit.is_none(){layout.window_position.and_then(|p|legacy_appkit_position(p,core_graphics::display::CGDisplay::main().pixels_high() as f64,&legacy_screens))}else{None});
    if let Some((x,y))=restored {
        native.setFrameTopLeftPoint(objc2_foundation::NSPoint::new(x,y));
    } else if layout.window_position_appkit.is_some()||layout.window_position.is_some() {
        if let Some(screen)=screens.firstObject(){
            let bounds=screen.visibleFrame();let size=native.frame().size;
            native.setFrameTopLeftPoint(objc2_foundation::NSPoint::new(bounds.origin.x+((bounds.size.width-size.width)/2.).max(0.),bounds.origin.y+bounds.size.height-((bounds.size.height-size.height)/2.).max(0.)));
        }
    }
    // Seed the full-window geometry before compact restoration and before showing.
    let frame=native.frame();
    window.app_handle().state::<State>().remember_appkit_position((frame.origin.x,frame.origin.y+frame.size.height))
}
pub fn open(app:&tauri::AppHandle,plugin:&str)->Result<(),String>{
    open_with_source(app,plugin,None)
}

fn set_visible_on_main(app: &tauri::AppHandle, enabled: bool) -> Result<Value, String> {
    let state = app.state::<State>();
    state.startup.cancel();
    let restore_on_startup = state.layout.lock().unwrap().desktop;
    let result = if enabled {
        if let Some(window) = app.get_webview_window("plugin-canvas") {
            if window.is_minimized().map_err(|error| error.to_string())? {
                window.unminimize().map_err(|error| error.to_string())?;
            }
        }
        open_on_main(app, "", None, true)
    } else {
        if restore_on_startup {
            state.update(|layout| layout.desktop = false)?;
        }
        match app.get_webview_window("plugin-canvas") {
            Some(window) => window.hide().map_err(|error| error.to_string()).map(|()| {
                lifecycle::sample(app, &window);
            }),
            None => Ok(()),
        }
    };
    if let Err(error) = result {
        let changed = state.layout.lock().unwrap().desktop != restore_on_startup;
        if changed {
            if let Err(rollback) = state.update(|layout| layout.desktop = restore_on_startup) {
                return Err(format!("{error}；恢复组件设置失败：{rollback}"));
            }
        }
        return Err(error);
    }
    Ok(json!({"visible": lifecycle::visible(app)?}))
}

fn open_with_source(app:&tauri::AppHandle,plugin:&str,source:Option<detail::ReturnTarget>)->Result<(),String>{
    app.state::<State>().startup.cancel();
    let plugin=plugin.to_string();
    compact::on_main(app,move|app|open_on_main(app,&plugin,source,true))
}
/// 桌面组件仅停留在普通桌面 Space：禁止进入全屏，也不作为全屏辅助窗口跟随切入全屏页。
#[cfg(target_os="macos")]
fn canvas_space_behavior()->objc2_app_kit::NSWindowCollectionBehavior{
    use objc2_app_kit::NSWindowCollectionBehavior as Behavior;
    Behavior::Managed | Behavior::Stationary | Behavior::FullScreenNone
}

#[cfg(target_os="macos")]
fn apply_canvas_space_behavior(window:&tauri::WebviewWindow)->Result<(),String>{
    let native=native_window(window)?;
    let behavior=canvas_space_behavior();
    if native.collectionBehavior()!=behavior{
        native.setCollectionBehavior(behavior);
    }
    Ok(())
}

fn present(window:&tauri::WebviewWindow,focus:bool)->Result<(),String>{
    #[cfg(target_os="macos")]
    apply_canvas_space_behavior(window)?;
    if focus {passthrough::reset(window.app_handle(),window);window.show().map_err(|e|e.to_string())?;return window.set_focus().map_err(|e|e.to_string());}
    #[cfg(target_os="macos")]
    {
        // Tao's show() makes the window key. Startup recovery must not take
        // keyboard ownership or bring the user back from another Space.
        native_window(window)?.orderBack(None);
        Ok(())
    }
    #[cfg(not(target_os="macos"))]
    window.show().map_err(|e|e.to_string())
}
fn open_on_main(app:&tauri::AppHandle,plugin:&str,source:Option<detail::ReturnTarget>,focus:bool)->Result<(),String>{
    // During login a screen can be temporarily absent. Retry before creating
    // and destroying a hidden webview or changing the stored canvas layout.
    compact::ensure_display_available(app)?;
    let state=app.state::<State>();let added=state.prepare_open(plugin)?;
    if source.is_some() && state.compact.presentation(&state.layout.lock().unwrap()).collapsed {
        compact::action(app,"plugin-canvas","setCompact",json!({"collapsed":false}))?;
    }
    if let Some(target)=&source {*state.return_target.lock().unwrap()=Some(target.clone());}
    let layout=state.layout.lock().unwrap().clone();
    let source_url=source.as_ref().map(|target|format!("plugin-canvas.html?{}",url::form_urlencoded::Serializer::new(String::new()).append_pair("boardId",&target.board_id).append_pair("cardId",&target.card_id).append_pair("returnPlugin",&target.plugin).append_pair("returnRequestId",&target.request_id).append_pair("returnInvalid",if target.invalid{"1"}else{"0"}).finish()));
    if let Some(w)=app.get_webview_window("plugin-canvas"){
        compact::record_window(app,&w);
        compact::restore_window(app,&w,None)?;
        if added{w.eval("location.reload()").map_err(|e|e.to_string())?;}
        if let Some(target)=&source {
            let value=json!(target);
            // Store a pending target before dispatch, so an in-flight page startup
            // can recover it when its React listener is not attached yet.
            w.eval(&format!("window.__flowhubCanvasReturn={value};window.dispatchEvent(new CustomEvent('flowhub:canvas-return',{{detail:{value}}}))")).map_err(|e|e.to_string())?;
        }
        present(&w,focus)?;lifecycle::sample(app,&w);return Ok(());
    }
    let w=WebviewWindowBuilder::new(app,"plugin-canvas",WebviewUrl::App(source_url.unwrap_or_else(||"plugin-canvas.html".into()).into())).title("FlowHub · 桌面组件").transparent(true).decorations(false).shadow(false).visible(false).inner_size(1040.,720.).min_inner_size(360.,200.).always_on_top(layout.pinned).build().map_err(|e|e.to_string())?;
    #[cfg(target_os="macos")]
    if let Err(error)=apply_canvas_space_behavior(&w){compact::window_destroyed(app);let _=w.destroy();return Err(error);}
    if let Err(error)=compact::restore_window(app,&w,Some(layout)) {compact::window_destroyed(app);let _=w.destroy();return Err(error);}
    compact::install_menu(&w);
    let lifecycle_epoch=match lifecycle::install(app,&w) {Ok(epoch)=>epoch,Err(error)=>{compact::window_destroyed(app);let _=w.destroy();return Err(error);}};
    passthrough::install(app,lifecycle_epoch);
    let handle=app.clone();let sampled_window=w.clone();w.on_window_event(move|event|{
        let state=handle.state::<State>();
        match event {
            tauri::WindowEvent::Moved(_)|tauri::WindowEvent::Resized(_)|tauri::WindowEvent::ScaleFactorChanged{..}=>{
                let _recorded=compact::record_window(&handle,&sampled_window);
                #[cfg(target_os="macos")]
                if _recorded {capture_canvas_position(&sampled_window);}
                lifecycle::sample_epoch(&handle,&sampled_window,lifecycle_epoch);}
            tauri::WindowEvent::Focused(focused)=>{
                if *focused {state.compact.user_control();}
                lifecycle::sample_epoch(&handle,&sampled_window,lifecycle_epoch);}
            tauri::WindowEvent::CloseRequested{..}=>{state.startup.cancel();crate::diagnostics::record_event(&handle,"canvas_close_requested",json!({}));let _=state.update(|layout|layout.desktop=false);}
            tauri::WindowEvent::Destroyed=>{crate::diagnostics::record_event(&handle,"canvas_window_destroyed",json!({}));passthrough::destroy(&handle,lifecycle_epoch);if lifecycle::destroy(&handle,lifecycle_epoch){compact::window_destroyed(&handle);}}
            _=>{}
        }
    });
    if let Err(error)=compact::watch_displays(app) {passthrough::destroy(app,lifecycle_epoch);lifecycle::destroy(app,lifecycle_epoch);compact::window_destroyed(app);let _=w.destroy();return Err(error);}
    if let Err(error)=present(&w,focus){passthrough::destroy(app,lifecycle_epoch);lifecycle::destroy(app,lifecycle_epoch);compact::window_destroyed(app);let _=w.destroy();return Err(error);}
    lifecycle::sample_epoch(app,&w,lifecycle_epoch);
    Ok(())
}
pub fn restore(app:&tauri::AppHandle){
    let state=app.state::<State>();if !state.layout.lock().unwrap().desktop{return;}
    let ticket=state.startup.start();let app=app.clone();
    tauri::async_runtime::spawn(async move {
        let outcome=startup::recover(|attempt|{
            let app=app.clone();async move {
                let result=compact::on_main(&app,move|app|{
                    let state=app.state::<State>();
                    if !state.startup.current(ticket,state.layout.lock().unwrap().desktop){return Ok(startup::Attempt::Cancelled);}
                    match open_on_main(app,"",None,false){
                        Ok(())=>{crate::diagnostics::record_event(app,"canvas_restore_succeeded",json!({"attempt":attempt}));Ok(startup::Attempt::Ready)}
                        Err(error)=>{crate::diagnostics::record_event(app,"canvas_restore_failed",json!({"attempt":attempt,"error":error}));Ok(startup::Attempt::Failed)}
                    }
                });
                result.unwrap_or_else(|error|{crate::diagnostics::record_event(&app,"canvas_restore_dispatch_failed",json!({"attempt":attempt,"error":error}));startup::Attempt::Failed})
            }
        }).await;
        if outcome==startup::Outcome::Exhausted {crate::diagnostics::record_event(&app,"canvas_restore_exhausted",json!({"attempts":4}));}
    });
}
fn sync_glass_preference(app: &tauri::AppHandle) {
    let (enabled, transparency) = glass_preference(app);
    #[cfg(target_os="macos")]
    crate::macos::material::preference_changed(app);
    let script = format!("window.dispatchEvent(new CustomEvent('flowhub:detail-material',{{detail:{{enabled:{enabled},transparency:{transparency}}}}}))");
    for (label, window) in app.webview_windows() {
        if label.starts_with("widget-detail-") { let _ = window.eval(&script); }
    }
}

#[tauri::command]
pub async fn plugin_canvas_api(window:tauri::WebviewWindow,app:tauri::AppHandle,action:String,payload:Value)->Result<Value,String>{
    if action=="switchHistory" {
        let state=app.state::<State>();
        let mut request=state.details.lock().unwrap().get(window.label())?.request.clone();
        let title=|id:&str| match id {
            "system:cpu"=>Some("整机 CPU"),"system:memory"=>Some("物理内存"),
            "system:swap"=>Some("交换空间"),"system:startup-disk"=>Some("启动盘"),_=>None,
        };
        if request.plugin!="resource-monitor" || request.config["selection"]["groupId"].as_str().and_then(title).is_none() {
            return Err("仅整机历史详情可切换指标".into());
        }
        let id=payload["groupId"].as_str().ok_or("整机历史指标无效")?;
        request.title=title(id).ok_or("整机历史指标无效")?.into();
        request.config["selection"]=json!({"groupId":id});
        request.validate(&state.layout.lock().unwrap())?;
        open_detail(app,request).await?;
        return Ok(Value::Null);
    }
    if action=="detailContext" {
        let state=app.state::<State>();
        let entry=state.details.lock().unwrap().get(window.label())?.clone();
        let id=&entry.request.plugin;
        let definition=app.state::<crate::plugin::runtime::Runtime>().widget(&id)?;
        let loaded=app.state::<crate::plugin::runtime::Runtime>().loaded_at(id).unwrap_or_default();
        let mut result=json!({"plugin":id,"url":format!("flowhub-plugin://{}/{}?v={}",id,definition.detail,loaded),"context":entry.context,"revision":entry.revision,"contentRevision":entry.content_revision,"source":{"boardId":entry.request.board_id,"cardId":entry.request.card_id}});
        if entry.request.returns_to_overview(){result["returnToOverview"]=json!(true);}
        let layout=state.layout.lock().unwrap();
        let resolved_appearance={
            #[cfg(target_os="macos")]
            {crate::macos::material::resolve_widget_appearance(&layout.glass_appearance)}
            #[cfg(not(target_os="macos"))]
            {"follow"}
        };
        result["material"]=json!({"enabled":layout.glass,"transparency":layout.glass_transparency,"appearance":layout.glass_appearance,"resolvedAppearance":resolved_appearance});
        return Ok(result);
    }
    if action=="detailReturn" || action=="detailClose" {
        let state=app.state::<State>();
        let entry=state.details.lock().unwrap().get(window.label())?.clone();
        if action=="detailReturn" {
            match entry.request.native_source {
                Some(detail::NativeSource::LocalOverview) if entry.request.returns_to_overview() => crate::local_overview::show(&app).await?,
                Some(detail::NativeSource::ScriptObserver) => open(&app,"")?,
                _ => {
                    let valid=detail::validate_source(&state.layout.lock().unwrap(),&entry.request.board_id,&entry.request.card_id,entry.request.canvas_plugin()).is_ok();
                    if valid {state.return_to_source(&entry.request)?;}
                    let target=state.details.lock().unwrap().return_target(&entry.request,!valid);
                    open_with_source(&app,"",Some(target))?;
                }
            }
        }
        window.close().map_err(|e|e.to_string())?;
        return Ok(Value::Null);
    }
    if !["settings","plugin-canvas"].contains(&window.label()){return Err("画布来源无效".into());}
    if action=="setVisible" {
        if window.label()!="settings" {return Err("仅可从设置切换桌面组件显示状态".into());}
        let enabled=payload["enabled"].as_bool().ok_or("显示状态无效")?;
        return compact::on_main(&app,move|app|set_visible_on_main(app,enabled));
    }
    if action=="lifecycle" {return Ok(json!({"lifecycle":lifecycle::read(&app,&window)?}));}
    if action=="interactiveRegions" {
        if window.label()!="plugin-canvas" {return Err("仅桌面组件可更新交互区域".into());}
        let next:passthrough::InteractiveState=serde_json::from_value(payload).map_err(|e|e.to_string())?;
        passthrough::update(&app,&window,next)?;
        return Ok(Value::Null);
    }
    #[cfg(target_os="macos")]
    if action=="glassRegions" {
        if window.label()!="plugin-canvas" {return Err("仅桌面组件可更新材质区域".into());}
        let panes:Vec<crate::macos::material::Pane>=serde_json::from_value(payload).map_err(|e|e.to_string())?;
        return compact::on_main(&app,move|app|{
            let (glass,transparency)=glass_preference(app);
            let (appearance,style)={
                let state=app.state::<State>();
                let layout=state.layout.lock().unwrap();
                (layout.glass_appearance.clone(),layout.glass_style.clone())
            };
            crate::macos::material::set_widget_style(&style);
            crate::macos::material::set_widget_appearance(&appearance);
            let enabled=glass && !crate::macos::material::needs_solid_background();
            crate::macos::material::sync_regions(&window,if enabled {&panes} else {&[]},transparency)?;
            Ok(json!(enabled))
        });
    }
    if ["configureCompact","setCompact","snapCompact"].contains(&action.as_str()) {
        let origin=window.label().to_string();
        return compact::on_main(&app,move|app|compact::action(app,&origin,&action,payload).map(|presentation|json!({"presentation":presentation})));
    }
    if action=="compactMenu" {
        let origin=window.label().to_string();
        return compact::on_main(&app,move|app|compact::popup(app,&origin).map(|presentation|json!({"presentation":presentation})));
    }
    if action=="cursor" {
        return canvas_cursor(&window).await;
    }
    let state=app.state::<State>();
    if action=="save"{
        if payload.get("boards").is_some(){let next:Layout=serde_json::from_value(payload).map_err(|e|e.to_string())?;state.save_from_canvas(next)?;}
        else {let presentation:Presentation=serde_json::from_value(payload).map_err(|e|e.to_string())?;state.save_presentation(presentation)?;}
        // The atomic file write already succeeded. Failure of a window effect
        // must not cause the next canvas transaction to undo the saved layout.
        let pinned = state.layout.lock().unwrap().pinned;
        if let Some(w) = app.get_webview_window("plugin-canvas") {
            if let Err(err) = w.set_always_on_top(pinned) {
                return Ok(json!({"warning": format!("布局已保存，但窗口置顶状态未更新：{err}")}));
            }
        }
    }
    else if action=="setGlassTransparency" {
        let value=payload["value"].as_u64().filter(|n|*n<=90).ok_or("背景透明度应在 0% 到 90% 之间")? as u8;
        let other=if window.label()=="settings" {"plugin-canvas"} else {"settings"};
        return compact::on_main(&app, move |app| {
            app.state::<State>().update(|layout|layout.glass_transparency=value)?;
            #[cfg(target_os="macos")]
            crate::macos::material::set_transparency(value);
            sync_glass_preference(&app);
            if let Some(target)=app.get_webview_window(other) {
                let _=target.eval(&format!("window.dispatchEvent(new CustomEvent('flowhub:canvas-transparency',{{detail:{value}}}))"));
            }
            Ok(json!(value))
        });
    }
    else if action=="setGlassAppearance" {
        let mode=payload["value"].as_str().filter(|v|valid_glass_appearance(v)).ok_or("小组件玻璃外观模式无效")?.to_string();
        return compact::on_main(&app, move |app| {
            app.state::<State>().update(|layout|layout.glass_appearance=mode.clone())?;
            let resolved={
                #[cfg(target_os="macos")]
                {crate::macos::material::set_widget_appearance(&mode)}
                #[cfg(not(target_os="macos"))]
                {"follow"}
            };
            let detail=json!({"mode":mode,"resolved":resolved}).to_string();
            for label in ["plugin-canvas","settings"] {
                if let Some(target)=app.get_webview_window(label) {
                    let _=target.eval(&format!("window.dispatchEvent(new CustomEvent('flowhub:canvas-appearance',{{detail:{detail}}}))"));
                }
            }
            Ok(json!({"mode":mode,"resolved":resolved}))
        });
    }
    else if action=="setGlassStyle" {
        let mode=payload["value"].as_str().filter(|v|valid_glass_style(v)).ok_or("小组件玻璃风格无效")?.to_string();
        return compact::on_main(&app, move |app| {
            app.state::<State>().update(|layout|layout.glass_style=mode.clone())?;
            #[cfg(target_os="macos")]
            crate::macos::material::set_widget_style(&mode);
            let detail=json!(mode).to_string();
            for label in ["plugin-canvas","settings"] {
                if let Some(target)=app.get_webview_window(label) {
                    let _=target.eval(&format!("window.dispatchEvent(new CustomEvent('flowhub:canvas-style',{{detail:{detail}}}))"));
                }
            }
            Ok(json!(mode))
        });
    }
    else if action=="setGlass" {
        let enabled=payload["enabled"].as_bool().ok_or("桌面材质无效")?;
        state.update(|layout|layout.glass=enabled)?;
        sync_glass_preference(&app);
        for label in ["plugin-canvas","settings"] {
            if label!=window.label() {
                if let Some(w)=app.get_webview_window(label) {let _=w.eval(&format!("window.dispatchEvent(new CustomEvent('flowhub:canvas-glass',{{detail:{enabled}}}))"));}
            }
        }
    }
    else if action=="setViewOnly" {
        let enabled=payload["enabled"].as_bool().ok_or("交互模式无效")?;
        state.update(|layout|layout.view_only=enabled)?;
        for label in ["plugin-canvas","settings"] {
            if label!=window.label() {
                if let Some(w)=app.get_webview_window(label) {let _=w.eval(&format!("window.dispatchEvent(new CustomEvent('flowhub:canvas-view-only',{{detail:{enabled}}}))"));}
            }
        }
    }
    else if action=="setLayoutLocked" {
        let enabled=payload["enabled"].as_bool().ok_or("布局锁定模式无效")?;
        state.update(|layout|layout.layout_locked=enabled)?;
        for label in ["plugin-canvas","settings"] {
            if label!=window.label() {
                if let Some(w)=app.get_webview_window(label) {let _=w.eval(&format!("window.dispatchEvent(new CustomEvent('flowhub:canvas-layout-locked',{{detail:{enabled}}}))"));}
            }
        }
    }
    else if action=="settings" {if window.label()!="plugin-canvas" {return Err("仅可从桌面组件打开设置".into());}crate::open_canvas_settings(app.clone())?;}
    else if action=="detail" {
        if window.label()!="plugin-canvas" {return Err("仅可从桌面组件打开详情".into());}
        let request:detail::Request=serde_json::from_value(payload).map_err(|e|e.to_string())?;
        request.validate(&state.layout.lock().unwrap())?;
        open_detail(app.clone(),request).await?;
    }
    else if action=="open" {open(&app,"")?;}
    else if action=="fit" {let width=payload["width"].as_f64().filter(|v|v.is_finite()).ok_or("窗口宽度无效")?;let height=payload["height"].as_f64().filter(|v|v.is_finite()).ok_or("窗口高度无效")?;let target=window.clone();compact::on_main(&app,move|app|compact::fit_full(app,&target,width,height))?;}
    else if action=="hide" {if window.label()!="plugin-canvas"{return Err("仅可隐藏桌面组件".into());}state.startup.cancel();crate::diagnostics::record_event(&app,"canvas_hide_requested",json!({"source":"canvas-api"}));let target=window.clone();compact::on_main(&app,move|app|{app.state::<State>().update(|layout|layout.desktop=true)?;target.hide().map_err(|e|e.to_string())?;lifecycle::sample(app,&target);Ok(())})?;}
    else if action=="drag" {let target=window.clone();compact::on_main(&app,move|app|{if target.label()=="plugin-canvas"{compact::prepare_drag(app,&target)?;}target.start_dragging().map_err(|e|e.to_string())})?;}
    else if action=="recenter" {if window.label()!="plugin-canvas"{return Err("仅可调整桌面组件窗口".into());}let target=window.clone();compact::on_main(&app,move|app|compact::recenter_window(app,&target))?;}
    else if action=="close" {state.startup.cancel();window.close().map_err(|e|e.to_string())?;}
    else if action!="get" {return Err("未知画布操作".into());}
    let mut sources:Vec<_>=app.state::<crate::plugin::runtime::Runtime>().widget_plugins().into_iter().map(|(id,title)|json!({"lastLoadedAt":app.state::<crate::plugin::runtime::Runtime>().loaded_at(&id),"snapshot":app.state::<crate::plugin::status::State>().snapshot(&id),"widget":app.state::<crate::plugin::runtime::Runtime>().widget(&id).ok(),"id":id,"title":title})).collect();
    sources.insert(0,json!({"id":crate::local_overview::CARD_ID,"title":"本机概览","builtin":"local-overview"}));
    let return_target=if action=="get" && window.label()=="plugin-canvas" {state.return_target.lock().unwrap().take()}else{None};
    let layout=state.layout.lock().unwrap().clone();let presentation=state.compact.presentation(&layout);
    let mut result=json!({"layout":layout,"sources":sources,"returnTarget":return_target,"presentation":presentation,"windowGeometryRestored":state.compact.window_geometry_restored()});
    if action=="get" && window.label()=="plugin-canvas" {result["lifecycle"]=json!(lifecycle::read(&app,&window)?);}
    if action=="get" && window.label()=="settings" {result["visible"]=json!(compact::on_main(&app,lifecycle::visible)?);}
    Ok(result)
}
#[cfg(test)]mod tests{use super::*;#[test]fn layouts_validate_and_persist(){let root=std::env::temp_dir().join(format!("canvas-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));std::fs::create_dir_all(&root).unwrap();let s=State::new(&root).unwrap();let mut l=Layout::default();l.boards[0].cards.push(Card{id:"a".into(),plugin:"example".into(),title:"CPU".into(),view:"overview".into(),size:"large".into(),row:None,width:None,height:None,break_before:false,x:None,y:None,metrics:None,config:Value::Null});l.boards[0].cards[0].width=Some(413);l.boards[0].cards[0].height=Some(257);s.save(l.clone()).unwrap();assert_eq!(State::new(&root).unwrap().layout.lock().unwrap().boards[0].cards[0].width,Some(413));let mut invalid=l.clone();invalid.boards[0].cards[0].width=Some(0);assert!(s.save(invalid).is_err());assert_eq!(State::new(&root).unwrap().layout.lock().unwrap().boards[0].cards[0].size,"large");l.boards.push(l.boards[0].clone());assert!(s.save(l).is_err());std::fs::remove_dir_all(root).unwrap();}}
#[cfg(test)]
#[test]
fn legacy_cards_and_plugin_defined_config_survive_roundtrip(){
    let old=json!({"boards":[{"id":"default","title":"已有布局","cards":[{"id":"card","plugin":"machines","title":"服务器","view":"machine","size":"small","row":"host-a","metrics":["cpu","rx"],"width":201,"height":139,"x":211,"y":0}]}],"active":"default","pinned":true});
    let mut layout:Layout=serde_json::from_value(old).unwrap();
    layout.validate().unwrap();
    let card=&mut layout.boards[0].cards[0];
    assert!(card.config.is_null());assert_eq!(card.row.as_deref(),Some("host-a"));
    card.config=json!({"customPluginField":{"nested":["arbitrary-metric"]}});
    layout.validate().unwrap();
    let restored:Layout=serde_json::from_value(json!(layout)).unwrap();
    let card=&restored.boards[0].cards[0];
    assert_eq!((card.width,card.height,card.x),(Some(201),Some(139),Some(211)));
    assert_eq!(card.config["customPluginField"]["nested"][0],"arbitrary-metric");
}
#[cfg(test)]
#[test]
fn view_only_and_glass_default_off_and_survive_canvas_layout_saves(){
    let old=json!({"boards":[{"id":"default","title":"我的工作台","cards":[]}],"active":"default","pinned":false});
    let legacy:Layout=serde_json::from_value(old).unwrap();
    assert!(!legacy.view_only);
    assert!(!legacy.glass);
    assert_eq!(legacy.glass_transparency,30);
    let root=std::env::temp_dir().join(format!("canvas-view-only-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));
    std::fs::create_dir_all(&root).unwrap();
    let state=State::new(&root).unwrap();
    assert!(state.update(|layout|layout.glass_transparency=91).is_err());
    state.update(|layout|{layout.view_only=true;layout.glass=true;layout.glass_transparency=84;}).unwrap();
    state.save_from_canvas(legacy).unwrap();
    let persisted=State::new(&root).unwrap();
    let saved=persisted.layout.lock().unwrap();
    assert!(saved.view_only);
    assert!(saved.glass);
    assert_eq!(saved.glass_transparency,84);
    assert_eq!(serde_json::to_value(&*saved).unwrap()["viewOnly"],true);
    drop(saved);
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(test)]
#[test]
fn window_position_survives_restart_and_stale_frontend_saves(){
    let root=std::env::temp_dir().join(format!("canvas-position-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));
    std::fs::create_dir_all(&root).unwrap();
    let state=State::new(&root).unwrap();
    state.update(|layout|{layout.desktop=true;layout.view_only=true;}).unwrap();
    state.remember_position((-600,180)).unwrap();
    let mut stale=Layout::default();stale.window_position=Some((0,0));
    state.save_from_canvas(stale).unwrap();
    let restarted=State::new(&root).unwrap();
    let saved=restarted.layout.lock().unwrap();
    assert_eq!(saved.window_position,Some((-600,180)));
    assert!(saved.desktop);assert!(saved.view_only);
    assert_eq!(serde_json::to_value(&*saved).unwrap()["windowPosition"],json!([-600,180]));
    drop(saved);std::fs::remove_dir_all(root).unwrap();
}

#[cfg(test)]
#[test]
fn window_position_accepts_negative_monitor_origins_but_rejects_disconnected_displays(){
    let monitors=[(-1920,0,1920,1080),(0,0,1920,1080)];
    assert!(position_is_visible((-600,180),&monitors));
    assert!(position_is_visible((200,100),&monitors));
    assert!(position_is_visible((1840,1000),&monitors));
    assert!(!position_is_visible((3600,200),&monitors));
    assert!(!position_is_visible((1850,100),&monitors));
    assert!(!position_is_visible((0,1040),&monitors));
    assert!(!position_is_visible((i32::MAX,i32::MAX),&monitors));
}

#[cfg(test)]
#[test]
fn appkit_positions_and_legacy_migration_handle_mixed_scale_screens(){
    // Actual arrangement: a 2x MacBook and a 1x display above it.
    let screens=[(0.,0.,1512.,982.,2.),(-202.,982.,1920.,1080.,1.)];
    let frames:Vec<_>=screens.iter().map(|&(x,y,w,h,_)|(x,y,w,h)).collect();
    assert_eq!(legacy_appkit_position((472,-920),982.,&screens),Some((472.,1902.)));
    assert_eq!(legacy_appkit_position((400,200),982.,&screens),Some((200.,882.)));
    assert!(appkit_position_is_visible((472.,1902.),&frames));
    assert!(!appkit_position_is_visible((472.,1902.),&frames[..1]));
    assert!(!appkit_position_is_visible((f64::NAN,1902.),&frames));
    assert_eq!(legacy_appkit_position((9000,9000),982.,&screens),None);
    let left=[(0.,0.,1512.,982.,2.),(-1920.,0.,1920.,1080.,1.)];
    assert_eq!(legacy_appkit_position((-600,182),982.,&left),Some((-600.,800.)));
}

#[cfg(test)]
#[test]
fn appkit_window_position_survives_restart_and_stale_frontend_saves(){
    let root=std::env::temp_dir().join(format!("canvas-appkit-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));
    std::fs::create_dir_all(&root).unwrap();
    let state=State::new(&root).unwrap();
    state.remember_appkit_position((472.5,1902.)).unwrap();
    let mut stale=Layout::default();stale.window_position_appkit=Some((0.,900.));
    state.save_from_canvas(stale).unwrap();
    let restarted=State::new(&root).unwrap();
    assert_eq!(restarted.layout.lock().unwrap().window_position_appkit,Some((472.5,1902.)));
    assert_eq!(serde_json::to_value(&*restarted.layout.lock().unwrap()).unwrap()["windowPositionAppKit"],json!([472.5,1902.]));
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(test)]
#[test]
fn layout_lock_defaults_off_persists_and_preserves_native_modes(){
    let old=json!({"boards":[{"id":"default","title":"旧布局","cards":[]}],"active":"default","pinned":false});
    let legacy:Layout=serde_json::from_value(old).unwrap();
    assert!(!legacy.layout_locked);
    let root=std::env::temp_dir().join(format!("canvas-lock-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));
    std::fs::create_dir_all(&root).unwrap();
    let state=State::new(&root).unwrap();state.save(legacy.clone()).unwrap();
    state.update(|layout|{layout.layout_locked=true;layout.view_only=true;}).unwrap();
    state.save_from_canvas(legacy).unwrap();
    let restarted=State::new(&root).unwrap();
    assert!(restarted.layout.lock().unwrap().layout_locked);
    assert!(restarted.layout.lock().unwrap().view_only);
    assert_eq!(json!(&*restarted.layout.lock().unwrap())["layoutLocked"],true);
    let mut stale=restarted.layout.lock().unwrap().clone();
    state.update(|layout|{layout.layout_locked=false;layout.view_only=false;}).unwrap();
    stale.pinned=true;state.save_from_canvas(stale).unwrap();
    let saved=state.layout.lock().unwrap();
    assert!(!saved.layout_locked);assert!(!saved.view_only);assert!(saved.pinned);
    drop(saved);std::fs::remove_dir_all(root).unwrap();
}

#[cfg(test)]
#[test]
fn locked_layout_rejects_stale_board_edits_but_accepts_presentation_changes(){
    let root=std::env::temp_dir().join(format!("canvas-lock-saves-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));
    std::fs::create_dir_all(&root).unwrap();let state=State::new(&root).unwrap();
    assert!(state.prepare_open("machines").unwrap());
    state.update(|layout|{
        layout.boards.push(Board{id:"second".into(),title:"第二布局".into(),cards:vec![]});
        layout.layout_locked=true;
    }).unwrap();
    let original=state.layout.lock().unwrap().clone();
    let mut edits=vec![];
    let mut renamed=original.clone();renamed.boards[0].title="改名".into();edits.push(renamed);
    let mut resized=original.clone();resized.boards[0].cards[0].width=Some(400);edits.push(resized);
    let mut moved=original.clone();moved.boards[0].cards[0].x=Some(200);edits.push(moved);
    let mut configured=original.clone();configured.boards[0].cards[0].config=json!({"filter":"changed"});edits.push(configured);
    let mut removed=original.clone();removed.boards[0].cards.clear();edits.push(removed);
    let mut removed_board=original.clone();removed_board.boards.pop();edits.push(removed_board);
    for mut edited in edits {
        edited.layout_locked=false;
        assert!(state.save_from_canvas(edited).is_err());
        assert!(state.layout.lock().unwrap().boards==original.boards);
    }
    let partial:Presentation=serde_json::from_value(json!({"active":"second","pinned":true})).unwrap();
    state.save_presentation(partial).unwrap();
    let saved=state.layout.lock().unwrap();assert_eq!(saved.active,"second");assert!(saved.pinned);assert!(saved.layout_locked);
    // Presentation writes never normalize absent dimensions in legacy cards.
    assert_eq!(saved.boards[0].cards[0].width,None);drop(saved);
    assert!(serde_json::from_value::<Presentation>(json!({"active":"second","pinned":false,"layoutLocked":false})).is_err());
    assert!(state.save_presentation(Presentation{active:"missing".into(),pinned:false}).is_err());
    state.update(|layout|layout.layout_locked=false).unwrap();
    state.save_presentation(Presentation{active:"default".into(),pinned:false}).unwrap();
    assert!(!state.layout.lock().unwrap().layout_locked);
    assert!(State::new(&root).unwrap().layout.lock().unwrap().boards==original.boards);
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(test)]
#[test]
fn opening_a_plugin_cannot_add_widgets_or_overwrite_modes_while_locked(){
    let root=std::env::temp_dir().join(format!("canvas-lock-open-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));
    std::fs::create_dir_all(&root).unwrap();let state=State::new(&root).unwrap();
    state.update(|layout|layout.layout_locked=true).unwrap();
    assert!(!state.prepare_open("machines").unwrap());
    let saved=state.layout.lock().unwrap();assert!(saved.layout_locked);assert!(saved.desktop);assert!(saved.boards[0].cards.is_empty());drop(saved);
    state.update(|layout|{layout.layout_locked=false;layout.view_only=true;}).unwrap();
    assert!(!state.prepare_open("machines").unwrap());
    assert!(state.layout.lock().unwrap().view_only);
    state.update(|layout|layout.view_only=false).unwrap();
    assert!(state.prepare_open("machines").unwrap());
    assert!(!state.prepare_open("machines").unwrap());
    assert_eq!(state.layout.lock().unwrap().boards[0].cards.len(),1);
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(test)]
#[test]
fn detail_sources_validate_and_return_without_editing_locked_layouts(){
    let root=std::env::temp_dir().join(format!("canvas-detail-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));
    std::fs::create_dir_all(&root).unwrap();let state=State::new(&root).unwrap();
    state.prepare_open("machines").unwrap();
    state.update(|layout|{
        layout.boards.push(Board{id:"other".into(),title:"其他布局".into(),cards:vec![]});
        layout.active="other".into();layout.layout_locked=true;layout.view_only=true;layout.pinned=true;
    }).unwrap();
    let original=state.layout.lock().unwrap().clone();
    let request:detail::Request=serde_json::from_value(json!({"plugin":"machines","boardId":"default","cardId":original.boards[0].cards[0].id,"config":{},"title":"服务器"})).unwrap();
    request.validate(&original).unwrap();
    let mut invalid=request.clone();invalid.plugin="other".into();assert!(invalid.validate(&original).is_err());
    invalid=request.clone();invalid.board_id="other".into();assert!(invalid.validate(&original).is_err());
    invalid=request.clone();invalid.card_id="missing".into();assert!(state.return_to_source(&invalid).is_err());
    assert_eq!(state.layout.lock().unwrap().active,"other");
    state.return_to_source(&request).unwrap();
    let saved=state.layout.lock().unwrap().clone();
    assert_eq!(saved.active,"default");assert!(saved.boards==original.boards);
    assert!(saved.layout_locked);assert!(saved.view_only);assert!(saved.pinned);
    assert_eq!(State::new(&root).unwrap().layout.lock().unwrap().active,"default");
    state.update(|layout|layout.boards[0].cards[0].plugin="replacement".into()).unwrap();
    assert!(state.return_to_source(&request).is_err());
    state.update(|layout|layout.boards[0].cards.clear()).unwrap();
    assert!(state.return_to_source(&request).is_err());
    std::fs::remove_dir_all(root).unwrap();
}

/// 供插件管理 CLI 按插件 ID 在后台打开或更新其详情窗口（默认不抢焦点）。
pub(crate) async fn open_plugin_detail(
    app: tauri::AppHandle,
    id: String,
    title: String,
) -> Result<(), String> {
    open_detail_with_focus(
        app,
        detail::Request {
            plugin: id,
            native_source: None,
            board_id: String::new(),
            card_id: String::new(),
            config: json!({}),
            title,
        },
        false,
    )
    .await
}

async fn open_detail(app:tauri::AppHandle,request:detail::Request)->Result<(),String>{
    open_detail_with_focus(app, request, true).await
}

async fn open_detail_with_focus(app:tauri::AppHandle,request:detail::Request,focus:bool)->Result<(),String>{
    let state=app.state::<State>();
        let definition=app.state::<crate::plugin::runtime::Runtime>().widget(&request.plugin)?;
        if definition.detail.trim().is_empty(){return Err("插件不支持详情".into());}
        let snapshot=app.state::<crate::plugin::status::State>().snapshot(&request.plugin).unwrap_or(Value::Null);
        let reservation=state.details.lock().unwrap().reserve(request,snapshot);
        let (label,create)=match reservation {
            detail::Reservation::Create(label)=>(label,true),
            detail::Reservation::Existing(label,mut ready)=>{
                if !*ready.borrow_and_update(){ready.changed().await.map_err(|_|"详情创建失败")?;}
                (label,false)
            }
        };
        if create {
            let title=state.details.lock().unwrap().get(&label)?.request.title.clone();
            let builder=WebviewWindowBuilder::new(&app,&label,WebviewUrl::App("plugin-detail.html".into()))
                .title(format!("{title} · 详情"))
                .inner_size(860.,650.)
                .min_inner_size(520.,400.)
                .visible(focus)
                .focused(focus);
            #[cfg(target_os="macos")]
            let builder=builder.transparent(true);
            let result=builder.build();
            match result {
                Ok(w)=>{
                    let handle=app.clone();let key=label.clone();
                    w.on_window_event(move|event|{if matches!(event,tauri::WindowEvent::Destroyed){handle.state::<State>().details.lock().unwrap().remove(&key);}});
                    state.details.lock().unwrap().complete(&label)?;
                }
                Err(e)=>{state.details.lock().unwrap().remove(&label);return Err(e.to_string());}
            }
        }
        // Serialize publication on the UI thread. Read the latest revision inside
        // that operation, so a delayed older caller cannot overwrite a newer title.
        let (tx,rx)=tokio::sync::oneshot::channel();
        let handle=app.clone();
        app.run_on_main_thread(move||{
            let result=(||->Result<(),String>{
                let state=handle.state::<State>();
                let entry=state.details.lock().unwrap().get(&label)?.clone();
                let w=handle.get_webview_window(&label).ok_or_else(||{
                    state.details.lock().unwrap().remove(&label);"详情窗口已关闭".to_string()
                })?;
                w.set_title(&format!("{} · 详情",entry.request.title)).map_err(|e|e.to_string())?;
                w.eval("window.dispatchEvent(new CustomEvent('flowhub:detail-context-changed'))").map_err(|e|e.to_string())?;
                if focus {
                    w.show().map_err(|e|e.to_string())?;
                    if w.is_minimized().unwrap_or(false) {w.unminimize().map_err(|e|e.to_string())?;}
                    w.set_focus().map_err(|e|e.to_string())?;
                } else {
                    #[cfg(target_os="macos")]
                    {
                        let raw = w.ns_window().map_err(|e| e.to_string())?;
                        let window = unsafe { raw.cast::<objc2_app_kit::NSWindow>().as_ref() }
                            .ok_or("无法读取详情窗口")?;
                        window.orderFront(None);
                    }
                    #[cfg(not(target_os="macos"))]
                    {
                        w.show().map_err(|e|e.to_string())?;
                    }
                }
                Ok(())
            })();
            let _=tx.send(result);
        }).map_err(|e|e.to_string())?;
        rx.await.map_err(|_|"详情窗口更新中断")??;
    Ok(())
}
pub(crate) async fn open_script_sources(app:tauri::AppHandle,event:String)->Result<(),String>{
    let request=detail::Request{plugin:"resource-monitor".into(),native_source:Some(detail::NativeSource::ScriptObserver),board_id:String::new(),card_id:String::new(),config:json!({"sourceView":"scripts","scriptEventId":event}),title:"脚本来源".into()};
    app.state::<crate::plugin::runtime::Runtime>().widget(&request.plugin)?;
    open_detail(app,request).await
}

pub(crate) fn validate_overview_action(app: &tauri::AppHandle, board: &str, card: &str) -> Result<(), String> {
    let state = app.state::<State>();
    let layout = state.layout.lock().unwrap();
    if layout.view_only { return Err("桌面组件处于仅查看模式".into()); }
    detail::validate_source(&layout, board, card, crate::local_overview::CARD_ID)
}

pub(crate) async fn open_system_history(
    app: tauri::AppHandle,
    metric: &str,
    canvas_source: Option<(String, String)>,
) -> Result<(), String> {
    let (group,title)=match metric {
        "cpu"=>("system:cpu","整机 CPU"),
        "memory"=>("system:memory","物理内存"),
        "swap"=>("system:swap","交换空间"),
        "disk"=>("system:startup-disk","启动盘"),
        _=>return Err("整机历史指标无效".into()),
    };
    let (board_id, card_id) = canvas_source.unwrap_or_default();
    open_detail(app,detail::Request{
        plugin:"resource-monitor".into(),native_source:Some(detail::NativeSource::LocalOverview),
        board_id,card_id,
        config:json!({"selection":{"groupId":group}}),title:title.into(),
    }).await
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn canvas_space_behavior_stays_on_normal_desktop_space() {
    use objc2_app_kit::NSWindowCollectionBehavior as Behavior;
    let behavior = canvas_space_behavior();
    assert!(behavior.contains(Behavior::Managed));
    assert!(behavior.contains(Behavior::Stationary));
    assert!(behavior.contains(Behavior::FullScreenNone));
    assert!(!behavior.contains(Behavior::FullScreenAuxiliary));
    assert!(!behavior.contains(Behavior::CanJoinAllSpaces));
    assert!(!behavior.contains(Behavior::MoveToActiveSpace));
}
