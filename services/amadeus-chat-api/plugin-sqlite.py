"""One isolated request. Only the server chooses the database path, size and actor."""
import json
import resource
import sqlite3 as sql
import sys

MIB = 1024 * 1024
resource.setrlimit(resource.RLIMIT_AS, (192 * MIB, 192 * MIB))
resource.setrlimit(resource.RLIMIT_CPU, (3, 4))
resource.setrlimit(resource.RLIMIT_FSIZE, (512 * MIB, 512 * MIB))

READ_ONLY = {
    sql.SQLITE_SELECT, sql.SQLITE_READ, sql.SQLITE_RECURSIVE,
}

MUTATING = {
    sql.SQLITE_CREATE_TABLE, sql.SQLITE_CREATE_INDEX, sql.SQLITE_DROP_TABLE,
    sql.SQLITE_DROP_INDEX, sql.SQLITE_INSERT, sql.SQLITE_UPDATE, sql.SQLITE_DELETE,
    sql.SQLITE_ALTER_TABLE, sql.SQLITE_CREATE_VIEW, sql.SQLITE_DROP_VIEW,
    sql.SQLITE_REINDEX,
}

ALLOWED = READ_ONLY | MUTATING


def register_actor(db, actor):
    owner = actor.get("owner")
    username = actor.get("username")
    is_admin = 1 if actor.get("isAdmin") else 0
    owner_val = str(owner) if owner else None
    username_val = str(username) if username else None
    db.create_function("amadeus_owner", 0, lambda: owner_val, deterministic=True)
    db.create_function("amadeus_user_id", 0, lambda: owner_val, deterministic=True)
    db.create_function("amadeus_username", 0, lambda: username_val, deterministic=True)
    db.create_function("amadeus_is_admin", 0, lambda: is_admin, deterministic=True)


def execute(db, request):
    db.setlimit(sql.SQLITE_LIMIT_ATTACHED, 0)
    db.setlimit(sql.SQLITE_LIMIT_LENGTH, 8 * MIB)
    db.setlimit(sql.SQLITE_LIMIT_COLUMN, 256)
    db.setconfig(sql.SQLITE_DBCONFIG_DEFENSIVE, True)
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA temp_store=MEMORY")
    if not db.execute("PRAGMA page_count").fetchone()[0]:
        db.execute("PRAGMA auto_vacuum=FULL")
    page = db.execute("PRAGMA page_size").fetchone()[0]
    pages = max(1, int(sys.argv[2]) // page)
    db.execute(f"PRAGMA max_page_count={pages}")
    register_actor(db, request.get("actor") or {})

    schema_before = db.execute("PRAGMA schema_version").fetchone()[0]
    changes_before = db.total_changes
    saw_mutating = False

    def authorize(action, name, arg, schema, source):
        nonlocal saw_mutating
        if schema not in (None, "main"):
            return sql.SQLITE_DENY
        if action == sql.SQLITE_FUNCTION:
            if (arg or "").lower() in ("load_extension", "readfile", "writefile", "fts3_tokenizer", "edit"):
                return sql.SQLITE_DENY
            return sql.SQLITE_OK
        if action in MUTATING:
            saw_mutating = True
            return sql.SQLITE_OK
        return sql.SQLITE_OK if action in ALLOWED else sql.SQLITE_DENY

    db.execute("BEGIN IMMEDIATE")
    db.set_authorizer(authorize)
    cursor = db.execute(request["sql"], request["params"])
    rows = []
    size = 0
    for row in cursor:
        encoded = json.dumps(dict(row), allow_nan=False, ensure_ascii=False)
        size += len(encoded.encode()) + 1
        if size > 4 * MIB or len(rows) >= 10000:
            raise ValueError("слишком большой ответ, используйте limit")
        rows.append(encoded)
    db.set_authorizer(None)
    db.commit()

    changes = max(0, db.total_changes - changes_before)
    schema_after = db.execute("PRAGMA schema_version").fetchone()[0]
    mutated = bool(saw_mutating or changes > 0 or schema_after != schema_before)
    return '{"rows":[' + ",".join(rows) + '],"mutated":' + ("true" if mutated else "false") + ',"changes":' + str(changes) + "}"


try:
    connection = sql.connect(sys.argv[1], isolation_level=None, cached_statements=0)
    connection.row_factory = sql.Row
    try:
        print(execute(connection, json.load(sys.stdin)))
    finally:
        connection.close()
except sql.Error as exc:
    print(json.dumps({"error": str(exc), "full": getattr(exc, "sqlite_errorcode", 0) == sql.SQLITE_FULL}))
except (TypeError, ValueError, OverflowError):
    print(json.dumps({"error": "проверьте типы значений и размер ответа — до 10000 строк и 4 МИБ"}))
