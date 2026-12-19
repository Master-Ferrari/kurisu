"""Isolated SQLite worker for Amadeus web pages.

Only the server selects the database path, size limit, access mode (ro/dml/ddl),
and authenticated Telegram user context.
"""
import json
import os
from pathlib import Path
import resource
import sqlite3 as sql
import sys

MIB = 1024 * 1024
resource.setrlimit(resource.RLIMIT_AS, (192 * MIB, 192 * MIB))
resource.setrlimit(resource.RLIMIT_CPU, (3, 4))

RO_ALLOWED = {
    sql.SQLITE_SELECT,
    sql.SQLITE_READ,
    sql.SQLITE_RECURSIVE,
}

DML_ALLOWED = RO_ALLOWED | {
    sql.SQLITE_INSERT,
    sql.SQLITE_UPDATE,
    sql.SQLITE_DELETE,
}

DDL_ALLOWED = DML_ALLOWED | {
    sql.SQLITE_CREATE_TABLE,
    sql.SQLITE_CREATE_INDEX,
    sql.SQLITE_DROP_TABLE,
    sql.SQLITE_DROP_INDEX,
    sql.SQLITE_ALTER_TABLE,
    sql.SQLITE_CREATE_VIEW,
    sql.SQLITE_DROP_VIEW,
    sql.SQLITE_CREATE_TRIGGER,
    sql.SQLITE_DROP_TRIGGER,
    sql.SQLITE_REINDEX,
}

DENIED_FUNCTIONS = {
    "load_extension",
    "readfile",
    "writefile",
    "fts3_tokenizer",
    "edit",
}


def make_authorizer(mode):
    allowed = DDL_ALLOWED if mode == "ddl" else DML_ALLOWED if mode == "dml" else RO_ALLOWED

    def authorize(action, name, arg, schema, source):
        if schema not in (None, "main"):
            return sql.SQLITE_DENY
        if action == sql.SQLITE_FUNCTION:
            if (arg or "").lower() in DENIED_FUNCTIONS:
                return sql.SQLITE_DENY
            return sql.SQLITE_OK
        return sql.SQLITE_OK if action in allowed else sql.SQLITE_DENY

    return authorize


def register_context(db, user):
    uid = user.get("id")
    uname = user.get("username")
    is_owner = 1 if user.get("isOwner") else 0
    is_approved = 1 if user.get("isApproved") else 0
    uid_val = str(uid) if uid else None
    uname_val = str(uname) if uname else None
    db.create_function("amadeus_user_id", 0, lambda: uid_val, deterministic=True)
    db.create_function("amadeus_username", 0, lambda: uname_val, deterministic=True)
    db.create_function("amadeus_is_owner", 0, lambda: is_owner, deterministic=True)
    db.create_function("amadeus_is_approved", 0, lambda: is_approved, deterministic=True)


def run_statement(db, statement, budget):
    cursor = db.execute(statement["sql"], statement.get("params") or [])
    rows = []
    if cursor.description is not None:
        for row in cursor:
            encoded = json.dumps(dict(row), allow_nan=False, ensure_ascii=False)
            budget["size"] += len(encoded.encode("utf-8")) + 1
            budget["rows"] += 1
            if budget["size"] > 4 * MIB or budget["rows"] > 10000:
                raise ValueError("слишком большой ответ, используйте limit")
            rows.append(json.loads(encoded))
        return {"rows": rows, "changes": 0, "lastInsertRowid": None}
    changes = cursor.rowcount if cursor.rowcount is not None and cursor.rowcount >= 0 else 0
    return {"rows": [], "changes": changes, "lastInsertRowid": cursor.lastrowid}


def execute(db, request, mode, max_bytes):
    db.setlimit(sql.SQLITE_LIMIT_ATTACHED, 0)
    db.setlimit(sql.SQLITE_LIMIT_LENGTH, 8 * MIB)
    db.setlimit(sql.SQLITE_LIMIT_COLUMN, 256)
    db.setconfig(sql.SQLITE_DBCONFIG_DEFENSIVE, True)
    db.execute("PRAGMA trusted_schema=ON")
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA temp_store=MEMORY")
    register_context(db, request.get("user") or {})

    if mode == "ro":
        db.execute("PRAGMA query_only=ON")
    else:
        if not db.execute("PRAGMA page_count").fetchone()[0]:
            db.execute("PRAGMA auto_vacuum=FULL")
        page = db.execute("PRAGMA page_size").fetchone()[0]
        pages = max(1, max_bytes // page)
        db.execute(f"PRAGMA max_page_count={pages}")
        db.execute("BEGIN IMMEDIATE")

    db.set_authorizer(make_authorizer(mode))
    budget = {"size": 0, "rows": 0}
    statements = request.get("statements")
    if isinstance(statements, list):
        results = [run_statement(db, st, budget) for st in statements]
        payload = {"results": results}
    else:
        payload = run_statement(db, request, budget)

    db.set_authorizer(None)
    if mode != "ro":
        db.commit()
    return json.dumps(payload, allow_nan=False, ensure_ascii=False)


def main():
    db_path = sys.argv[1]
    max_bytes = max(8192, int(sys.argv[2]))
    mode = sys.argv[3] if len(sys.argv) > 3 else "ro"
    if mode not in ("ro", "dml", "ddl"):
        print(json.dumps({"error": "неверный режим доступа к базе"}))
        return
    fsize_limit = max(64 * MIB, max_bytes + 4 * MIB)
    resource.setrlimit(resource.RLIMIT_FSIZE, (fsize_limit, fsize_limit))

    request = json.load(sys.stdin)
    if mode == "ro":
        if not os.path.exists(db_path):
            connection = sql.connect(":memory:", isolation_level=None, cached_statements=0)
        else:
            uri = Path(db_path).resolve().as_uri() + "?mode=ro"
            connection = sql.connect(uri, uri=True, isolation_level=None, cached_statements=0)
    else:
        connection = sql.connect(db_path, isolation_level=None, cached_statements=0)

    connection.row_factory = sql.Row
    try:
        print(execute(connection, request, mode, max_bytes))
    finally:
        connection.close()


if __name__ == "__main__":
    try:
        main()
    except sql.Error as exc:
        msg = str(exc)
        if "not authorized" in msg.lower():
            msg = "недостаточно прав для этой SQL-операции"
        print(json.dumps({"error": msg, "full": getattr(exc, "sqlite_errorcode", 0) == sql.SQLITE_FULL}, ensure_ascii=False))
    except (TypeError, ValueError, OverflowError) as exc:
        print(json.dumps({"error": str(exc) or "проверьте типы значений и размер ответа — до 10000 строк и 4 МиБ"}, ensure_ascii=False))
