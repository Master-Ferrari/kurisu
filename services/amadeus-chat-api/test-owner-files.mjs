import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { Readable } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { normalizeWorkspaceSpec, resolveExecutionWorkspace } from './sandbox.mjs';
import { createPcWorkspaceProxy } from './pc-workspace-proxy.mjs';
import { toggleWorkspaceItem } from './public/modules/workspace.js';
import { ownerRoots, createOwnerFiles } from './public/modules/owner-files.js';
import { ownerFileRequest } from './routes/owner-files.mjs';

const id = '11111111-1111-4111-8111-111111111111';
const owner = '332387588';
const device = { bindingId: 'paired', deviceId: id, number: 2, online: true, label: 'machine' };

test('two shares of one device survive selection, normalization, MCP routing and unmount', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-shares-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const shares = ['s_111111111111', 's_222222222222'].map((share, i) => {
    const dir = path.join(tmp, id, 'project', share);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'same.md'), String(i));
    return { id: share, name: 'same', localPath: 'C:/' + i + '/same', write: true };
  });
  const [a, b] = shares.map(s => ({ mode: 'pc', deviceId: id, bindingId: 'paired',
    deviceLabel: 'machine', name: s.name, localPath: s.localPath, shareId: s.id }));
  const workspace = normalizeWorkspaceSpec(toggleWorkspaceItem(a, b, [device]));
  assert.deepEqual(workspace.items, [a, b]);
  assert.deepEqual(toggleWorkspaceItem(workspace, b, [device]), a);
  assert.equal(toggleWorkspaceItem(workspace, { mode: 'pc', bindingId: 'paired' }).mode, 'none');
  const proxy = createPcWorkspaceProxy({ mountsRoot: tmp, pilot: async () => ({
    devices: [{ id, binding: 'paired', multiShare: true, label: 'machine', shares }],
  }) });
  const env = resolveExecutionWorkspace({ session: { owner, key: 'chat', workspace }, userBase: tmp,
    numberedDevices: [device], pcWorkspaceProxy: proxy, pcApiUrl: 'http://localhost/', clientDeviceId: id });
  const scope = proxy.verifyAuthHeader('Bearer ' + env.mcpPc.envMap.AMADEUS_PC_TOKEN);
  assert.deepEqual(scope.pcs.map(p => p.alias), ['pc2.1', 'pc2.2']);
  assert.equal(env.senderPc, 'pc2');
  for (const pc of ['pc2', id, 'paired', 'machine', 'same', '']) {
    assert.equal((await proxy.executeTool(scope, 'read', { pc, path: 'same.md' })).ok, false);
  }
  for (const [index, pc] of ['pc2.1', 'pc2.2'].entries()) {
    const result = await proxy.executeTool(scope, 'read', { pc, path: 'same.md' });
    assert.equal(result.content, String(index));
    const found = await proxy.resolveOwnerPcFile(owner, 'same.md', { deviceId: id, shareId: shares[index].id });
    assert.equal(found.shareId, shares[index].id);
  }
  const absolute = await proxy.resolveOwnerPcFile(owner, 'C:/1/same/same.md', { sessionWorkspace: workspace });
  assert.equal(absolute.shareId, b.shareId);
  assert.equal(await proxy.resolveOwnerPcFile(owner, 'C:/outside/same/same.md'), null);
  shares.pop();
  proxy.invalidateOwnerCache(owner);
  assert.equal((await proxy.executeTool(scope, 'read', { pc: 'pc2.2', path: 'same.md' })).ok, false);
});

test('local reads bypass API, remote requests retain the exact device, path and offset', async () => {
  const calls = [];
  const files = createOwnerFiles(async (url, opts) => {
    calls.push([url, JSON.parse(opts.body)]);
    return { data: calls.length === 1 ? 'YQ==' : 'Yg==', size: 2, mtime: 1 };
  }, () => ({ ownerFile: async () => ({ size: 1, data: 'Yw==' }) }));
  assert.equal(await files.read({ ownerDevice: 'local', localPath: '/x' }, true), 'c');
  assert.equal(calls.length, 0);
  assert.equal(await (await files.read({ ownerDevice: id, localPath: '/x' })).text(), 'ab');
  assert.deepEqual(calls[1], ['/app/api/owner-files', { device: id, op: 'read', path: '/x', offset: 1 }]);
  assert.equal(ownerRoots([device], device, { ownerFile() {} }).length, 1);
});

test('owner file route refuses unpaired targets and forwards a bounded grant to the correct socket', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-files-'));
  fs.mkdirSync(path.join(tmp, id));
  let count = 0;
  const permit = '1'.repeat(64), target = JSON.stringify({ op: 'read', path: '/x', offset: 0 });
  const server = net.createServer(socket => socket.once('data', chunk => {
    assert.deepEqual(JSON.parse(chunk), { target, permit });
    count++;
    socket.end('{"size":1,"data":"YQ=="}\n');
  }));
  server.listen(path.join(tmp, id, 'owner-files.sock'));
  await once(server, 'listening');
  t.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  async function run(devices, token) {
    const req = Readable.from([Buffer.from(JSON.stringify({ device: id, target, permit: token }))]);
    const res = Object.assign(new EventEmitter(), {
      writeHead(code) { this.code = code; }, end(data) { this.data = JSON.parse(data); },
    });
    await ownerFileRequest(req, res, owner, async user => { assert.equal(user, owner); return devices; }, tmp);
    return res.code;
  }
  assert.equal(await run([], permit), 404);
  assert.equal(await run([{ id }], permit), 404);
  assert.equal(await run([{ id, binding: 'mine' }], ''), 403);
  assert.equal(await run([{ id, binding: 'mine' }], permit), 200);
  assert.equal(count, 1);
});
