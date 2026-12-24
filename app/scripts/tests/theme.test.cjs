const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
test('React styles only reference defined shared theme tokens',()=>{
  const root=path.join(__dirname,'../../src'), files=[];
  function visit(dir){for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())visit(file);else if(entry.name.endsWith('.css'))files.push(file);}}
  visit(root);
  const css=[fs.readFileSync(path.join(__dirname,'../../ui/shared/palette.css'),'utf8'),...files.map(file=>fs.readFileSync(file,'utf8'))].join('\n');
  const defined=new Set([...css.matchAll(/(--fh-[\w-]+)\s*:/g)].map(match=>match[1]));
  for(const file of files)for(const match of fs.readFileSync(file,'utf8').matchAll(/var\((--fh-[\w-]+)/g))assert.ok(defined.has(match[1]),`${path.relative(root,file)} references undefined ${match[1]}`);
});

test('plugin material uses public slots, never business or library selectors',()=>{
  for(const file of ['ui/plugin/hosted.css','ui/shared/canvas-glass.css','ui/shared/palette.css']){
    const css=fs.readFileSync(path.join(__dirname,'../..',file),'utf8').replace(/\/\*[\s\S]*?\*\//g,'');
    for(const [,name] of css.matchAll(/\.([a-zA-Z_][\w-]*)/g))
      assert.ok(name.startsWith('fh-'),file+' depends on private selector .'+name);
    if(!file.endsWith('palette.css'))assert.doesNotMatch(css,/#(?!app\b|root\b|widget-root\b)[\w-]+/,file);
  }
});
test('feature pages use shared controls except slider and key/value table',()=>{
  const root=path.join(__dirname,'../../src');
  for(const file of fs.readdirSync(root,{recursive:true})){
    if(!file.endsWith('.tsx')||/^(shared|components)\//.test(file))continue;
    const source=fs.readFileSync(path.join(root,file),'utf8');
    for(const [tag] of source.matchAll(/<(?:input|textarea|select|button|dialog|table)\b[^>]*>/g)){
      if((file==='canvas/GlassTransparency.tsx'||file==='surfaces/AudioOverview.tsx')&&tag.startsWith('<input type="range"'))continue;
      if(file==='search/Tools.tsx'&&tag==='<table className="search-properties">')continue;
      assert.fail(file+' should use a shared control: '+tag.slice(0,60));
    }
  }
});
test('native glass styles do not require WebKit to recognize reduced transparency',()=>{
  for(const file of ['ui/plugin/hosted.css','ui/shared/palette.css','src/canvas/canvas.css']){
    const css=fs.readFileSync(path.join(__dirname,'../..',file),'utf8');
    assert.doesNotMatch(css,/@media\s+not\s+(?:all\s+and\s+)?\(prefers-reduced-transparency/,file);
  }
});
test('settings share one window material and keep layout independent of its background',()=>{
  const settings=path.join(__dirname,'../../src/settings');
  const glass=fs.readFileSync(path.join(settings,'glass.css'),'utf8');
  for(const token of ['base','chrome','card'])assert.ok(glass.includes(`--fh-settings-${token}: transparent;`));
  const canvas=fs.readFileSync(path.join(settings,'../canvas/canvas.css'),'utf8');
  const detail=fs.readFileSync(path.join(settings,'../surfaces/styles.css'),'utf8');
  assert.match(canvas,/\.fh-canvas-app\[data-glass="true"\] :is\(\.canvas-card, \.canvas-toolbar\)\s*\{\s*background:\s*transparent;/);
  assert.match(detail,/\.fh-detail-page\[data-detail-glass="true"\],\s*\.fh-detail-page\[data-detail-glass="true"\] iframe\s*\{\s*background:transparent;/);
  for(const css of [glass,canvas,detail])assert.doesNotMatch(css,/var\(--fh-(?:widget-material|card-transparency)\b/);
  assert.match(glass,/\.settings-surface\s*\{\s*background:var\(--fh-settings-card\)/);
  for(const file of fs.readdirSync(settings).filter(name=>name.endsWith('.css')&&name!=='glass.css')){
    const css=fs.readFileSync(path.join(settings,file),'utf8');
    assert.doesNotMatch(css,/\.(?:settings-shell|settings-topbar|settings-sidebar|settings-footer|settings-surface)\s*\{[^}]*\bbackground(?:-color)?:/,file);
  }
});
test('theme colors keep switch states, icons and supporting text legible',()=>{
  const palette=fs.readFileSync(path.join(__dirname,'../../ui/shared/palette.css'),'utf8');
  const luminance=hex=>hex.match(/[a-f\d]{2}/gi).map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);
  const contrast=(a,b)=>{const values=[luminance(a),luminance(b)].sort((a,b)=>b-a);return(values[0]+.05)/(values[1]+.05);};
  for(const block of palette.matchAll(/:root\[data-theme(?:="light")?\]\s*\{([^}]+)\}/g)){
    const colors=Object.fromEntries([...block[1].matchAll(/--fh-([\w-]+):\s*(#[a-f\d]{6})/gi)].map(m=>[m[1],m[2]]));
    if(!colors.surface)continue; // Ignore the shared alias block below the palettes.
    for(const [a,b,min] of [['muted','surface',4.5],['muted','surface-soft',3],['accent','surface-soft',3],['on-accent','accent',3]]) assert.ok(contrast(colors[a],colors[b])>=min,`${a}/${b} contrast`);
  }
});
test('global theme restores preferences, follows OS, broadcasts only to child frames',()=>{
  const listeners={},messages=[],select={value:''},frame={contentWindow:{postMessage:m=>messages.push(m)}};
  const media={matches:false,addEventListener(_,fn){this.change=fn;}};
  const document={documentElement:{dataset:{},style:{}},querySelectorAll:s=>s==='iframe'?[frame]:[select],addEventListener:(n,f)=>listeners[n]=f};
  const storage=new Map([['flowhub.theme','dark']]);
  const window={addEventListener:(n,f)=>listeners[n]=f,dispatchEvent:()=>{}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../../ui/shared/theme.js'),'utf8'),{window,document,Event,matchMedia:()=>media,localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}});
  assert.equal(document.documentElement.dataset.theme,'dark');
  window.FlowHubTheme.set('light');assert.equal(select.value,'light');assert.equal(messages.at(-1).theme,'light');
  window.FlowHubTheme.set('system');media.matches=true;media.change();assert.equal(messages.at(-1).theme,'dark');
  const before=messages.length;listeners.message({source:{},data:{type:'flowhub:theme-ready'}});assert.equal(messages.length,before);
  listeners.message({source:frame.contentWindow,data:{type:'flowhub:theme-ready'}});assert.equal(messages.length,before+1);
  listeners.storage({key:'flowhub.theme',newValue:'light'});assert.equal(document.documentElement.dataset.theme,'light');
});

test('native material appearance follows explicit and system preferences and retries after the bridge loads',async()=>{
  const listeners={},calls=[],media={matches:false,addEventListener(_,fn){this.change=fn;}};
  const document={documentElement:{dataset:{},style:{}},querySelectorAll:()=>[],addEventListener:(n,f)=>listeners[n]=f};
  const window={addEventListener:(n,f)=>listeners[n]=f,dispatchEvent:()=>{}};
  const storage=new Map([['flowhub.theme','dark']]);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../../ui/shared/theme.js'),'utf8'),{window,document,Event,matchMedia:()=>media,localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}});
  assert.equal(document.documentElement.dataset.theme,'dark');
  window.__TAURI__={window:{getCurrentWindow:()=>({setTheme:async value=>{calls.push(value);}})}};
  listeners.DOMContentLoaded();await Promise.resolve();assert.deepEqual(calls,['dark']);
  window.FlowHubTheme.set('light');await Promise.resolve();assert.equal(calls.at(-1),'light');
  window.FlowHubTheme.set('system');await Promise.resolve();assert.equal(calls.at(-1),null);
  media.matches=true;media.change();await Promise.resolve();assert.equal(document.documentElement.dataset.theme,'dark');
  assert.deepEqual(calls,['dark','light',null],'following OS must not force a fixed native appearance');
  window.FlowHubTheme.set('invalid');await Promise.resolve();assert.equal(calls.length,3);
});

test('unavailable native appearance never prevents local theme changes',async()=>{
  const listeners={},document={documentElement:{dataset:{},style:{}},querySelectorAll:()=>[],addEventListener:(n,f)=>listeners[n]=f};
  let attempts=0;
  const window={addEventListener:(n,f)=>listeners[n]=f,dispatchEvent:()=>{},__TAURI__:{window:{getCurrentWindow:()=>({setTheme:()=>{attempts++;return Promise.reject(Error('native window unavailable'));}})}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../../ui/shared/theme.js'),'utf8'),{window,document,Event,matchMedia:()=>({matches:false,addEventListener:()=>{}}),localStorage:{getItem:()=>null,setItem:()=>{}}});
  await Promise.resolve();await Promise.resolve();
  window.FlowHubTheme.set('dark');await Promise.resolve();await Promise.resolve();
  assert.equal(document.documentElement.dataset.theme,'dark');assert.equal(attempts,2);
});
