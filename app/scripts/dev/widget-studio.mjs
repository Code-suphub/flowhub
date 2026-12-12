// Read-only design review. Serve production bundles, never a copy of the UI.
import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ui = fileURLToPath(new URL('../../ui/', import.meta.url));
const pluginRoot = process.env.FLOWHUB_PLUGINS_DIR || resolve(ui, '../../../flowhub-plugins');
const plugin = await realpath(resolve(pluginRoot, 'plugins/machines/build/ui'));
const source = JSON.parse(await readFile(resolve(plugin, 'widget-preview.json'), 'utf8'));
const rows = [
  { id:'auth', name:'job-dev05', address:'192.0.2.5', port:22, source:'SSH', status:'error', statusLabel:'需重新认证', error:'模拟认证已过期' },
  ...source.snapshot.rows.map(row => ({...row,at:Date.now() - (row.status === 'stale' ? 7200000 : 60000)})),
];
const fixture = { ...source, id:'machines', snapshot:{rows} };
const cards = rows.map((row,i) => ({
  id:row.id, title:row.name, plugin:fixture.id, width:i ? 246 : 220, height:i ? 206 : 130,
  x:[0,230,486][i] ?? 0, y:0,
  config:{row:row.id,view:'machine',metrics:['cpu','memory','disk','load','rx','tx','uptime']},
}));
const layout = { active:'demo', pinned:false, glass:true, glassTransparency:75, boards:[{id:'demo',title:'组件预览',cards}] };
const init = `
  const params = new URLSearchParams(location.search);
  const theme = params.get('theme');
  if (['light','dark','system'].includes(theme)) localStorage.setItem('flowhub.theme', theme);
  if (!localStorage.getItem('flowhub-canvas-preview') || params.has('reset'))
    localStorage.setItem('flowhub-canvas-preview', ${JSON.stringify(JSON.stringify(layout))});
  document.documentElement.dataset.widgetStudio='true';
`;
// Only the wallpaper and simulated behind-window blur are browser fixtures.
const backdrop = `
  html[data-widget-studio]:has(#canvas-root, #plugin-detail-root) { min-height:100%; background:
    radial-gradient(ellipse at 80% 80%, #d99886, transparent 58%),
    radial-gradient(ellipse at 8% 8%, #80b2c8, transparent 50%),
    linear-gradient(142deg,#425e80 28%,#aaabd8 28.1%,#584f80 65%,#82acbe 65.1%) fixed; }
  html[data-widget-studio] body.preview:has(#canvas-root) { background:transparent; }
  html[data-widget-studio] #canvas-root { min-height:calc(100dvh - 32px); }
  html[data-widget-studio] :is(.fh-canvas-app[data-glass=true] .canvas-card, .canvas-toolbar, .fh-detail-page[data-detail-glass=true]) {
    backdrop-filter:blur(22px); -webkit-backdrop-filter:blur(22px);
  }
`;
const types = {'.css':'text/css','.js':'text/javascript','.html':'text/html','.svg':'image/svg+xml'};
const assets = new Map([
  ['/__flowhub_widget_lifecycle.js', ['plugin/widget-lifecycle.js']],
  ['/__flowhub_palette.css', ['shared/palette.css','plugin/hosted.css']],
  ['/__flowhub_widget_glass.css', ['shared/canvas-glass.css']],
]);
const port = Number(process.env.PORT || 5278);
const origin = 'http://127.0.0.1:' + port;
const server = createServer(async (req,res) => {
  let url;
  try { url = new URL(req.url, origin); } catch { return res.writeHead(400).end(); }
  const path = url.pathname;
  res.setHeader('Cache-Control','no-store');
  if (path === '/favicon.ico') return res.writeHead(204).end();
  if (url.origin !== origin || req.headers.host !== '127.0.0.1:' + port || req.method !== 'GET') return res.writeHead(403).end();
  if (path === '/') {
    url.pathname='/plugin-canvas.html';
    url.searchParams.set('preview',origin + '/machines/');
    return res.writeHead(302,{Location:url.pathname+url.search}).end();
  }
  if (path === '/machines/widget-preview.json') {
    return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(fixture));
  }
  const ext=extname(path);
  if (!Object.hasOwn(types,ext)) return res.writeHead(404).end();
  try {
    let content;
    if (assets.has(path)) {
      content=(await Promise.all(assets.get(path).map(p=>readFile(resolve(ui,p),'utf8')))).join('\n');
    } else if (path.startsWith('/machines/')) {
      const file=await realpath(resolve(plugin,path.slice('/machines/'.length)));
      if (!file.startsWith(plugin+sep)) return res.writeHead(404).end();
      content=await readFile(file,'utf8');
      if (ext==='.html') content=content
        .replace(/<head>/i,'<head><script src="/__flowhub_widget_lifecycle.js"></script>')
        .replace(/<\/head>/i,'<link rel="stylesheet" href="/__flowhub_palette.css"></head>');
    } else {
      if (!/^\/(plugin-(canvas|detail)\.html|react\/host\.(css|js)|shared\/(palette\.css|canvas-glass\.css|theme\.js)|plugin\/widget-(frame|layout)\.js)$/.test(path))
        return res.writeHead(404).end();
      content=await readFile(resolve(ui,path.slice(1)),'utf8');
      if (ext==='.html') content=content.replace('<head>',()=>'<head><script>'+init+'</script><style>'+backdrop+'</style>');
    }
    res.writeHead(200,{'Content-Type':types[ext]+'; charset=utf-8','Access-Control-Allow-Origin':'*'}).end(content);
  } catch { res.writeHead(404).end(); }
});
server.listen(port,'127.0.0.1',()=>console.log('组件预览',origin));
