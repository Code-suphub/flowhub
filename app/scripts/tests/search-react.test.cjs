const {test}=require('node:test');
const assert=require('node:assert/strict');
const {setup,wait,delay}=require('./search-react-harness.cjs');
const fs=require('node:fs'),path=require('node:path');
const app=path.resolve(__dirname,'../..');
test('each launcher category can filter or prioritize its own results',async t=>{
 const scopes=['clipboard','app','web','memo','twofa'];
 const types={clipboard:'clipboard',app:'app',web:'page',memo:'memo',twofa:'twofa'};
 const {w,q,input,scope,calls,events}=await setup(t,{search:(id,args,fixtures)=>
  args.offset||args.query==='web only'&&id!=='web'?[]:fixtures[id]||[]
 });
 const rows=()=>[...w.document.querySelectorAll('.result')];
 const resultTypes=()=>rows().map(row=>scopes.find(id=>row.classList.contains(types[id]+'-result')));
 await scope('memo');
 await input('relay');
 await wait(()=>rows().length===1);
 assert.deepEqual(resultTypes(),['memo']);
 assert.deepEqual(calls.filter(call=>call[0]==='search'&&call[2].query==='relay').map(call=>call[1]),['memo']);
 for(const id of scopes){
  await scope(id);
  await wait(()=>rows().length===1&&resultTypes()[0]===id);
 }

 await events.onConfig({core:{searchScopeMode:'priority',searchResultOrder:['app','web','clipboard','memo','twofa']},plugins:{tools:{settings:{}}}});
 await wait(()=>rows().length===5);
 for(const id of scopes){
  await scope(id);
  await wait(()=>rows().length===5&&resultTypes()[0]===id);
  assert.deepEqual(resultTypes(),[id,...['app','web','clipboard','memo','twofa'].filter(source=>source!==id)]);
  assert.equal(w.document.querySelector('[data-scope="'+id+'"]').getAttribute('aria-pressed'),'true');
  assert.match(q.placeholder,/优先/);
 }
 assert.ok(calls.some(call=>call[0]==='search'&&call[1]==='twofa'&&call[2].query==='relay'&&call[2].includeMailAccounts));
 await scope('all');
 await wait(()=>rows().length===5&&resultTypes()[0]==='app');
 await scope('clipboard');
 w.document.querySelector('[data-clipboard-kind="text"]').click();
 await wait(()=>rows().length===5);
 assert.ok(calls.some(call=>call[0]==='search'&&call[1]==='clipboard'&&call[2].kind==='text'));
 await scope('memo');
 await input('web only');
 await wait(()=>rows().length===1&&resultTypes()[0]==='web');
 assert.match(w.document.querySelector('#results').textContent,/当前分类无匹配/);
 await events.onConfig({core:{searchScopeMode:'only'},plugins:{tools:{settings:{}}}});
 await wait(()=>rows().length===0);
 assert.equal(w.document.querySelector('[data-scope="memo"]').getAttribute('aria-pressed'),'true');
});
test('priority search pages both the selected source and supplemental sources without duplicates',async t=>{
 const memos=Array.from({length:35},(_,i)=>({id:'memo-'+i,title:'Memo '+i,content:'fixture'}));
 const pages=Array.from({length:15},(_,i)=>({id:'page-'+i,title:'Page '+i,url:'https://example.test/'+i}));
 const {w,input,scope,calls}=await setup(t,{
  getConfig:async()=>({core:{searchScopeMode:'priority'},plugins:{tools:{settings:{}}}}),
  search:(id,{query,offset=0,limit})=>query?(id==='memo'?memos:id==='web'?pages:[]).slice(offset,offset+limit):[]
 });
 await scope('memo');
 await input('shared');
 const result=()=>[...w.document.querySelectorAll('#results .result')];
 await wait(()=>result().length===9);
 assert.equal(result()[0].classList.contains('memo-result'),true);
 const list=w.document.querySelector('#results');
 for(let i=0;i<5&&result().length<50;i++){
  const before=result().length;
  list.dispatchEvent(new w.WheelEvent('wheel',{bubbles:true,deltaY:200}));
  await wait(()=>result().length>before);
 }
 assert.equal(result().length,50);
 assert.ok(result().slice(0,35).every(row=>row.classList.contains('memo-result')));
 assert.ok(result().slice(35).every(row=>row.classList.contains('page-result')));
 assert.equal(new Set(result().map(row=>row.querySelector('h3').textContent)).size,50);
 assert.ok(calls.some(call=>call[0]==='search'&&call[1]==='memo'&&call[2].offset>0));
 assert.ok(calls.some(call=>call[0]==='search'&&call[1]==='web'&&call[2].offset>0));
});
test('clearing a keyword restores scroll pagination in the all-results launcher',async t=>{
 const records=Array.from({length:45},(_,i)=>({id:i+1,kind:'text',content:'clipboard fixture '+(i+1)}));
 const usage={frequent:[{type:'app',id:'shortcut',title:'Fixture application',path:'/Applications/Fixture.app'}],recent:[]};
 const {w,input}=await setup(t,{usage,search:(id,{query,offset=0,limit})=>{
  if(id!=='clipboard')return [];
  return (query.trim()?records.filter(record=>record.content===query):records).slice(offset,offset+limit);
 }});
 const rows=()=>w.document.querySelectorAll('.clipboard-result').length;
 await wait(()=>rows()===4);
 await input('clipboard fixture 45');
 await wait(()=>rows()===1);
 w.document.querySelector('.search-clear').click();
 await wait(()=>rows()===4);
 const list=w.document.querySelector('#results');
 Object.defineProperty(list,'clientHeight',{value:240});
 Object.defineProperty(list,'scrollHeight',{get:()=>rows()*80});
 list.scrollTop=80;
 list.dispatchEvent(new w.WheelEvent('wheel',{bubbles:true,deltaY:100}));
 await wait(()=>rows()===16);
 await delay(220);
 assert.equal(rows(),16);
 assert.equal(list.scrollTop,80);
});
test('clearing a filtered clipboard query fetches the first page with its filter',async t=>{
 const record=(id,kind,content)=>({id,kind,content});
 const {w,calls,input,scope}=await setup(t,{search:(id,args)=>{
  if(id!=='clipboard')return [];
  if(args.kind!=='file')return [record(1,'text','unfiltered fixture')];
  return args.query.trim()?[record(2,'file','filtered match')]:
   Array.from({length:args.offset?1:args.limit},(_,i)=>record(100+args.offset+i,'file','file fixture'));
 }});
 await scope('clipboard');
 w.document.querySelector('[data-clipboard-kind="file"]').click();
 await input('filtered match');
 await wait(()=>w.document.querySelectorAll('.clipboard-result').length===1);
 w.document.querySelector('.search-clear').click();
 await wait(()=>w.document.querySelectorAll('.clipboard-result').length===30);
 const list=w.document.querySelector('#results');
 assert.ok(!list.textContent.includes('unfiltered fixture'));
 list.dispatchEvent(new w.WheelEvent('wheel',{bubbles:true,deltaY:100}));
 await wait(()=>w.document.querySelectorAll('.clipboard-result').length===31);
 assert.deepEqual(calls.filter(call=>call[0]==='search'&&call[1]==='clipboard'&&call[2].kind==='file'&&!call[2].query)
  .map(call=>call[2].offset),[0,0,30]);
});
test('input-method apostrophes can be ignored without losing literal searches or pagination',async t=>{
 const pages=Array.from({length:34},(_,i)=>({id:`fl-${i}`,title:`Flow fixture ${i}`,url:`https://example.com/flow/${i}`}));
 const apps=[{id:'flowhub',title:'FlowHub',path:'/Applications/FlowHub.app'}];
 const clips=[{id:31,kind:'text',content:"O'Reilly"},{id:32,kind:'text',content:"printf 'hello'"}];
 const {w,q,input,scope,calls}=await setup(t,{search:(id,args)=>{
  const records=({web:pages,app:apps,clipboard:clips})[id] || [];
  return records.filter(record=>(record.title || record.content).toLowerCase().includes(args.query.toLowerCase()))
   .slice(args.offset || 0,(args.offset || 0)+args.limit);
 }});
 const searches=id=>calls.filter(call=>call[0]==='search' && call[1]===id).map(call=>call[2]);
 await scope('web');
 await input("f'l");
 await wait(()=>w.document.querySelectorAll('.page-result').length===30);
 assert.equal(q.value,"f'l");
 assert.equal(w.document.querySelector('.page-result mark').textContent,'Fl');
 assert.deepEqual(searches('web').filter(x=>x.query).map(x=>[x.query,x.offset]),[["f'l",0],['fl',0]]);
 w.document.querySelector('#results').dispatchEvent(new w.Event('scroll'));
 await wait(()=>w.document.querySelectorAll('.page-result').length===34);
 assert.deepEqual(searches('web').filter(x=>x.offset>0).map(x=>[x.query,x.offset]),[['fl',30]]);

 await scope('app');
 for(const query of ['f’l','f＇']){
  await input(query);
  await wait(()=>w.document.querySelector('.app-result h3')?.textContent==='FlowHub');
  assert.equal(q.value,query);
  assert.ok(searches('app').some(x=>x.query===query));
 }

 await scope('clipboard');
 for(const literal of ["O'Reilly","printf 'hello'"]){
  const start=searches('clipboard').length;
  await input(literal);
  await wait(()=>w.document.querySelector('.clipboard-result h3')?.textContent===literal);
  assert.deepEqual(searches('clipboard').slice(start).map(x=>x.query),[literal]);
 }
});
for(const gesture of ['scroll','keyboard'])test(`a bottom-${gesture} during reopen refresh resumes after the first page commits`,async t=>{
 const records=Array.from({length:45},(_,i)=>({id:i+1,kind:'text',content:'scroll fixture '+i,hash:String(i)}));
 let hold=false,release;
 const {w,calls,key}=await setup(t,{previewExpanded:true,search:async(id,args)=>{
  if(id!=='clipboard')return[];
  if(hold&&!args.offset)await new Promise(resolve=>release=resolve);
  return records.slice(args.offset||0,(args.offset||0)+args.limit);
 }});
 const rows=()=>w.document.querySelectorAll('.clipboard-result').length;
 await wait(()=>rows()===6);
 const list=w.document.querySelector('#results');
 Object.defineProperty(list,'clientHeight',{get:()=>240});
 Object.defineProperty(list,'scrollHeight',{get:()=>rows()*80});
 hold=true;w.prepareForShow();await wait(()=>release);
 list.scrollTop=240;
 if(gesture==='scroll')list.dispatchEvent(new w.Event('scroll'));
 else for(let i=0;i<6;i++)key('ArrowDown');
 await delay(30);assert.equal(rows(),6);
 hold=false;release();
 await wait(()=>rows()===18);
 assert.equal(list.scrollTop,240);
 assert.equal(calls.filter(call=>call[0]==='search'&&call[1]==='clipboard'&&call[2].offset>0).length,0,'cached tail should not fetch an extra page');
});
test('moving away from the bottom cancels a deferred page without changing scroll position',async t=>{
 const records=Array.from({length:40},(_,i)=>({id:i+1,kind:'text',content:'fixture '+i,hash:String(i)}));
 let hold=false,release;
 const {w}=await setup(t,{search:async(id,args)=>{if(id!=='clipboard')return[];if(hold)await new Promise(resolve=>release=resolve);return records.slice(0,args.limit);}});
 await wait(()=>w.document.querySelectorAll('.clipboard-result').length===6);
 const list=w.document.querySelector('#results');Object.defineProperty(list,'clientHeight',{value:240});Object.defineProperty(list,'scrollHeight',{value:600});
 hold=true;w.prepareForShow();await wait(()=>release);list.scrollTop=360;list.dispatchEvent(new w.Event('scroll'));
 list.scrollTop=0;list.dispatchEvent(new w.Event('scroll'));hold=false;release();await delay(100);
 assert.equal(w.document.querySelectorAll('.clipboard-result').length,6);assert.equal(list.scrollTop,0);
});
test('an unchanged slow verification refresh also releases the pending bottom page',async t=>{
 const records=Array.from({length:40},(_,i)=>({id:i+1,kind:'text',content:'fixture '+i,hash:String(i)}));
 let hold=false,releaseClipboard,releaseTwofa;
 const {w}=await setup(t,{search:async(id,args)=>{
  if(hold&&id==='clipboard')await new Promise(resolve=>releaseClipboard=resolve);
  if(hold&&id==='twofa')await new Promise(resolve=>releaseTwofa=resolve);
  return id==='clipboard'?records.slice(0,args.limit):[];
 }});
 await wait(()=>w.document.querySelectorAll('.clipboard-result').length===6);
 const list=w.document.querySelector('#results');Object.defineProperty(list,'clientHeight',{value:240});Object.defineProperty(list,'scrollHeight',{get:()=>w.document.querySelectorAll('.clipboard-result').length*80});
 hold=true;w.prepareForShow();await wait(()=>releaseClipboard&&releaseTwofa);list.scrollTop=240;list.dispatchEvent(new w.Event('scroll'));
 releaseClipboard();await delay(50);assert.equal(w.document.querySelectorAll('.clipboard-result').length,6);
 hold=false;releaseTwofa();await wait(()=>w.document.querySelectorAll('.clipboard-result').length===18);
});
test('downward wheels at the bottom paginate once and failed appends do not auto-retry',async t=>{
 const records=Array.from({length:40},(_,i)=>({id:i+1,kind:'text',content:'fixture '+i,hash:String(i)}));let rejectPage;
 const {w,calls,scope}=await setup(t,{search:async(id,args)=>{if(id!=='clipboard')return[];if(args.offset)return new Promise((_,reject)=>rejectPage=reject);return records.slice(0,args.limit);}});
 await scope('clipboard');await wait(()=>w.document.querySelectorAll('.clipboard-result').length===30);
 const list=w.document.querySelector('#results');Object.defineProperty(list,'clientHeight',{value:240});Object.defineProperty(list,'scrollHeight',{value:2400});list.scrollTop=2160;
 for(let i=0;i<8;i++)list.dispatchEvent(new w.WheelEvent('wheel',{bubbles:true,deltaY:100}));
 await wait(()=>rejectPage);rejectPage(Error('fixture unavailable'));await delay(150);
 assert.equal(calls.filter(call=>call[0]==='search'&&call[1]==='clipboard'&&call[2].offset===30).length,1);
 assert.equal(w.document.querySelectorAll('.clipboard-result').length,30);assert.equal(list.scrollTop,2160);
});
for(const scopeId of ['clipboard','all'])for(const query of ['', 'fixture'])test(`clipboard updates reorder ${scopeId} results and retain record selection with query ${JSON.stringify(query)}`,async t=>{
  const record=(id,content,pinnedAt='')=>({id,kind:'text',content,hash:String(id),pinnedAt,copyCount:1});
  const pinned=record(1,'fixture pinned','2026-09-01T00:00:00Z'),recent=record(2,'fixture recent'),old=record(3,'fixture reused');
  let records=[pinned,recent,old];
  const {w,q,input,scope,key,calls,events}=await setup(t,{previewExpanded:true,search:id=>id==='clipboard'?records:[]});
  await scope(scopeId);if(query)await input(query);
  const titles=()=>[...w.document.querySelectorAll('.clipboard-result h3')].map(row=>row.textContent);
  await wait(()=>titles().length===3);
  key('ArrowDown');key('ArrowDown');
  await wait(()=>w.document.querySelector('.result.active h3')?.textContent===old.content);
  const searchesBefore=calls.filter(call=>call[0]==='search').length;
  records=[pinned,{...old,copyCount:2,lastSeenAt:'2026-09-03T00:00:00Z'},recent];
  events.onClipboardUpdated();
  await wait(()=>titles()[1]===old.content);
  assert.deepEqual(titles(),[pinned.content,old.content,recent.content]);
  assert.equal(w.document.querySelector('.result.active h3').textContent,old.content);
  assert.equal(w.document.querySelector('.preview-content').textContent,old.content);
  assert.equal(w.document.querySelector('.preview-properties').textContent.includes('2 次'),true);
  assert.equal(q.value,query);assert.equal(w.document.activeElement,q);
  assert.deepEqual(calls.filter(call=>call[0]==='search').slice(searchesBefore).map(call=>call[1]),['clipboard']);
  assert.equal(calls.some(call=>call[0]==='action'||call[0]==='copy'),false);
  w.prepareForShow();
  await wait(()=>w.document.querySelector('.result.active h3')?.textContent===pinned.content);
  assert.equal(q.value,'');
});
test('an account awaiting local credentials keeps its row and updates after the code is filled',async t=>{
  let missing=true;
  const {w,scope,key,calls}=await setup(t,{search:id=>id==='twofa'?[{id:'mail-account:example@163.com',title:'example@163.com',issuer:'163 邮箱',source:'mail',mailAccount:true,mailCodeId:null,credentialsMissing:missing}]:[]});
  await scope('twofa');await wait(()=>w.document.querySelector('.result.active')?.textContent.includes('请填写邮箱授权码'));
  assert.ok(w.document.querySelector('#search-preview').textContent.includes('更新一次客户端授权码'));
  key('Enter');await wait(()=>w.document.querySelector('#actionStatus').textContent.includes('更新邮箱授权码'));
  assert.equal(calls.some(call=>call[0]==='copy'||call[0]==='action'),false);
  missing=false;await delay(1100);await wait(()=>w.document.querySelector('.result.active')?.textContent.includes('等待验证码'));
  assert.ok(!w.document.querySelector('#search-preview').textContent.includes('更新一次客户端授权码'));
});
test('clipboard Enter invokes paste and reports a copy-only fallback', async t => {
  const {w, key, scope} = await setup(t);
  await scope('clipboard');
  await wait(() => w.document.querySelector('.clipboard-result.active'));
  const actions = [];
  const fallback = '已复制；接收窗口已切换，请手动粘贴';
  w.weborg.pluginAction = async (plugin, action, {id}) => {
    actions.push([plugin, action, id]);
    return {ok: true, pasted: false, pasteReason: fallback};
  };
  key('Enter');
  await wait(() => w.document.getElementById('actionStatus').textContent === fallback);
  assert.deepEqual(actions, [['clipboard', 'activate', 1]]);
});
test('mail verification code Enter requests native paste and hides expired results',async t=>{
  const now=Date.now();
  const {w,key,scope,calls}=await setup(t,{search:id=>id==='twofa'?[
    {id:'expired',title:'expired.example.test',source:'mail',expiresAt:now-1},
    {id:'active',title:'sender.example.test',source:'mail',issuer:'163 邮箱',receivedAt:now,expiresAt:now+300000},
    {id:'later',title:'later.example.test',source:'mail',issuer:'QQ 邮箱',receivedAt:now,expiresAt:now+400000},
  ]:[]});
  await scope('twofa');
  await wait(()=>w.document.querySelector('.result.active h3')?.textContent==='sender.example.test');
  assert.doesNotMatch(w.document.getElementById('results').textContent,/expired\.example\.test/);
  w.weborg.pluginAction=async(...args)=>{calls.push(['action',...args]);return {ok:true,copied:true,pasted:true};};
  key('Enter');
  await wait(()=>w.document.getElementById('actionStatus').textContent==='验证码已粘贴');
  const action=calls.find(call=>call[0]==='action');
  assert.equal(action[1],'twofa');assert.equal(action[2],'activate');
  assert.equal(action[3].id,'active');assert.equal(action[3].source,'mail');
  assert.equal(action[3].paste,true);
  assert.equal(calls.some(call=>call[0]==='copy'),false);
  const fallback='已复制；未记录可返回的接收应用，请手动粘贴';
  w.weborg.pluginAction=async()=>({ok:true,copied:true,pasted:false,pasteReason:fallback});
  key('Enter');
  await wait(()=>w.document.getElementById('actionStatus').textContent===fallback);
  w.Date.now=()=>now+300001;
  w.weborg.pluginAction=async(...args)=>{calls.push(['action',...args]);throw Error('验证码已过期');};
  key('Enter');
  await wait(()=>w.document.getElementById('actionStatus').textContent==='验证码已过期');
  assert.equal(calls.filter(call=>call[0]==='action').at(-1)[3].id,'active');
});
test('verification previews follow selection in both scopes without revealing stale codes', async t => {
  const now = Date.now();
  const first = {id:'first',title:'first.example.test',source:'mail',receivedAt:now,expiresAt:now+120000};
  const second = {id:'second',title:'second.example.test',source:'mail',receivedAt:now-30000,expiresAt:now+90000};
  const {w,q,key,scope,input,calls} = await setup(t,{previewExpanded:false,width:600,
    search:id=>id==='twofa'?[first,second]:[]});
  const requests = [];
  w.weborg.previewVerificationCode = ({id}) => new Promise(resolve=>requests.push({id,resolve}));
  const digits = ()=>w.document.querySelector('.verification-digits')?.textContent;
  await scope('twofa');
  await wait(()=>requests.some(request=>request.id===first.id));
  assert.equal(w.document.querySelector('.search-workbench').dataset.splitPreview,'true');
  assert.equal(w.document.activeElement,q);
  key('ArrowDown');
  await wait(()=>requests.some(request=>request.id===second.id));
  requests.find(request=>request.id===second.id).resolve({code:'041839',expiresAt:second.expiresAt});
  await wait(()=>digits()==='041839');
  requests.find(request=>request.id===first.id).resolve({code:'329811',expiresAt:first.expiresAt});
  await delay(30);
  assert.equal(digits(),'041839');
  assert.match(w.document.querySelector('#search-preview').textContent,/剩余 \d+ 秒/);
  assert.equal(w.document.querySelector('#search-preview time').dateTime,new Date(second.receivedAt).toISOString());
  assert.doesNotMatch(w.document.querySelector('#results').textContent,/041839|329811/);
  const selected = w.document.querySelector('.result.active');
  selected.dispatchEvent(new w.MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}));
  await wait(()=>w.document.querySelector('.search-actions-dialog time'));
  assert.equal(w.document.querySelector('.search-actions-dialog time').dateTime,new Date(second.receivedAt).toISOString());
  w.document.querySelector('.search-actions-dialog input').dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
  await wait(()=>!w.document.querySelector('.search-actions-dialog'));
  await scope('clipboard');
  await wait(()=>!w.document.querySelector('#search-preview'));
  await input('first');
  const count=requests.length;
  await scope('all');
  await wait(()=>requests.length>count && requests.at(-1).id===first.id);
  requests.at(-1).resolve({code:'329811',expiresAt:first.expiresAt});
  await wait(()=>digits()==='329811');
  w.dispatchEvent(new w.Event('blur'));
  await wait(()=>!digits());
  key('Escape');
  await wait(()=>!w.document.querySelector('#search-preview'));
  assert.equal(calls.some(call=>call[0]==='copy'||call[0]==='action'),false);
});
test('a connected mailbox keeps its row and selection while codes arrive and expire', async t => {
  const now = Date.now();
  const mailbox = { id:'mail-account:fixture@163.com',title:'fixture@163.com',source:'mail',mailAccount:true,issuer:'163 邮箱',mailHistoryKey:'older' };
  let records = [mailbox];
  const {w,key,scope,calls} = await setup(t,{search:(id,options)=>id==='twofa' && options.includeMailAccounts?records:[]});
  const selected = ()=>w.document.querySelector('.result.active h3')?.textContent;
  const digits = ()=>w.document.querySelector('.verification-digits')?.textContent;
  const previewRequests = [];
  w.weborg.previewVerificationCode = async ({id})=>{
    previewRequests.push(id);
    return {code:'713049',expiresAt:now+60000};
  };
  let history = [{id:'older',code:'012345',sender:'fixture.example.test',receivedAt:now-600000,historyUntil:now+600000}];
  w.weborg.previewMailCodeHistory = async (id, currentId) => {
    assert.equal(id,mailbox.id);
    return history.filter(entry=>entry.id!==currentId);
  };
  await scope('twofa');
  await wait(()=>selected()===mailbox.title);
  await wait(()=>w.document.querySelector('.mail-code-history')?.textContent.includes('012345'));
  assert.match(w.document.querySelector('.result.active').textContent,/等待验证码/);
  assert.match(w.document.querySelector('#search-preview').textContent,/等待验证码/);
  assert.equal(w.document.querySelector('#activateResultBtn'),null);
  key('Enter');
  assert.deepEqual(previewRequests,[]);
  assert.equal(calls.some(call=>call[0]==='action'),false);
  records = [{...mailbox,mailCodeId:'first-mail',mailHistoryKey:'first-mail:older',receivedAt:now,expiresAt:now+60000}];
  history = [{...history[0],id:'first-mail',code:'713049',receivedAt:now},...history];
  await delay(2600);
  await wait(()=>digits()==='713049');
  assert.doesNotMatch(w.document.querySelector('.mail-code-history').textContent,/713049/);
  assert.deepEqual(previewRequests,['first-mail']);
  assert.equal(selected(),mailbox.title);
  key('Enter');
  await wait(()=>calls.some(call=>call[0]==='action' && call[3].id==='first-mail' && call[3].paste===true));
  w.Date.now=()=>now+60001;
  records=[{...mailbox,mailHistoryKey:'first-mail:older'}];
  await delay(2600);
  await wait(()=>!digits() && w.document.querySelector('.result.active')?.textContent.includes('等待验证码'));
  await wait(()=>w.document.querySelector('.mail-code-history')?.textContent.includes('713049'));
  assert.equal(selected(),mailbox.title);
  await scope('all');
  assert.doesNotMatch(w.document.querySelector('#results').textContent,/fixture@163\.com/);
});
test('a pasted URL is the first action and Enter opens it before the search refresh',async t=>{
  const {w,q,key,input,scope,calls}=await setup(t);
  const url='https://example.org/a%20b?test=one&test=two#section';
  const actions=()=>calls.filter(call=>call[0]==='action');
  const enterImmediately=value=>{
    q.focus();
    q.value=value;
    q.dispatchEvent(new w.Event('input',{bubbles:true}));
    key('Enter');
  };
  enterImmediately(url);
  await wait(()=>actions().length===1);
  assert.deepEqual(JSON.parse(JSON.stringify(actions()[0])),['action','web','activate',{url}]);
  await wait(()=>w.document.querySelector('.web-result.active'));
  assert.ok(w.document.querySelector('.web-add-result'),'saving into the catalog is still available');
  assert.ok(w.document.querySelector('.url-tool-result'),'URL inspection is still available');
  assert.equal(w.localStorage.getItem('flowhub.search.queryHistory.v1'),null);
  await scope('web');
  enterImmediately('example.org/guide');
  await wait(()=>actions().length===2);
  assert.equal(actions()[1][3].url,'https://example.org/guide');
  await input('See https://example.org');
  assert.equal(w.document.querySelector('.web-result'),null);
  assert.equal(actions().length,2,'typing never opens a page by itself');
});

test('clipboard URL opens from the footer, preview and action panel while Enter still pastes',async t=>{
  const url='https://example.org/page?q=a%20b#section';
  const {w,q,key,scope,calls}=await setup(t,{previewExpanded:true,search:id=>id==='clipboard'?[
    {id:1,kind:'text',content:url},
    {id:2,kind:'text',content:'See '+url},
  ]:[]});
  await scope('clipboard');
  const doc=w.document;
  const actions=()=>calls.filter(call=>call[0]==='action');
  const footer=()=>doc.querySelector('.search-footer [data-result-action="open-link"]');
  await wait(()=>footer());
  footer().click();
  await wait(()=>actions().length===1);
  await wait(()=>doc.querySelector('#search-preview [data-result-action="open-link"]'));
  q.focus();
  key('F6');
  const previewLink=doc.querySelector('#search-preview [data-result-action="open-link"]');
  assert.equal(doc.activeElement,previewLink);
  previewLink.click();
  await wait(()=>actions().length===2);
  doc.getElementById('resultActionsBtn').click();
  const menuOpen=()=>Array.from(doc.querySelectorAll('[role="dialog"] [role="option"]')).find(option=>option.textContent.includes('打开链接'));
  await wait(menuOpen);
  menuOpen().click();
  await wait(()=>actions().length===3);
  for(const action of actions())assert.deepEqual(JSON.parse(JSON.stringify(action)),['action','web','activate',{url}]);
  q.focus();
  key('Enter');
  await wait(()=>actions().length===4);
  assert.equal(actions()[3][1],'clipboard');
  assert.equal(actions()[3][3].id,1);
  key('ArrowDown');
  await wait(()=>!footer());
  assert.equal(doc.querySelector('#search-preview [data-result-action="open-link"]'),null);
});

test('slow external opens freeze usage reordering and hover, deduplicate activation, and recover on failure',async t=>{
  const page=id=>({type:'page',id,title:id,url:`https://example.com/${id}`});
  const {w,key,events}=await setup(t,{usage:{frequent:[page('A'),page('B')],recent:[]}});
  const active=()=>w.document.querySelector('.result.active h3')?.textContent;
  let rejectOpen,opened=0;
  w.weborg.pluginAction=()=>{opened++;return new Promise((_,reject)=>{rejectOpen=reject;});};
  const rows=[...w.document.querySelectorAll('.usage-tile')];
  rows[0].dispatchEvent(new w.MouseEvent('dblclick',{bubbles:true,button:0}));await wait(()=>opened===1);
  const before=w.document.getElementById('results').textContent;
  w.weborg.searchUsage=async()=>({frequent:[page('B'),page('A')],recent:[]});
  events.onUsageUpdated();await delay(30);
  for(let x=50;x<53;x++)rows[1].dispatchEvent(new w.MouseEvent('mousemove',{bubbles:true,clientX:x,clientY:100}));
  rows[0].click();rows[1].click();key('Enter');key('ArrowDown');await delay(30);
  assert.equal(opened,1);
  assert.equal(active(),'A');
  assert.equal(w.document.getElementById('results').textContent,before);
  rejectOpen(new Error('Browser fixture failed'));
  await wait(()=>w.document.getElementById('actionStatus').textContent==='Browser fixture failed');
  assert.equal(active(),'A','the original target remains selected even if usage order changed');
  w.weborg.pluginAction=async()=>{opened++;return {ok:true};};
  w.document.querySelector('.usage-tile').dispatchEvent(new w.MouseEvent('dblclick',{bubbles:true,button:0}));await wait(()=>opened===2);
});
test('a reopened launcher ignores a previous activation failure without unlocking the new activation',async t=>{
  const {w,input,scope,key}=await setup(t);
  await scope('web');await input('Website');
  const pending=[];
  w.weborg.pluginAction=()=>new Promise((resolve,reject)=>pending.push({resolve,reject}));
  key('Enter');await wait(()=>pending.length===1);
  w.prepareForShow();await input('Website');key('Enter');await wait(()=>pending.length===2);
  pending[0].reject(new Error('STALE launch error'));await delay(30);
  assert.doesNotMatch(w.document.getElementById('actionStatus').textContent,/STALE/);
  key('Enter');await delay(30);assert.equal(pending.length,2);
  pending[1].resolve({ok:true});await delay(30);
  key('Enter');await wait(()=>pending.length===3);pending[2].resolve({ok:true});
});
test('failed activation preserves the query and allows a deliberate retry',async t=>{
  const {w,input,scope,key,q}=await setup(t);
  await scope('web');await input('Website');
  w.weborg.pluginAction=async()=>({ok:false,reason:'Cannot open fixture'});
  key('Enter');await wait(()=>w.document.getElementById('actionStatus').textContent==='Cannot open fixture');
  assert.equal(q.value,'Website');assert.equal(w.document.querySelector('.result.active h3').textContent,'Website');
  let opened=0;w.weborg.pluginAction=async()=>{opened++;return {ok:true};};
  key('Enter');await wait(()=>opened===1);
});
test('all tool views are React; JSON precision, URL parts, network output, port confirmation and cancellation remain available',async t=>{
  const {w,input}=await setup(t);
  for(const [query,text] of [['1+2','3'],['1700000000','时间戳'],['{"large":9007199254740993}','9007199254740993'],['https://example.com/a?x=1','URL 解析'],['port 80','确认'],['ping example.com','Ping 连通性'],['ip','公网 IP'],['8.8.8.8','Fixture city'],['dns example.com','DNS'],['proxy','代理信息']]){
    await input(query);
    if(query==='port 80'){await wait(()=>w.document.querySelector('[data-tool-action="terminate"]'));w.document.querySelector('[data-tool-action="terminate"]').click();await wait(()=>w.document.querySelector('[data-tool-action="confirm"]'));w.document.querySelector('[data-tool-action="cancel"]').click();await wait(()=>!w.document.querySelector('[data-tool-action="confirm"]'));}
    else {await wait(()=>w.document.getElementById('results').textContent.includes(text));assert.ok(w.document.getElementById('results').textContent.includes(text),query);}
    if(query.startsWith('ping')){w.document.querySelector('[data-tool-action="run"]').click();await wait(()=>w.document.getElementById('results').textContent.includes('fixture output'));}
  }
});
test('stale queries cannot overwrite newer input; pagination is deduplicated and bounded by a result window',async t=>{
  let resolveOld;
  const {w,input,scope}=await setup(t,{search:(id,args,fixture)=>{
    if(id==='web' && args.query==='old')return new Promise(resolve=>{resolveOld=resolve;});
    if(id==='web')return Array.from({length:30},(_,i)=>({id:`${args.query}:${(args.offset||0)+i}`,title:args.query || `Page ${i}`,url:'https://example.com'}));
    return args.offset?[]:fixture[id]||[];
  }});
  await scope('web');await input('old');await input('new');resolveOld([{id:'stale',title:'STALE RESULT'}]);await delay(30);assert.ok(!w.document.getElementById('results').textContent.includes('STALE RESULT'));
  for(let i=0;i<4;i++){w.document.getElementById('results').dispatchEvent(new w.Event('scroll',{bubbles:true}));await delay(30);}
  assert.ok(w.document.querySelectorAll('.result').length<80);
  assert.equal(new Set([...w.document.querySelectorAll('.result')].map(el=>el.id)).size,w.document.querySelectorAll('.result').length);
});
test('pagination updates the accessible set size on retained and virtualized options',async t=>{
  const {w,input,scope}=await setup(t,{search:(id,args)=>id==='web'?Array.from({length:30},(_,i)=>({id:`page:${(args.offset||0)+i}`,title:`Page ${(args.offset||0)+i}`,url:'https://example.com'})):[]});
  await scope('web');await input('page');
  const results=w.document.getElementById('results'), first=w.document.getElementById('search-result-0');
  assert.equal(first.getAttribute('aria-setsize'),'30');
  for(const total of [60,90]) {
    results.dispatchEvent(new w.Event('scroll',{bubbles:true}));
    await wait(()=>w.document.querySelector(`[aria-setsize="${total}"]`));
    assert.equal(w.document.getElementById('search-result-0'),first);
    const options=[...results.querySelectorAll('[role="option"]')];
    for(const option of options) {
      assert.equal(option.getAttribute('aria-setsize'),String(total));
      assert.equal(Number(option.getAttribute('aria-posinset')),Number(option.dataset.i)+1);
    }
    if(total===90)assert.ok(options.length<total,'the assertion also covers a virtualized list');
  }
});
test('clear search participates in the F6 cycle and returns focus without switching scope or activating results',async t=>{
  const {w,q,input,scope,key,calls}=await setup(t,{previewExpanded:true});
  await scope('web');await input('Website');
  const clear=w.document.querySelector('.search-clear');
  const press=(element,value,extra={})=>element.dispatchEvent(new w.KeyboardEvent('keydown',{key:value,bubbles:true,cancelable:true,...extra}));
  key('F6');assert.equal(w.document.activeElement,clear);
  press(clear,'F6',{shiftKey:true});assert.equal(w.document.activeElement,q);
  key('F6');press(clear,'Tab');
  q.dispatchEvent(new w.KeyboardEvent('keyup',{key:'Tab',bubbles:true,cancelable:true}));
  assert.equal(w.document.activeElement,q);
  assert.equal(w.document.querySelector('[data-scope="web"]').getAttribute('aria-pressed'),'true');
  key('F6');press(clear,'F6');
  await wait(()=>w.document.activeElement.matches('.search-preview-actions .tool-action'));
  press(w.document.activeElement,'F6',{shiftKey:true});assert.equal(w.document.activeElement,clear);
  press(clear,'Escape');assert.equal(w.document.activeElement,q);
  assert.equal(calls.filter(call=>call[0]==='hide').length,0);
  for(const value of ['Enter',' ']) {
    await input('Website');key('F6');
    const button=w.document.activeElement;
    assert.ok(button.matches('.search-clear'));
    assert.equal(press(button,value),true,'native keyboard activation is not prevented');
    // JSDOM does not synthesize the native button click from Enter/Space.
    button.click();await wait(()=>!w.document.querySelector('.search-clear'));
    assert.equal(q.value,'');assert.equal(w.document.activeElement,q);
  }
  assert.equal(calls.filter(call=>call[0]==='action').length,0);
});
test('clear search remains reachable with no result actions',async t=>{
  const {w,q,input,scope,key}=await setup(t,{search:()=>[]});
  await scope('web');await input('missing');
  key('F6');assert.ok(w.document.activeElement.matches('.search-clear'));
  w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown',{key:'F6',shiftKey:true,bubbles:true,cancelable:true}));
  assert.equal(w.document.activeElement,q);
});
test('search migration contains no HTML proxy or legacy result markup renderer',()=>{
  const files=['ui/search/search.js','ui/search/port-tool.js','ui/search/network-tools.js','ui/search/json-tool.js','ui/search/url-tool.js','ui/search/local-ip-tool.js','src/search/index.tsx','src/search/Results.tsx','src/search/Tools.tsx'];
  for(const file of files)assert.doesNotMatch(fs.readFileSync(path.join(app,file),'utf8'),/innerHTML|dangerouslySetInnerHTML|DOMParser|renderResultBody|panelHtml/);
});
test('clipboard copy editor uses shared Textarea and keeps cancel behavior',async t=>{
  const {w,scope}=await setup(t);
  await scope('clipboard');
  w.document.querySelector('.clipboard-result').dispatchEvent(new w.MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
  await wait(()=>w.document.querySelector('[data-command-id="clipboard:edit"]'));
  w.document.querySelector('[data-command-id="clipboard:edit"]').click();
  await wait(()=>w.document.querySelector('[data-clipboard-editor]'));
  const editor=w.document.querySelector('[data-clipboard-editor]');
  assert.equal(editor.getAttribute('data-slot'),'textarea');
  assert.match(editor.value,/text line/);
  w.document.querySelector('[data-clipboard-action="edit-cancel"]').click();
  await wait(()=>!w.document.querySelector('[data-clipboard-editor]'));
});
test('React history and parameter templates expose replay/copy/remove controls and remain absent in read-only preview',async t=>{
  const {w,input}=await setup(t);await input('ping example.com');
  w.document.querySelector('[data-tool-action="run"]').click();await wait(()=>w.document.querySelector('[data-tool-action="history-run"]'));
  w.document.querySelector('[data-tool-action="template-save"]').click();await wait(()=>w.document.querySelector('[data-tool-action="template-run"]'));
  assert.ok(w.document.querySelector('[data-tool-action="history-copy"]'));assert.ok(w.document.querySelector('[data-tool-action="template-forget"]'));
  w.document.querySelector('[data-tool-action="history-forget"]').click();await wait(()=>!w.document.querySelector('[data-tool-action="history-run"]'));
  const preview=await setup(t,{readonly:true});await preview.input('ping example.com');
  assert.equal(preview.w.document.querySelector('[data-tool-action="template-save"]'),null);
  assert.equal(preview.w.localStorage.length,0);
});
test('mount/dispose removes subscriptions and the native diagnostic bridge; remount is safe',async t=>{
  const {w,unmount,remount,events}=await setup(t,{native:true});
  assert.ok(w.FlowHubSearchDiagnostics);const report=w.FlowHubSearchDiagnostics.inspect();
  assert.ok(report.initialized);assert.doesNotMatch(JSON.stringify(report),/danger|Application|example\.com/);
  unmount();assert.equal(w.FlowHubSearchDiagnostics,undefined);assert.equal(Object.keys(events).length,0);
  const dispose=remount();t.after(dispose);await wait(()=>w.FlowHubSearchDiagnostics?.inspect().initialized);
});

test('long application details move to the preview while list summaries stay bounded',async t=>{
  const apps=['A','B'].map(id=>({id,title:`${id} ${'长应用名称'.repeat(28)} TITLE-END-${id}`,path:`/Applications/${'Long Directory/'.repeat(25)}${id}-PATH-END.app`}));
  const {w,scope,key,calls,q}=await setup(t,{previewExpanded:true,search:(id,args,fixture)=>id==='app'?(args.offset?[]:apps):fixture[id]||[]});await scope('app');
  const rows=[...w.document.querySelectorAll('.app-result')];assert.equal(rows.length,2);
  for(const row of rows)assert.doesNotMatch(row.querySelector('.search-meta').textContent,/PATH-END/);
  assert.match(w.document.querySelector('.search-preview').textContent,/A-PATH-END/);
  key('ArrowDown');await wait(()=>rows[1].getAttribute('aria-selected')==='true');
  assert.match(w.document.querySelector('.search-preview').textContent,/B-PATH-END/);assert.equal(w.document.activeElement,q);
  rows[0].querySelector('.result-preview-button').click();await wait(()=>rows[0].getAttribute('aria-selected')==='true');
  assert.match(w.document.querySelector('.search-preview').textContent,/A-PATH-END/);assert.equal(calls.filter(c=>c[0]==='action').length,0);
  q.focus();key('Enter');await wait(()=>calls.some(c=>c[0]==='action'&&c[3].path===apps[0].path));
});
test('multi-line commands are readable and copyable without pasting or expanding list rows',async t=>{
  const command='first line\nsecond line\nthird line\nCOMMAND-END';
  const memos=['a','b'].map(id=>({id,title:'命令 '+id,category:'测试',content:command}));
  const {w,scope,calls,input}=await setup(t,{previewExpanded:true,search:(id,args,fixture)=>id==='memo'?(args.offset?[]:memos):fixture[id]||[]});await scope('memo');
  const rows=[...w.document.querySelectorAll('.memo-result')];assert.ok(!rows[0].textContent.includes('COMMAND-END'));
  rows[1].click();await wait(()=>rows[1].getAttribute('aria-selected')==='true');assert.equal(w.document.querySelector('.preview-content').textContent,command);
  w.document.querySelector('.search-preview-actions [data-result-action="copy"]').click();await wait(()=>calls.some(c=>c[0]==='copy'&&c[1]===command));
  assert.equal(calls.filter(c=>c[0]==='action').length,0);
  await input('命令');assert.equal(w.document.querySelectorAll('.memo-result')[1],rows[1]);assert.equal(w.document.querySelector('.preview-content').textContent,command);
});
test('clipboard full-text previews remain read-only and bounded; copy obtains the entire record',async t=>{
  const contents=['first\n'+('line\n'.repeat(5000))+'CLIP-END','other\nsecond\n<script>unsafe()</script>\nOTHER-END'];
  const {w,scope,key,calls}=await setup(t,{readonly:true,autoPreviewLongContent:false,search:(id,args,fixture)=>id==='clipboard'?(args.offset?[]:contents.map((content,i)=>({id:i+1,kind:'text',content}))):fixture[id]||[]});await scope('clipboard');
  key('i',{metaKey:true,code:'KeyI'});await wait(()=>w.document.querySelector('.preview-content'));w.document.getElementById('q').focus();
  const rows=[...w.document.querySelectorAll('.clipboard-result')];assert.ok(rows[0].querySelector('.clipboard-title').textContent.length<=100);
  assert.equal(w.document.querySelector('.preview-content').textContent.length,20000);
  assert.equal(w.document.querySelector('.search-preview-actions [data-result-action="copy"]').disabled,true);
  key('ArrowDown');await wait(()=>rows[1].getAttribute('aria-selected')==='true');assert.equal(w.document.querySelector('.preview-content').textContent,contents[1]);
  assert.equal(w.document.querySelector('.search-preview script'),null);assert.equal(w.document.querySelector('#activateResultBtn').disabled,true);
  assert.equal(calls.filter(c=>c[0]==='action').length,0);assert.equal(w.localStorage.length,0);
  const native=await setup(t,{previewExpanded:true,search:(id,args,fixture)=>id==='clipboard'?[{id:1,kind:'text',content:contents[0]}]:fixture[id]||[]});await native.scope('clipboard');
  native.w.document.querySelector('.search-preview-actions [data-result-action="copy"]').click();await wait(()=>native.calls.some(c=>c[0]==='copy'&&c[1]===contents[0]));
});

test('preview shortcuts preserve focus, native Tab order and pending input',async t=>{
  const {w,q,key,input,calls}=await setup(t,{autoPreviewLongContent:false});await input('query');
  Object.defineProperty(w.document,'hasFocus',{configurable:true,value:()=>true});
  key('i',{metaKey:true,code:'KeyI'});await wait(()=>w.document.activeElement.matches('.search-preview-body'));
  const body=w.document.activeElement,scope=w.document.querySelector('[data-scope][aria-pressed="true"]').dataset.scope;
  assert.equal(body.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true})),true);
  w.dispatchEvent(new w.Event('focus'));await delay(25);assert.equal(w.document.activeElement,body);
  body.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));assert.equal(w.document.activeElement,q);
  assert.equal(w.document.querySelector('[data-scope][aria-pressed="true"]').dataset.scope,scope);assert.equal(calls.filter(c=>c[0]==='hide').length,0);
  key('i',{metaKey:true,code:'KeyI'});await wait(()=>!w.document.querySelector('.search-preview'));
  key('i',{metaKey:true,code:'KeyI'});q.value='new typing';q.dispatchEvent(new w.Event('input',{bubbles:true}));await delay(35);
  assert.equal(w.document.activeElement,q,'an obsolete preview focus frame cannot steal new input');assert.equal(q.value,'new typing');
});

test('narrow preview returns to results on Escape or input and keeps menus outside the hidden list',async t=>{
  const {w,q,key,scope,input}=await setup(t,{width:390});await scope('clipboard');
  const workbench=w.document.querySelector('.search-workbench');
  w.document.querySelector('.clipboard-result').click();await wait(()=>workbench.dataset.detailOpen==='true');
  w.document.getElementById('resultActionsBtn').click();await wait(()=>w.document.querySelector('.search-actions-dialog'));
  assert.equal(w.document.querySelector('.search-actions-dialog').closest('#results'),null);
  w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await wait(()=>!w.document.querySelector('.search-actions-dialog') && w.document.activeElement===q);assert.equal(workbench.dataset.detailOpen,'true','Escape closes only the top layer');assert.equal(w.document.activeElement,q);
  key('Escape');await wait(()=>workbench.dataset.detailOpen==='false');
  key('F6');assert.equal(w.document.activeElement.id,'activateResultBtn','hidden preview actions cannot trap keyboard focus');
  q.focus();w.document.querySelector('.clipboard-result').click();await wait(()=>workbench.dataset.detailOpen==='true');await input('new');
  assert.equal(workbench.dataset.detailOpen,'false');assert.equal(w.document.activeElement,q);
});
test('launcher gates every installable search source by registration and search capability', async t => {
  let installed = [{id:'web',searchable:false}];
  const {w,input,scope,calls,events} = await setup(t, {
    installationRequired: ['web','twofa'],
    launcherPlugins: async () => installed,
    scopeCount: 4,
  });
  const scopeButton = id => w.document.querySelector(`[data-scope="${id}"]`);
  const queries = id => calls.filter(([action,source]) => action === 'search' && source === id).length;
  await input('Website');
  assert.equal(scopeButton('web'), null, 'an installed plugin must advertise search');
  assert.equal(scopeButton('twofa'), null, 'an unregistered plugin must not be queried');
  assert.equal(queries('web') + queries('twofa'), 0);
  assert.doesNotMatch(w.document.body.textContent, /配置加载中|插件未安装/);
  installed = [{id:'web',searchable:true},{id:'twofa',searchable:true}];
  await events.onConfig(await w.weborg.getConfig());
  await wait(() => scopeButton('web') && scopeButton('twofa') && queries('web') && queries('twofa'));
  await wait(() => w.document.querySelector('.page-result'));
  await scope('web');
  const webQueries = queries('web');
  installed = [{id:'twofa',searchable:true}];
  await events.onConfig(await w.weborg.getConfig());
  await wait(() => !scopeButton('web') && scopeButton('all').getAttribute('aria-pressed') === 'true');
  assert.equal(w.document.querySelector('.page-result'), null, 'removed results must disappear');
  await input('Website again');
  assert.equal(queries('web'), webQueries);
  installed = [];
  w.prepareForShow();
  await wait(() => !scopeButton('twofa'));
});

test('slow or failed verification does not block other search results', async t => {
  let rejectVerification;
  const verification = new Promise((_, reject) => { rejectVerification = reject; });
  let fail = true;
  const {w,input,scope} = await setup(t, {
    search: (id,args,fixture) => id === 'twofa' && fail ? verification : fixture[id] || [],
  });
  await input('Website');
  await wait(() => w.document.querySelector('.page-result'));
  assert.doesNotMatch(w.document.body.textContent, /配置加载中/);
  rejectVerification('插件进程无法启动');
  await wait(() => w.document.body.textContent.includes('twofa加载失败：插件进程无法启动'));
  assert.ok(w.document.querySelector('.page-result'));
  fail = false;
  await scope('twofa');
  await input('OTP');
  await wait(() => w.document.querySelector('.twofa-result'));
  assert.doesNotMatch(w.document.body.textContent, /插件进程无法启动/);
});

test('startup shows the configuration error and retries without losing the query', async t => {
  let reads = 0;
  const {w,q} = await setup(t, {
    getConfig: async () => {
      if (++reads === 1) throw '无法读取配置文件';
      return {core:{},plugins:{tools:{settings:{}}}};
    },
    beforeReady: async ({w,q}) => {
      await wait(() => w.document.querySelector('.search-recovery [role="alert"]'));
      assert.equal(w.document.querySelector('.search-recovery [role="alert"]').textContent, '读取配置失败：无法读取配置文件');
      q.value = 'Website';
      q.dispatchEvent(new w.Event('input',{bubbles:true}));
      assert.doesNotMatch(w.document.body.textContent, /配置加载中/);
      w.document.querySelector('.search-recovery button').click();
    },
  });
  await wait(() => w.document.querySelector('.page-result'));
  assert.equal(reads, 2);
  assert.equal(q.value, 'Website');
  assert.equal(w.document.querySelector('.search-recovery [role="alert"]'), null);
});
