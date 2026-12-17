import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import mount from './plugin.js'

async function register(call) {
  let server
  await mount({
    onDraw() {}, onCleanup() {},
    setInterval() {},
    native: { available: true, connect: async () => ({ call, close() {} }) },
    mcp: { register(s) { server = s } },
  })
  assert.equal(server.name, 'computer-use')
  return Object.fromEntries(server.tools.map(tool => [tool.name, tool]))
}

test('refuses an unrelated companion', async () => {
  await assert.rejects(register(() => 'other'), /несовместимая версия/)
})

test('MCP result and constraints', async t => {
  t.mock.method(globalThis, 'setTimeout', () => {})
  const frame = 'a'.repeat(32)
  const calls = []
  const tools = await register((name, args) => {
    if (name === 'ping') return 'computer-use/4'
    if (name === 'display_count') return 1
    if (name === 'status') return { mode:'control' }
    calls.push([name, args])
    if (name === 'stop') return 'off'
    return { jpeg: '/9j/2Q==', frame, width: 10, height: 10 }
  })
  assert.deepEqual(Object.values(tools).filter(t => t.readOnly).map(t => t.name), ['status','windows','window_screenshot','screenshot','zoom'])
  assert.equal(tools.monitors, undefined)
  assert.equal(tools.move_window, undefined)
  assert.deepEqual(tools.screenshot.inputSchema.properties, {})
  await assert.rejects(tools.screenshot.handler({ monitor: 0 }))
  const { content } = await tools.screenshot.handler({})
  assert.equal(JSON.parse(content[0].text).frame, frame)
  assert.deepEqual(content[1], { type: 'image', mimeType: 'image/jpeg', data: '/9j/2Q==' })
  for (const args of [{}, {x: 2, y: 4}, {frame, x: -1, y: 0}, {frame, x: 2, y: 1, extra: 0}])
    await assert.rejects(tools.click.handler(args))
  await assert.rejects(tools.type_text.handler({frame, text: 'x'.repeat(513)}))
  assert.equal(calls.length, 1)
  await tools.click.handler({frame, x: 5, y: 1})
  assert.deepEqual(calls[1], ['click', {frame, x: 5, y: 1}])
  assert.equal(await tools.stop.handler({}), 'off')
})

test('helper starts locked and rejects unsolicited actions', { skip: process.platform !== 'win32' }, () => {
  const input = ['ping','status','screenshot','start','click','windows','window_screenshot','monitors','move_window','stop','display_count'].map((method,i) =>
    JSON.stringify({v:1, id:i+1, method, params:{}})).join('\n') + '\n'
  const run = spawnSync(fileURLToPath(new URL('dist/computer-use.exe', import.meta.url)), [],
    { input, encoding: 'utf8', windowsHide: true, timeout: 10000 })
  assert.equal(run.status, 0, run.stderr)
  const replies = run.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(replies.map(r => r.id), [1,2,3,4,5,6,7,8,9,10,11])
  assert.equal(replies[0].result, 'computer-use/4')
  assert.equal(replies[1].result.mode, 'off')
  for (const r of replies.slice(2,9)) assert.match(r.error, /нет доступа/)
  assert.ok(replies[10].result >= 1)
  assert.equal(replies[9].result, 'доступ закрыт')
})

test('display changes replace the registration only when needed', async t => {
  let count = 2, tick, server, changes = 0

  const frame = 'b'.repeat(32)
  await mount({
    onDraw() {}, onCleanup() {},
    setInterval(fn, ms) { if (ms === 10000) tick = fn },
    native: { available: true, connect: async () => ({
      call(name, args) {
        if (name === 'ping') return 'computer-use/4'
        if (name === 'display_count') return count
        if (name === 'status') return { mode:'control' }
        if (name === 'monitors') return [1,2]
        return { frame, jpeg: 'AA==', ...args }
      },
    }) },
    mcp: { register(s) {
      assert.equal(server, undefined)
      changes++
      server = Object.fromEntries(s.tools.map(tool => [tool.name,tool]))
      return () => { server = undefined }
    } },
  })
  assert.deepEqual(await server.monitors.handler({}), [1,2])
  for (const monitor of [0,1,2]) {
    const result = await server.screenshot.handler({monitor})
    assert.equal(JSON.parse(result.content[0].text).monitor, monitor)
  }
  await assert.rejects(server.screenshot.handler({ monitor: 3 }))
  await assert.rejects(server.move_window.handler({ frame, monitor: 0 }))
  await assert.rejects(server.move_window.handler({ monitor: 2 }))
  await server.window_screenshot.handler({ window: frame })
  await server.move_window.handler({ frame, monitor: 2 })
  await tick()
  assert.equal(changes,1)
  count = 1
  await tick()
  assert.equal(server.monitors,undefined)
  assert.equal(server.move_window,undefined)
  assert.deepEqual(server.screenshot.inputSchema.properties,{})
  count = 3
  await tick()
  assert.equal(server.screenshot.inputSchema.properties.monitor.maximum,3)
  assert.equal(changes,3)
})

test('managed startup never opens the file picker on install or reactivation', async t => {
  const { createPluginRuntime } = await import('../../services/amadeus-chat-api/public/modules/plugin-runtime.js')
  const code = readFileSync(new URL('plugin.js', import.meta.url), 'utf8')
  const store = new Map()
  let consent = false, picker = 0, starts = 0, prompts = 0
  const bridge = {
    PluginConnect() { picker++ },
    async PluginStartManaged(id, version, interactive) {
      assert.equal(id, 'computer-use')
      assert.equal(version, 1)
      if (!consent && !interactive) return ''
      if (!consent) { prompts++; consent = true }
      return 'session-' + ++starts
    },
    async PluginCall(_, name) { return JSON.stringify(name === 'ping' ? 'computer-use/4' : 2) },
    async PluginClose() {},
    async PluginRunning() { return true },
  }
  const saved = { window: globalThis.window, localStorage: globalThis.localStorage, Worker: globalThis.Worker }
  t.after(() => Object.assign(globalThis, saved))
  globalThis.localStorage = { getItem: k => store.get(k), setItem: (k,v) => store.set(k,v), removeItem: k => store.delete(k) }
  globalThis.window = { location: { origin: 'https://example.org' }, go: { main: { App: bridge } } }
  const rt = createPluginRuntime({ draw() {},
    getClientEnv: () => ({ platform: 'windows', desktopVersion: '3.10.0' }),
    api: async () => ({key:'test', calls:[]}), getHostContext: () => ({}), getOwner: () => '123', getClientId: () => 'test' })
  t.after(() => rt.stopAll())
  const bundle = { id: 'computer-use', name: 'управление компьютером', code }
  assert.equal(await rt.applyBundleLocally(bundle), false)
  assert.equal(await rt.setEnabled(bundle.id, true), true)
  await rt.setEnabled(bundle.id, false)
  assert.equal(await rt.setEnabled(bundle.id, true), true)
  assert.equal(await rt.applyBundleLocally(bundle), true)
  assert.deepEqual({ picker, starts, prompts }, { picker: 0, starts: 3, prompts: 1 })
})

test('native distribution serves the tested binary with its digest', { skip: process.platform !== 'win32' }, async () => {
  const { handlePluginRoutes } = await import('../../services/amadeus-chat-api/routes/plugins.mjs')
  const binary = readFileSync(new URL('dist/computer-use.exe', import.meta.url))
  const digest = createHash('sha256').update(binary).digest('hex')
  const distRoot = fileURLToPath(new URL('dist/', import.meta.url))
  for (const method of ['HEAD', 'GET']) {
    let status, headers, body
    const res = {
      writeHead(code, h) { status = code; headers = h },
      end(data) { body = data },
    }
    const pathname = '/app/api/plugins/native/computer-use-v1-windows-amd64.bin'
    assert.equal(await handlePluginRoutes({ req: { method }, res, pathname, distRoot }), true)
    assert.equal(status, 200)
    assert.equal(headers['X-Amadeus-SHA256'], digest)
    assert.equal(headers['Content-Length'], binary.length)
    assert.deepEqual(body, method === 'GET' ? binary : undefined)
  }
})

test('glyph atlas follows FrameMono and the splash palette', async t => {
  const saved = { window: globalThis.window, document: globalThis.document }
  t.after(() => Object.assign(globalThis, saved))
  let sync
  const sent = []
  const ctx = { fillText() {}, getImageData(x,y,w,h) { return { data:new Uint8Array(w*h*4) } } }
  globalThis.window = { devicePixelRatio:1 }
  globalThis.document = { fonts:{ load: async () => {} }, createElement: () => ({ getContext: () => ctx }) }
  const app = {
    onDraw() {}, onCleanup() {}, PALETTE:{ background:'#123456' },
    frame: { cellWidth:8, cellHeight:16, fontSize:14, fontFamily:'Mono' },
    state: { themeId:'pink' },
    THEMES: [
      { id:'pink', kas1:{ rampStops:['#221133','#ff88aa'] } },
      { id:'blue', kas1:{ rampStops:['#cceeff','#334455'], light:true } },
    ],
    native: { available:true, connect:async () => ({
      call(name,args) {
        if (name === 'ping') return 'computer-use/4'
        if (name === 'display_count') return 1
        if (name === 'appearance') sent.push(args)
      },
    }) },
    mcp: { register: async () => () => {} },
    setInterval(fn,ms) { if (ms===600) sync=fn },
  }
  await mount(app)
  await sync()
  assert.equal(sent.length,1)
  assert.equal(sent[0].background,0x123456)
  assert.equal(sent[0].colors[15],0xff88aa)
  app.frame.fontFamily='Other'
  app.frame.fontSize=16
  app.state.themeId='blue'
  window.devicePixelRatio=1.5
  await sync()
  assert.equal(ctx.font,'24px Other')
  assert.equal(sent[1].light,true)
  assert.equal(sent[1].colors[0],0xcceeff)
  assert.equal(atob(sent[1].atlas).length,14*12*24)
})

test('consent pauses MCP, supports cancellation, and resumes only the approved call', async () => {
  const actions = []
  let tools, hook, cleanup, modal, mode='off'
  const app = {
    state: { modal:null }, PALETTE:{}, ui:{ wrapWords: line => [line] },
    setInterval() {}, onDraw(fn) { hook=fn }, onCleanup(fn) { cleanup=fn },
    draw() { const items=[]; hook(items,{cols:70,rows:21}); modal=items[0] },
    native:{ available:true, connect:async () => ({
      call(name,args) {
        if (name==='ping') return 'computer-use/4'
        if (name==='display_count') return 1
        if (name==='status') return {mode}
        actions.push(name)
        if (name==='consent') mode=args.mode
        if (name==='stop') mode='off'
        if (name==='screenshot') return { frame:'a'.repeat(32), jpeg:'AA==' }
      },
    }) },
    mcp:{ register: async s => {
      tools=Object.fromEntries(s.tools.map(t=>[t.name,t.handler]))
      return () => {}
    } },
  }
  const tick=()=>new Promise(resolve=>setImmediate(resolve))
  await mount(app)
  assert.equal(tools.consent,undefined)
  assert.equal((await tools.status()).mode,'off')
  const denied=tools.request_access()
  await tick()
  assert.equal(modal.type,'overlay')
  modal.onDismiss()
  await assert.rejects(denied,/отмен/)
  assert.deepEqual(actions,[])
  const shot=tools.screenshot()
  await tick()
  assert.deepEqual(actions,[])
  modal.items.find(item=>item.id==='cu-view').onActivate()
  await shot
  assert.equal(mode,'view')
  assert.deepEqual(actions,['consent','screenshot'])
  const control=tools.request_access()
  await tick()
  modal.items.find(item=>item.id==='cu-control').onActivate()
  assert.equal((await control).mode,'control')
  await tools.stop()
  const stopped=tools.screenshot()
  await tick()
  const stale=modal.items.find(item=>item.id==='cu-control')
  cleanup()
  stale.onActivate()
  await assert.rejects(stopped,/отмен/)
  assert.equal(mode,'off')
})
