import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { request } from 'node:http'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { createPluginMcps } from '../../services/amadeus-chat-api/plugin-mcp.mjs'
import { createPluginMcp } from '../../services/amadeus-chat-api/public/modules/plugin-mcp.js'
import mount from './plugin.js'

function get(url, path = '/', options = {}) {
  return new Promise((resolve, reject) => {
    request(url, { path, agent: false, ...options }, res => {
      const chunks = []
      res.on('data', data => chunks.push(data))
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks),
      }))
    }).on('error', reject).end()
  })
}

test('registered handlers over real native IPC and loopback HTTP', { timeout: 15000 }, async t => {
  const proc = spawn(process.platform === 'win32' ? './localhost.exe' : './localhost', [], { stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => { if (proc.exitCode === null) proc.kill() })
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  let seq = 0
  let connections = 0
  // Use the real Amadeus registration and JSON-RPC handlers with in-memory transport.
  const rec = { cleanups: new Set(), managed: true }
  const scope = { owner: 'test', deviceId: 'pc', bindingId: 'plugin:localhost', mcpName: 'localhost' }
  const broker = createPluginMcps({
    db: { getSession: () => ({ mcps: [{ bindingId: scope.bindingId, name: scope.mcpName }] }) },
    eventBus: { broadcast: (_, type, data) => rec.wakeMcp(data.name) },
  })
  const mcp = createPluginMcp('localhost', {
    getOwner: () => scope.owner, getClientId: () => scope.deviceId,
    api: async (_, opts) => broker.api(scope.owner, JSON.parse(opts.body)),
  }, rec)
  t.after(() => {
    for (const close of rec.cleanups) close()
    broker.shutdown()
  })
  await mount({
    mcp,
    native: { available: true, async connect() {
      connections++
      return { async call(method, params) {
        const id = ++seq
        proc.stdin.write(JSON.stringify({ v: 1, id, method, params }) + '\n')
        const reply = JSON.parse((await lines.next()).value)
        assert.equal(reply.v, 1)
        assert.equal(reply.id, id)
        if (reply.error) throw Error(reply.error)
        return reply.result
      } }
    } },
  })

  assert.equal(connections, 1, 'helper connected before MCP registration')
  const socket = Object.assign(new EventEmitter(), {
    setTimeout() {}, resume() {}, destroy() { this.emit('close') },
    write(line) { if (line.startsWith('{')) this.emit('reply', JSON.parse(line)) },
  })
  broker.serve(scope, socket)
  let next = 0
  async function rpc(method, params) {
    const id = ++next
    const response = once(socket, 'reply')
    socket.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'))
    const [reply] = await response
    assert.equal(reply.id, id)
    assert.equal(reply.error, undefined)
    return reply.result
  }
  const tools = {}
  for (const { name, annotations } of (await rpc('tools/list')).tools) {
    assert.equal(annotations.readOnlyHint, name === 'list_pages')
    tools[name] = async args => {
      const result = await rpc('tools/call', { name, arguments: args })
      if (result.isError) throw Error(result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
  }
  const html = '<h1>привет</h1>'
  const files = [
    { path: 'css/a.css', text: 'body{}' }, { path: 'a.js', text: 'alert(1)' },
    { path: 'a.png', base64: 'AP8=' },
  ]
  const { key, id, url } = await tools.create_page({ html, files })
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.equal((await get(url)).body.toString(), html)
  assert.match((await get(url, '/css/a.css?v=2')).headers['content-type'], /^text\/css/)
  assert.equal((await get(url, '/a.js')).body.toString(), files[1].text)
  assert.deepEqual((await get(url, '/a.png')).body, Buffer.from([0, 255]))
  assert.equal((await get(url, '/', { method: 'HEAD' })).body.length, 0)
  assert.equal((await get(url, '/', { method: 'POST' })).status, 405)
  assert.equal((await get(url, '/', { headers: { host: 'example.org' } })).status, 403)
  for (const path of ['/../main.go', '/%2e%2e/index.html', '/css%2Fa.css', '/C:%5CWindows', '//index.html', '/main.go']) {
    assert.equal((await get(url, path)).status, 404)
  }
  const other = await tools.create_page({ html: 'other' })
  assert.equal((await get(other.url, '/a.js')).status, 404)
  assert.deepEqual(await tools.list_pages({ key }), [{ id, url }])
  await assert.rejects(tools.stop_page({ id, key: other.key }))
  await assert.rejects(tools.update_page({ id, key: other.key, html }))
  for (const path of ['../a.js', 'a\\b.js', '/a.js', 'index.html', 'a%2fb.js']) {
    await assert.rejects(tools.update_page({ key, id, html: 'bad', files: [{ path, text: '' }] }))
  }
  assert.equal((await get(url)).body.toString(), html)
  await tools.update_page({ key, id, html: 'new' })
  assert.equal((await get(url)).body.toString(), 'new')
  assert.equal((await get(url, '/a.js')).status, 404)
  await tools.create_page({ key, html })
  assert.equal((await tools.list_pages({ key })).length, 2)
  assert.equal(connections, 1)
  await tools.stop_page({ key, id })
  await assert.rejects(get(url), { code: 'ECONNREFUSED' })
  const exited = once(proc, 'exit')
  proc.stdin.end()
  assert.equal((await exited)[0], 0)
  await assert.rejects(get(other.url), { code: 'ECONNREFUSED' })
})
