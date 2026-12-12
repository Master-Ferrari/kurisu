// sql.js 1.14.1 (MIT), loaded only for a local query. A fresh database
// per request lets us discard all changes on timeout or storage failure.
importScripts('./sql-wasm.js', './sql-wasm-binary.js');
const engine = initSqlJs({ wasmBinary: self.sqlWasm });
delete self.sqlWasm;

self.onmessage = async ({ data: { sql, params, bytes, limit } }) => {
  let db;
  try {
    if (!/^\s*(select|with|insert|replace|update|delete|create|alter|drop)\b/i.test(sql) || sql.includes('\0')) {
      throw new Error('ожидается один запрос SQL');
    }
    const SQL = await engine;
    db = new SQL.Database(bytes);
    const scalar = q => db.exec(q)[0].values[0][0];
    if (!bytes) db.run('PRAGMA auto_vacuum=FULL');
    db.run('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
    db.run('PRAGMA max_page_count=' + Math.floor(limit / scalar('PRAGMA page_size')));
    const schema = scalar('PRAGMA schema_version');
    const statements = db.iterateStatements(sql);
    const stmt = statements.next().value;
    if (!stmt || statements.getRemainingSQL().trim()) throw new Error('ожидается один запрос SQL');
    stmt.bind(params);
    const rows = [];
    let size = 0;
    while (stmt.step()) {
      const row = stmt.getAsObject();
      size += JSON.stringify(row).length;
      if (size > 4 * 1024 ** 2 || rows.length >= 10000) throw new Error('слишком большой ответ, используйте limit');
      rows.push(row);
    }
    stmt.free();
    const changed = scalar('SELECT total_changes()') || scalar('PRAGMA schema_version') !== schema;
    const snapshot = changed ? db.export() : null;
    self.postMessage({ rows, snapshot }, snapshot ? [snapshot.buffer] : []);
  } catch (err) {
    self.postMessage({ error: err.message });
  } finally {
    db?.close();
  }
};
