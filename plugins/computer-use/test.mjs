import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import mount from './plugin.js'

async function register(call) {
  let server
  await mount({
    native: { available: true, connect: async () => ({ call, close() {} }) },
    mcp: { register(s) { server = s } },
  })
  assert.equal(server.name, 'computer-use')
  return Object.fromEntries(server.tools.map(tool => [tool.name, tool]))
}

test('refuses an unrelated companion', async () => {
  await assert.rejects(register(() => 'other'), /computer-use-v2.exe/)
})

test('MCP result and constraints', async t => {
  t.mock.method(globalThis, 'setTimeout', () => {})
  const frame = 'a'.repeat(32)
  const calls = []
  const tools = await register((name, args) => {
    if (name === 'ping') return 'computer-use/2'
    if (name === 'display_count') return 1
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

test('real helper starts locked and cannot be armed via IPC', { skip: process.platform !== 'win32' }, () => {
  const input = ['ping','status','screenshot','start','click','windows','window_screenshot','monitors','move_window','stop','display_count'].map((method,i) =>
    JSON.stringify({v:1, id:i+1, method, params:{}})).join('\n') + '\n'
  const run = spawnSync(fileURLToPath(new URL('computer-use-v2.exe', import.meta.url)), [],
    { input, encoding: 'utf8', windowsHide: true, timeout: 10000 })
  assert.equal(run.status, 0, run.stderr)
  const replies = run.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(replies.map(r => r.id), [1,2,3,4,5,6,7,8,9,10,11])
  assert.equal(replies[0].result, 'computer-use/2')
  assert.equal(replies[1].result.mode, 'off')
  for (const r of replies.slice(2,9)) assert.match(r.error, /нет доступа/)
  assert.ok(replies[10].result >= 1)
  assert.equal(replies[9].result, 'доступ закрыт')
})

test('display changes replace the registration only when needed', async t => {
  let count = 2, tick, server, changes = 0
  t.mock.method(globalThis, 'setTimeout', fn => { tick = fn })
  const frame = 'b'.repeat(32)
  await mount({
    native: { available: true, connect: async () => ({
      call(name, args) {
        if (name === 'ping') return 'computer-use/2'
        if (name === 'display_count') return count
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
