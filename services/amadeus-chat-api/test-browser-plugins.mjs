// Optional smoke test. Run from a disposable directory with playwright-core
// and @sparticuz/chromium installed alongside this file.
import {chromium} from 'playwright-core';
import c from '@sparticuz/chromium';
import {readFile} from 'node:fs/promises';
const browser=await chromium.launch({executablePath:await c.executablePath(),args:c.args});
try {
const page=await browser.newPage();
page.on('console', m=>console.log(m.text()));
page.on('pageerror',e=>console.log(e));
await page.route('**/*', async route=>{
 const path=new URL(route.request().url()).pathname;
 if(path==='/') return route.fulfill({contentType:'text/html',body:'<html></html>'});
 if(!/^\/[a-z-]+\.(js|wasm)$/.test(path))return route.abort();
 return route.fulfill({contentType:path.endsWith('.js')?'application/javascript':'application/wasm',body:await readFile('./public/modules'+path)});
});
await page.goto('http://127.0.0.1/');
console.log(await page.evaluate(async()=>{
 const {pluginServices}=await import('/plugin-services.js');
 const c=new Set, host={getOwner:()=> '42'}, get=()=>pluginServices('notes',host,c).db.local;
 const a=get();
 await a.query('create table t(body text)');
 await a.query('insert into t values(?)',['demo']);
 const b=get(), data=await b.query('select * from t');
 const info=await b.usage();
 if(data[0].body!=='demo'||info.revision!==2)throw Error('data');
 const other=pluginServices('other',host,c).db.local;
 if((await other.usage()).bytes)throw Error('scope');
 for(const f of c)f();
 const { runIsolated }=await import('/plugin-isolated.js');
 const cleanups=new Set();
 const commands=[];
 window.go={main:{App:{
   WebviewCreate:async(id,mode,url)=>{commands.push(mode);return 'private'},
   WebviewCommand:async(key,op)=>{if(key!=='private')throw Error('wrong handle');commands.push(op)}
 }}};
 let server;
 const mcp={register:async config=>{server=config;return ()=>{server=null}}};
 host.requestPluginAccess=async(id,scope)=>id==='isolated' && ['limits','dialogs.read','files.read'].includes(scope);
 host.api=async (path,opts)=>{
   if(path==='/app/api/plugins/db/shared'){
     const req=JSON.parse(opts.body);
     if(req.id!=='isolated'||req.owner!=='42')throw Error('shared database identity');
     if(req.action==='revision')return {revision:'2'};
     return {rows:[{value:req.params?.[0]}],usage:{bytes:128,limit:2048,revision:'1'}};
   }
   if(path==='/app/api/limits?source=personal')return {personal:{storageQuotaBytes:123}};
   if(path==='/app/api/sessions')return {sessions:[{key:'v3:agy:42:example',title:'demo'}]};
   if(path==='/app/api/storage/list?root=cloud&path=.')return {currentRel:'.',dirs:[],files:[{name:'a',token:'private'}]};
   throw Error('unexpected request');
 };
 const handle={id:'isolated', name:'example', mcp, ...pluginServices('isolated',host,cleanups)};
 await runIsolated(`export default async function(a) {
   if (typeof document!=='undefined' || self.origin!=='null') throw Error('not isolated');
   let denied=false;
   try { indexedDB.open('test'); } catch { denied=true; }
   if (!denied) throw Error('storage exposed');
   await a.db.local.query('create table demo(id integer)');
   if((await a.db.shared.query('select ? as value',[7]))[0].value!==7)throw Error('shared query');
   if((await a.db.shared.usage()).bytes!==128)throw Error('shared usage');
   await new Promise((resolve,reject)=>{
     const timeout=setTimeout(()=>reject(Error('shared revision')),3000);
     const off=a.db.shared.onChange(()=>{clearTimeout(timeout);off();resolve()});
   });
   if(a.api || (await a.limits.get('personal')).personal.storageQuotaBytes!==123)throw Error('limits');
   if((await a.dialogs.list())[0].title!=='demo')throw Error('dialogs');
   if('token' in (await a.files.list()).files[0])throw Error('media token');
   let blocked=false;
   try { await a.files.mkdir('denied'); } catch(e) { blocked=e.message.includes('доступ плагина запрещён'); }
   if(!blocked)throw Error('missing denial');
   const view=await a.webview.create({url:'https://example.org',mode:'embedded'});
   if ('token' in view) throw Error('exposed handle');
   await view.setBounds(5,5,200,150);
   await view.back();
   await view.destroy();
   await a.mcp.register({name:'test',tools:[{name:'twice',handler:({n})=>n*2}]});
 }`,handle,cleanups);
 if(server.name!=='test'||await server.tools[0].handler({n:21})!==42)throw Error('isolated MCP call');
 if(commands.join()!=='embedded,bounds,show,back,destroy')throw Error(commands.join());
 if (!(await handle.db.local.usage()).bytes) throw Error('worker RPC');
 for(const f of cleanups)f();
 return info;
}));
} finally { await browser.close(); }
