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
  await assert.rejects(register(() => 'other'), /computer-use.exe/)
})

test('MCP result and constraints', async () => {
  const frame = 'a'.repeat(32)
  const calls = []
  const tools = await register((name, args) => {
    if (name === 'ping') return 'computer-use/1'
    calls.push([name, args])
    if (name === 'stop') return 'off'
    return { jpeg: '/9j/2Q==', frame, width: 10, height: 10 }
  })
  assert.deepEqual(Object.values(tools).filter(t => t.readOnly).map(t => t.name), ['status','screenshot','zoom'])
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
  const input = ['ping','status','screenshot','start','click','stop'].map((method,i) =>
    JSON.stringify({v:1, id:i+1, method, params:{}})).join('\n') + '\n'
  const run = spawnSync(fileURLToPath(new URL('computer-use.exe', import.meta.url)), [],
    { input, encoding: 'utf8', windowsHide: true, timeout: 10000 })
  assert.equal(run.status, 0, run.stderr)
  const replies = run.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(replies.map(r => r.id), [1,2,3,4,5,6])
  assert.equal(replies[0].result, 'computer-use/1')
  assert.equal(replies[1].result.mode, 'off')
  for (const r of replies.slice(2,5)) assert.match(r.error, /нет доступа/)
  assert.equal(replies[5].result, 'доступ закрыт')
})
