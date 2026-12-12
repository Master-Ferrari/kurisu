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
 const handle={id:'isolated', name:'example', ...pluginServices('isolated',host,cleanups)};
 await runIsolated(`export default async function(a) {
   if (typeof document!=='undefined' || self.origin!=='null') throw Error('not isolated');
   let denied=false;
   try { indexedDB.open('test'); } catch { denied=true; }
   if (!denied) throw Error('storage exposed');
   await a.db.local.query('create table demo(id integer)');
 }`,handle,cleanups);
 if (!(await handle.db.local.usage()).bytes) throw Error('worker RPC');
 for(const f of cleanups)f();
 return info;
}));
} finally { await browser.close(); }
