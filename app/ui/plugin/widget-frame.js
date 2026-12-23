(() => {
  // The frame identity binds RPC to its installed plugin, never to a child-supplied ID.
  // Rust validates serialized UTF-8 bytes. Reject non-JSON or oversized data
  // before passing it to a preview, a save callback or another window.
  function fitsConfig(value, limit = 65536) {
    if (!value || Array.isArray(value) || typeof value !== 'object') return false;
    try {
      const text = JSON.stringify(value);
      return text.length <= limit && new Blob([text]).size <= limit;
    } catch { return false; }
  }
  window.FlowHubWidgetFrame={fitsConfig,mount(frame,{url,context,rpc,navigate,contextMenu,resize,closeDetail,active=true,persistent=false,detail=false,editor=false}){
    let disposed=false,sequence=0,glass=false,transparency,appearance='follow',ready=false;const pending=new Map();
    const token=crypto.randomUUID(),target=new URL(url,location.href);target.hash=new URLSearchParams({flowhubWidgetToken:token,...(persistent?{flowhubWidgetLifecycle:'1',flowhubWidgetActive:active?'1':'0'}:detail?{flowhubWidgetDetail:'1'}:editor?{flowhubWidgetEditor:'1'}:{})});
    const send=data=>frame.contentWindow?.postMessage({...data,token},'*');
    const material=()=>send({type:'flowhub:widget-glass',enabled:glass,appearance,...(transparency===undefined?{}:{transparency})});
    const initialize=()=>{if(persistent)send({type:'flowhub:widget-lifecycle',active});if(active)send({type:'flowhub:widget-init',context});};
    const receive=async event=>{
      if(disposed||!frame.isConnected||event.source!==frame.contentWindow)return;
      const d=event.data;if(!d||typeof d!=='object'||d.token!==token)return;
      if(d.type==='flowhub:widget-ready'){
        ready=true;
        if(glass||appearance!=='follow')material();
        initialize();
      }
      if (persistent && active && contextMenu && d.type === 'flowhub:widget-context') {
        if (!Number.isFinite(d.x) || !Number.isFinite(d.y)) return;
        const rect = frame.getBoundingClientRect();
        const width = frame.clientWidth, height = frame.clientHeight;
        if (!width || !height || !rect.width || !rect.height ||
            d.x < 0 || d.y < 0 || d.x > width || d.y > height) return;
        contextMenu(rect.left + d.x * rect.width / width, rect.top + d.y * rect.height / height);
      }
      if(active&&d.type==='flowhub:widget-detail-close')closeDetail?.();
      if(d.type==='flowhub:widget-size'&&typeof d.height==='number'&&Number.isFinite(d.height)&&d.height>0&&d.height<=2000)resize?.(Math.ceil(d.height));
      if(active&&d.type==='flowhub:widget-navigate'&&(d.action==='detail'||d.action==='editor')){
        const selection=d.selection;
        if(selection!==undefined&&!fitsConfig(selection,4096))return;
        navigate?.(d.action,selection);
      }
      if(d.type==='flowhub:widget-config'){const p=pending.get(d.id);if(!p)return;clearTimeout(p.timer);pending.delete(d.id);if(d.error)p.reject(Error(d.error));else if(!fitsConfig(d.config))p.reject(Error('组件配置无效'));else p.resolve(d.config);}
      if(d.type==='flowhub:widget-rpc'&&typeof d.id==='string'&&d.id.length<100){
        try{if(!active)throw Error('组件刷新已暂停');if(!rpc)throw Error('此页面不支持插件调用');const result=await rpc(d.params||{});if(!disposed)send({type:'flowhub:widget-result',id:d.id,result});}catch(e){if(!disposed)send({type:'flowhub:widget-result',id:d.id,error:String(e)});}
      }
    };
    window.addEventListener('message',receive);frame.setAttribute('sandbox','allow-scripts');frame.src=target.href;
    return {
      setGlass(enabled,percent,nextAppearance){
        const next=enabled && Number.isInteger(percent) && percent>=0 && percent<=90 ? percent : undefined;
        const normalizedAppearance=['dark','light-silver','follow'].includes(nextAppearance)?nextAppearance:'follow';
        if(disposed||(!persistent&&!detail&&!editor)||(enabled===glass&&next===transparency&&normalizedAppearance===appearance))return;
        glass=enabled;
        transparency=next;
        appearance=normalizedAppearance;
        if(ready)material();
      },
      editorChange(change){if(!disposed && active && !persistent)send({type:'flowhub:widget-editor-change',change});},
      setActive(next){if(disposed||next===active)return;active=next;initialize();},updateContext(next){if(disposed)return;context=next;if(active)initialize();},save(){return new Promise((resolve,reject)=>{const id=String(++sequence),timer=setTimeout(()=>{pending.delete(id);reject(Error('组件编辑器未响应'));},5000);pending.set(id,{resolve,reject,timer});send({type:'flowhub:widget-save',id});});},dispose(){disposed=true;window.removeEventListener('message',receive);for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('组件页面已关闭'));}pending.clear();}};
  }};
})();
