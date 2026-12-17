const { test } = require('node:test'), assert = require('node:assert/strict');
const h = require('./settings-harness.test.cjs');
const { Settings } = require('../../src/settings/index.tsx');
const { Core } = require('../../src/settings/Core.tsx');
test('category search mode defaults to filtering and saves the selected priority mode',async()=>{
  const {store,writes}=await h.loaded(),view=await h.mount(Settings,{store});
  await h.click(view.container.querySelector('[data-page="search"]'));
  const choice=()=>view.container.querySelector('[aria-label="分类搜索方式"]');
  assert.match(choice().textContent,/仅当前分类/);
  assert.equal(store.dirty,false);
  await h.click(choice());
  const option=[...document.querySelectorAll('[role="option"]')].find(item=>item.textContent==='当前分类优先');
  assert.ok(option);
  await h.click(option);
  assert.equal(store.snapshot().config.core.searchScopeMode,'priority');
  const {changeGroup,changeValue}=require('../../src/settings/config-changes.ts');
  assert.equal(changeGroup(['core','searchScopeMode']).page,'search');
  assert.equal(changeValue('priority',['core','searchScopeMode']),'当前分类优先');
  await h.act(async()=>store.save());
  assert.equal(writes[0].core.searchScopeMode,'priority');
  await view.unmount();store.dispose();
});
test('search history defaults on and participates in drafts, saved settings, review and readonly boundaries',async()=>{
  const {store,writes}=await h.loaded(),view=await h.mount(Settings,{store});await h.click(view.container.querySelector('[data-page="search"]'));
  const toggle=view.container.querySelector('[aria-label="记录搜索历史"]');assert.equal(toggle.getAttribute('aria-checked'),'true');assert.equal(store.dirty,false);
  await h.click(toggle);assert.equal(store.snapshot().config.core.searchHistoryEnabled,false);
  const {configChanges,changeGroup,changeLabel}=require('../../src/settings/config-changes.ts'),change=configChanges(h.fixture(),store.snapshot().config).find(change=>change.path.join('.')==='core.searchHistoryEnabled');
  assert.equal(changeLabel(change.path),'记录搜索历史');assert.equal(changeGroup(change.path).page,'search');assert.equal(change.before,true);assert.equal(change.after,false);
  await h.act(async()=>store.save());assert.equal(writes[0].core.searchHistoryEnabled,false);await view.unmount();store.dispose();
  const preview=await h.loaded({},true),readView=await h.mount(Settings,{store:preview.store});await h.click(readView.container.querySelector('[data-page="search"]'));
  const readonlyToggle=readView.container.querySelector('[aria-label="记录搜索历史"]');assert.equal(readonlyToggle.getAttribute('aria-disabled'),'true');await h.click(readonlyToggle);assert.equal(preview.store.dirty,false);assert.equal(preview.writes.length,0);await readView.unmount();preview.store.dispose();
});
test('long content preview defaults on and its saved setting, change review and read-only boundary remain consistent',async()=>{
  const {store,writes}=await h.loaded(),view=await h.mount(Settings,{store});
  const searchPage=()=>h.click(view.container.querySelector('[data-page="search"]'));
  await searchPage();const toggle=()=>view.container.querySelector('[aria-label="长内容自动预览"]');
  assert.equal(toggle().getAttribute('aria-checked'),'true');assert.equal(store.dirty,false);
  await h.click(toggle());assert.equal(store.snapshot().config.core.autoPreviewLongContent,false);
  await h.click(view.container.querySelector('[data-page="core"]'));await searchPage();
  assert.equal(toggle().getAttribute('aria-checked'),'false');assert.equal(store.dirty,true);
  const {configChanges,changeGroup,changeLabel}=require('../../src/settings/config-changes.ts');
  const change=configChanges(h.fixture(),store.snapshot().config).find(change=>change.path.join('.')==='core.autoPreviewLongContent');
  assert.equal(change.before,true);assert.equal(change.after,false);
  assert.equal(changeLabel(change.path),'长内容自动预览');assert.equal(changeGroup(change.path).page,'search');
  await h.act(async()=>store.save());assert.equal(writes.length,1);assert.equal(writes[0].core.autoPreviewLongContent,false);
  await view.unmount();store.dispose();
  const preview=await h.loaded({},true),readonlyView=await h.mount(Settings,{store:preview.store});
  await h.click(readonlyView.container.querySelector('[data-page="search"]'));
  const readonlyToggle=readonlyView.container.querySelector('[aria-label="长内容自动预览"]');
  assert.equal(readonlyToggle.getAttribute('aria-disabled'),'true');assert.equal(readonlyToggle.getAttribute('aria-checked'),'true');
  await h.click(readonlyToggle);assert.equal(readonlyToggle.getAttribute('aria-checked'),'true');
  assert.equal(preview.store.dirty,false);assert.equal(preview.writes.length,0);
  await readonlyView.unmount();preview.store.dispose();
});
test('menu-bar preview filters and toggles only temporary examples, leaving config and native APIs untouched', async () => {
  const calls=[];
  const {store}=await h.loaded({setMenuBarItemHidden:async(...args)=>calls.push(args)},true);
  const before=JSON.stringify(store.snapshot().config),view=await h.mount(Settings,{store});
  await h.click(h.button(view.container,'菜单栏'));
  const item=()=>view.container.querySelector('[role=switch][aria-label="显示 网络代理"]');
  assert.equal(item().getAttribute('aria-checked'),'false');
  await h.click(item());assert.equal(item().getAttribute('aria-checked'),'true');
  await h.click(view.container.querySelector('#tab-visible'));
  assert.equal(view.container.querySelectorAll('.settings-menu-item').length,4);
  await h.click(h.button(view.container,'恢复默认'));
  assert.equal(item().getAttribute('aria-checked'),'false');
  assert.equal(JSON.stringify(store.snapshot().config),before);assert.equal(store.dirty,false);assert.deepEqual(calls,[]);
  await h.click(h.button(view.container,'通用设置'));await h.click(h.button(view.container,'菜单栏'));
  assert.equal(item().getAttribute('aria-checked'),'false');
  await view.unmount();store.dispose();
});
test('2FA participates in source sorting and preserves its saved position', async () => {
  const { store } = await h.loaded({ listPlugins: async () => ['app', 'web', 'clipboard', 'memo', 'twofa', 'tools'].map(id => ({ id, name: id, available: true })) });
  const view = await h.mount(Settings, { store });
  await h.click(h.button(view.container.querySelector('nav[aria-label="设置模块"]'), '搜索'));
  const grip = view.container.querySelector('[data-source=twofa] .settings-search-grip');
  assert.ok(grip);
  for (let i = 0; i < 4; i++) await h.key(grip, 'ArrowUp', { altKey: true });
  assert.deepEqual(store.snapshot().config.core.searchResultOrder, ['twofa', 'app', 'web', 'clipboard', 'memo']);
  assert.equal(view.container.querySelector('.settings-search-item').dataset.source, 'twofa');
  await h.act(async () => store.save());
  await view.unmount();
  const remount = await h.mount(Settings, { store });
  await h.click(h.button(remount.container.querySelector('nav[aria-label="设置模块"]'), '搜索'));
  assert.equal(remount.container.querySelector('.settings-search-item').dataset.source, 'twofa');
  assert.equal(remount.container.querySelector('[data-source=tools] .settings-search-grip'), null);
  await remount.unmount(); store.dispose();
});
const pointer = (type, element, x, y, pointerId = 1) => { const event = new window.Event(type, { bubbles:true, cancelable:true }); Object.assign(event, { pointerId, pointerType:'mouse', button:0, clientX:x, clientY:y }); element.dispatchEvent(event); };
test('compact settings groups sources and data; unsupported updates have no progress bar', async () => {
  const { store } = await h.loaded({ getUpdateState: async () => ({ status:'unsupported', currentVersion:'0.1.0', percent:0 }) }, true);
  const view = await h.mount(Settings, { store });
  const select = async id => { await h.click(view.container.querySelector(`[data-page="${id}"]`)); };
  await select('search');
  const sources = [...view.container.querySelectorAll('.settings-search-item')];
  assert.equal(sources.length, store.snapshot().plugins.length);
  for (const source of sources) assert.equal(source.querySelectorAll('[role=switch]').length,1);
  assert.deepEqual(sources.slice(0, 4).map(source => source.dataset.source), ['app', 'web', 'clipboard', 'memo']);
  assert.equal(view.container.querySelectorAll('.settings-search-item .settings-search-grip').length, 4);
  const columns = view.container.querySelector('.settings-search-columns');
  assert.deepEqual([...columns.children].map(cell => cell.textContent.trim()), ['来源', '启用', '范围键']);
  assert.ok(view.container.querySelector('.settings-search-toolbar [aria-label="全部结果范围键"]'));
  assert.equal(view.container.querySelector('.settings-search-item[data-source=tools] .settings-search-rank').textContent, '');
  assert.match(view.container.querySelector('.settings-search-item[data-source=tools] .settings-search-name').textContent, /按命令匹配/);
  for (const grip of view.container.querySelectorAll('.settings-search-grip')) {
    assert.equal(grip.getAttribute('aria-keyshortcuts'), 'ArrowUp ArrowDown Home End Alt+ArrowUp Alt+ArrowDown');
    assert.ok(grip.querySelector('svg[aria-hidden="true"]'));
  }
  assert.equal(view.container.querySelectorAll('.settings-search-item .fh-help').length, 0);
  assert.ok(view.container.querySelector('.settings-search-item[data-source=app] [aria-label="应用范围键"]'));
  await select('data');
  assert.equal(view.container.querySelectorAll('.settings-data-grid > section[aria-labelledby]').length,4);
  const locations = view.container.querySelectorAll('.settings-storage-control');
  assert.equal(locations.length,2);assert.match(locations[0].textContent,/配置文件位置/);assert.match(locations[1].textContent,/数据库与剪贴板目录/);
  await select('updates');
  assert.match(view.container.querySelector('#panel-updates').textContent,/当前环境不支持更新/);
  assert.equal(view.container.querySelector('progress'),null);
  await h.act(async () => store.patch({update:{status:'downloading',percent:42}}));
  assert.equal(view.container.querySelector('progress').value,42);
  await view.unmount(); store.dispose();
});
test('search workspace opens a reorder popover and shows save actions as needed', async t => {
  const { store, writes } = await h.loaded();
  const view = await h.mount(Settings, { store });
  t.after(async () => { await view.unmount(); store.dispose(); });
  await h.click(view.container.querySelector('[data-page="search"]'));
  assert.ok(view.container.querySelector('.settings-shell'));
  assert.equal(view.container.querySelector('[aria-label="查找页面"]'), null);
  assert.ok(view.container.querySelector('.settings-topbar [aria-label="搜索设置"]'));
  assert.equal(view.container.querySelector('.settings-footer'), null);

  const app = view.container.querySelector('[data-source="app"]');
  await h.click(app.querySelector('.settings-search-grip'));
  const choices = document.querySelector('.settings-order-popup');
  const up = h.button(choices, '上移');
  assert.ok(up.disabled || up.getAttribute('aria-disabled') === 'true');
  await h.click(h.button(choices, '下移'));
  assert.deepEqual(store.snapshot().config.core.searchResultOrder.slice(0, 2), ['web', 'app']);
  assert.equal(view.container.querySelector('[role="status"]').textContent, 'app已移至第 2 位');
  assert.equal(writes.length, 0);

  await h.click(view.container.querySelector('[aria-label="撤销"]'));
  const redo = view.container.querySelector('[aria-label="重做"]');
  assert.equal(redo.disabled, false);
  await h.click(redo);
  await h.click(h.button(view.container, '保存'));
  assert.equal(writes.length, 1);
  assert.equal(h.button(view.container, '保存'), undefined);
  assert.match(view.container.querySelector('.settings-footer').textContent, /配置已保存/);
});
test('search source row keeps priority, toggle, and shortcut together; keyboard reorder updates config', async () => {
  const { store } = await h.loaded(), view = await h.mount(Settings, { store });
  await h.click(h.button(view.container.querySelector('nav[aria-label="设置模块"]'), '搜索'));
  const rows = () => [...view.container.querySelectorAll('.settings-search-item')];
  const initial = ['app', 'web', 'clipboard', 'memo'];
  assert.deepEqual(rows().slice(0, 4).map(row => row.dataset.source), initial);
  const grip = rows()[0].querySelector('.settings-search-grip');
  await h.key(grip, 'End');
  assert.equal(rows()[3].dataset.source, initial[0]);
  await h.key(grip, 'Home');
  assert.equal(rows()[0].dataset.source, initial[0]);
  await h.key(grip, 'ArrowDown', { altKey: true });
  assert.deepEqual(store.snapshot().config.core.searchResultOrder.slice(0, 2), [initial[1], initial[0]]);
  assert.deepEqual(rows().slice(0, 2).map(row => row.dataset.source), [initial[1], initial[0]]);
  const source = rows()[1], target = rows()[0], handle = source.querySelector('.settings-search-grip');
  source.getBoundingClientRect = () => ({ left:10, top:100, width:500, height:62 });
  target.getBoundingClientRect = () => ({ left:10, top:0, width:500, height:62 });
  const previousElementFromPoint = document.elementFromPoint; document.elementFromPoint = () => target;
  await h.act(async () => { pointer('pointerdown', handle, 20, 120); pointer('pointermove', window, 20, 10); });
  assert.equal(target.dataset.dropPosition, 'before');
  const ghost = document.querySelector('.settings-search-drag-preview');
  assert.ok(ghost); assert.equal(ghost.inert, true); assert.equal(ghost.getAttribute('aria-hidden'), 'true');
  assert.equal(ghost.querySelector('[data-source]'), null); assert.equal(source.getAttribute('data-drag-source'), 'true');
  await h.act(async () => pointer('pointerup', window, 20, 10));
  document.elementFromPoint = previousElementFromPoint;
  assert.deepEqual(store.snapshot().config.core.searchResultOrder, initial);
  const app = view.container.querySelector('.settings-search-item[data-source=app]');
  assert.ok(app.querySelector('[role=switch]'));
  assert.ok(app.querySelector('[aria-label="应用范围键"]'));
  await h.click(app.querySelector('[role=switch]'));
  assert.equal(store.snapshot().config.plugins.app.enabled, false);
  await h.click(app.querySelector('[aria-label="应用范围键"]'));
  await h.key(app.querySelector('[aria-label="应用范围键"]'), '9', { code: 'Digit9' });
  assert.equal(store.snapshot().config.core.scopeShortcuts.app, '9');
  await view.unmount(); store.dispose();
});
test('read-only search preview allows temporary drag and keyboard sorting without enabling settings', async () => {
  const { store, writes } = await h.loaded({}, true), view = await h.mount(Settings, { store });
  await h.click(h.button(view.container.querySelector('nav[aria-label="设置模块"]'), '搜索'));
  const rows = () => [...view.container.querySelectorAll('.settings-search-item')];
  const initial = rows().slice(0, 4).map(row => row.dataset.source);
  const savedConfig = JSON.stringify(store.snapshot().config);
  const grip = rows()[1].querySelector('.settings-search-grip');
  assert.equal(grip.disabled, false);
  assert.equal(grip.draggable, false);
  const source = rows()[1], target = rows()[0];
  source.getBoundingClientRect = () => ({ left:10, top:100, width:500, height:62 });
  target.getBoundingClientRect = () => ({ left:10, top:0, width:500, height:62 });
  const previousElementFromPoint = document.elementFromPoint; document.elementFromPoint = () => target;
  await h.act(async () => { pointer('pointerdown', grip, 20, 120, 2); pointer('pointermove', window, 20, 10, 2); });
  assert.equal(target.dataset.dropPosition, 'before');
  const ghost = document.querySelector('.settings-search-drag-preview');
  assert.ok(ghost); assert.equal(ghost.inert, true); assert.equal(ghost.getAttribute('aria-hidden'), 'true');
  assert.equal(ghost.querySelector('[data-source]'), null);
  await h.act(async () => pointer('pointerup', window, 20, 10, 2));
  document.elementFromPoint = previousElementFromPoint;
  assert.deepEqual(rows().slice(0, 4).map(row => row.dataset.source), [initial[1], initial[0], ...initial.slice(2)]);
  assert.equal(JSON.stringify(store.snapshot().config), savedConfig);
  assert.equal(writes.length, 0);
  const toolsRow = view.container.querySelector('.settings-search-item[data-source=tools]');
  const beforeInvalidDrop = rows().map(row => row.dataset.source);
  document.elementFromPoint = () => toolsRow;
  await h.act(async () => { pointer('pointerdown', rows()[0].querySelector('.settings-search-grip'), 20, 120, 3); pointer('pointermove', window, 20, 10, 3); });
  assert.equal(toolsRow.dataset.dropPosition, undefined);
  await h.act(async () => pointer('pointerup', window, 20, 10, 3));
  document.elementFromPoint = previousElementFromPoint;
  assert.deepEqual(rows().map(row => row.dataset.source), beforeInvalidDrop);
  assert.equal(JSON.stringify(store.snapshot().config), savedConfig);
  assert.equal(writes.length, 0);
  const app = view.container.querySelector('.settings-search-item[data-source=app]');
  assert.equal(app.querySelector('[role=switch]').getAttribute('aria-disabled'), 'true');
  assert.equal(app.querySelector('[aria-label="应用范围键"]').disabled, true);
  assert.equal(view.container.querySelector('[aria-label="全部结果范围键"]').disabled, true);
  await h.key(app.querySelector('.settings-search-grip'), 'ArrowDown', { altKey: true });
  assert.equal(JSON.stringify(store.snapshot().config), savedConfig);
  assert.equal(writes.length, 0);
  await view.unmount();
  const remounted = await h.mount(Settings, { store });
  await h.click(h.button(remounted.container.querySelector('nav[aria-label="设置模块"]'), '搜索'));
  assert.deepEqual([...remounted.container.querySelectorAll('.settings-search-item')].slice(0, 4).map(row => row.dataset.source), initial);
  await remounted.unmount(); store.dispose();
});
test('search pointer drag clears its overlay on cancel, Escape, tab change, and unmount', async () => {
  const { store, writes } = await h.loaded({}, true), view = await h.mount(Settings, { store });
  await h.click(h.button(view.container.querySelector('nav[aria-label="设置模块"]'), '搜索'));
  const rows = [...view.container.querySelectorAll('.settings-search-item')], source = rows[0], target = rows[1];
  source.getBoundingClientRect = () => ({ left:10, top:0, width:500, height:62 });
  target.getBoundingClientRect = () => ({ left:10, top:62, width:500, height:62 });
  const previousElementFromPoint = document.elementFromPoint; document.elementFromPoint = () => target;
  const begin = async id => h.act(async () => { pointer('pointerdown', source.querySelector('.settings-search-grip'), 20, 20, id); pointer('pointermove', window, 20, 80, id); });
  const assertCleared = () => { assert.equal(document.querySelector('.settings-search-drag-preview'), null); assert.equal(view.container.querySelector('[data-drag-source]'), null); assert.equal(view.container.querySelector('[data-drop-position]'), null); assert.equal(document.body.classList.contains('settings-search-dragging'), false); };
  await begin(4); await h.act(async () => pointer('pointercancel', window, 20, 80, 4)); assertCleared();
  await begin(5); await h.act(async () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key:'Escape', bubbles:true }))); assertCleared();
  await begin(6); await h.click(h.button(view.container, '通用设置')); assertCleared();
  await h.click(h.button(view.container.querySelector('nav[aria-label="设置模块"]'), '搜索')); await begin(7); await view.unmount();
  assert.equal(document.querySelector('.settings-search-drag-preview'), null);
  assert.equal(document.body.classList.contains('settings-search-dragging'), false);
  document.elementFromPoint = previousElementFromPoint;
  assert.equal(store.dirty, false); assert.equal(writes.length, 0); store.dispose();
});
test('unavailable search source shows its reason inline without a redundant help popup', async () => {
  const { store } = await h.loaded({ listPlugins: async () => [
    { id: 'app', name: '应用', settingsHint: '启动设置', available: false, reason: '当前系统不支持应用扫描' },
    { id: 'web', name: '网页', available: true }
  ] }), view = await h.mount(Settings, { store });
  await h.click(h.button(view.container.querySelector('nav[aria-label="设置模块"]'), '搜索'));
  const row = view.container.querySelector('.settings-search-item[data-source=app]');
  assert.match(row.textContent, /当前系统不支持应用扫描/);
  assert.doesNotMatch(row.textContent, /启动设置/);
  assert.equal(row.querySelector('.fh-help'), null);
  assert.equal(row.querySelector('[role=switch]').getAttribute('aria-disabled'), 'true');
  await view.unmount(); store.dispose();
});
test('settings use one navigation level for general, data and updates with keyboard focus movement', async () => {
  const { store, writes } = await h.loaded({}, true), view = await h.mount(Settings, { store });
  assert.equal(view.container.querySelector('[aria-label="通用设置分类"]'),null);
  const buttons=[...view.container.querySelectorAll('.settings-sidebar [data-page]')];
  await h.key(buttons[0],'ArrowDown');assert.equal(document.activeElement,buttons[1]);assert.equal(view.container.querySelector('h1').textContent,'通用设置');
  await h.key(buttons[1],'End');assert.equal(document.activeElement,buttons.at(-1));
  await h.key(buttons.at(-1),'Home');assert.equal(document.activeElement.dataset.navGroup,'system');
  await h.key(document.activeElement,'ArrowDown');assert.equal(document.activeElement.dataset.page,'core');
  for (const [id,panel] of [['core','general'],['data','data'],['updates','updates']]) {await h.click(view.container.querySelector(`[data-page="${id}"]`));assert.ok(view.container.querySelector(`#panel-${panel}`));}
  for (const label of ['搜索', '菜单栏']) { await h.click(h.button(view.container, label)); assert.equal(view.container.querySelector('[aria-label="通用设置分类"]'),null); }
  assert.equal(writes.length, 0); assert.equal(h.button(view.container, '保存'), undefined);
  assert.match(view.container.querySelector('.settings-footer').textContent, /浏览器预览 · 不会保存配置/);
  await view.unmount(); store.dispose();
});
test('clipboard and tool groups retain every setting, drafts and explicit history confirmation',async()=>{
  let clears=0;const {store,writes}=await h.loaded();window.FlowHubCommandStore={counts:()=>({total:4,templates:2}),clearAll:()=>clears++};
  const view=await h.mount(Settings,{store});await h.click(view.container.querySelector('[data-page=clipboard]'));
  assert.deepEqual([...view.container.querySelectorAll('.settings-section>legend')].map(node=>node.textContent),['采集与隐私','历史保留','存储位置']);
  await h.input(view.container.querySelector('[aria-label="留存天数"]'),'21');await h.click(view.container.querySelector('[data-page=tools]'));
  const names=[...view.container.querySelectorAll('.settings-tools-grid [role=switch]')].map(node=>node.getAttribute('aria-label'));
  assert.deepEqual(names.sort(),Object.values(h.model.tools).sort());assert.equal(new Set(names).size,names.length);
  await h.click(view.container.querySelector('[role=switch][aria-label="计算表达式"]'));assert.equal(store.snapshot().config.plugins.tools.settings.calculator,false);
  await h.click(h.button(view.container,'清空历史与模板'));assert.equal(clears,0);await h.key(document.querySelector('[role=dialog] button'),'Escape');assert.equal(clears,0);
  await h.click(view.container.querySelector('[data-page=clipboard]'));assert.equal(view.container.querySelector('[aria-label="留存天数"]').value,'21');assert.equal(store.dirty,true);assert.equal(writes.length,0);
  await view.unmount();store.dispose();delete window.FlowHubCommandStore;
});
test('tools use a compact grid and memos keep navigation separate from details', async () => {
  const {store}=await h.loaded({},true),view=await h.mount(Settings,{store});
  await h.click(h.button(view.container,'工具'));
  assert.equal(view.container.querySelectorAll('.settings-tools-card').length,4);
  assert.equal(view.container.querySelectorAll('.settings-tools-grid [role=switch]').length,Object.keys(h.model.tools).length);
  await h.click(h.button(view.container,'备忘录'));
  assert.ok(view.container.querySelector('.settings-memo-workspace .settings-memo-nav .settings-memo-tree'));
  assert.ok(view.container.querySelector('.settings-memo-workspace .settings-memo-detail'));
  await view.unmount();store.dispose();
});
test('application settings refresh system authorization independently of the draft and menu bar organizer', async () => {
  let permissions=0, trusted=false, readError=false;
  const {store,writes}=await h.loaded({
    getMenuBarManagementState:async()=>{if(readError) throw Error('查询失败');return {supported:true,trusted};},
    openAccessibilitySettings:async()=>{permissions++;return {ok:true};}
  });
  const view=await h.mount(Settings,{store});
  await h.click(h.button(view.container,'应用'));
  const card=view.container.querySelector('.settings-applications');
  assert.ok(card);assert.equal(card.querySelectorAll('.settings-row').length,2);
  const status=card.querySelector('[role=status]');
  assert.equal(status.textContent,'未授权');
  assert.notEqual(store.snapshot().saved.core.menuBar.organizerEnabled,true);
  await h.click(card.querySelector('[role=switch]'));
  assert.equal(store.snapshot().config.plugins.app.enabled,false);assert.equal(writes.length,0);
  await h.click(h.button(card,'打开系统设置'));assert.equal(permissions,1);assert.equal(writes.length,0);
  trusted=true;
  await h.act(async()=>window.dispatchEvent(new window.Event('focus')));
  assert.equal(status.textContent,'已授权');assert.equal(writes.length,0);
  readError=true;
  await h.act(async()=>document.dispatchEvent(new window.Event('visibilitychange')));
  assert.equal(status.textContent,'授权状态读取失败');
  readError=false;trusted=false;
  await h.act(async()=>window.dispatchEvent(new window.Event('focus')));
  assert.equal(status.textContent,'未授权');assert.equal(writes.length,0);
  await view.unmount();store.dispose();
  const preview=await h.loaded({},true),readonlyView=await h.mount(Settings,{store:preview.store});
  await h.click(h.button(readonlyView.container,'应用'));
  assert.equal(readonlyView.container.querySelector('.settings-applications').closest('fieldset').disabled,true);
  assert.match(readonlyView.container.querySelector('.settings-applications').textContent,/请在 FlowHub App 中查看授权状态/);
  await readonlyView.unmount();preview.store.dispose();
});
test('settings keeps core and extension items in sibling groups and browser preview read-only', async () => {
  const {store}=await h.loaded({},true),view=await h.mount(Settings,{store});
  const groups=[...view.container.querySelectorAll('.settings-nav-group')];
  assert.deepEqual(groups.map(group=>group.querySelector('[data-nav-group]').textContent),['系统设置','工作空间','核心模块','扩展插件']);
  assert.ok(h.button(groups[0],'通用设置'));
  assert.equal(view.container.querySelector('.settings-plugin-dock'),null);
  const builtIn=()=>groups[2].querySelector('[role="group"]');
  assert.deepEqual([...builtIn().querySelectorAll('button')].map(button=>button.textContent),['网页目录','应用','剪贴板','备忘录','工具']);
  const pluginGroup=view.container.querySelector('[data-nav-group="extensions"]');
  assert.equal(pluginGroup.getAttribute('aria-expanded'),'true');
  await h.click(pluginGroup);assert.equal(pluginGroup.getAttribute('aria-expanded'),'false');assert.equal(builtIn().hidden,false);
  await h.click(pluginGroup);
  assert.equal(view.container.querySelector('[data-page="plugins-built-in"]'),null);
  await h.click(view.container.querySelector('[data-page="plugins-installed"]'));
  assert.equal(view.container.querySelector('[aria-label="插件范围"]'),null);
  assert.equal(view.container.querySelector('[data-page="plugins-installed"]').getAttribute('aria-current'),'page');
  await h.click(pluginGroup);
  assert.equal(pluginGroup.textContent,'扩展插件 · 已安装');
  assert.ok(pluginGroup.hasAttribute('data-current-group'));
  await h.click(pluginGroup);
  await h.click(h.button(builtIn(),'剪贴板'));
  assert.equal(view.container.querySelector('h1').textContent,'剪贴板');
  await h.click(view.container.querySelector('[aria-label="返回上一页"]'));
  assert.equal(view.container.querySelector('h1').textContent,'已安装');
  await h.click(view.container.querySelector('[data-page="plugins-discover"]'));
  assert.ok(view.container.querySelector('main .fh-market-inline'));assert.equal(document.querySelector('iframe'),null);
  assert.equal(view.container.querySelector('.fh-market-inline [aria-label="插件市场更多操作"]'),null);
  await h.click(h.button(groups[1],'桌面组件'));
  assert.equal(view.container.querySelector('.settings-canvas [role=switch]').getAttribute('aria-disabled'),'true');
  assert.equal(view.container.querySelector('[role=switch][aria-label="显示桌面组件"]').getAttribute('aria-disabled'),'true');
  await view.unmount();store.dispose();
});
test('legacy built-in link opens the first built-in page without a phantom history entry',async()=>{
  const {store}=await h.loaded({},true);
  window.history.replaceState(null,'','/settings.html?module=plugins-built-in');
  const view=await h.mount(Settings,{store});
  assert.equal(view.container.querySelector('h1').textContent,'网页目录');
  assert.equal(view.container.querySelector('[data-page="web"]').getAttribute('aria-current'),'page');
  assert.equal(view.container.querySelector('[aria-label="返回上一页"]').disabled,true);
  assert.equal(view.container.querySelector('main .fh-market-inline'),null);
  await view.unmount();store.dispose();
});
test('native canvas settings apply view-only and show or hide the widget surface independently', async () => {
  const {store}=await h.loaded();
  const calls=[];
  window.__TAURI__.core.invoke=async (command,args)=>{
    calls.push({command,...args});
    if(args.action==='get') return {layout:{viewOnly:false},visible:false};
    if(args.action==='setVisible') return {visible:args.payload.enabled};
    return {};
  };
  const view=await h.mount(Settings,{store});
  await h.click(h.button(view.container,'桌面组件'));
  const toggle=view.container.querySelector('.settings-canvas [role=switch][aria-label="仅查看桌面组件"]');
  assert.equal(toggle.getAttribute('aria-checked'),'false');
  await h.click(toggle);
  assert.deepEqual(calls.find(call=>call.action==='setViewOnly').payload,{enabled:true});
  assert.equal(toggle.getAttribute('aria-checked'),'true');
  await h.act(async () => window.dispatchEvent(new window.CustomEvent('flowhub:canvas-view-only',{detail:false})));
  assert.equal(toggle.getAttribute('aria-checked'),'false');
  const visibility=view.container.querySelector('[role=switch][aria-label="显示桌面组件"]');
  await h.click(visibility);
  assert.equal(visibility.getAttribute('aria-checked'),'true');
  assert.equal(toggle.getAttribute('aria-checked'),'false');
  await h.click(visibility);
  assert.equal(visibility.getAttribute('aria-checked'),'false');
  assert.deepEqual(calls.filter(call=>call.action==='setVisible').map(call=>call.payload),[{enabled:true},{enabled:false}]);
  await view.unmount();store.dispose();
});
test('macOS system overflow follows the system arrow, never enumerates legacy windows or edits the old preference',async t=>{
  let collapsed=true, trusted=true, scans=0, settings=0;
  const presses=[];
  const {store,writes}=await h.loaded({
    getMenuBarManagementState:async()=>({mode:'systemOverflow',trusted,supported:true,collapsed}),
    listMenuBarItems:async()=>{scans++;return [];},
    toggleMenuBarItems:async expected=>{presses.push(expected);collapsed=!collapsed;return {ok:true,collapsed};},
    openSystemMenuBarSettings:async()=>{settings++;return {ok:true};},
  });
  store.edit(c=>{c.core.menuBar.organizerEnabled=true;});
  await store.save();
  const view=await h.mount(Core,{store,section:'menubar'});
  t.after(async()=>{await view.unmount();store.dispose();});
  const root=view.container;
  await h.act(async()=>store.refreshMenu());
  assert.doesNotMatch(root.textContent,/启用菜单栏隐藏分区|启动时收起隐藏分区|扫描图标/);
  await h.click(h.button(root,'展开隐藏项目'));
  assert.deepEqual(presses,[true]);
  assert.match(root.textContent,/系统隐藏项目已展开/);
  await h.click(h.button(root,'收起隐藏项目'));
  assert.deepEqual(presses,[true,false]);
  collapsed=null;
  await h.act(async()=>store.refreshMenu());
  assert.match(root.textContent,/未检测到系统箭头/);
  assert.doesNotMatch(root.textContent,/展开隐藏项目|收起隐藏项目/);
  trusted=false;
  await h.act(async()=>store.refreshMenu());
  assert.ok(h.button(root,'授权辅助功能'));
  await h.click(h.button(root,'系统菜单栏设置…'));
  assert.equal(settings,1);
  assert.equal(scans,0);
  assert.equal(store.dirty,false);
  assert.equal(writes.length,1);
  const {findSettings}=require('../../src/settings/settings-search.ts');
  assert.ok(findSettings('隐藏分区',true).some(item=>item.id==='menubar:system'));
  assert.ok(!findSettings('隐藏分区',true).some(item=>item.id==='menubar:organizerEnabled'));
});

test('native overflow keeps plugin settings separate from explicit per-app system switches', async t => {
  const calls = [];
  let fail = false;
  const {store,writes} = await h.loaded({
    getMenuBarManagementState: async()=>({mode:'systemOverflow',trusted:true,collapsed:null,
      plugins:[{id:'machines',name:'机器管理',hidden:false}]}),
    setMenuBarPluginHidden: async(id,hidden)=>{calls.push([id,hidden]);return {preferences:{tray:!hidden}};},
    menuBarAppVisibility: async change=>{
      calls.push(change);
      if (fail) throw Error('系统面板已关闭');
      return {items:[{name:'Demo',hidden:change?.[1]??false,editable:true},
        {name:'Locked',hidden:false,editable:false}]};
    },
  });
  const view=await h.mount(Core,{store,section:'menubar'});
  t.after(async()=>{await view.unmount();store.dispose();});
  const root=view.container;
  await h.act(async()=>store.refreshMenu());
  const trigger=name=>root.querySelector('[aria-label="'+name+'菜单栏显示方式"]');
  const select=async(name,label)=>{
    await h.click(trigger(name));
    const list=document.getElementById(trigger(name).getAttribute('aria-controls'));
    await h.click([...list.querySelectorAll('[role="option"]')].find(option=>option.textContent===label));
  };
  assert.deepEqual(calls,[]);
  await select('机器管理','始终隐藏');
  assert.deepEqual(calls,[['machines',true]]);
  assert.match(trigger('机器管理').textContent,/始终隐藏/);
  await select('机器管理','系统收纳');
  await h.click(h.button(root,'读取应用列表'));
  assert.ok(trigger('Locked').disabled || trigger('Locked').getAttribute('aria-disabled')==='true');
  await select('Demo','始终隐藏');
  assert.match(trigger('Demo').textContent,/始终隐藏/);
  assert.deepEqual(calls,[['machines',true],['machines',false],null,['Demo',true]]);
  fail=true;
  await select('Demo','系统收纳');
  assert.match(root.textContent,/系统面板已关闭/);
  assert.ok(h.button(root,'读取应用列表'));
  assert.equal(trigger('Demo'),null);
  assert.equal(store.dirty,false);
  assert.equal(writes.length,0);
});

test('the menu-bar toggle reports the live hidden zone without modifying item visibility or the draft', async t => {
  let toggles = 0, finish;
  const { store, writes } = await h.loaded({
    getMenuBarManagementState: async () => ({ trusted: true, supported: true, collapsed: false }),
    listMenuBarItems: async () => [{ windowId: 1, displayName: '图标', section: 'hidden', hideable: true }],
    toggleMenuBarItems: async () => {
      toggles++;
      return toggles === 1 ? new Promise(resolve => { finish = resolve; }) : { ok: false, reason: '切换失败' };
    },
  });
  store.edit(c => { c.core.menuBar.organizerEnabled = true; });
  await store.save();
  const view = await h.mount(Core, { store, section: 'menubar' });
  t.after(async () => { await view.unmount(); store.dispose(); });
  await h.act(async () => store.refreshMenu());
  await h.click(h.button(view.container, '收起隐藏分区'));
  const pending = h.button(view.container, '切换中…');
  assert.equal(pending.getAttribute('aria-disabled'), 'true');
  await h.click(pending);
  assert.equal(toggles, 1);
  await h.act(async () => finish({ ok: true, collapsed: true }));
  assert.match(view.container.querySelector('.settings-menu-status').textContent, /隐藏分区已收起/);
  const row = view.container.querySelector('.settings-menu-item');
  assert.match(row.textContent, /随箭头展开／收起 · 已收起/);
  assert.equal(row.querySelector('[role=switch]').getAttribute('aria-checked'), 'true');
  await h.click(h.button(view.container, '展开隐藏分区'));
  assert.equal(store.snapshot().notice, '切换失败');
  assert.match(view.container.querySelector('.settings-menu-status').textContent, /隐藏分区已收起/);
  assert.equal(store.dirty, false);
  assert.equal(writes.length, 1);
});

test('read-only general shows the current adapter and disables settings changes', async () => {
  const { store, writes } = await h.loaded({}, true), view = await h.mount(Settings, { store });
  await h.click(view.container.querySelector('[data-page="core"]'));
  const before = store.snapshot().config.plugins.tools.settings.proxyAdapter;
  const select = view.container.querySelector('[aria-label="代理检测适配器"]');
  assert.equal(select.disabled, true);
  assert.ok(select.textContent);
  assert.equal(view.container.querySelector('[aria-label="唤出 FlowHub"]').matches(':disabled'), true);
  assert.equal(view.container.querySelector('[aria-label="开机自动启动"]').getAttribute('aria-disabled'), 'true');
  assert.ok([...view.container.querySelectorAll('.settings-core-group[aria-labelledby="general-notifications-heading"] [role=switch]')].every(control => control.getAttribute('aria-disabled') === 'true'));
  assert.equal(h.button(view.container, '发送测试通知').matches(':disabled'), true);
  await h.click(select);
  assert.equal(document.querySelector('[role=listbox]'),null);
  assert.equal(store.snapshot().config.plugins.tools.settings.proxyAdapter, before);
  assert.equal(writes.length, 0);
  await view.unmount(); store.dispose();
});
test('busy and conflicting config disable a previously opened adapter picker', async () => {
  const { store, writes } = await h.loaded(), view = await h.mount(Settings, { store });
  const select = view.container.querySelector('[aria-label="代理检测适配器"]');
  await h.click(select);
  assert.ok(document.querySelector('[role=listbox]:not([hidden])'));
  await h.act(async () => store.patch({ busy: true }));
  assert.equal(select.disabled, true);
  assert.equal(select.getAttribute('aria-expanded'), 'false');
  await h.act(async () => store.patch({ busy: false, conflict: true }));
  assert.equal(select.disabled, true);
  assert.equal(view.container.querySelector('[aria-label="开机自动启动"]').getAttribute('aria-disabled'), 'true');
  await h.act(async () => store.patch({ conflict: false }));
  assert.equal(select.disabled, false);
  assert.equal(writes.length, 0);
  await view.unmount(); store.dispose();
});
test('the inline market toolbar can switch views in either direction', async () => {
  const { store, writes } = await h.loaded({}, true);
  window.history.replaceState({}, '', '/settings.html?module=plugins-discover');
  const view = await h.mount(Settings, { store });
  const toolbar = view.container.querySelector('.market-toolbar-actions');
  await h.click(h.button(toolbar, '已安装 (0)'));
  assert.ok(view.container.querySelector('.market-installed-list'));
  await h.click(h.button(toolbar, '发现'));
  assert.ok(view.container.querySelector('.market-catalog-grid:not(.market-installed-list)'));
  assert.equal(writes.length, 0);
  await view.unmount(); store.dispose();
});
test('test notification follows saved permission and reports native failure beside the action', async t => {
  const initial = h.fixture();
  initial.core.notifications.enabled = false;
  let sends = 0;
  const { store, writes } = await h.loaded({
    getConfig: async () => initial,
    sendTestNotification: async () => ++sends === 1 ? { ok: false, reason: '模拟发送失败' } : { ok: true },
  });
  const view = await h.mount(Settings, { store });
  t.after(async () => { await view.unmount(); store.dispose(); });
  const panel = view.container.querySelector('#panel-general');
  const send = () => h.button(panel, '发送测试通知');
  assert.equal(send().disabled, true);
  await h.click(panel.querySelector('[aria-label="允许通知"]'));
  assert.equal(send().disabled, true);
  assert.match(panel.textContent, /保存后可发送测试通知/);
  assert.equal(sends, 0);
  await h.click(h.button(view.container, '保存'));
  assert.equal(send().disabled, false);
  await h.click(send());
  assert.equal(panel.querySelector('[role="alert"]').textContent.trim(), '模拟发送失败');
  await h.click(send());
  assert.equal(panel.querySelector('.settings-notify-feedback[role="status"]').textContent.trim(), '测试通知已发送');
  assert.equal(writes.length, 1);
  await h.click(panel.querySelector('[aria-label="允许通知"]'));
  assert.equal(send().disabled, true);
  assert.equal(sends, 2);
});
test('legacy network and notifications section names resolve to the general page', async () => {
  const { store } = await h.loaded({}, true);
  for (const section of ['network','notifications']) {
    const view = await h.mount(Core, { store, section, onSection: () => {} });
    assert.equal(view.container.querySelector('[aria-label="通用设置分类"]'),null);
    assert.ok(view.container.querySelector('#panel-general [aria-label="代理检测适配器"]'));
    assert.ok(view.container.querySelector('#panel-general [role=switch]'));
    await view.unmount();
  }
  store.dispose();
});
test('native entrypoints queue addUrl until loading, deduplicate URLs, reject protocols and clean subscriptions', async () => {
  const env = h.environment(); window.history.replaceState({}, '', '/settings.html?addUrl=https%3A%2F%2Fnew.example%2F');
  const store = new h.SettingsStore(), selections = []; const { bindNativeSettings } = require('../../src/settings/native.ts');
  const dispose = bindNativeSettings(store, v => selections.push(v), () => {});
  assert.equal(typeof window.switchModule, 'function'); window.prepareAddWebUrl('https://new.example/');
  await store.load(); await new Promise(r => setImmediate(r));
  assert.equal(h.model.entries(store.snapshot().config.plugins.web.settings.items).filter(e => e.node.url === 'https://new.example/').length, 1);
  assert.ok(selections.includes('web')); window.prepareAddWebUrl('javascript:alert(1)'); await Promise.resolve(); assert.match(store.snapshot().notice, /HTTP/);
  window.switchModule('plugin:sample'); assert.equal(selections.at(-1), 'plugin:sample');
  assert.equal(env.events.config.size, 1); assert.equal(env.events.update.size, 1);
  for (const callback of env.events.update) callback({ status: 'downloaded' }); assert.equal(store.snapshot().update.status, 'downloaded');
  for (const callback of env.events.config) callback(); assert.match(store.snapshot().notice, /外部配置/);
  dispose(); assert.equal(env.events.config.size, 0); assert.equal(env.events.update.size, 0); assert.equal(window.prepareAddWebUrl, undefined); store.dispose();
});
test('update query and runMenuUpdate check/install by state; repeated calls and dirty edits cannot install', async () => {
  let checked = 0, installs = 0, status = 'idle';
  const env = h.environment({ getUpdateState: async () => ({ status }), checkForUpdates: async () => { checked++; return { ok: true, state: { status: 'available' } }; }, downloadAndInstallUpdate: async () => { installs++; return { ok: true, state: { status: 'installing' } }; } });
  window.history.replaceState({}, '', '/settings.html?update=1'); const store = new h.SettingsStore();
  const { bindNativeSettings } = require('../../src/settings/native.ts'); let section;
  const dispose = bindNativeSettings(store, () => {}, v => { section = v; }); await store.load(); await new Promise(r => setImmediate(r));
  assert.equal(checked, 1); assert.equal(section, 'updates'); status = 'available'; await Promise.all([window.runMenuUpdate(), window.runMenuUpdate()]); assert.equal(installs, 1);
  store.edit(c => { c.core.hotkey = 'F1'; }); await window.runMenuUpdate(); assert.equal(installs, 1); assert.match(store.snapshot().notice, /保存/);
  dispose(); assert.equal(env.events.update.size, 0); store.dispose();
});
test('settings rendering has no legacy DOM renderer, and HTML uses the file-compatible single bundle', () => {
  const html = h.fs.readFileSync(h.path.join(__dirname, '../../ui/settings.html'), 'utf8');
  assert.match(html, /id="settings-root"/); assert.match(html, /react\/host.js/); assert.match(html, /react\/host.css/); assert.doesNotMatch(html, /settings\/settings.js|collection-layout|settings-appearance/);
  for (const name of h.fs.readdirSync(h.path.join(__dirname, '../../src/settings'))) if (/\.(tsx?|css)$/.test(name)) assert.doesNotMatch(h.fs.readFileSync(h.path.join(__dirname, '../../src/settings', name), 'utf8'), /innerHTML|dangerouslySetInnerHTML/);
});
test('core tabs do not repeat their labels in hover descriptions', async () => {
  const { store } = await h.loaded(), view = await h.mount(Settings, { store });
  const tabs = [...view.container.querySelectorAll('[role=tab]')];
  assert.ok(tabs.every(tab => !tab.hasAttribute('data-base-ui-tooltip-trigger')));
  await view.unmount(); store.dispose();
});
test('module queries select requested section and reject unknown module values', async () => {
  const { bindNativeSettings } = require('../../src/settings/native.ts');
  for (const [query, expected] of [['clipboard','clipboard'], ['canvas','canvas'], ['data','data'], ['updates','updates'], ['not-a-module','core']]) { const { store } = await h.loaded(); window.history.replaceState({}, '', '/settings.html?module='+query); let module; const dispose = bindNativeSettings(store, v => { module=v; }, () => {}); assert.equal(module, expected); dispose(); store.dispose(); }
});
test('launcher module links queue until settings load, keep the latest request while busy, and never write drafts',async()=>{
  const {bindNativeSettings}=require('../../src/settings/native.ts');
  const {store,writes}=await h.loaded();store.patch({config:null});window.history.replaceState({},'','/settings.html?module=plugin%3Aexample');
  const visited=[],dispose=bindNativeSettings(store,id=>{visited.push(id);return true;},()=>{});
  assert.equal(visited.length,0);store.patch({config:h.fixture()});await Promise.resolve();assert.equal(visited.at(-1),'plugin:example');
  store.patch({busy:true});window.switchModule('appearance');window.switchModule('search');assert.equal(visited.length,1);
  store.patch({busy:false});await Promise.resolve();assert.deepEqual(visited,['plugin:example','search']);assert.equal(writes.length,0);
  store.patch({busy:true});window.switchModule('clipboard');dispose();store.patch({busy:false});await Promise.resolve();assert.equal(visited.length,2);store.dispose();
});
test('theme Select writes shared theme preference and follows host theme events', async () => {
  h.environment(); let theme = 'system'; window.FlowHubTheme = { get: () => theme, set: value => { theme = value; } };
  const { Theme } = require('../../src/settings/Theme.tsx'), view = await h.mount(Theme, {});
  await h.key(view.container.querySelector('[aria-label="外观主题"]'), 'ArrowDown');
  const dark = [...document.querySelectorAll('[role=option]')].find(option => option.textContent === '烟晶');
  await h.act(async () => { dark.dispatchEvent(new window.Event('pointerdown', { bubbles: true })); dark.click(); });
  assert.equal(theme, 'dark'); theme='light'; await h.act(async () => window.dispatchEvent(new window.Event('flowhub-theme-change'))); assert.match(view.container.textContent,/雾银/);
  theme='system'; await h.act(async () => window.dispatchEvent(new window.Event('flowhub:theme'))); assert.match(view.container.textContent,/跟随系统/);
  assert.match(view.container.textContent,/当前为雾银主题/);
  assert.equal(view.container.querySelector('.settings-theme-swatch'),null);
  await view.unmount(); delete window.FlowHubTheme;
});

test('menu-bar settings expose committed sections, retain failed scans, and preserve immediate item visibility actions', async () => {
  let failure=false, rejectMove=true, scans=0;const moves=[];
  const items=[
    {windowId:1,displayName:'主图标',ownerName:'进程',section:'visible',hideable:true},
    {windowId:2,accessibilityLabel:'隐藏图标',section:'alwaysHidden',hideable:true},
    {windowId:3,title:'未知图标',section:'future',hideable:true},
    {windowId:4,title:'固定图标',section:'visible',hideable:false},
  ];
  const {store}=await h.loaded({
    getMenuBarManagementState:async()=>({trusted:true,supported:true}),
    listMenuBarItems:async()=>{scans++;return failure?{ok:false,reason:'扫描失败'}:{ok:true,items};},
    setMenuBarItemHidden:async(id,hidden)=>{moves.push([id,hidden]);if(rejectMove)return {ok:false,reason:'鼠标正在使用中'};items.find(item=>item.windowId===id).section=hidden?'alwaysHidden':'hidden';return {ok:true};},
  });
  store.edit(c=>{c.core.menuBar.organizerEnabled=true;});
  const view=await h.mount(Core,{store,section:'menubar',onSection:()=>{}});
  await h.act(async()=>store.refreshMenu());
  assert.match(view.container.textContent,/保存隐藏分区设置后生效/);
  assert.equal(h.button(view.container,'扫描图标'),undefined);
  assert.equal(scans,0);
  await h.act(async()=>store.save());
  await h.act(async()=>store.refreshMenu());
  const row=name=>[...view.container.querySelectorAll('.settings-menu-item')].find(node=>node.textContent.includes(name));
  assert.match(row('主图标').textContent,/常显区/);assert.match(row('隐藏图标').textContent,/始终隐藏区/);
  assert.match(row('未知图标').textContent,/分区未知/);assert.equal(row('未知图标').querySelector('[role=switch]').getAttribute('aria-disabled'),'true');
  assert.match(row('固定图标').textContent,/常显区.*系统固定/);assert.equal(row('固定图标').querySelector('[role=switch]').getAttribute('aria-disabled'),'true');
  await h.click(row('主图标').querySelector('[role=switch]'));
  assert.match(store.snapshot().notice,/鼠标正在使用中/);assert.equal(store.snapshot().error,true);
  assert.deepEqual(moves,[[1,true]]);
  const previous=store.snapshot().menuItems;failure=true;
  await h.act(async()=>store.run(()=>store.refreshMenu()));
  assert.equal(store.snapshot().menuItems,previous);assert.match(store.snapshot().notice,/扫描失败/);
  failure=false;rejectMove=false;await h.click(row('隐藏图标').querySelector('[role=switch]'));
  assert.deepEqual(moves,[[1,true],[2,false]]);assert.match(row('隐藏图标').textContent,/随箭头展开／收起/);
  await view.unmount();store.dispose();
});

test('appearance deep links into General and uses the global page lookup without configuration writes',async()=>{
  const {store,writes}=await h.loaded(),view=await h.mount(Settings,{store});
  await h.click(view.container.querySelector('[data-page="data"]'));
  await h.act(async()=>window.switchModule('appearance'));
  assert.ok(view.container.querySelector('[data-section="general"] [aria-label="外观主题"]'));
  assert.equal(view.container.querySelector('[data-page="appearance"]'),null);
  assert.equal(view.container.querySelector('[aria-label="查找页面"]'),null);
  await h.click(view.container.querySelector('[aria-label="搜索设置"]'));
  const search=document.querySelector('[aria-label="搜索设置项"]');
  await h.input(search,'数据与诊断');assert.ok(document.querySelector('[data-command-id="page:data"]'));
  await h.key(search,'Enter',{isComposing:true});assert.equal(view.container.querySelector('h1').textContent,'通用设置');
  let prevented;await h.act(async()=>{const event=new window.KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true,cancelable:true});search.dispatchEvent(event);prevented=event.defaultPrevented;});assert.equal(prevented,false);
  await h.key(search,'Enter');assert.equal(view.container.querySelector('h1').textContent,'数据与诊断');
  assert.equal(document.querySelector('[aria-label="搜索设置项"]'),null);
  await h.click(view.container.querySelector('[aria-label="返回上一页"]'));
  assert.equal(view.container.querySelector('h1').textContent,'通用设置');
  assert.equal(store.dirty,false);assert.equal(writes.length,0);await view.unmount();store.dispose();
});
test('back and forward preserve collection filters, selection, scroll and global draft without saving',async()=>{
  const {store,writes}=await h.loaded(),view=await h.mount(Settings,{store});
  await h.act(async()=>store.edit(config=>{config.core.launchAtLogin=true;}));
  const go=async id=>h.click(view.container.querySelector(`[data-page="${id}"]`));
  await go('web');await h.input(view.container.querySelector('[aria-label="筛选网页目录"]'),'Page');await h.click(view.container.querySelector('[data-node-id="p"]'));
  const main=view.container.querySelector('main'),tree=view.container.querySelector('.settings-tree');
  await h.act(async()=>{main.scrollTop=88;main.dispatchEvent(new window.Event('scroll'));tree.scrollTop=123;tree.dispatchEvent(new window.Event('scroll'));});
  await go('memo');await h.input(view.container.querySelector('[aria-label="筛选备忘录"]'),'select 2');
  await h.click(view.container.querySelector('[aria-label="返回上一页"]'));
  assert.equal(view.container.querySelector('h1').textContent,'网页目录');assert.equal(view.container.querySelector('[aria-label="筛选网页目录"]').value,'Page');assert.equal(view.container.querySelector('[data-node-id="p"]').getAttribute('aria-selected'),'true');assert.equal(view.container.querySelector('main').scrollTop,88);assert.equal(view.container.querySelector('.settings-tree').scrollTop,123);
  await h.click(view.container.querySelector('[aria-label="前进下一页"]'));assert.equal(view.container.querySelector('[aria-label="筛选备忘录"]').value,'select 2');
  await h.click(view.container.querySelector('[aria-label="返回上一页"]'));await go('app');assert.equal(view.container.querySelector('[aria-label="前进下一页"]').disabled,true);
  assert.equal(store.snapshot().config.core.launchAtLogin,true);assert.equal(store.dirty,true);assert.equal(h.button(view.container,'保存').disabled,false);assert.equal(writes.length,0);
  await view.unmount();store.dispose();
});
test('presentation state resets for a different configuration source and a new window',async()=>{
  const {store,writes}=await h.loaded(),view=await h.mount(Settings,{store});await h.click(view.container.querySelector('[data-page="web"]'));await h.input(view.container.querySelector('[aria-label="筛选网页目录"]'),'Page');
  await h.act(async()=>store.patch({configPath:{resolvedPath:'/other/config.json'}}));
  assert.equal(view.container.querySelector('[aria-label="筛选网页目录"]').value,'');
  await h.input(view.container.querySelector('[aria-label="筛选网页目录"]'),'A1');await view.unmount();
  const next=await h.mount(Settings,{store});await h.click(next.container.querySelector('[data-page="web"]'));assert.equal(next.container.querySelector('[aria-label="筛选网页目录"]').value,'');assert.equal(writes.length,0);
  await next.unmount();store.dispose();
});
test('an explicit external web target clears a retained filter once and later manual selection remains intact',async()=>{
  const {store,writes}=await h.loaded(),view=await h.mount(Settings,{store});
  await h.click(view.container.querySelector('[data-page="web"]'));await h.input(view.container.querySelector('[aria-label="筛选网页目录"]'),'Page');await h.click(view.container.querySelector('[data-page="core"]'));
  await h.act(async()=>{window.prepareAddWebUrl('https://new.example.test/');await new Promise(resolve=>setImmediate(resolve));});
  assert.equal(view.container.querySelector('h1').textContent,'网页目录');assert.equal(view.container.querySelector('[aria-label="筛选网页目录"]').value,'');
  const target=[...view.container.querySelectorAll('[data-node-id]')].find(node=>node.textContent.includes('new.example.test'));assert.equal(target.getAttribute('aria-selected'),'true');assert.equal(store.snapshot().webSelection,undefined);
  await h.input(view.container.querySelector('[aria-label="筛选网页目录"]'),'Page');await h.click(view.container.querySelector('[data-node-id="p"]'));await h.click(view.container.querySelector('[data-page="memo"]'));await h.click(view.container.querySelector('[aria-label="返回上一页"]'));
  assert.equal(view.container.querySelector('[aria-label="筛选网页目录"]').value,'Page');assert.equal(view.container.querySelector('[data-node-id="p"]').getAttribute('aria-selected'),'true');assert.equal(writes.length,0);
  await view.unmount();store.dispose();
});
test('native navigation and update requests respect malformed JSON without changing history or starting an update',async()=>{
  let checks=0;
  const {store}=await h.loaded({getUpdateState:async()=>{checks++;return {status:'idle'};}}),view=await h.mount(Settings,{store});
  const baseline=checks;
  await h.act(async()=>store.setJson('{ invalid'));
  await h.act(async()=>window.switchModule('web'));assert.equal(view.container.querySelector('h1').textContent,'通用设置');
  await h.act(async()=>window.runMenuUpdate());assert.equal(checks,baseline);assert.equal(view.container.querySelector('h1').textContent,'通用设置');assert.equal(view.container.querySelector('[aria-label="返回上一页"]').disabled,true);assert.equal(store.snapshot().jsonText,'{ invalid');
  await view.unmount();store.dispose();
});
test('navigation retains scroll and focus across breakpoints without stealing field focus',async()=>{
  const previous=window.matchMedia,listeners=new Set(),media={matches:false,addEventListener:(_,fn)=>listeners.add(fn),removeEventListener:(_,fn)=>listeners.delete(fn)};
  window.matchMedia=query=>query==='(max-width: 699px)'?media:{matches:false,addEventListener(){},removeEventListener(){}};
  const resize=async narrow=>h.act(async()=>{media.matches=narrow;for(const listener of listeners)listener();});
  try {
    const {store,writes}=await h.loaded(),view=await h.mount(Settings,{store});
    const general=()=>view.container.querySelector('.settings-sidebar [data-page="core"]');
    general().focus();await resize(true);
    assert.equal(document.activeElement,view.container.querySelector('[aria-label="切换页面"]'));
    await resize(false);assert.equal(document.activeElement,general());
    const scroll=view.container.querySelector('.settings-navigation-scroll');await h.act(async()=>{scroll.scrollTop=180;scroll.dispatchEvent(new window.Event('scroll'));});
    await resize(true);await resize(false);assert.equal(view.container.querySelector('.settings-navigation-scroll').scrollTop,180);
    await h.click(view.container.querySelector('[data-page="clipboard"]'));const input=view.container.querySelector('[aria-label="留存天数"]');input.focus();await h.input(input,'21');
    assert.ok(view.container.querySelector('.settings-shell [aria-label="搜索设置"]'));
    await resize(true);assert.equal(document.activeElement,input);await resize(false);assert.equal(document.activeElement,input);assert.equal(store.dirty,true);assert.equal(writes.length,0);
    await h.click(general());
    general().focus();await resize(true);await h.act(async()=>window.switchModule('updates'));
    await h.act(async()=>{const selector=view.container.querySelector('[aria-label="切换页面"]');selector.blur();selector.focus();});await resize(false);
    assert.equal(view.container.querySelector('h1').textContent,'版本与更新');
    assert.equal(document.activeElement,view.container.querySelector('.settings-sidebar [data-page="updates"]'));
    await view.unmount();store.dispose();
  } finally {window.matchMedia=previous;}
});
test('narrow navigation uses one page selector and restores the sidebar without losing the active route',async()=>{
  const previous=window.matchMedia,listeners=new Set();const media={matches:true,addEventListener:(_,fn)=>listeners.add(fn),removeEventListener:(_,fn)=>listeners.delete(fn)};
  window.matchMedia=query=>query==='(max-width: 699px)'?media:{matches:false,addEventListener(){},removeEventListener(){}};
  try {
    const {store,writes}=await h.loaded(),view=await h.mount(Settings,{store});assert.equal(view.container.querySelector('nav[aria-label="设置模块"]'),null);
    await h.click(view.container.querySelector('[aria-label="切换页面"]'));await h.click([...document.querySelectorAll('[role=option]')].find(node=>node.textContent==='数据与诊断'));
    assert.equal(view.container.querySelector('h1').textContent,'数据与诊断');
    await h.act(async()=>{media.matches=false;for(const listener of [...listeners])listener();});
    assert.ok(view.container.querySelector('nav[aria-label="设置模块"]'));assert.equal(view.container.querySelector('[data-page="data"]').getAttribute('aria-current'),'page');assert.equal(view.container.querySelector('[aria-label="切换页面"]'),null);assert.equal(writes.length,0);
    await view.unmount();store.dispose();assert.equal(listeners.size,0);
  } finally {window.matchMedia=previous;}
});
test('direct page URLs start at their requested page without an unvisited back entry',async()=>{
  const {store,writes}=await h.loaded({},true);window.history.replaceState({},'','/settings.html?module=data');
  const view=await h.mount(Settings,{store});assert.equal(view.container.querySelector('h1').textContent,'数据与诊断');assert.equal(view.container.querySelector('[aria-label="返回上一页"]').disabled,true);assert.equal(writes.length,0);
  await view.unmount();store.dispose();
});
test('host typography hierarchy aligns card titles above body rows and keeps alert copy compact', () => {
  const fs = require('node:fs'), path = require('node:path');
  const root = path.resolve(__dirname, '../../src');
  const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
  assert.match(read('components/ui/alert.tsx'), /\btext-sm\b/);
  assert.doesNotMatch(read('settings/glass.css'), /\.settings-core-group-title[^}]*font-size:\s*var\(--fh-size-caption\)/);
  assert.match(read('settings/general-settings.css'), /\.settings-core-group-title\s*\{[^}]*font-size:\s*var\(--fh-size-section\)/);
  assert.match(read('settings/settings.css'), /\.settings-section\s*>\s*legend\s*\{[^}]*font-size:\s*var\(--fh-size-section\)/);
  assert.match(read('settings/updates.css'), /\.settings-update-build\s*\{[^}]*font-size:\s*var\(--fh-size-caption\)/);
  assert.match(read('settings/layout.css'), /\.settings-local-status\s*\{[^}]*font-size:\s*var\(--fh-size-caption\)/);
});
