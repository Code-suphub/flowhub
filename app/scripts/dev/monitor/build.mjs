// Produce a separate browser-only bundle. The app build never imports fixtures.
import { build } from 'vite';
import tailwind from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const plugin = resolve(process.env.FLOWHUB_PLUGINS_DIR || resolve(root, '../../flowhub-plugins'), 'plugins/resource-monitor');
const output = await mkdtemp(resolve(tmpdir(), 'flowhub-monitor-studio-'));
await build({
  root, configFile:false, plugins:[{
    // Host and plugin normally live in separate webviews. The host's .fh-tabs
    // styles describe the navigation strip, the plugin's class wraps a page.
    name:'host-tab-scope',enforce:'pre',
    transform(code,id){
      if(id===resolve(root,'src/styles.css'))return code.replace(/\.fh-tabs\b/g,':where(.fh-local-overview) .fh-tabs');
    }
  },tailwind()], logLevel:'error',esbuild:{jsx:'automatic'},
  resolve:{alias:{'@':resolve(root,'src'),'@monitor':plugin,react:resolve(root,'node_modules/react'),'react-dom':resolve(root,'node_modules/react-dom')},dedupe:['react','react-dom']},
  define:{'process.env.NODE_ENV':'"production"'},
  build:{outDir:output, minify:'esbuild',lib:{entry:resolve(root,'scripts/dev/monitor/main.tsx'),formats:['iife'],name:'Studio',fileName:()=>'monitor.js',cssFileName:'monitor'}}
});
const port=Number(process.env.PORT||5279);
const origin='http://127.0.0.1:'+port;
const html='<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>本机概览与资源监控 · FlowHub</title><link rel="stylesheet" href="/monitor.css"><script src="/theme.js"></script></head><body><div id="studio"></div><script src="/monitor.js"></script></body></html>';
const files=new Map([['/',html],['/monitor.js',await readFile(resolve(output,'monitor.js'))],['/monitor.css',await readFile(resolve(output,'monitor.css'))],['/theme.js',await readFile(resolve(root,'ui/shared/theme.js'))]]);
await rm(output,{recursive:true,force:true});
createServer((req,res)=>{
  const path=req.url.split('?')[0];
  if(req.headers.host!=='127.0.0.1:'+port || req.method!=='GET')return res.writeHead(403).end();
  if(path==='/favicon.ico')return res.writeHead(204).end();
  if(!files.has(path))return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':(path==='/'?'text/html':path.endsWith('css')?'text/css':'text/javascript')+'; charset=utf-8',
    'Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data: blob:; font-src data:; frame-ancestors 'none'; base-uri 'none'"}).end(files.get(path));
}).listen(port,'127.0.0.1',()=>console.log('FlowHub 设计审核',origin));
