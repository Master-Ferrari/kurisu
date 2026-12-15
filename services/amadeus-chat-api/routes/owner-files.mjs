import net from 'node:net';
import path from 'node:path';
import { readJsonBody, sendJson } from './helpers.mjs';

export async function ownerFileRequest(req, res, owner, listDevices, mountsRoot = '/run/amadeus-workspaces') {
  const { device, target, permit } = await readJsonBody(req, 32768);
  if (typeof device !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(device) ||
      typeof target !== 'string' || typeof permit !== 'string' || !/^[a-f0-9]{64}$/.test(permit)) {
    return sendJson(res, 403, { error: 'требуется разрешение владельца' });
  }
  const devices = await listDevices(owner);
  if (!devices.some(d => d.id === device && d.binding)) {
    return sendJson(res, 404, { error: 'пк не подключён' });
  }
  const socket = net.createConnection(path.join(mountsRoot, device, 'owner-files.sock'));
  const close = () => socket.destroy();
  res.once('close', close);
  const timer = setTimeout(close, 13000);
  try {
    // The desktop redeems the relay permit against this exact serialized target.
    socket.write(JSON.stringify({ target, permit }) + '\n');
    const chunks = [];
    let length = 0;
    for await (const chunk of socket) {
      length += chunk.length;
      if (length > 2 * 1024 * 1024) throw new Error('overflow');
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    sendJson(res, data.error ? 400 : 200, data);
  } catch {
    if (!res.destroyed) sendJson(res, 503, { error: 'нет связи с файлами пк, проверь подключение и версию Amadeus' });
  } finally {
    clearTimeout(timer);
    res.off('close', close);
    close();
  }
}
