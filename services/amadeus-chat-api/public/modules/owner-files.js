// Private device reads never create project mounts or public media URLs.
export function ownerRoots(devices, mount, native) {
  const roots = native?.ownerFile ? [{
    id: 'pc:owner:local', label: 'этот пк', folderName: 'диски', local: true,
  }] : [];
  for (const d of devices || []) {
    if (!d.deviceId || !d.bindingId || (!d.online && !d.mcpOnline)) continue;
    if (native?.ownerFile && (d.deviceId === mount?.deviceId || d.bindingId === mount?.bindingId)) continue;
    roots.push({ ...d, id: 'pc:owner:' + d.deviceId, folderName: 'диски' });
  }
  return roots;
}

export function createOwnerFiles(api, getNative) {
  async function request(device, op, path, offset = 0) {
    const data = { op, path, offset };
    if (device === 'local') {
      const native = getNative();
      if (!native?.ownerFile) throw new Error('открой файл на своём пк');
      return native.ownerFile(data);
    }
    return api('/app/api/owner-files', { method: 'POST', body: JSON.stringify({ device, ...data }) });
  }

  async function list(root, rel) {
    const device = root.slice('pc:owner:'.length);
    const path = rel === '.' ? '.' : /^[a-z]:($|\/)/i.test(rel) ? rel + (rel.length === 2 ? '/' : '') : '/' + rel;
    const result = await request(device, 'list', path);
    // Bound one rendered tree to keep the UI responsive on large directories.
    for (let offset = 1000; result.truncated && offset < 50000; offset += 1000) {
      const next = await request(device, 'list', path, offset);
      if (!result.items) result.items = [];
      result.items.push(...(next.items || []));
      result.truncated = next.truncated;
    }
    const dirs = [], files = [];
    for (const drive of result.drives || []) dirs.push({ name: drive.slice(0, 2), relPath: drive.slice(0, 2) });
    for (const item of result.items || []) {
      const relPath = rel === '.' ? item.name : rel + '/' + item.name;
      const localPath = /^[a-z]:\//i.test(relPath) ? relPath : '/' + relPath;
      const entry = { name: item.name, relPath, localPath, ownerDevice: device, source: 'pc' };
      (item.dir ? dirs : files).push(entry);
    }
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
    const parentRel = rel === '.' ? null : rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.';
    return { currentRel: rel, parentRel, dirs: dirs.sort(byName), files: files.sort(byName), truncated: result.truncated };
  }

  async function read(file, preview = false) {
    let offset = 0, size, mtime;
    const chunks = [];
    do {
      const part = await request(file.ownerDevice, 'read', file.localPath, offset);
      if (!Number.isSafeInteger(part.size) || part.size < 0 || typeof part.data !== 'string') throw new Error('ошибка чтения');
      if (offset && (part.size !== size || part.mtime !== mtime)) throw new Error('файл изменился');
      size = part.size;
      mtime = part.mtime;
      if (preview && size > 512 * 1024) throw new Error('файл больше 512 кб, воспользуйся скачиванием');
      if (size > 128 * 1024 * 1024) throw new Error('файл больше 128 мб');
      const bytes = Uint8Array.from(atob(part.data), c => c.charCodeAt(0));
      if ((!bytes.length && size > offset) || offset + bytes.length > size) throw new Error('неполный файл');
      chunks.push(bytes);
      offset += bytes.length;
    } while (offset < size);
    if (!preview) return new Blob(chunks);
    if (chunks[0].subarray(0, 1024).includes(0)) throw new Error('двоичный файл, воспользуйся скачиванием');
    return new Blob(chunks).text();
  }
  return { list, read };
}
