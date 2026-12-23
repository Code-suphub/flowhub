use super::*;
use sha2::{Digest,Sha256};
use base64::Engine;
mod official;
#[derive(Clone,Serialize,Deserialize)]
pub(super) struct Source {id:String,name:String,kind:String,location:String,#[serde(default)] key:String}
#[derive(Clone,Serialize,Deserialize)]
pub(super) struct Candidate {token:String,source:String,manifest:Manifest,#[serde(default)]directory:Option<PathBuf>,#[serde(default)]url:String,#[serde(default)]sha256:String,#[serde(default)]signature:String,#[serde(default)]target:String,#[serde(default,rename="releaseNotes")]release_notes:String,#[serde(default,rename="publishedAt")]published_at:String}
/// 远程插件来源默认每 24 小时（每隔一天）自动检查一次；手动刷新不受此限制。
const REMOTE_SCAN_INTERVAL_MS:i64=24*60*60*1000;
const SOURCE_CACHE_FILE:&str="plugin-source-cache.json";
/// 持久化缓存单条线上来源的扫描结果，避免重复切页或重启后频繁请求远端仓库。
#[derive(Clone,Serialize,Deserialize)]
pub(super) struct CachedSource {
    id:String,
    kind:String,
    location:String,
    #[serde(default)]
    key:String,
    #[serde(default)]
    target:String,
    #[serde(rename="checkedAt")]
    checked_at:i64,
    plugins:Vec<Candidate>,
    #[serde(default)]
    warnings:Vec<String>,
}
fn current_target()->String{format!("{}-{}",std::env::consts::OS,std::env::consts::ARCH)}
fn cache_matches(entry:&CachedSource,source:&Source,target:&str)->bool{
    entry.id==source.id && entry.kind==source.kind && entry.location==source.location && entry.key==source.key && entry.target==target
}
fn cache_fresh(entry:&CachedSource,now_ms:i64)->bool{
    let age=now_ms.saturating_sub(entry.checked_at);
    age>=0 && age<REMOTE_SCAN_INTERVAL_MS
}
/// 从本地加载来源缓存并校验配置指纹，同时预热内存候选项映射以支持直接安装。
pub(super) fn load_cache(root:&Path,sources:&[Source])->(HashMap<String,CachedSource>,HashMap<String,Candidate>){
    let path=root.join(SOURCE_CACHE_FILE);
    let data=match std::fs::read(&path){
        Ok(bytes)=>bytes,
        Err(error) if error.kind()==std::io::ErrorKind::NotFound=>return (HashMap::new(),HashMap::new()),
        Err(error)=>{
            eprintln!("[flowhub][plugin] 读取来源缓存失败：{error}");
            return (HashMap::new(),HashMap::new());
        }
    };
    let entries:Vec<CachedSource>=match serde_json::from_slice(&data){
        Ok(items)=>items,
        Err(error)=>{
            eprintln!("[flowhub][plugin] 解析来源缓存失败，已忽略：{error}");
            return (HashMap::new(),HashMap::new());
        }
    };
    let target=current_target();
    let mut cache=HashMap::new();
    let mut candidates=HashMap::new();
    for entry in entries{
        let Some(source)=sources.iter().find(|s|s.id==entry.id) else {continue;};
        if source.kind!="https" || !cache_matches(&entry,source,&target){continue;}
        for item in &entry.plugins{candidates.insert(item.token.clone(),item.clone());}
        cache.insert(entry.id.clone(),entry);
    }
    (cache,candidates)
}
fn save_cache(root:&Path,cache:&HashMap<String,CachedSource>)->Result<(),String>{
    let mut entries:Vec<&CachedSource>=cache.values().collect();
    entries.sort_by(|a,b|a.id.cmp(&b.id));
    crate::storage::write_json_atomic(&root.join(SOURCE_CACHE_FILE),&json!(entries))
}
fn digest(bytes:&[u8])->String{format!("{:x}",Sha256::digest(bytes))}
// Plugin releases use native minisign text; retain compatibility with sources
// that wrap their keys/signatures in Base64 like Tauri updater metadata.
fn verify_package(data:&[u8],signature:&str,pubkey:&str)->Result<(),String>{
    let decode=|text:&str|->Result<String,String>{
        String::from_utf8(base64::engine::general_purpose::STANDARD.decode(text.trim()).map_err(|e|e.to_string())?).map_err(|e|e.to_string())
    };
    let key=minisign_verify::PublicKey::decode(pubkey.trim()).or_else(|_|minisign_verify::PublicKey::from_base64(pubkey.trim())).map_err(|e|e.to_string())
        .or_else(|_|minisign_verify::PublicKey::decode(&decode(pubkey)?).map_err(|e|e.to_string()))?;
    let signature=minisign_verify::Signature::decode(signature.trim()).map_err(|e|e.to_string())
        .or_else(|_|minisign_verify::Signature::decode(&decode(signature)?).map_err(|e|e.to_string()))?;
    key.verify(data,&signature,true).map_err(|e|e.to_string())
}
pub(super) fn load(root:&Path)->Result<Vec<Source>,String>{
    let path=root.join("plugin-sources.json");
    if path.exists(){return serde_json::from_slice(&std::fs::read(path).map_err(|e|e.to_string())?).map_err(|e|format!("插件来源配置损坏：{e}"));}
    // Migrate source definitions only. Old schema 1 packages remain incompatible.
    let old=std::fs::read(root.join("machines/state.json")).ok().and_then(|b|serde_json::from_slice::<Value>(&b).ok()).unwrap_or(Value::Null);
    let mut result=Vec::new();
    if let Some(folders)=old["folders"].as_array(){for folder in folders.iter().filter_map(Value::as_str){result.push(Source{id:digest(folder.as_bytes()),name:"原本地来源".into(),kind:"local".into(),location:folder.into(),key:String::new()});}}
    let mut remotes=old["sources"].as_array().cloned().unwrap_or_default();if old["source"].is_object(){remotes.push(old["source"].clone());}
    for remote in remotes {if let Some(url)=remote["url"].as_str(){if !result.iter().any(|s|s.location==url){result.push(Source{id:digest(url.as_bytes()),name:"原线上来源".into(),kind:"https".into(),location:url.into(),key:remote["key"].as_str().unwrap_or("").into()});}}}
    if !result.is_empty(){crate::storage::write_json_atomic(&path,&json!(result))?;}Ok(result)
}
fn validate_url(value:&str)->Result<(),String>{let url=reqwest::Url::parse(value).map_err(|_|"仓库地址无效")?;if url.scheme()!="https"||!url.username().is_empty()||url.password().is_some(){return Err("仓库和下载地址必须使用无嵌入凭据的 HTTPS URL".into());}Ok(())}
async fn download(url:&str,limit:usize)->Result<Vec<u8>,String>{
    download_progress(url,limit,|_,_|{}).await
}
async fn download_progress(url:&str,limit:usize,progress:impl FnMut(usize,Option<u64>))->Result<Vec<u8>,String>{
    let client=download_client()?;
    download_with_client(&client,url,limit,progress).await
}
fn download_client()->Result<reqwest::Client,String>{
    let _=rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder().user_agent("FlowHub/plugin-market").https_only(true).redirect(reqwest::redirect::Policy::limited(5)).timeout(std::time::Duration::from_secs(90)).build().map_err(|e|e.to_string())
}
async fn download_with_client(client:&reqwest::Client,url:&str,limit:usize,mut progress:impl FnMut(usize,Option<u64>))->Result<Vec<u8>,String>{
    validate_url(url)?;
    let response=client.get(url).send().await.map_err(|e|e.to_string())?;
    if matches!(response.status().as_u16(),403|429){return Err("公开目录或安装包访问受限，请稍后重试（HTTP 403/429）".into());}
    let mut response=response.error_for_status().map_err(|e|e.to_string())?;
    let total=response.content_length();if total.is_some_and(|n|n>limit as u64){return Err("仓库或插件包超过大小限制".into());}
    let mut last=std::time::Instant::now();progress(0,total);
    let mut bytes=Vec::new();while let Some(chunk)=response.chunk().await.map_err(|e|e.to_string())?{if bytes.len()+chunk.len()>limit{return Err("仓库或插件包超过大小限制".into());}bytes.extend_from_slice(&chunk);if last.elapsed().as_millis()>=150{progress(bytes.len(),total);last=std::time::Instant::now();}}progress(bytes.len(),total);Ok(bytes)
}
fn validate_manifest(m:&Manifest)->Result<(),String>{
    if m.schema!=2||!safe_id(&m.id)||!super::valid_permissions(&m.id,&m.permissions){return Err("插件需要 schema 2 原生进程格式".into());}
    semver::Version::parse(&m.version).map_err(|e|e.to_string())?;Ok(())
}
fn candidate(source:&Source,manifest:Manifest,directory:Option<PathBuf>)->Candidate {
    let token=digest(format!("{}:{}:{}:{:?}",source.id,manifest.id,manifest.version,directory).as_bytes());
    Candidate{token,source:source.id.clone(),manifest,directory,url:String::new(),sha256:String::new(),signature:String::new(),target:String::new(),release_notes:String::new(),published_at:String::new()}
}
fn parse_catalog(source:&Source,catalog:&Value,target:&str)->Result<(Vec<Candidate>,Vec<String>),String>{
    if catalog["schema"]!=2{return Err("此来源需要 schema 2 独立插件索引".into());}
    let entries=catalog["plugins"].as_array().ok_or("索引缺少 plugins")?;if entries.len()>500{return Err("仓库插件过多".into());}
    let mut found=Vec::new();let mut warnings=Vec::new();
    for entry in entries {
        let manifest:Manifest=serde_json::from_value(entry["manifest"].clone()).map_err(|_|"仓库插件清单无效")?;validate_manifest(&manifest)?;
        if entry["target"].as_str()!=Some(target){warnings.push(format!("{}：无适用于 {target} 的安装包",manifest.name));continue;}
        let mut c=candidate(source,manifest,None);c.url=entry["url"].as_str().ok_or("缺少下载地址")?.into();validate_url(&c.url)?;
        c.sha256=entry["sha256"].as_str().ok_or("缺少包校验值")?.into();c.signature=entry["signature"].as_str().ok_or("缺少包签名")?.into();c.target=target.into();c.token=digest(format!("{}:{}:{}",c.token,c.url,c.sha256).as_bytes());
        c.release_notes=entry["releaseNotes"].as_str().unwrap_or("").chars().take(20_000).collect();c.published_at=entry["publishedAt"].as_str().unwrap_or("").into();found.push(c);
    }Ok((found,warnings))
}
fn report(progress:Option<&tauri::ipc::Channel<Value>>,phase:&str,received:usize,total:Option<u64>){if let Some(channel)=progress{let _=channel.send(json!({"phase":phase,"received":received,"total":total}));}}
// Every error after extraction (including changed sources and failed persistence)
// removes the uncommitted directory. The previous installed record stays intact.
struct StagedDirectory(Option<PathBuf>);
impl Drop for StagedDirectory {fn drop(&mut self){if let Some(path)=self.0.take(){let _=std::fs::remove_dir_all(path);}}}
/// 清理已被新版本替换的旧市场插件包目录；仅删除 `packages_dir` 的直接子目录，避免误删本地开发目录或外部路径。
fn cleanup_superseded_package(packages_dir: &Path, old_dir: &Path, new_dir: &Path) {
    if old_dir == new_dir || old_dir.parent() != Some(packages_dir) {
        return;
    }
    if let Err(err) = std::fs::remove_dir_all(old_dir) {
        if err.kind() != std::io::ErrorKind::NotFound {
            eprintln!("清理旧插件包目录失败 ({}): {err}", old_dir.display());
        }
    }
}
fn commit_package(rt:&Runtime,source:&Source,expected:&Manifest,package:Installed,staged:&mut StagedDirectory)->Result<Value,String>{
    // Hold source configuration stable through the atomic manifest replacement.
    let sources=rt.sources.lock().unwrap();
    if !sources.iter().any(|s|s.id==source.id && s.location==source.location && s.key==source.key){return Err("来源已变更，请重新扫描后安装".into());}
    if serde_json::to_value(&package.manifest).unwrap()!=serde_json::to_value(expected).unwrap(){return Err("安装包与索引清单不一致，请重新扫描".into());}
    let new_dir=package.directory.clone();
    let mut previous_dir=None;
    let result=rt.update(|items|{let mut package=package;package.origin=Some(InstallOrigin::Market{source:Some(source.id.clone())});if let Some(old)=items.iter().find(|p|p.manifest.id==package.manifest.id){package.enabled=old.enabled;previous_dir=Some(old.directory.clone());}items.retain(|p|p.manifest.id!=package.manifest.id);items.push(package);})?;
    staged.0=None;
    if let Some(old_dir)=previous_dir{
        cleanup_superseded_package(&rt.root.join("plugin-packages"),&old_dir,&new_dir);
    }
    Ok(result)
}
fn scan_local(source:&Source)->Result<(Vec<Candidate>,Vec<String>),String>{
    let root=PathBuf::from(&source.location).canonicalize().map_err(|e|e.to_string())?;
    let mut dirs=Vec::new();let mut warnings=Vec::new();
    if root.join("flowhub-plugin.json").exists(){dirs.push(root.clone());}else{
        for child in std::fs::read_dir(&root).map_err(|e|e.to_string())?.take(257){let child=child.map_err(|e|e.to_string())?;if child.file_type().map_err(|e|e.to_string())?.is_dir() && child.path().join("flowhub-plugin.json").exists(){dirs.push(child.path());}}
    }
    let mut found=Vec::new();for path in dirs{match package(path.clone()){Ok(p)=>found.push(candidate(source,p.manifest,Some(p.directory))),Err(e)=>warnings.push(format!("{}：{e}",path.display()))}}
    if found.is_empty(){warnings.push("未找到已构建的 schema 2 插件；旧版 package.json 声明式包需要升级。".into());}Ok((found,warnings))
}
fn unpack(bytes:&[u8],directory:&Path)->Result<(),String>{
    use std::{io::Write,os::unix::fs::OpenOptionsExt};
    let bundle:Value=serde_json::from_slice(bytes).map_err(|_|"插件包不是有效 JSON")?;
    if bundle["schema"]!=2{return Err("插件包版本不支持".into());}
    let files=bundle["files"].as_object().ok_or("插件包缺少文件")?;if files.len()>2000{return Err("插件文件过多".into());}
    let mut executables = std::collections::BTreeSet::new();
    if let Some(value) = bundle.get("executables") {
        let entries = value.as_array().ok_or("插件可执行文件列表格式无效")?;
        for entry in entries {
            let name = entry.as_str().ok_or("插件可执行文件路径无效")?;
            if Path::new(name).parent() != Some(Path::new("bin")) || !files.contains_key(name) {
                return Err("插件可执行文件须位于包内 bin 目录".into());
            }
            executables.insert(name);
        }
    }
    let mut total=0;
    for (name,encoded) in files{
        let relative=Path::new(name);if name.is_empty()||relative.components().any(|c|!matches!(c,std::path::Component::Normal(_))){return Err("插件包含有越界路径".into());}
        let bytes=base64::engine::general_purpose::STANDARD.decode(encoded.as_str().ok_or("插件文件编码无效")?).map_err(|_|"插件文件编码无效")?;
        total+=bytes.len();if total>128*1024*1024{return Err("插件解包超过 128 MiB".into());}
        let target=directory.join(relative);std::fs::create_dir_all(target.parent().unwrap()).map_err(|e|e.to_string())?;
        let mode = if executables.contains(name.as_str()) { 0o700 } else { 0o600 };
        let mut f=std::fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(target).map_err(|e|e.to_string())?;f.write_all(&bytes).map_err(|e|e.to_string())?;
    }Ok(())
}
pub(super) async fn api(rt:&Runtime,app:&tauri::AppHandle,action:&str,p:&Value,progress:Option<&tauri::ipc::Channel<Value>>)->Result<Value,String>{
    match action{
        "sources"=>Ok(json!(rt.sources.lock().unwrap().clone())),
        "releaseHistory"=>{
            let id=p["id"].as_str().ok_or("缺少插件 ID")?;
            rt.registered(id)?;
            tokio::time::timeout(std::time::Duration::from_secs(30),official::history(id)).await
                .map_err(|_|"官方发布记录读取超时，请稍后重试".to_string())?
        }
        "chooseSource"=>{let(tx,rx)=tokio::sync::oneshot::channel();app.dialog().file().set_title("选择插件来源目录").pick_folder(move|path|{let _=tx.send(path);});Ok(match rx.await.map_err(|e|e.to_string())?{Some(path)=>json!(path.into_path().map_err(|e|e.to_string())?),None=>Value::Null})},
        "saveSource"|"removeSource"=>{
            let mut sources=rt.sources.lock().unwrap();let mut next=sources.clone();let id=p["id"].as_str().unwrap_or("");
            if action=="removeSource"{next.retain(|s|s.id!=id);}else{
                let mut source:Source=serde_json::from_value(p.clone()).map_err(|_|"来源字段不完整")?;
                if source.name.trim().is_empty()||source.name.len()>100{return Err("请输入来源名称（最多 100 字符）".into());}
                match source.kind.as_str(){"local"=>{source.location=PathBuf::from(source.location).canonicalize().map_err(|e|e.to_string())?.to_string_lossy().into_owned();},"https"=>{validate_url(&source.location)?;if source.key.trim().is_empty(){return Err("线上来源需要 minisign 公钥".into());}},_=>return Err("不支持的来源类型".into())}
                if source.id.is_empty(){source.id=digest(format!("{}:{}",source.kind,source.location).as_bytes());}else if !sources.iter().any(|s|s.id==source.id){return Err("来源不存在，请重新添加".into());}
                next.retain(|s|s.id!=source.id);next.push(source);
            }
            crate::storage::write_json_atomic(&rt.root.join("plugin-sources.json"),&json!(next))?;
            let target=current_target();
            let cache_snapshot={
                let mut cache=rt.source_cache.lock().unwrap();
                cache.retain(|_,entry|next.iter().any(|s|s.kind=="https" && cache_matches(entry,s,&target)));
                cache.clone()
            };
            if let Err(error)=save_cache(&rt.root,&cache_snapshot){
                eprintln!("[flowhub][plugin] 清理来源缓存失败：{error}");
            }
            *sources=next;
            rt.candidates.lock().unwrap().clear();
            Ok(json!(*sources))
        }
        "scanSource"=>{
            let source_id=p["id"].as_str().ok_or("缺少来源 ID")?;
            let force=p["force"].as_bool().unwrap_or(false);
            let source=rt.sources.lock().unwrap().iter().find(|s|s.id==source_id).cloned().ok_or("来源不存在")?;
            let target=current_target();
            let now_ms=chrono::Utc::now().timestamp_millis();
            if !force && source.kind=="https"{
                let cached=rt.source_cache.lock().unwrap().get(&source.id).filter(|entry|cache_matches(entry,&source,&target) && cache_fresh(entry,now_ms)).cloned();
                if let Some(entry)=cached{
                    let mut candidates=rt.candidates.lock().unwrap();
                    candidates.retain(|_,c|c.source!=source.id);
                    for c in &entry.plugins{candidates.insert(c.token.clone(),c.clone());}
                    return Ok(json!({"plugins":entry.plugins,"warnings":entry.warnings,"checkedAt":entry.checked_at,"cached":true}));
                }
            }
            let (found,warnings)=if source.kind=="local"{scan_local(&source)?}else if source.location==official::INDEX{official::scan(&source).await?}else{
                let bytes=download(&source.location,2*1024*1024).await?;let catalog:Value=serde_json::from_slice(&bytes).map_err(|_|"仓库索引格式无效")?;
                parse_catalog(&source,&catalog,&target)?
            };
            if !rt.sources.lock().unwrap().iter().any(|s|s.id==source.id && s.location==source.location && s.key==source.key){return Err("来源已更改，请重新扫描".into());}
            let checked_at=chrono::Utc::now().timestamp_millis();
            {
                let mut candidates=rt.candidates.lock().unwrap();
                candidates.retain(|_,c|c.source!=source.id);
                for c in &found{candidates.insert(c.token.clone(),c.clone());}
            }
            if source.kind=="https"{
                let entry=CachedSource{id:source.id.clone(),kind:source.kind.clone(),location:source.location.clone(),key:source.key.clone(),target,checked_at,plugins:found.clone(),warnings:warnings.clone()};
                let cache_snapshot={
                    let mut cache=rt.source_cache.lock().unwrap();
                    cache.insert(source.id.clone(),entry);
                    cache.clone()
                };
                if let Err(error)=save_cache(&rt.root,&cache_snapshot){
                    eprintln!("[flowhub][plugin] 写入来源缓存失败：{error}");
                }
            }
            Ok(json!({"plugins":found,"warnings":warnings,"checkedAt":checked_at,"cached":false}))
        }
        "installCandidate"=>{
            let c=rt.candidates.lock().unwrap().get(p["token"].as_str().unwrap_or("")).cloned().ok_or("安装候选已失效，请重新扫描")?;
            let source=rt.sources.lock().unwrap().iter().find(|s|s.id==c.source).cloned().ok_or("来源已移除")?;
            let mut staged=StagedDirectory(None);report(progress,"preparing",0,None);
            let package=if let Some(directory)=c.directory{package(directory)?}else{
                let bytes=download_progress(&c.url,192*1024*1024,|received,total|report(progress,"downloading",received,total)).await?;
                report(progress,"verifying",bytes.len(),None);if digest(&bytes)!=c.sha256{return Err("插件包校验失败".into());}verify_package(&bytes,&c.signature,&source.key).map_err(|error|format!("安装包签名验证失败：{error}"))?;
                report(progress,"extracting",0,None);
                let directory=rt.root.join("plugin-packages").join(format!("{}-{}",c.manifest.id,chrono::Utc::now().timestamp_nanos_opt().unwrap()));std::fs::create_dir_all(&directory).map_err(|e|e.to_string())?;
                staged.0=Some(directory.clone());
                let result=(||{unpack(&bytes,&directory)?;let p=package(directory.clone())?;use std::os::unix::fs::PermissionsExt;std::fs::set_permissions(inside(&p.directory,&p.manifest.executable)?,std::fs::Permissions::from_mode(0o700)).map_err(|e|e.to_string())?;Ok::<_,String>(p)})();
                match result{Ok(p)=>p,Err(e)=>{let _=std::fs::remove_dir_all(directory);return Err(e);}}
            };
            if !rt.sources.lock().unwrap().iter().any(|s|s.id==source.id && s.location==source.location && s.key==source.key){return Err("来源已变更，请重新扫描后安装".into());}
            if serde_json::to_value(&package.manifest).unwrap()!=serde_json::to_value(&c.manifest).unwrap(){return Err("安装包与索引清单不一致，请重新扫描".into());}
            report(progress,"applying",0,None);rt.stop(&package.manifest.id).await;
            let result=commit_package(rt,&source,&c.manifest,package,&mut staged)?;
            if c.manifest.id=="twofa"{rt.sync_mail_monitor_locked().await;}
            report(progress,"complete",0,None);Ok(result)
        }
        _=>Err("未知来源操作".into())
    }
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn signed_bundle_extraction_preserves_only_declared_native_program_modes() {
        use std::os::unix::fs::PermissionsExt;
        let directory = std::env::temp_dir().join(format!("plugin-modes-{}", chrono::Utc::now().timestamp_nanos_opt().unwrap()));
        std::fs::create_dir(&directory).unwrap();
        let bundle = json!({
            "schema": 2,
            "files": {"bin/run": "eA==", "bin/helper": "eA==", "bin/helper.jar": "eA=="},
            "executables": ["bin/run", "bin/helper"]
        });
        unpack(bundle.to_string().as_bytes(), &directory).unwrap();
        let mode = |name| std::fs::metadata(directory.join(name)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode("bin/helper"), 0o700);
        assert_eq!(mode("bin/helper.jar"), 0o600);

        let outside_bin = json!({"schema":2,"files":{"ui/run":"eA=="},"executables":["ui/run"]});
        assert!(unpack(outside_bin.to_string().as_bytes(), &directory).is_err());
        assert!(!directory.join("ui/run").exists());
        std::fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn updates_preserve_disabled_state_and_data_and_failed_commits_remove_staging(){
        let root=std::env::temp_dir().join(format!("plugin-update-test-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));std::fs::create_dir_all(&root).unwrap();
        let rt=Runtime::new(root.clone()).unwrap();
        let source=Source{id:"test".into(),name:"test".into(),kind:"https".into(),location:"https://example.test/catalog.json".into(),key:"pinned".into()};rt.sources.lock().unwrap().push(source.clone());
        let manifest:Manifest=serde_json::from_value(json!({"schema":2,"id":"example","name":"Example","version":"1.0.0","ui":"ui/index.html","executable":"bin/run","permissions":["native-process"]})).unwrap();
        let old=root.join("old-package");std::fs::create_dir_all(&old).unwrap();std::fs::write(old.join("keep"),"old executable").unwrap();
        let data=root.join("example");std::fs::create_dir_all(&data).unwrap();std::fs::write(data.join("config.json"),"user data").unwrap();
        rt.update(|items|items.push(Installed{manifest:manifest.clone(),directory:old.clone(),enabled:false,last_loaded_at:None,origin:None})).unwrap();
        let mut next=manifest.clone();next.version="2.0.0".into();
        let prepare=|name:&str|{let path=root.join(name);std::fs::create_dir_all(&path).unwrap();(Installed{manifest:next.clone(),directory:path.clone(),enabled:true,last_loaded_at:None,origin:None},StagedDirectory(Some(path)))};
        {
            let (package,mut staged)=prepare("mismatch");assert!(commit_package(&rt,&source,&manifest,package,&mut staged).is_err());
        }
        assert!(!root.join("mismatch").exists());assert_eq!(rt.list()[0]["manifest"]["version"],"1.0.0");
        {
            let (package,mut staged)=prepare("changed-source");rt.sources.lock().unwrap().clear();assert!(commit_package(&rt,&source,&next,package,&mut staged).is_err());rt.sources.lock().unwrap().push(source.clone());
        }
        assert!(!root.join("changed-source").exists());
        std::fs::remove_file(root.join("plugins.json")).unwrap();std::fs::create_dir(root.join("plugins.json")).unwrap();
        {
            let (package,mut staged)=prepare("failed-write");assert!(commit_package(&rt,&source,&next,package,&mut staged).is_err());
        }
        assert!(!root.join("failed-write").exists());assert_eq!(rt.list()[0]["manifest"]["version"],"1.0.0");assert!(old.join("keep").exists());
        std::fs::remove_dir(root.join("plugins.json")).unwrap();
        {
            let (package,mut staged)=prepare("success");commit_package(&rt,&source,&next,package,&mut staged).unwrap();
        }
        assert!(root.join("success").exists());assert_eq!(rt.list()[0]["manifest"]["version"],"2.0.0");assert_eq!(rt.list()[0]["enabled"],false);assert_eq!(std::fs::read_to_string(data.join("config.json")).unwrap(),"user data");
        assert_eq!(rt.list()[0]["origin"],json!({"kind":"market","source":"test"}));
        // 外部目录（不在 plugin-packages 下）不得被清理
        assert!(old.join("keep").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn commit_package_cleans_only_superseded_market_packages_dir() {
        let root = std::env::temp_dir().join(format!("plugin-cleanup-test-{}", chrono::Utc::now().timestamp_nanos_opt().unwrap()));
        let packages_dir = root.join("plugin-packages");
        let local_builds_dir = root.join("local-plugin-builds");
        std::fs::create_dir_all(&packages_dir).unwrap();
        std::fs::create_dir_all(&local_builds_dir).unwrap();
        let rt = Runtime::new(root.clone()).unwrap();
        let source = Source { id: "official".into(), name: "official".into(), kind: "https".into(), location: "https://example.test/catalog.json".into(), key: "pinned".into() };
        rt.sources.lock().unwrap().push(source.clone());
        let manifest_v1: Manifest = serde_json::from_value(json!({"schema":2,"id":"example","name":"Example","version":"1.0.0","ui":"ui/index.html","executable":"bin/run","permissions":["native-process"]})).unwrap();
        let mut manifest_v2 = manifest_v1.clone();
        manifest_v2.version = "2.0.0".into();

        // 1. 从旧市场包升级到新市场包：旧目录应被删除，新目录保留
        let old_market = packages_dir.join("example-1.0.0-old");
        let new_market = packages_dir.join("example-2.0.0-new");
        std::fs::create_dir_all(&old_market).unwrap();
        std::fs::create_dir_all(&new_market).unwrap();
        rt.update(|items| items.push(Installed { manifest: manifest_v1.clone(), directory: old_market.clone(), enabled: true, last_loaded_at: None, origin: None })).unwrap();
        let mut staged = StagedDirectory(Some(new_market.clone()));
        commit_package(&rt, &source, &manifest_v2, Installed { manifest: manifest_v2.clone(), directory: new_market.clone(), enabled: true, last_loaded_at: None, origin: None }, &mut staged).unwrap();
        assert!(!old_market.exists());
        assert!(new_market.exists());

        // 2. 同目录覆盖升级：不得误删当前目录
        let mut staged_same = StagedDirectory(Some(new_market.clone()));
        commit_package(&rt, &source, &manifest_v2, Installed { manifest: manifest_v2.clone(), directory: new_market.clone(), enabled: true, last_loaded_at: None, origin: None }, &mut staged_same).unwrap();
        assert!(new_market.exists());

        // 3. 从本地构建目录切换到市场包：不得删除 local-plugin-builds 下的目录
        let local_dir = local_builds_dir.join("example-local");
        let next_market = packages_dir.join("example-2.0.1-next");
        std::fs::create_dir_all(&local_dir).unwrap();
        std::fs::create_dir_all(&next_market).unwrap();
        rt.update(|items| { items.clear(); items.push(Installed { manifest: manifest_v1.clone(), directory: local_dir.clone(), enabled: true, last_loaded_at: None, origin: None }); }).unwrap();
        let mut staged_next = StagedDirectory(Some(next_market.clone()));
        commit_package(&rt, &source, &manifest_v2, Installed { manifest: manifest_v2.clone(), directory: next_market.clone(), enabled: true, last_loaded_at: None, origin: None }, &mut staged_next).unwrap();
        assert!(local_dir.exists());
        assert!(next_market.exists());

        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn plugin_signatures_accept_native_and_encoded_minisign_but_reject_tampering(){
        // Public test vector from minisign-verify 0.2.5 (MIT), also used by the updater tests.
        let key="untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
        let signature="untrusted comment: signature from minisign secret key\nRWQf6LRCGA9i59SLOFxz6NxvASXDJeRtuZykwQepbDEGt87ig1BNpWaVWuNrm73YiIiJbq71Wi+dP9eKL8OC351vwIasSSbXxwA=\ntrusted comment: timestamp:1555779966\tfile:test\nQtKMXWyYcwdpZAlPF7tE2ENJkRd1ujvKjlj1m9RtHTBnZPa5WKU5uWRs5GoP5M/VqE81QFuMKI5k/SfNQUaOAA==";
        let encode=|s:&str|base64::engine::general_purpose::STANDARD.encode(s);
        for key in [key.to_string(),key.lines().nth(1).unwrap().to_string(),encode(key)]{
            for signature in [signature.to_string(),encode(signature)]{
                assert!(verify_package(b"test",&signature,&key).is_ok());
                assert!(verify_package(b"Test",&signature,&key).is_err());
            }
        }
        assert!(verify_package(b"test","invalid signature",key).is_err());
        assert!(verify_package(b"test",signature,"invalid key").is_err());
    }
    #[test]
    fn sources_migrate_scan_without_execution_and_reject_unsafe_packages(){
        let root=std::env::temp_dir().join(format!("source-test-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));std::fs::create_dir_all(root.join("machines")).unwrap();
        std::fs::write(root.join("machines/state.json"),json!({"folders":[root.join("packages")],"sources":[{"url":"https://example.test/catalog.json","key":"public-key"}]}).to_string()).unwrap();
        let sources=load(&root).unwrap();assert_eq!(sources.len(),2);assert_eq!(load(&root).unwrap().len(),2);
        let directory=root.join("packages/test");std::fs::create_dir_all(&directory).unwrap();
        let manifest=json!({"schema":2,"id":"example","name":"Example","version":"1.0.0","ui":"ui/index.html","executable":"bin/run","permissions":["native-process"]});
        let bundle=json!({"schema":2,"files":{"flowhub-plugin.json":base64::engine::general_purpose::STANDARD.encode(manifest.to_string()),"ui/index.html":base64::engine::general_purpose::STANDARD.encode("hello"),"bin/run":base64::engine::general_purpose::STANDARD.encode("not executed")}});
        unpack(bundle.to_string().as_bytes(),&directory).unwrap();let (found,warnings)=scan_local(&sources[0]).unwrap();assert_eq!(found.len(),1);assert!(warnings.is_empty());assert_eq!(found[0].manifest.id,"example");
        assert!(validate_url("http://example.test/catalog.json").is_err());assert!(validate_url("https://user:secret@example.test").is_err());
        let bad=json!({"schema":2,"files":{"../escape":"eA=="}});assert!(unpack(bad.to_string().as_bytes(),&directory).is_err());assert!(!root.join("packages/escape").exists());
        let legacy=json!({"schema":1,"files":{}});assert!(unpack(legacy.to_string().as_bytes(),&directory).is_err());std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn remote_source_cache_respects_one_day_interval_and_source_fingerprint(){
        let root=std::env::temp_dir().join(format!("source-cache-test-{}",chrono::Utc::now().timestamp_nanos_opt().unwrap()));std::fs::create_dir_all(&root).unwrap();
        let source=Source{id:"official".into(),name:"FlowHub 官方库".into(),kind:"https".into(),location:"https://example.test/releases".into(),key:"key-1".into()};
        let manifest:Manifest=serde_json::from_value(json!({"schema":2,"id":"example","name":"Example","version":"1.2.0","ui":"ui/index.html","executable":"bin/run","permissions":["native-process"]})).unwrap();
        let item=candidate(&source,manifest,None);
        let now_ms=1_800_000_000_000i64;
        let fresh_entry=CachedSource{id:source.id.clone(),kind:source.kind.clone(),location:source.location.clone(),key:source.key.clone(),target:current_target(),checked_at:now_ms-1000,plugins:vec![item.clone()],warnings:Vec::new()};
        assert!(cache_fresh(&fresh_entry,now_ms));
        let stale_entry=CachedSource{checked_at:now_ms-REMOTE_SCAN_INTERVAL_MS,..fresh_entry.clone()};
        assert!(!cache_fresh(&stale_entry,now_ms));
        let mut map=HashMap::new();map.insert(source.id.clone(),fresh_entry);
        save_cache(&root,&map).unwrap();
        let (loaded,candidates)=load_cache(&root,std::slice::from_ref(&source));
        assert!(loaded.contains_key(&source.id));
        assert!(candidates.contains_key(&item.token));
        let changed=Source{key:"key-2".into(),..source};
        let (loaded_changed,candidates_changed)=load_cache(&root,&[changed]);
        assert!(loaded_changed.is_empty());
        assert!(candidates_changed.is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
}
