const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const app = path.resolve(__dirname, '../..');
let bundle;
before(async () => {
  const { build } = await import('vite');
  const baseline = process.env.FLOWHUB_CANVAS_BASELINE_REF;
  const plugins = baseline ? [{ name: 'canvas-lifecycle-baseline-fixture', enforce: 'pre', transform(code, id) { const relative = path.relative(app, id); if (['src/canvas/Canvas.tsx', 'src/canvas/WidgetSurface.tsx'].includes(relative)) return require('node:child_process').execFileSync('git', ['show', `${baseline}:app/${relative}`], { cwd: app, encoding: 'utf8' }); } }] : [];
  const result = await build({ configFile: false, root: app, plugins, logLevel: 'silent', define: { 'process.env.NODE_ENV': JSON.stringify('production') }, build: { write: false, minify: false, lib: { entry: path.join(app, 'src/canvas/index.tsx'), name: 'CanvasTest', formats: ['iife'] } } });
  bundle = (Array.isArray(result) ? result[0] : result).output.find(item => item.type === 'chunk').code;
});
const wait = async predicate => { for (let i = 0; i < 150; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); } assert.ok(predicate(), 'React state did not settle'); };
const source = { id: 'test', title: '测试插件', snapshot: { count: 1 }, widget: { card: 'card.html', editor: 'editor.html', detail: 'detail.html', interactive: true, minWidth: 330, minHeight: 290 } };
const card = { id: 'one', plugin: 'test', title: '卡片', config: { filter: 'first' }, size: 'medium', width: 384, height: 360, x: 0, y: 0 };
const layout = () => ({ active: 'default', pinned: false, boards: [{ id: 'default', title: '默认布局', cards: [{ ...card }] }] });
function setup(t, options = {}) {
  const dom = new JSDOM('<div id="canvas-root"></div>', { url: options.url || 'http://localhost/plugin-canvas.html' + (options.preview ? '?preview=' + encodeURIComponent(typeof options.preview === 'string' ? options.preview : 'http://localhost/demo/') : ''), runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, calls = [], intervals = [], errors = [], responses = [];
  w.structuredClone = structuredClone;
  w.addEventListener('error', event => errors.push(event.error));
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  w.HTMLElement.prototype.setPointerCapture = function (id) { this.capture = id; };
  w.HTMLElement.prototype.hasPointerCapture = function (id) { return this.capture === id; };
  w.HTMLElement.prototype.releasePointerCapture = function () { this.capture = undefined; };
  const originalRect = w.HTMLElement.prototype.getBoundingClientRect;
  w.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.dataset.id || this.classList.contains('canvas-menu')) { const left = parseInt(this.style.left) || 0, top = parseInt(this.style.top) || 0, width = parseInt(this.style.width) || 168, height = parseInt(this.style.height) || 130; return { left, top, width, height, right: left + width, bottom: top + height }; }
    return originalRect.call(this);
  };
  w.setInterval = (callback, ms) => { intervals.push({ callback, ms }); return intervals.length; };
  w.clearInterval = () => {};
  options.installClock?.(w);
  let cursor = { x: 20, y: 20, frontmost: true }, data = { layout: options.layout || layout(), sources: options.sources || [structuredClone(source)] };
  if (options.returnTarget) w.__flowhubCanvasReturn = options.returnTarget;
  if (!options.preview) w.__TAURI__ = { core: { invoke: async (command, args) => {
    calls.push({ command, ...structuredClone(args) });
    if (options.invoke) { const override = options.invoke(command, args); if (override !== undefined) return override; }
    if (args.action === 'cursor') return cursor;
    if (args.action === 'get') return structuredClone(data);
    return null;
  } } };
  else { w.fetch = options.fetch || (async () => ({ ok: true, json: async () => structuredClone(source) })); w.localStorage.setItem('flowhub-canvas-preview', JSON.stringify(data.layout)); }
  w.eval(fs.readFileSync(path.join(app, 'ui/plugin/widget-layout.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(app, 'ui/plugin/widget-frame.js'), 'utf8'));
  w.eval(bundle); const root = w.CanvasTest.mountCanvas(w.document.getElementById('canvas-root'));
  const button = label => [...w.document.querySelectorAll('button')].find(node => node.textContent === label);
  const message = (frame, body, overrides = {}) => w.dispatchEvent(new w.MessageEvent('message', { source: frame.contentWindow, data: { ...body, token: new URLSearchParams(new URL(frame.src).hash.slice(1)).get('flowhubWidgetToken') }, ...overrides }));
  const frameMessages = frame => { frame.contentWindow.postMessage = message => responses.push({ frame, ...message }); };
  const pointer = (node, type, x, y) => node.dispatchEvent(new w.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
  const input = (node, value) => { Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set.call(node, value); node.dispatchEvent(new w.Event('input', { bubbles: true })); };
  const submit = id => w.document.getElementById(id).dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  t.after(() => { root.unmount(); dom.window.close(); assert.deepEqual(errors, []); });
  return { w, root, calls, intervals, responses, button, message, frameMessages, pointer, input, submit, setCursor: value => { cursor = value; }, data };
}
const ready = s => wait(() => s.w.document.querySelector('.widget-content')?.src.includes('flowhubWidgetToken') && !s.w.document.getElementById('boards').disabled);
async function edit(s) { const node = s.w.document.querySelector('.canvas-card'); node.dispatchEvent(new s.w.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 })); await wait(() => s.button('编辑组件')); s.button('编辑组件').click(); await wait(() => s.w.document.querySelector('#widgetEditor')?.src.includes('flowhubWidgetToken')); return s.w.document.querySelector('#widgetEditor'); }
async function more(s) { s.w.document.getElementById('canvasMore').click(); await wait(() => s.w.document.getElementById('newBoard')); }

if (require.main === module) {
test('glass follows native region availability and reduced transparency without reloading cards', async t => {
  let available = false, media;
  const s = setup(t, {
    installClock(w) {
      media = Object.assign(new w.EventTarget(), { matches: false });
      w.matchMedia = () => media;
      w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    },
    invoke: (_, args) => args.action === 'glassRegions' ? available : undefined,
  });
  await ready(s);
  const root = s.w.document.querySelector('.fh-canvas-app'), frame = root.querySelector('iframe');
  const regions = () => s.calls.filter(c => c.action === 'glassRegions').at(-1)?.payload;
  const toggle = detail => s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-glass', {detail}));
  assert.equal(regions(), undefined);
  toggle(true);
  await wait(() => regions()?.length === 1);
  assert.equal(regions()[0].width, 384);
  assert.equal(root.dataset.glass, 'false');
  available = true;
  root.querySelector('.canvas-card').style.width = '420px';
  await wait(() => root.dataset.glass === 'true');
  assert.equal(regions()[0].width, 420);
  // WKWebView does not necessarily expose the native preference to matchMedia.
  available = false;
  s.w.dispatchEvent(new s.w.Event('flowhub:display-options'));
  await wait(() => root.dataset.glass === 'false');
  available = true;
  s.w.dispatchEvent(new s.w.Event('flowhub:display-options'));
  await wait(() => root.dataset.glass === 'true');
  assert.equal(root.querySelector('iframe'), frame);
  const adjust = detail => s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-transparency', {detail}));
  adjust(85);
  const rootStyle = s.w.document.documentElement.style;
  await wait(() => rootStyle.getPropertyValue('--fh-card-transparency') === '85%');
  adjust(105);
  assert.equal(rootStyle.getPropertyValue('--fh-card-transparency'), '85%');
  assert.equal(root.querySelector('iframe'), frame);
  media.matches = true; media.dispatchEvent(new s.w.Event('change'));
  await wait(() => regions()?.length === 0 && root.dataset.glass === 'false');
  media.matches = false; media.dispatchEvent(new s.w.Event('change'));
  await wait(() => root.dataset.glass === 'true');
  toggle(false);
  await wait(() => regions()?.length === 0 && root.dataset.glass === 'false');
  assert.equal(root.querySelector('iframe'), frame);
});
test('React owns the entry and retains the original isolated bridge, with no legacy renderer', () => {
  const html = fs.readFileSync(path.join(app, 'ui/plugin-canvas.html'), 'utf8');
  assert.match(html, /id="canvas-root"/); assert.match(html, /plugin\/widget-frame.js/); assert.match(html, /react\/host.js/);
  assert.doesNotMatch(html, /plugin\/plugin-canvas\.(js|css)/);
  assert.equal(fs.existsSync(path.join(app, 'ui/plugin/plugin-canvas.js')), false);
});

test('native post-save warnings do not discard acknowledged layout changes',async t=>{
  const s=setup(t,{invoke:(_,args)=>args.action==='save'?{warning:'窗口状态未更新'}:undefined});
  await ready(s);
  s.w.document.getElementById('canvas-pinned').click();
  await wait(()=>s.w.document.getElementById('notice').textContent.includes('窗口状态未更新'));
  assert.equal(s.w.document.getElementById('canvas-pinned').getAttribute('aria-checked'),'true');
  s.w.document.querySelector('[data-resize]').dispatchEvent(new s.w.KeyboardEvent('keydown',{bubbles:true,key:'ArrowRight'}));
  await wait(()=>s.calls.filter(c=>c.action==='save').length===2);
  assert.equal(s.calls.filter(c=>c.action==='save').at(-1).payload.pinned,true);
});

test('editor waits for native storage, rejects duplicate saves and retries without replacing the draft', async t => {
  let rejectWrite, attempts = 0;
  const s = setup(t, { invoke(command, args) {
    if (args.action === 'save' && ++attempts === 1) return new Promise((_, reject) => { rejectWrite = reject; });
  } });
  await ready(s);
  const frame = await edit(s);
  s.frameMessages(frame);
  s.message(frame, { type: 'flowhub:widget-ready' });
  const submit = s.w.document.querySelector('button[form="widgetForm"]');
  await wait(() => !submit.disabled);
  const requests = () => s.responses.filter(m => m.type === 'flowhub:widget-save');
  async function save(attempt) {
    s.submit('widgetForm');
    await wait(() => requests().length === attempt);
    s.message(frame, { type:'flowhub:widget-config', id: requests().at(-1).id, config:{ filter:'new' } });
    await wait(() => attempts === attempt);
  }
  await save(1);
  s.submit('widgetForm');
  s.message(frame, { type:'flowhub:widget-editor-close' });
  assert.ok(submit.disabled);
  assert.equal(requests().length, 1);
  rejectWrite(Error('storage full'));
  await wait(() => s.w.document.querySelector('.canvas-editor-dialog [role="alert"]'));
  assert.equal(s.w.document.getElementById('widgetEditor'), frame);
  await save(2);
  await wait(() => !s.w.document.getElementById('widgetForm'));
  assert.equal(attempts, 2);
});

test('only authenticated editor messages can request discard, and reverting a draft closes without prompting', async t => {
  const s = setup(t, { sources:[{...source,widget:{...source.widget,presentation:{preview:'embedded'}}}] });
  await ready(s);
  const frame = await edit(s);
  const close = {type:'flowhub:widget-editor-close'};
  const send = config => s.message(frame, {type:'flowhub:widget-draft',config});
  send({filter:'first',order:[1,2]});
  send({filter:'first',order:[2,1]});
  s.message(frame, close, {source:s.w});
  s.message(frame, close, {data:{...close,token:'wrong'}});
  await new Promise(resolve => setTimeout(resolve,20));
  assert.ok(!s.button('继续编辑'));
  assert.ok(frame.isConnected);
  s.message(frame, close);
  await wait(() => s.button('继续编辑'));
  s.button('继续编辑').click();
  await wait(() => !s.button('继续编辑'));
  send({order:[1,2],filter:'first'});
  await new Promise(resolve => setTimeout(resolve,20));
  s.message(frame, close);
  await wait(() => !frame.isConnected);
  assert.ok(!s.calls.some(call => call.action === 'save'));
});

test('empty canvas explains how to add a component and opens the editor', async t => {
  const emptyLayout = layout(); emptyLayout.boards[0].cards = [];
  const s = setup(t, { layout: emptyLayout });
  await wait(() => s.button('添加第一个组件') && !s.w.document.getElementById('add').disabled);
  assert.equal(s.w.document.getElementById('add').textContent, '添加');
  assert.ok(s.w.document.querySelector('.canvas-blank[data-slot="empty"]'));
  assert.equal(s.w.document.querySelector('.canvas-blank [data-slot="empty-title"]').textContent, '还没有组件');
  assert.match(s.w.document.querySelector('.canvas-blank').textContent, /添加内置组件或已安装插件提供的组件/);
  s.button('添加第一个组件').click();
  await wait(() => s.w.document.getElementById('widgetForm'));
  assert.ok(s.w.document.querySelector('.fh-dialog.canvas-editor-dialog.canvas-simple-editor'));
  const css = fs.readFileSync(path.join(app, 'src/canvas/canvas.css'), 'utf8');
  assert.match(css, /\.fh-dialog\.canvas-editor-dialog\s*\{[^}]*height:\s*min\(/);
  assert.match(css, /\.canvas-editor-dialog #widgetForm\s*\{[^}]*overflow-y:\s*auto/);
});

test('any plugin can opt into folding and host previews independently of its id', async t => {
  const s = setup(t, {sources: [{...source, widget: {...source.widget,
    presentation: {preview: 'host', foldViews: ['']}}}]});
  await ready(s);
  const fold = s.w.document.querySelector('[data-foldable] .fh-widget-tools button');
  assert.equal(fold.getAttribute('aria-expanded'), 'true');
  fold.click();
  await wait(() => fold.getAttribute('aria-expanded') === 'false');
  fold.click();
  await wait(() => fold.getAttribute('aria-expanded') === 'true');
  await edit(s);
  assert.ok(s.w.document.querySelector('.draft-card[inert] iframe'));
});

test('machine settings use a wide frame and only resize the saved card on explicit request', async t => {
  const existing = layout();
  Object.assign(existing.boards[0].cards[0], { plugin: 'machines', width: 220, height: 130 });
  const machines = { ...source, id: 'machines', widget: { ...source.widget, interactive: false, minWidth: 220, minHeight: 130, presentation: { preview: "embedded", standardSize: [240,218], foldViews: ["widget",""] } } };
  const s = setup(t, { layout: existing, sources: [machines] });
  await ready(s);
  const frame = await edit(s);
  assert.ok(s.w.document.querySelector('.fh-widget-studio'));
  s.frameMessages(frame);
  s.message(frame, { type: 'flowhub:widget-ready' });
  await wait(() => s.button('恢复默认') && !s.button('恢复默认').disabled);
  const initial = s.responses.find(m => m.type === 'flowhub:widget-init');
  assert.equal(initial.context.cardSize.width, 220);
  assert.equal(initial.context.cardSize.height, 130);
  s.message(frame, { type: 'flowhub:widget-size', height: 1300 });
  assert.equal(frame.style.height, '');
  s.button('恢复默认').click();
  assert.ok(s.responses.some(m => m.change?.reset));
  assert.ok(!s.calls.some(call => call.action === 'save'));
  s.submit('widgetForm');
  const request = s.responses.find(m => m.type === 'flowhub:widget-save');
  s.message(frame, { type: 'flowhub:widget-config', id: request.id, config: { row: 'host', useStandardSize: true } });
  await wait(() => s.calls.some(call => call.action === 'save'));
  const saved = s.calls.find(call => call.action === 'save').payload.boards[0].cards[0];
  assert.equal(saved.width, 240);
  assert.equal(saved.height, 218);
  assert.deepEqual(saved.config, { row: 'host' });
});

test('editor drafts only reach the inert preview, which cannot run container actions', async t => {
  const saved = layout();
  saved.boards[0].cards[0].plugin = 'docker';
  const s = setup(t, { layout: saved, sources: [{ ...source, id: 'docker', widget:{...source.widget,presentation:{preview:'host'}} }] });
  await ready(s);
  const editor = await edit(s);
  const preview = s.w.document.querySelector('.draft-card[inert] iframe');
  s.frameMessages(preview);
  s.message(editor, { type:'flowhub:widget-ready' });
  s.message(editor, { type:'flowhub:widget-draft', config:{ project:'untrusted' } }, {source:preview.contentWindow});
  s.message(editor, { type:'flowhub:widget-draft', config:{ project:'sample' } });
  await wait(() => s.responses.some(message => message.frame === preview && message.context?.config.project === 'sample'));
  assert.ok(!s.responses.some(message => message.context?.config.project === 'untrusted'));
  s.message(preview, { type:'flowhub:widget-rpc', id:'test', params:{ action:'stop_preview' } });
  await wait(() => s.responses.some(message => message.id === 'test' && message.error));
  assert.ok(!s.calls.some(call => call.action === 'save' || call.command === 'plugin_widget_rpc'));
});

test('built-in local overview saves as a desktop card and keeps actions available when only the layout is locked', async t => {
  let autoHide = false;
  const builtin = { id: 'builtin:local-overview', title: '本机概览', builtin: 'local-overview' };
  let position = 'bottom', separateSpaces = false, dockDisplay = 0;
  const displays = [
    { id: 1, name: 'DELL P2419H', dockReachable: true, frame: { x: -202, y: -1080, width: 1920, height: 1080 } },
    { id: 2, name: '内建显示器', dockReachable: true, builtIn: true, frame: { x: 0, y: 0, width: 1512, height: 982 } },
  ];
  const s = setup(t, { sources: [builtin, source], invoke: (command, args) => {
    if (command !== 'local_overview_api') return;
    if (args.action === 'desktop') return { displays, separateSpaces, dock: { position, autoHide }, dockDisplay };
    if (args.action === 'resources') return { history: true, system: { cpuUsage: 12.5 } };
    if (args.action === 'moveDock') { dockDisplay = displays.findIndex(display => display.id === args.displayId); return null; }
    if (args.action === 'setDock') { position = args.position ?? position; autoHide = args.autoHide ?? autoHide; return {}; }
  } });
  await ready(s);
  s.w.document.getElementById('add').click();
  await wait(() => s.w.document.getElementById('source'));
  s.w.document.getElementById('source').click();
  const option = label => [...s.w.document.querySelectorAll('[role="option"]')].find(node => node.textContent === label);
  await wait(() => option('本机概览'));
  option('本机概览').click();
  await wait(() => s.button('添加到画布') && !s.button('添加到画布').disabled);
  assert.equal(s.w.document.getElementById('widgetEditor'), null);
  const preview = () => s.w.document.querySelector('.draft-card .local-overview-card');
  assert.ok(preview().closest('[inert]'));
  preview().closest('form').querySelector('[aria-label="上移物理内存"]').click();
  await wait(() => preview().querySelector('.local-metric-label').textContent.includes('物理内存'));
  assert.equal(s.calls.some(call => call.action === 'save'), false);
  s.button('恢复默认').click();
  await wait(() => preview().querySelector('.local-metric-label').textContent.includes('整机 CPU'));
  s.submit('widgetForm');
  const overview = () => s.w.document.querySelector('[data-builtin="local-overview"]');
  await wait(() => overview()?.textContent.includes('12.5%') && overview()?.textContent.includes('DELL P2419H'));
  const save = s.calls.find(call => call.action === 'save');
  const savedCard = save.payload.boards[0].cards.find(item => item.plugin === builtin.id);
  assert.equal(savedCard.id, overview().dataset.id);
  assert.equal(savedCard.height, 320);
  assert.deepEqual([...savedCard.config.metricOrder], ['cpu', 'memory', 'disk']);
  assert.equal(overview().querySelector('iframe'), null);

  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-layout-locked', { detail: true }));
  await wait(() => s.w.document.getElementById('add').disabled);
  const dockTrigger = () => s.button('左侧');
  const currentScreen = () => overview().querySelector('.local-display-target[aria-pressed="true"]');
  const targetScreen = () => overview().querySelector('.local-display-target[aria-label="将 Dock 移到 内建显示器"]');
  assert.equal(overview().querySelector('.local-display-map-tiles').dataset.arranged, 'true');
  assert.equal(overview().querySelector('.local-display-map').dataset.stacked, 'true');
  assert.equal(overview().querySelector('.local-display-map-tiles').style.getPropertyValue('--map-ratio'), String(1920 / 2062));
  assert.equal(currentScreen().parentElement.style.getPropertyValue('--screen-ratio'), String(1920 / 1080));
  assert.equal(targetScreen().parentElement.style.getPropertyValue('--screen-ratio'), String(1512 / 982));
  assert.equal(currentScreen().querySelector('.local-display-status').textContent, '当前 Dock');
  assert.equal(currentScreen().dataset.dockEdge, 'bottom');
  assert.ok(!overview().querySelector('.local-overview-card-dock [role="combobox"]'));
  dockTrigger().click();
  await wait(() => dockTrigger().getAttribute('aria-pressed') === 'true' && !dockTrigger().disabled);
  assert.equal(currentScreen().dataset.dockEdge, 'left');
  assert.deepEqual(s.calls.find(call => call.action === 'setDock'), {
    command: 'local_overview_api', action: 'setDock', position: 'left', boardId: 'default', cardId: savedCard.id,
  });
  assert.ok(targetScreen().disabled);
  const toggleHide = () => overview().querySelector('.local-auto-hide [role=switch]');
  toggleHide().click();
  await wait(() => toggleHide().getAttribute('aria-checked') === 'true' && !toggleHide().disabled);
  assert.equal(currentScreen().dataset.dockEdge, 'left');
  assert.equal(s.calls.find(call => call.autoHide)?.cardId, savedCard.id);
  overview().querySelector('h2').click();
  await wait(() => s.calls.some(call => call.action === 'open' && call.cardId === savedCard.id));
  targetScreen().click();
  assert.equal(s.calls.some(call => call.action === 'moveDock'), false);
  assert.match(overview().textContent, /需开启「显示器具有单独的空间」并重新登录/);
  separateSpaces = true;
  s.w.dispatchEvent(new s.w.Event('focus'));
  await wait(() => !targetScreen().disabled);
  targetScreen().click();
  await wait(() => currentScreen().getAttribute('aria-label') === '当前 Dock：内建显示器');
  assert.deepEqual(s.calls.find(call => call.action === 'moveDock'), {
    command: 'local_overview_api', action: 'moveDock', displayId: 2, boardId: 'default', cardId: savedCard.id,
  });
  const history = () => overview().querySelector('button[aria-label="查看整机 CPU历史曲线"]');
  assert.equal(history().querySelector('.local-metric-label').textContent, '整机 CPU');
  history().querySelector('.local-metric-label').click();
  await wait(() => s.calls.some(call => call.action === 'history'));
  assert.deepEqual(s.calls.find(call => call.action === 'history'), {
    command: 'local_overview_api', action: 'history', metric: 'cpu', boardId: 'default', cardId: savedCard.id,
  });
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-view-only', { detail: true }));
  await wait(() => dockTrigger().disabled && s.button('移到另一屏').disabled && history().disabled);
  assert.equal(toggleHide().getAttribute('aria-disabled'), 'true');
  assert.equal(currentScreen().getAttribute('aria-label'), '当前 Dock：内建显示器');
});

test('layout dropdown stays outside the isolated widget iframe layer', async t => {
  const s = setup(t); await ready(s);
  s.w.document.getElementById('boards').click();
  await wait(() => s.w.document.querySelector('[data-slot="select-content"]'));
  const popup = s.w.document.querySelector('[data-slot="select-content"]');
  assert.ok(popup.classList.contains('canvas-board-select-popup'));
  assert.equal(s.w.document.getElementById('canvas').contains(popup), false);
  assert.ok(popup.closest('.z-50'));
  const css = fs.readFileSync(path.join(app, 'src/canvas/canvas.css'), 'utf8');
  assert.match(css, /\.fh-canvas-app #canvas\s*\{[^}]*z-index:\s*0;[^}]*isolation:\s*isolate/);
  assert.match(css, /\.canvas-toolbar\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*1/);
});

test('icon-only drag and widget settings in More remain accessible in interactive mode', async t => {
  const s = setup(t); await ready(s);
  const drag = s.w.document.getElementById('dragSurface');
  assert.equal(drag.textContent.trim(), '');
  assert.equal(drag.getAttribute('aria-label'), '拖动桌面组件区域');
  assert.equal(drag.hasAttribute('title'), false);
  assert.equal(s.w.document.querySelector('[aria-label="画布操作说明"]'), null);
  assert.equal(s.w.document.querySelector('[aria-label="仅查看桌面组件"]').parentElement.hasAttribute('title'), false);
  assert.equal(s.w.document.getElementById('canvasSettings'), null);
  await more(s);
  s.w.document.getElementById('canvasSettings').click();
  await wait(() => s.calls.some(call => call.action === 'settings'));
  s.w.document.querySelector('.canvas-card').dispatchEvent(new s.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
  await wait(() => s.button('桌面组件设置'));
  s.button('桌面组件设置').click();
  await wait(() => s.calls.filter(call => call.action === 'settings').length === 2);
});

test('toolbar view-only switch persists immediately, locks the canvas, and settings can unlock it', async t => {
  const s = setup(t); await ready(s);
  const toggle = s.w.document.querySelector('[role=switch][aria-label="仅查看桌面组件"]');
  assert.ok(toggle);
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
  toggle.click();
  await wait(() => s.calls.some(call => call.action === 'setViewOnly'));
  assert.deepEqual(s.calls.find(call => call.action === 'setViewOnly').payload, { enabled: true });
  await wait(() => s.w.document.querySelector('.fh-canvas-app').dataset.viewOnly === 'true');
  assert.equal(toggle.getAttribute('aria-checked'), 'true');
  assert.equal(s.w.document.querySelector('.canvas-toolbar').hasAttribute('inert'), true);
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-view-only', { detail: false }));
  await wait(() => s.w.document.querySelector('.fh-canvas-app').dataset.viewOnly === 'false');
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
});

test('inline card settings use the canvas save queue and cannot edit another card', async t => {
  const saved = layout();
  saved.boards[0].cards.push({ ...card, id: 'two', config: { filter: 'second' } });
  let release;
  const s = setup(t, { layout: saved, invoke: (_command, args) => args.action === 'save' ? new Promise(resolve => { release = resolve; }) : undefined });
  await ready(s);
  const frame = s.w.document.querySelector('[data-id="one"] iframe');
  s.frameMessages(frame);
  const message = { type: 'flowhub:widget-rpc', id: 'save', params: { action: 'configureCard', patch: { sort: 'cpu', limit: 5 }, cardId: 'two' } };
  s.message(frame, message, { source: s.w });
  s.message(frame, message);
  await wait(() => release);
  const writes = s.calls.filter(call => call.action === 'save');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].payload.boards[0].cards.map(card => card.config), [{ filter: 'first', sort: 'cpu', limit: 5 }, { filter: 'second' }]);
  assert.equal(s.responses.some(message => message.type === 'flowhub:widget-result'), false);
  release();
  await wait(() => s.responses.some(message => message.type === 'flowhub:widget-result' && message.result.saved));
  assert.equal(s.w.document.querySelector('[data-id="one"] iframe'), frame);
});

test('More keyboard navigation skips disabled actions, restores focus and stays separate from card menus', async t => {
  const s = setup(t); await ready(s);
  const trigger = s.w.document.getElementById('canvasMore');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'menu');
  assert.equal(s.w.document.getElementById('newBoard'), null);
  trigger.focus();
  trigger.dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowDown' }));
  await wait(() => s.w.document.activeElement === s.button('新建布局'));
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(s.w.document.getElementById('canvasMenu').getAttribute('aria-label'), '布局与桌面组件操作');
  assert.equal(s.w.document.getElementById('removeBoard').disabled, true);
  s.button('新建布局').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'End' }));
  assert.equal(s.w.document.activeElement, s.button('桌面组件设置'));
  s.button('桌面组件设置').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' }));
  assert.equal(s.w.document.activeElement, s.button('回到屏幕内'));
  s.button('回到屏幕内').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' }));
  assert.equal(s.w.document.activeElement, s.button('紧凑状态条'));
  s.button('紧凑状态条').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' }));
  const glassItem = s.w.document.querySelector('[role=menuitem][aria-haspopup=dialog]');
  assert.equal(s.w.document.activeElement, glassItem);
  glassItem.dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' }));
  assert.equal(s.w.document.activeElement, s.button('重命名布局'));
  s.button('重命名布局').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
  await wait(() => !s.w.document.getElementById('canvasMenu'));
  assert.equal(s.w.document.activeElement, trigger);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  trigger.dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' }));
  await wait(() => s.w.document.activeElement === s.button('桌面组件设置'));
  s.w.document.activeElement.dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key:'Escape' }));
  await wait(() => s.w.document.activeElement === trigger);
  await more(s);
  s.w.document.querySelector('.canvas-card').dispatchEvent(new s.w.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
  await wait(() => s.button('编辑组件'));
  assert.equal(s.w.document.getElementById('newBoard'), null);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
});

test('toolbar glass panel retains cards, toggles glass and adjusts transparency without opening settings', async t => {
  const s = setup(t, {installClock(w) {
    w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    w.matchMedia = () => Object.assign(new w.EventTarget(), { matches:false });
  },invoke: (_,args) => args.action === 'glassRegions' ? true : undefined});
  await ready(s);
  const doc = s.w.document, card = doc.querySelector('.widget-content');
  await more(s);
  doc.querySelector('[role=menuitem][aria-haspopup=dialog]').click();
  await wait(() => doc.querySelector('#canvasMenu [role=switch]'));
  s.w.eval(fs.readFileSync(path.join(app,'ui/shared/theme.js'),'utf8'));
  doc.querySelector('#canvasMenu [data-tone=dark]').click();
  await wait(() => doc.documentElement.dataset.theme === 'dark');
  assert.equal(s.w.localStorage.getItem('flowhub.theme'),'dark');
  doc.querySelector('#canvasMenu [data-tone=light]').click();
  await wait(() => doc.documentElement.dataset.theme === 'light');
  assert.equal(s.w.localStorage.getItem('flowhub.theme'),'light');
  doc.querySelector('#canvasMenu [role=switch]').click();
  await wait(() => doc.querySelector('[data-glass=true]'));
  const slider = doc.querySelector('#canvasMenu input[type=range]');
  s.input(slider, '84');
  await wait(() => doc.querySelector('#canvas').getAttribute('aria-description')?.includes('84%'));
  assert.ok(s.calls.some(c => c.action === 'setGlassTransparency' && c.payload.value === 84));
  assert.equal(s.calls.some(c => c.action === 'settings'), false);
  slider.dispatchEvent(new s.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  await wait(() => !doc.getElementById('canvasMenu'));
  assert.equal(doc.activeElement,doc.getElementById('canvasMore'));
  assert.equal(card,doc.querySelector('.widget-content'));
});

test('More closes on trigger toggle, outside input, iframe focus, layout switch and native exit', async t => {
  const s = setup(t); await ready(s);
  const trigger = s.w.document.getElementById('canvasMore');
  await more(s); s.pointer(trigger, 'pointerdown', 20, 20); trigger.click();
  await wait(() => !s.w.document.getElementById('canvasMenu'));
  await more(s); s.pointer(s.w.document.getElementById('canvas'), 'pointerdown', 500, 400);
  await wait(() => !s.w.document.getElementById('canvasMenu'));
  await more(s); s.w.document.querySelector('iframe').focus();
  await wait(() => !s.w.document.getElementById('canvasMenu'));
  await more(s); s.w.document.getElementById('boards').click();
  await wait(() => s.w.document.querySelector('[role=option]'));
  s.w.document.querySelector('[role=option]').click();
  await wait(() => !s.w.document.getElementById('canvasMenu') && s.w.document.activeElement?.id === 'boards');
  await more(s); s.setCursor({ x: -1, y: -1 });
  await wait(() => !s.w.document.getElementById('canvasMenu'));
});

test('More anchors within a narrow resized window and dialogs restore the persistent trigger', async t => {
  const s = setup(t); await ready(s);
  const trigger = s.w.document.getElementById('canvasMore');
  trigger.getBoundingClientRect = () => ({ left: 290, top: 180, bottom: 210 });
  Object.defineProperty(s.w, 'innerWidth', { configurable: true, value: 320 });
  Object.defineProperty(s.w, 'innerHeight', { configurable: true, value: 240 });
  await more(s);
  const popup = s.w.document.getElementById('canvasMenu');
  assert.equal(popup.style.left, '144px'); assert.equal(popup.style.top, '102px');
  assert.equal(s.w.document.getElementById('canvas').contains(popup), false);
  Object.defineProperty(s.w, 'innerWidth', { configurable: true, value: 280 });
  s.w.dispatchEvent(new s.w.Event('resize')); assert.equal(popup.style.left, '104px');
  s.button('重命名布局').click();
  await wait(() => s.w.document.getElementById('boardName'));
  assert.equal(s.w.document.getElementById('canvasMenu'), null);
  s.button('取消').click();
  await wait(() => !s.w.document.getElementById('boardName') && s.w.document.activeElement === trigger);
});

test('More preserves layout limits and preview native settings restrictions', async t => {
  const full = layout();
  full.boards.push(...Array.from({ length: 11 }, (_, i) => ({ id: `board-${i}`, title: `布局 ${i}`, cards: [] })));
  const s = setup(t, { layout: full, preview: true }); await ready(s); await more(s);
  assert.equal(s.w.document.getElementById('newBoard').disabled, true);
  assert.equal(s.w.document.getElementById('removeBoard').disabled, false);
  assert.equal(s.w.document.getElementById('canvasSettings').disabled, true);
});

test('failed toolbar lock leaves the canvas interactive and reports the error', async t => {
  const s = setup(t, { invoke: (command, args) => args.action === 'setViewOnly' ? Promise.reject(Error('disk unavailable')) : undefined });
  await ready(s);
  s.w.document.querySelector('[role=switch][aria-label="仅查看桌面组件"]').click();
  await wait(() => s.w.document.getElementById('notice').textContent.includes('disk unavailable'));
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.viewOnly, 'false');
});

test('layout lock blocks geometry and editing but retains detail navigation and authenticated plugin RPC', async t => {
  const s = setup(t, { layout: { ...layout(), layoutLocked: true } }); await ready(s);
  const node = s.w.document.querySelector('.canvas-card'), frame = node.querySelector('iframe'); s.frameMessages(frame);
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.layoutLocked, 'true');
  assert.equal(s.w.document.getElementById('add').disabled, true);
  assert.equal(s.w.document.querySelector('.canvas-toolbar').hasAttribute('inert'), false);
  assert.equal(frame.tabIndex, 0);
  s.pointer(node.querySelector('.widget-hit'), 'pointerdown', 10, 10);
  s.pointer(node, 'pointermove', 210, 110); s.pointer(node, 'pointerup', 210, 110);
  const resize = node.querySelector('[data-resize]');
  assert.equal(resize.disabled, true);
  resize.dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
  assert.equal(node.style.left, '0px'); assert.equal(node.style.width, '384px');
  node.dispatchEvent(new s.w.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
  await wait(() => s.button('编辑组件'));
  assert.equal(s.button('编辑组件').disabled, true); assert.equal(s.button('移除组件').disabled, true);
  s.button('编辑组件').click(); s.button('移除组件').click();
  assert.equal(s.w.document.getElementById('widgetForm'), null);
  s.button('打开详情').click(); await wait(() => s.calls.some(call => call.action === 'detail'));
  node.click(); await wait(() => s.calls.filter(call => call.action === 'detail').length === 2);
  s.message(frame, { type: 'flowhub:widget-navigate', action: 'editor' });
  await new Promise(resolve => setTimeout(resolve, 15)); assert.equal(s.w.document.getElementById('widgetForm'), null);
  s.message(frame, { type: 'flowhub:widget-navigate', action: 'detail', selection: { row: 'host-a' } });
  await wait(() => s.calls.filter(call => call.action === 'detail').length === 3);
  assert.equal(s.calls.filter(call => call.action === 'detail').at(-1).payload.config.selection.row, 'host-a');
  s.message(frame, { type: 'flowhub:widget-rpc', id: 'locked-rpc', params: { action: 'list' } });
  await wait(() => s.responses.some(message => message.id === 'locked-rpc'));
  assert.ok(s.calls.some(call => call.command === 'plugin_widget_rpc'));
  assert.equal(s.calls.some(call => call.action === 'save'), false);
  await more(s);
  for (const id of ['newBoard', 'rename', 'removeBoard']) assert.equal(s.w.document.getElementById(id).disabled, true);
  assert.equal(s.w.document.getElementById('canvasSettings').disabled, false);
});

test('locked legacy geometry can switch layouts and pin with presentation-only native saves', async t => {
  const saved = layout(); saved.layoutLocked = true;
  delete saved.boards[0].cards[0].width; delete saved.boards[0].cards[0].height;
  saved.boards.push({ id: 'second', title: '第二布局', cards: [] });
  const s = setup(t, { layout: saved }); await ready(s);
  s.w.document.querySelector('[role=switch][aria-label="置顶"]').click();
  await wait(() => s.calls.some(call => call.action === 'save'));
  assert.deepEqual(s.calls.find(call => call.action === 'save').payload, { active: 'default', pinned: true });
  s.w.document.getElementById('boards').click(); await wait(() => s.w.document.querySelector('[role=option]'));
  [...s.w.document.querySelectorAll('[role=option]')].find(node => node.textContent === '第二布局').click();
  await wait(() => s.calls.filter(call => call.action === 'save').length === 2);
  assert.deepEqual(s.calls.filter(call => call.action === 'save').at(-1).payload, { active: 'second', pinned: true });
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.layoutLocked, 'true');
});

test('lock requests cancel a gesture immediately and failures preserve the original editable mode', async t => {
  let rejectLock;
  const s = setup(t, { invoke: (command, args) => args.action === 'setLayoutLocked' ? new Promise((resolve, reject) => { rejectLock = reject; }) : undefined }); await ready(s);
  const node = s.w.document.querySelector('.canvas-card');
  s.pointer(node.querySelector('.widget-hit'), 'pointerdown', 10, 10); s.pointer(node, 'pointermove', 210, 110);
  assert.equal(node.style.left, '200px');
  s.w.document.querySelector('[role=switch][aria-label="锁定布局"]').click(); await wait(() => rejectLock);
  assert.equal(node.style.left, '0px'); assert.equal(node.hasPointerCapture(undefined), true);
  s.pointer(node, 'pointerup', 210, 110);
  assert.equal(s.calls.some(call => call.action === 'save'), false);
  rejectLock(Error('disk unavailable'));
  await wait(() => s.w.document.getElementById('notice').textContent.includes('disk unavailable'));
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.layoutLocked, 'false');
  assert.equal(s.w.document.getElementById('add').disabled, false);
  node.querySelector('[data-resize]').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
  await wait(() => s.calls.some(call => call.action === 'save'));
});

test('mode events cancel editors and menus, and initial loads preserve each independently updated mode', async t => {
  let resolveGet;
  const s = setup(t, { invoke: (command, args) => args.action === 'get' ? new Promise(resolve => { resolveGet = resolve; }) : undefined });
  await wait(() => resolveGet);
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-layout-locked', { detail: true }));
  resolveGet({ ...s.data, layout: { ...s.data.layout, viewOnly: true } }); await ready(s);
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.layoutLocked, 'true');
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.viewOnly, 'true');
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-view-only', { detail: false }));
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-layout-locked', { detail: false }));
  await wait(() => !s.w.document.getElementById('add').disabled);
  await edit(s);
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-layout-locked', { detail: true }));
  await wait(() => !s.w.document.getElementById('widgetForm'));
  await more(s);
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-layout-locked', { detail: false }));
  await wait(() => !s.w.document.getElementById('canvasMenu'));
});

test('browser layout locking persists and restarts without granting native plugin access', async t => {
  const s = setup(t, { preview: true }); await ready(s);
  const toggle = () => s.w.document.querySelector('[role=switch][aria-label="锁定布局"]');
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  toggle().click(); await wait(() => toggle().getAttribute('aria-checked') === 'true');
  assert.equal(JSON.parse(s.w.localStorage.getItem('flowhub-canvas-preview')).layoutLocked, true);
  const restarted = setup(t, { preview: true, layout: JSON.parse(s.w.localStorage.getItem('flowhub-canvas-preview')) }); await ready(restarted);
  const restartedToggle = restarted.w.document.querySelector('[role=switch][aria-label="锁定布局"]');
  assert.equal(restartedToggle.getAttribute('aria-checked'), 'true');
  assert.equal(restarted.w.document.getElementById('add').disabled, true);
  restartedToggle.click(); await wait(() => restartedToggle.getAttribute('aria-checked') === 'false');
  assert.equal(JSON.parse(restarted.w.localStorage.getItem('flowhub-canvas-preview')).layoutLocked, false);
  assert.equal(s.calls.length, 0);
});

test('a remotely locked canvas restores board content after an older queued edit is rejected', async t => {
  let rejectSave;
  const s = setup(t, { invoke: (command, args) => args.action === 'save' ? new Promise((resolve, reject) => { rejectSave = reject; }) : undefined }); await ready(s);
  const node = s.w.document.querySelector('.canvas-card');
  node.querySelector('[data-resize]').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
  await wait(() => rejectSave); assert.equal(node.style.width, '394px');
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-layout-locked', { detail: true }));
  rejectSave(Error('布局已锁定'));
  await wait(() => node.style.width === '384px');
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.layoutLocked, 'true');
  assert.equal(s.w.document.getElementById('add').disabled, true);
});

test('newer mode events win over a delayed local mutation acknowledgement', async t => {
  for (const [action, event, label, field] of [
    ['setLayoutLocked', 'flowhub:canvas-layout-locked', '锁定布局', 'layoutLocked'],
    ['setViewOnly', 'flowhub:canvas-view-only', '仅查看桌面组件', 'viewOnly'],
  ]) {
    await t.test(action, async t => {
      let resolveMode;
      const s = setup(t, { invoke: (command, args) => args.action === action ? new Promise(resolve => { resolveMode = resolve; }) : undefined }); await ready(s);
      s.w.document.querySelector(`[role=switch][aria-label="${label}"]`).click(); await wait(() => resolveMode);
      s.w.dispatchEvent(new s.w.CustomEvent(event, { detail: false }));
      resolveMode(null);
      await wait(() => !s.w.document.querySelector(`[role=switch][aria-label="${label}"]`).disabled);
      assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset[field], 'false');
    });
  }
});

test('view-only locks dragging and left clicks, while right-click can exit without allowing edits', async t => {
  const locked = { ...layout(), viewOnly: true };
  const s = setup(t, { layout: locked }); await ready(s);
  const node = s.w.document.querySelector('.canvas-card');
  const frame = node.querySelector('iframe');
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.viewOnly, 'true');
  assert.equal(s.w.document.querySelector('.canvas-toolbar').hasAttribute('inert'), true);
  const css = fs.readFileSync(path.join(app, 'src/canvas/canvas.css'), 'utf8');
  assert.match(css, /\[data-view-only="true"\] \.canvas-toolbar\s*\{[^}]*display:\s*none/);
  assert.match(css, /\[data-view-only="true"\] \.canvas-card \.widget-content\s*\{[^}]*pointer-events:\s*none/);
  assert.equal(node.tabIndex, 0);
  assert.equal(frame.tabIndex, -1);
  s.pointer(node.querySelector('.widget-hit'), 'pointerdown', 10, 10);
  s.pointer(node, 'pointermove', 200, 100);
  s.pointer(node, 'pointerup', 200, 100);
  node.click();
  node.dispatchEvent(new s.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
  assert.equal(node.style.left, '0px');
  assert.equal(s.calls.some(call => call.action === 'detail' || call.action === 'save'), false);
  await wait(() => s.button('退出仅查看状态'));
  assert.equal(s.button('编辑组件').disabled, true);
  assert.equal(s.button('移除组件').disabled, true);
  s.button('编辑组件').click(); s.button('移除组件').click();
  assert.equal(s.w.document.getElementById('widgetForm'), null);
  assert.ok(s.w.document.querySelector('.canvas-card'));
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.viewOnly, 'true');
  s.button('退出仅查看状态').click();
  await wait(() => s.calls.some(call => call.action === 'setViewOnly' && call.payload.enabled === false));
  await wait(() => s.w.document.querySelector('.fh-canvas-app').dataset.viewOnly === 'false');
  assert.equal(node.tabIndex, 0);
  assert.equal(frame.tabIndex, 0);
  node.click();
  await wait(() => s.calls.some(call => call.action === 'detail'));
});

test('view-only keyboard menus skip disabled edits and allow explicit detail navigation', async t => {
  const s = setup(t, { layout: { ...layout(), viewOnly: true } }); await ready(s);
  const node = s.w.document.querySelector('.canvas-card');
  node.dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true }));
  await wait(() => s.button('退出仅查看状态'));
  s.button('打开详情').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
  assert.equal(s.w.document.activeElement, s.button('回到屏幕内'));
  s.button('回到屏幕内').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
  assert.equal(s.w.document.activeElement, s.button('桌面组件设置'));
  s.button('打开详情').click(); await wait(() => s.calls.some(call => call.action === 'detail'));
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.viewOnly, 'true');
});

test('an empty view-only board also exposes exit, and failed exit preserves the lock', async t => {
  const empty = { ...layout(), viewOnly: true }; empty.boards[0].cards = [];
  const s = setup(t, { layout: empty, invoke: (command, args) => args.action === 'setViewOnly' ? Promise.reject(Error('disk unavailable')) : undefined });
  await wait(() => s.w.document.getElementById('boards') && !s.w.document.getElementById('boards').disabled);
  s.w.document.getElementById('canvas').dispatchEvent(new s.w.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
  await wait(() => s.button('退出仅查看状态'));
  s.button('退出仅查看状态').click();
  await wait(() => s.w.document.getElementById('notice').textContent.includes('disk unavailable'));
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.viewOnly, 'true');
});

test('pin, board create/rename/switch/delete and native drag/close persist correctly', async t => {
  const s = setup(t); await ready(s);
  s.w.document.querySelector('[role=switch]').click(); await wait(() => s.calls.some(call => call.action === 'save' && call.payload.pinned));
  s.w.document.getElementById('dragSurface').dispatchEvent(new s.w.MouseEvent('mousedown', { bubbles: true, button: 0 }));
  s.w.document.getElementById('closeSurface').click();
  assert.ok(s.calls.some(call => call.action === 'drag')); assert.ok(s.calls.some(call => call.action === 'close'));
  await more(s); s.button('新建布局').click(); await wait(() => s.w.document.getElementById('boardName'));
  assert.equal(s.w.document.getElementById('boardName').labels[0].textContent, '布局名称');
  assert.equal(s.w.document.querySelector('#nameForm [type=submit]').disabled, true);
  s.input(s.w.document.getElementById('boardName'), '工作'); s.submit('nameForm');
  await wait(() => s.calls.filter(call => call.action === 'save').at(-1)?.payload.boards.length === 2);
  await more(s); s.button('重命名布局').click(); await wait(() => s.w.document.getElementById('boardName'));
  s.input(s.w.document.getElementById('boardName'), '新工作'); s.submit('nameForm');
  await wait(() => s.calls.filter(call => call.action === 'save').at(-1)?.payload.boards.some(board => board.title === '新工作'));
  s.w.document.getElementById('boards').click(); await wait(() => s.w.document.querySelector('[role=option]'));
  [...s.w.document.querySelectorAll('[role=option]')].find(node => node.textContent === '默认布局').click(); await ready(s);
  await more(s); s.w.document.getElementById('removeBoard').click(); await wait(() => s.w.document.getElementById('confirmDelete'));
  assert.match(s.w.document.querySelector('.canvas-board-dialog p').textContent, /默认布局.*1 个组件/);
  s.w.document.getElementById('confirmDelete').click(); await wait(() => s.calls.filter(call => call.action === 'save').at(-1)?.payload.boards.length === 1);
  assert.equal(s.calls.filter(call => call.action === 'save').at(-1).payload.boards[0].title, '新工作');
});

test('snapshots refresh in place and stale refreshes preserve newly saved geometry', async t => {
  let resolveGet, defer = false;
  const s = setup(t, { invoke: (command, args) => args.action === 'get' && defer ? new Promise(resolve => { resolveGet = resolve; }) : undefined }); await ready(s);
  const frame = s.w.document.querySelector('.widget-content'); s.frameMessages(frame);
  s.data.sources[0].snapshot.count = 2;
  s.intervals.find(timer => timer.ms === 15000).callback(); await wait(() => s.responses.some(message => message.context?.snapshot.count === 2));
  assert.equal(s.w.document.querySelector('.widget-content'), frame);
  defer = true; s.intervals[0].callback(); await wait(() => resolveGet);
  s.w.document.querySelector('[data-resize]').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
  await wait(() => s.calls.some(call => call.action === 'save'));
  resolveGet(structuredClone(s.data)); await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(s.w.document.querySelector('.canvas-card').style.width, '394px'); assert.equal(s.w.document.querySelector('.widget-content'), frame);
});

test('desktop snapshots keep refreshing while hidden and refresh on return', async t => {
  const s = setup(t); await ready(s);
  const frame = s.w.document.querySelector('.widget-content'); s.frameMessages(frame);
  let hidden = true;
  Object.defineProperty(s.w.document, 'hidden', { configurable: true, get: () => hidden });
  s.data.sources[0].snapshot.count = 2;
  s.intervals.find(timer => timer.ms === 15000).callback();
  await wait(() => s.responses.some(message => message.context?.snapshot.count === 2));
  hidden = false;
  s.data.sources[0].snapshot.count = 3;
  s.w.document.dispatchEvent(new s.w.Event('visibilitychange'));
  await wait(() => s.responses.some(message => message.context?.snapshot.count === 3));
  assert.equal(s.w.document.querySelector('.widget-content'), frame);
  assert.equal(s.intervals.filter(timer => timer.ms === 15000).length, 1, 'document return must reuse the existing refresh timer');
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-lifecycle', { detail: { active: false, revision: 1 } }));
  await wait(() => s.responses.some(message => message.type === 'flowhub:widget-lifecycle' && !message.active));
  assert.equal(s.w.document.querySelector('.widget-content'), frame);
  const gets = s.calls.filter(call => call.action === 'get').length;
  s.w.document.dispatchEvent(new s.w.Event('visibilitychange'));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(s.calls.filter(call => call.action === 'get').length, gets, 'document visibility must not restart a native-hidden canvas');
});

test('pointer drag, cancellation, resize minimum and keyboard resize keep frames mounted', async t => {
  const s = setup(t); await ready(s); const node = s.w.document.querySelector('.canvas-card'), frame = node.querySelector('iframe'), hit = node.querySelector('.widget-hit');
  s.pointer(hit, 'pointerdown', 10, 10); s.pointer(node, 'pointermove', 210, 120); assert.equal(node.style.left, '200px');
  s.pointer(node, 'pointercancel', 210, 120); assert.equal(node.style.left, '0px'); assert.equal(s.calls.filter(call => call.action === 'save').length, 0);
  s.pointer(hit, 'pointerdown', 10, 10); s.pointer(node, 'pointermove', 410, 310); s.pointer(node, 'pointerup', 410, 310);
  await wait(() => s.calls.some(call => call.action === 'save'));
  const resize = node.querySelector('[data-resize]'); s.pointer(resize, 'pointerdown', 380, 350); s.pointer(node, 'pointermove', -100, -100); s.pointer(node, 'pointerup', -100, -100);
  await wait(() => node.style.width === '330px'); assert.equal(node.style.height, '290px');
  resize.dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' })); await wait(() => node.style.width === '340px');
  assert.equal(node.querySelector('iframe'), frame);
});

test('editor waits for authenticated readiness and save; double submits and foreign replies are ignored', async t => {
  const s = setup(t); await ready(s); const frame = await edit(s); s.frameMessages(frame);
  const submit = () => s.w.document.querySelector('button[form="widgetForm"]');
  assert.equal(submit().form, s.w.document.getElementById('widgetForm'));
  assert.equal(s.w.document.getElementById('widgetForm').contains(submit()), false);
  s.message(frame, { type: 'flowhub:widget-size', height: 398 });
  assert.equal(frame.style.height, '398px');
  assert.equal(s.w.document.querySelectorAll('#widgetForm [data-slot="field"]').length, 2);
  assert.equal(s.w.document.getElementById('cardTitle').labels[0].textContent, '卡片名称');
  assert.equal(submit().disabled, true);
  s.message(frame, { type: 'flowhub:widget-ready' }, { source: s.w });
  s.message(frame, { type: 'flowhub:widget-ready', token: 'wrong' }, { data: { type: 'flowhub:widget-ready', token: 'wrong' } });
  await new Promise(resolve => setTimeout(resolve, 15)); assert.equal(submit().disabled, true);
  s.message(frame, { type: 'flowhub:widget-ready' }); await wait(() => !submit().disabled);
  s.submit('widgetForm'); s.submit('widgetForm'); await wait(() => s.responses.some(message => message.type === 'flowhub:widget-save'));
  const saves = s.responses.filter(message => message.type === 'flowhub:widget-save'); assert.equal(saves.length, 1);
  s.message(frame, { type: 'flowhub:widget-config', id: saves[0].id, config: { filter: 'bad' } }, { source: s.w });
  assert.equal(s.calls.filter(call => call.action === 'save').length, 0);
  s.message(frame, { type: 'flowhub:widget-config', id: saves[0].id, config: { filter: 'saved' } });
  await wait(() => !s.w.document.querySelector('[role="dialog"]'));
  await wait(() => s.calls.some(call => call.action === 'save'));
  assert.equal(s.calls.find(call => call.action === 'save').payload.boards[0].cards[0].config.filter, 'saved');
});

test('editor plugin title does not activate the select, while the trigger keeps its accessible name and keyboard behavior', async t => {
  const s = setup(t); await ready(s); await edit(s);
  const title = s.w.document.getElementById('sourceLabel');
  const trigger = s.w.document.getElementById('source');
  assert.equal(trigger.getAttribute('aria-labelledby'), title.id);
  title.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  trigger.click();
  await wait(() => s.w.document.querySelector('.canvas-editor-select-popup'));
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  trigger.dispatchEvent(new s.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await wait(() => trigger.getAttribute('aria-expanded') === 'false');
});

test('native pointer exit preserves a pending editor; changing edit mode ignores late save replies', async t => {
  const s = setup(t); await ready(s); const frame = await edit(s); s.frameMessages(frame);
  s.message(frame, { type: 'flowhub:widget-ready' }); await wait(() => !s.w.document.querySelector('button[form="widgetForm"]').disabled);
  s.submit('widgetForm'); await wait(() => s.responses.some(message => message.type === 'flowhub:widget-save'));
  const save = s.responses.find(message => message.type === 'flowhub:widget-save');
  s.setCursor({ x: -20, y: -20 }); await wait(() => s.w.document.querySelector('.surface-inactive'));
  assert.equal(s.w.document.getElementById('widgetEditor'), frame);
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-layout-locked', { detail: true }));
  await wait(() => s.w.document.querySelector('.fh-canvas-app').dataset.layoutLocked==='true');
  s.message(frame, { type: 'flowhub:widget-config', id: save.id, config: { late: true } });
  await wait(() => s.w.document.querySelector('.canvas-editor-dialog [role=alert]'));
  assert.equal(s.w.document.getElementById('widgetEditor'),frame);
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(s.calls.filter(call => call.action === 'save').length, 0);
});

test('native hover closes pointer menus, re-entry shows toolbar, keyboard menu remains usable', async t => {
  const s = setup(t); await ready(s); const node = s.w.document.querySelector('.canvas-card');
  node.dispatchEvent(new s.w.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 })); await wait(() => s.button('编辑组件'));
  s.setCursor({ x: 600, y: 450 }); await wait(() => !s.button('编辑组件'));
  s.setCursor({ x: -1, y: -1 }); await wait(() => s.w.document.querySelector('.surface-inactive'));
  s.setCursor({ x: 20, y: 20 }); await wait(() => !s.w.document.querySelector('.surface-inactive'));
  node.dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true })); await wait(() => s.button('编辑组件'));
  s.setCursor({ x: 600, y: 450 }); await new Promise(resolve => setTimeout(resolve, 400)); assert.ok(s.button('编辑组件'));
  s.button('打开详情').dispatchEvent(new s.w.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' })); assert.equal(s.w.document.activeElement, s.button('编辑组件'));
  s.button('移除组件').click(); await wait(() => !s.w.document.querySelector('.canvas-card'));
});

test('preview only writes its browser layout and denies plugin RPC despite authenticated messages', async t => {
  const s = setup(t, { preview: true }); await ready(s); const frame = s.w.document.querySelector('.widget-content'); s.frameMessages(frame);
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  s.message(frame, { type: 'flowhub:widget-rpc', id: 'rpc', params: { action: 'write' } });
  await wait(() => s.responses.some(message => message.id === 'rpc'));
  assert.match(s.responses.find(message => message.id === 'rpc').error, /不支持插件调用/);
  s.w.document.querySelector('[role=switch]').click(); await wait(() => JSON.parse(s.w.localStorage.getItem('flowhub-canvas-preview')).pinned);
  assert.equal(s.calls.length, 0); assert.match(s.w.document.body.textContent, /浏览器预览/);
  assert.equal(s.w.document.getElementById('closeSurface').disabled, true);
});

test('invalid preview addresses offer a return route without fetching or overwriting saved layout', async t => {
  for (const address of ['插件预览地址', 'javascript:alert(1)', 'file:///tmp/demo']) {
    await t.test(address, async t => {
      let fetched = false;
      const s = setup(t, { preview: address, fetch: async () => { fetched = true; throw Error('must not fetch'); } });
      await wait(() => s.w.document.getElementById('notice')?.textContent.includes('预览地址无效'));
      const stored = s.w.localStorage.getItem('flowhub-canvas-preview');
      assert.equal(fetched, false);
      assert.equal(s.w.document.getElementById('add').disabled, true);
      assert.equal(s.w.document.getElementById('canvasMore').disabled, true);
      assert.equal(s.w.document.querySelector('.canvas-preview-return').getAttribute('href'), 'plugin-canvas.html');
      assert.doesNotMatch(s.w.document.body.textContent, /TypeError|Invalid base URL/);
      s.intervals[0].callback();
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(s.w.localStorage.getItem('flowhub-canvas-preview'), stored);
    });
  }
});

test('preview directories without a trailing slash load the manifest and report unavailable services clearly', async t => {
  let requested;
  const s = setup(t, { preview: 'https://localhost/demo', fetch: async url => { requested = String(url); throw TypeError('Failed to fetch'); } });
  await wait(() => s.w.document.getElementById('notice')?.textContent.includes('预览服务已启动'));
  assert.equal(requested, 'https://localhost/demo/widget-preview.json');
  assert.ok(s.w.document.querySelector('.canvas-preview-return'));
  assert.equal(s.w.document.getElementById('add').disabled, true);
  assert.doesNotMatch(s.w.document.body.textContent, /TypeError|Failed to fetch/);
});

test('preview retry normalizes query and hash, clears the return link and loads the saved layout', async t => {
  const requests = []; let available = false;
  const s = setup(t, { preview: 'http://localhost/demo?x=1#section', fetch: async url => {
    requests.push(String(url));
    if (!available) throw TypeError('Failed to fetch');
    return { ok: true, json: async () => structuredClone(source) };
  } });
  await wait(() => s.w.document.querySelector('.canvas-preview-return'));
  const stored = s.w.localStorage.getItem('flowhub-canvas-preview');
  assert.equal(s.w.document.getElementById('add').disabled, true);
  available = true; s.intervals[0].callback(); await ready(s);
  assert.deepEqual(requests, ['http://localhost/demo/widget-preview.json', 'http://localhost/demo/widget-preview.json']);
  assert.equal(s.w.document.querySelector('.canvas-preview-return'), null);
  assert.equal(s.w.document.getElementById('notice').textContent, '浏览器预览 · 只读模拟数据');
  assert.ok(s.w.document.querySelector('[data-id="one"]'));
  assert.equal(new URL(s.w.document.querySelector('.widget-content').src).pathname, '/demo/card.html');
  assert.equal(s.w.localStorage.getItem('flowhub-canvas-preview'), stored);
  assert.equal(s.calls.length, 0);
});

test('failed inline preferences cannot leak into queued resize, rename or later detail requests', async t => {
  let rejectWrite;
  const writes = [];
  const s = setup(t,{ invoke(_, args) {
    if (args.action !== 'save') return;
    writes.push(args.payload);
    if (writes.length === 1) return new Promise((_,reject) => { rejectWrite = reject; });
  }});
  await ready(s);
  const frame = s.w.document.querySelector('.widget-content');
  s.frameMessages(frame);
  s.message(frame,{type:'flowhub:widget-rpc', id:'layout', params:{action:'configureCard',patch:{deviceLayout:'horizontal'}}});
  await wait(() => rejectWrite);
  s.w.document.querySelector('[data-resize]').dispatchEvent(new s.w.KeyboardEvent('keydown',{bubbles:true,key:'ArrowRight'}));
  assert.equal(writes.length,1);
  rejectWrite(Error('disk full'));
  await wait(() => writes.length===2);
  assert.equal(writes[1].boards[0].cards[0].width,394);
  assert.ok(s.responses.some(m=>m.id==='layout' && m.error));
  await more(s); s.button('重命名布局').click(); await wait(()=>s.w.document.getElementById('boardName'));
  s.input(s.w.document.getElementById('boardName'),'其他工作'); s.submit('nameForm');
  await wait(()=>writes.length===3);
  for (const write of writes.slice(1)) assert.deepEqual(write.boards[0].cards[0].config, card.config);
  s.message(frame,{type:'flowhub:widget-navigate',action:'detail'});
  await wait(()=>s.calls.some(c=>c.action==='detail'));
  assert.deepEqual(s.calls.find(c=>c.action==='detail').payload.config, card.config);
});

test('failed optimistic resize rolls back while unrelated queued pin survives',async t=>{
  let rejectWrite;
  const writes=[];
  const s=setup(t,{invoke(_,args){
    if(args.action!=='save')return;
    writes.push(args.payload);
    if(writes.length===1)return new Promise((_,reject)=>{rejectWrite=reject;});
  }});
  await ready(s);
  const node=s.w.document.querySelector('.canvas-card');
  node.querySelector('[data-resize]').dispatchEvent(new s.w.KeyboardEvent('keydown',{bubbles:true,key:'ArrowRight'}));
  await wait(()=>rejectWrite);
  s.w.document.getElementById('canvas-pinned').click();
  rejectWrite(Error('disk full'));
  await wait(()=>writes.length===2 && node.style.width==='384px');
  assert.equal(writes[1].pinned,true);
  assert.equal(writes[1].boards[0].cards[0].width,384);
});

test('external layout lock and view-only suspend a dirty editor and preserve it across unlock',async t=>{
  const s=setup(t);await ready(s);
  const frame=await edit(s); s.frameMessages(frame);
  s.message(frame,{type:'flowhub:widget-ready'});
  const title=s.w.document.getElementById('cardTitle');
  s.input(title,'未完成的修改');
  const submit=s.w.document.querySelector('button[form="widgetForm"]');
  await wait(()=>!submit.disabled);
  for(const event of ['flowhub:canvas-layout-locked','flowhub:canvas-view-only']){
    s.w.dispatchEvent(new s.w.CustomEvent(event,{detail:true}));
    await wait(()=>submit.disabled);
    assert.equal(s.w.document.getElementById('widgetEditor'),frame);
    assert.equal(title.value,'未完成的修改');
    s.submit('widgetForm');
    s.w.dispatchEvent(new s.w.CustomEvent(event,{detail:false}));
    await wait(()=>!submit.disabled);
    assert.equal(title.value,'未完成的修改');
  }
  assert.ok(!s.responses.some(m=>m.type==='flowhub:widget-save'));
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-return',{detail:{boardId:'default',cardId:'one'}}));
  s.button('取消').click();
  await wait(()=>s.button('放弃修改'));
  s.button('放弃修改').click();
  await wait(()=>!frame.isConnected);
  assert.ok(!s.calls.some(c=>c.action==='save'));
});

test('save queue serializes immutable snapshots and recovers after a failure', async t => {
  let rejectFirst, count = 0;
  const s = setup(t, { invoke: (command, args) => { if (args.action === 'save' && ++count === 1) return new Promise((resolve, reject) => { rejectFirst = reject; }); } });
  await ready(s); s.w.document.querySelector('[role=switch]').click(); await wait(() => rejectFirst);
  s.w.document.querySelector('[role=switch]').click(); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(count, 1);
  rejectFirst(Error('disk unavailable')); await wait(() => count === 2);
  const saves = s.calls.filter(call => call.action === 'save'); assert.equal(saves[0].payload.pinned, true); assert.equal(saves[1].payload.pinned, false);
});
test('first-load failure retries the actual saved layout before enabling changes', async t => {
  let attempts = 0;
  const s = setup(t, { invoke: (command, args) => args.action === 'get' && ++attempts === 1 ? Promise.reject(Error('offline')) : undefined });
  await wait(() => s.w.document.getElementById('notice')?.textContent.includes('offline'));
  assert.equal(s.w.document.getElementById('add').disabled, true);
  assert.equal(s.w.document.getElementById('canvasMore').disabled, true);
  s.intervals[0].callback(); await ready(s);
  assert.ok(s.w.document.querySelector('[data-id="one"]'));
  s.w.document.querySelector('[role=switch]').click();
  await wait(() => s.calls.some(call => call.action === 'save'));
  assert.equal(s.calls.find(call => call.action === 'save').payload.boards[0].cards[0].id, 'one');
});

test('detail requests wait for pending layout saves, send source identity and expose retry after opening fails', async t => {
  let finishSave, detailAttempts=0;
  const s=setup(t,{invoke:(command,args)=>{
    if(args.action==='save')return new Promise(resolve=>{finishSave=resolve;});
    if(args.action==='detail'&&++detailAttempts===1)return Promise.reject(Error('window unavailable'));
  }});await ready(s);
  const node=s.w.document.querySelector('.canvas-card');
  node.querySelector('[data-resize]').dispatchEvent(new s.w.KeyboardEvent('keydown',{bubbles:true,key:'ArrowRight'}));await wait(()=>finishSave);
  node.click();await new Promise(resolve=>setTimeout(resolve,15));assert.equal(s.calls.some(call=>call.action==='detail'),false);
  finishSave(null);await wait(()=>s.button('重试打开详情'));
  const detail=s.calls.find(call=>call.action==='detail');assert.equal(detail.payload.boardId,'default');assert.equal(detail.payload.cardId,'one');assert.equal(detail.payload.plugin,'test');
  s.button('重试打开详情').click();await wait(()=>detailAttempts===2&&!s.button('重试打开详情'));
  assert.equal(node.dataset.selected,'true');
});

test('widgets without a declared detail page do not advertise or invoke detail navigation',async t=>{
  const noDetail={...source,widget:{...source.widget}};delete noDetail.widget.detail;
  const s=setup(t,{sources:[noDetail]});await ready(s);const node=s.w.document.querySelector('.canvas-card');
  node.click();node.dispatchEvent(new s.w.KeyboardEvent('keydown',{bubbles:true,key:'Enter'}));
  node.dispatchEvent(new s.w.MouseEvent('contextmenu',{bubbles:true,clientX:20,clientY:20}));await wait(()=>s.button('编辑组件'));
  assert.equal(s.button('打开详情'),undefined);assert.doesNotMatch(node.getAttribute('aria-label'),/打开详情/);
  await new Promise(resolve=>setTimeout(resolve,15));assert.equal(s.calls.some(call=>call.action==='detail'),false);
});

test('return targets restore board selection and focus without changing layout modes or writing cards',async t=>{
  const saved={...layout(),active:'other',layoutLocked:true,viewOnly:true};saved.boards.push({id:'other',title:'其他布局',cards:[{...card,id:'two'}]});
  const s=setup(t,{layout:saved,returnTarget:{boardId:'default',cardId:'one'}});await ready(s);
  await wait(()=>s.w.document.querySelector('[data-id=one]')?.dataset.selected==='true');
  assert.equal(s.w.document.activeElement,s.w.document.querySelector('[data-id=one]'));
  assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.layoutLocked,'true');assert.equal(s.w.document.querySelector('.fh-canvas-app').dataset.viewOnly,'true');
  assert.equal(s.calls.some(call=>call.action==='save'),false);
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-return',{detail:{boardId:'other',cardId:'two'}}));
  await wait(()=>s.w.document.querySelector('[data-id=two]')?.dataset.selected==='true');
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-return',{detail:{boardId:'default',cardId:'one',invalid:true}}));
  await wait(()=>s.w.document.getElementById('notice').textContent.includes('原组件已移除或更换'));
  assert.ok(s.w.document.querySelector('[data-id=two]'));assert.equal(s.w.document.querySelector('[data-selected=true]'),null);
});

test('cold get and browser return query retain the original board and selected card',async t=>{
  const saved={...layout(),active:'other'};saved.boards.push({id:'other',title:'其他布局',cards:[{...card,id:'two'}]});
  const native=setup(t,{layout:saved,invoke:(command,args)=>args.action==='get'?Promise.resolve({layout:saved,sources:[source],returnTarget:{boardId:'default',cardId:'one'}}):undefined});await ready(native);
  await wait(()=>native.w.document.querySelector('[data-id=one]')?.dataset.selected==='true');
  const preview=setup(t,{preview:true,layout:saved,url:'http://localhost/plugin-canvas.html?preview=http%3A%2F%2Flocalhost%2Fdemo%2F&board=default&card=one&returnPlugin=test&custom=kept'});await ready(preview);
  await wait(()=>preview.w.document.querySelector('[data-id=one]')?.dataset.selected==='true');
  assert.equal(JSON.parse(preview.w.localStorage.getItem('flowhub-canvas-preview')).active,'default');assert.equal(preview.calls.length,0);
});

test('an already handled warm return is not replayed by the next native get after a user switches boards',async t=>{
  const saved=layout();saved.boards.push({id:'other',title:'其他布局',cards:[{...card,id:'two'}]});
  const target={boardId:'default',cardId:'one',plugin:'test',requestId:'return-1'};let duplicate=false;
  const s=setup(t,{layout:saved,invoke:(command,args)=>args.action==='get'?Promise.resolve({layout:saved,sources:[source],returnTarget:duplicate?target:null}):undefined});await ready(s);
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-return',{detail:target}));await wait(()=>s.w.document.querySelector('[data-id=one]')?.dataset.selected==='true');
  s.w.document.getElementById('boards').click();await wait(()=>s.w.document.querySelector('[role=option]'));
  [...s.w.document.querySelectorAll('[role=option]')].find(node=>node.textContent==='其他布局').click();await wait(()=>s.w.document.querySelector('[data-id=two]'));
  duplicate=true;s.intervals[0].callback();await wait(()=>s.calls.filter(call=>call.action==='get').length===2);await new Promise(resolve=>setTimeout(resolve,20));
  assert.ok(s.w.document.querySelector('[data-id=two]'));assert.equal(s.w.document.querySelector('[data-id=one]'),null);
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-return',{detail:{...target,requestId:'return-2'}}));await wait(()=>s.w.document.querySelector('[data-id=one]')?.dataset.selected==='true');
});

test('return targets reject a locally replaced plugin even when the persisted board and card IDs match',async t=>{
  const saved=layout();saved.active='other';saved.boards[0].cards[0].plugin='replacement';saved.boards.push({id:'other',title:'其他布局',cards:[{...card,id:'two'}]});
  const s=setup(t,{layout:saved,sources:[source,{...source,id:'replacement'}]});await ready(s);
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-return',{detail:{boardId:'default',cardId:'one',plugin:'test',requestId:'return-replaced'}}));
  await wait(()=>s.w.document.getElementById('notice').textContent.includes('原组件已移除或更换'));
  assert.ok(s.w.document.querySelector('[data-id=two]'));assert.equal(s.w.document.querySelector('[data-selected=true]'),null);
});

test('a new return received during startup wins over an older deferred get fallback',async t=>{
  const saved=layout();saved.boards.push({id:'other',title:'其他布局',cards:[{...card,id:'two'}]});
  let resolveGet;
  const s=setup(t,{layout:saved,invoke:(command,args)=>args.action==='get'?new Promise(resolve=>{resolveGet=resolve;}):undefined});
  await wait(()=>resolveGet);
  s.w.dispatchEvent(new s.w.CustomEvent('flowhub:canvas-return',{detail:{boardId:'other',cardId:'two',plugin:'test',requestId:'new-return'}}));
  resolveGet({layout:saved,sources:[source],returnTarget:{boardId:'default',cardId:'one',plugin:'test',requestId:'old-return'}});
  await ready(s);await wait(()=>s.w.document.querySelector('[data-id=two]')?.dataset.selected==='true');
  assert.equal(s.w.document.querySelector('[data-id=one]'),null);assert.equal(s.w.document.activeElement,s.w.document.querySelector('[data-id=two]'));
});

test('toolbar blank space drags the window and menus offer recenter recovery',async t=>{
  const s=setup(t);
  await ready(s);
  const toolbar=s.w.document.querySelector('.canvas-toolbar');
  const divider=toolbar.querySelector('.toolbar-divider');
  toolbar.dispatchEvent(new s.w.MouseEvent('mousedown',{bubbles:true,button:0}));
  await wait(()=>s.calls.filter(c=>c.action==='drag').length===1);
  divider.dispatchEvent(new s.w.MouseEvent('mousedown',{bubbles:true,button:0}));
  await wait(()=>s.calls.filter(c=>c.action==='drag').length===2);
  s.w.document.getElementById('canvas-pinned').dispatchEvent(new s.w.MouseEvent('mousedown',{bubbles:true,button:0}));
  s.w.document.getElementById('add').dispatchEvent(new s.w.MouseEvent('mousedown',{bubbles:true,button:0}));
  await new Promise(resolve=>setTimeout(resolve,15));
  assert.equal(s.calls.filter(c=>c.action==='drag').length,2);
  await more(s);
  const toolbarRecenter=s.w.document.getElementById('recenterCanvas');
  assert.ok(toolbarRecenter);
  assert.equal(toolbarRecenter.textContent,'回到屏幕内');
  toolbarRecenter.click();
  await wait(()=>s.calls.filter(c=>c.action==='recenter').length===1);
  s.w.document.querySelector('.canvas-card').dispatchEvent(new s.w.MouseEvent('contextmenu',{bubbles:true,clientX:20,clientY:20}));
  await wait(()=>s.button('回到屏幕内'));
  s.button('回到屏幕内').click();
  await wait(()=>s.calls.filter(c=>c.action==='recenter').length===2);
});

test('local overview stacks overview and audio when tall or without dock, and keeps tabs when compact',async t=>{
  const makeLayout=height=>({active:'default',pinned:false,boards:[{id:'default',title:'默认布局',cards:[{id:'ov',plugin:'builtin:local-overview',title:'本机概览',view:'widget',size:'medium',width:320,height,x:0,y:0}]}]});
  const builtinSource={id:'builtin:local-overview',title:'本机概览',builtin:'local-overview'};
  const tall=setup(t,{layout:makeLayout(644),sources:[builtinSource]});
  await wait(()=>tall.w.document.querySelector('.local-overview-card'));
  assert.equal(tall.w.document.querySelector('.local-card-tabs'),null);
  assert.ok(tall.w.document.querySelector('.local-overview-card-dock'));
  assert.ok(tall.w.document.querySelector('.local-overview-card-resources'));
  assert.ok(tall.w.document.querySelector('.local-overview-card-audio'));
  const compact=setup(t,{layout:makeLayout(320),sources:[builtinSource]});
  await wait(()=>compact.w.document.querySelector('.local-overview-card'));
  assert.ok(compact.w.document.querySelector('.local-card-tabs'));
  assert.ok(compact.w.document.querySelector('.local-overview-card-dock'));
  assert.equal(compact.w.document.querySelector('.local-overview-card-audio'),null);
});
test('clicking inputs or labels inside local overview card does not open detail window',async t=>{
  const layout={active:'default',pinned:false,boards:[{id:'default',title:'默认布局',cards:[{id:'ov',plugin:'builtin:local-overview',title:'本机概览',view:'widget',size:'medium',width:320,height:644,x:0,y:0}]}]};
  const builtinSource={id:'builtin:local-overview',title:'本机概览',builtin:'local-overview'};
  const audio={at:Date.now(),output:{device:{id:1,uid:'m169',name:'M169',transport:'bluetooth',isDefault:true,volumeSupported:true,muteSupported:true,volumeLimit:15,hfpVolumeLimit:30},volume:0.06,muted:false,devices:[],error:null},input:{device:null,volume:null,muted:null,devices:[],error:null},events:[],error:null};
  const opened=[];
  const ctx=setup(t,{layout,sources:[builtinSource],invoke:(cmd,args)=>{
    if(cmd!=='local_overview_api')return;
    if(args.action==='open'){opened.push(args);return null;}
    if(args.action==='audio')return audio;
  }});
  await wait(()=>ctx.w.document.querySelector('.local-audio-limit-input'));
  const input=ctx.w.document.querySelector('.local-audio-limit-input');
  const label=ctx.w.document.querySelector('label[for="'+input.id+'"]');
  const slider=ctx.w.document.querySelector('.local-audio-slider');
  input.click();
  label.click();
  slider.click();
  await wait(()=>true);
  assert.equal(opened.length,0);
});
test('interactiveRegions reports toolbar and card rects and blocks pass-through during menu or drag',async t=>{
  const s=setup(t);
  await ready(s);
  const toolbar=s.w.document.querySelector('.canvas-toolbar');
  const cardEl=s.w.document.querySelector('.canvas-card');
  toolbar.getBoundingClientRect=()=>({x:16,y:16,width:380,height:44,left:16,top:16,right:396,bottom:60});
  cardEl.getBoundingClientRect=()=>({x:16,y:72,width:220,height:160,left:16,top:72,right:236,bottom:232});
  s.w.dispatchEvent(new s.w.Event('resize'));
  const last=()=>s.calls.filter(c=>c.action==='interactiveRegions').at(-1)?.payload;
  await wait(()=>last()?.blocked===false&&last()?.rects?.length===2);
  assert.deepEqual(last(),{
    blocked:false,
    rects:[
      {x:16,y:16,width:380,height:44},
      {x:16,y:72,width:220,height:160},
    ],
  });
  await more(s);
  await wait(()=>last()?.blocked===true);
  assert.deepEqual(last(),{blocked:true,rects:[]});
  s.w.document.dispatchEvent(new s.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  await wait(()=>last()?.blocked===false&&last()?.rects?.length===2);
  cardEl.dispatchEvent(new s.w.PointerEvent('pointerdown',{bubbles:true,button:0,pointerId:1,clientX:40,clientY:100}));
  await wait(()=>last()?.blocked===true);
  cardEl.dispatchEvent(new s.w.PointerEvent('pointerup',{bubbles:true,button:0,pointerId:1,clientX:40,clientY:100}));
  await wait(()=>last()?.blocked===false&&last()?.rects?.length===2);
});
test('glass panel switches between regular and clear style via setGlassStyle',async t=>{
  const saved=layout();saved.glass=true;saved.glassStyle='regular';
  const s=setup(t,{
    layout:saved,
    installClock(w){
      const media=Object.assign(new w.EventTarget(),{matches:false});
      w.matchMedia=()=>media;
      w.ResizeObserver=class{observe(){}unobserve(){}disconnect(){}};
    },
    invoke:(_,args)=>{
      if(args.action==='glassRegions')return true;
      if(args.action==='setGlassStyle')return args.payload.value;
    },
  });
  await ready(s);
  await more(s);
  const glassBtn=[...s.w.document.querySelectorAll('#canvasMenu button')].find(el=>el.textContent.includes('玻璃质感'));
  glassBtn.click();
  await wait(()=>s.w.document.querySelector('.canvas-glass-panel'));
  const radios=[...s.w.document.querySelectorAll('.canvas-glass-panel .fh-glass-style [role="radio"]')];
  assert.equal(radios.length,2);
  assert.equal(radios[0].getAttribute('aria-checked'),'true');
  assert.equal(radios[1].getAttribute('aria-checked'),'false');
  radios[1].click();
  await wait(()=>s.calls.some(c=>c.action==='setGlassStyle'&&c.payload?.value==='clear'));
  await wait(()=>radios[1].getAttribute('aria-checked')==='true');
});
}
module.exports = { setup, ready, wait };
if (require.main === module) require('./canvas-settings.test.cjs');
if (require.main === module) require('./canvas-compact.test.cjs');
if (require.main === module) require('./canvas-lifecycle.test.cjs');
