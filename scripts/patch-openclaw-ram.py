#!/usr/bin/env python3
"""
Idempotent, hash-agnostic maintainer for the 3 OpenClaw low-memory worker patches
on `minebot` (4 GiB RAM VM).

Usage:
  python3 patch-openclaw-ram.py verify   # exit 0 if all 3 patches are applied, 2 if any missing
  python3 patch-openclaw-ram.py apply    # apply any missing patches atomically
  python3 patch-openclaw-ram.py rollback # restore original 5-minute/infinite idle timers
"""
import argparse
import os
import sys
import tempfile
from pathlib import Path

DEFAULT_DIST = Path("/home/nv1c56f5f39540/.local/lib/node_modules/openclaw/dist")

PATCHES = [
    {
        "id": "prepared-model-catalog-worker",
        "glob": "prepared-model-catalog-worker-*.mjs",
        "anchor": 'workerClass: "singleton",',
        "original": "\t\t\tidleTimeoutMs: 0,",
        "patched": (
            "\t\t\t// Local low-memory profile: recreate the idle catalog on demand.\n"
            "\t\t\tidleTimeoutMs: 6e4,"
        ),
    },
    {
        "id": "session-transcript-worker-resources",
        "glob": "session-transcript-worker-resources-*.mjs",
        "anchor": "rotateDatabaseWorkers(lane)",
        "original": "\t}, 3e5));",
        "patched": "\t}, 6e4)); // Local low-memory profile: preserve owner-managed rotation.",
    },
    {
        "id": "worker-task-pool-retirement",
        "glob": "src-*.mjs",
        "anchor": "worker-task-pool-retirement.ts",
        "original": "const WORKER_WARM_WINDOW_MS = 3e5;",
        "patched": (
            "// Local low-memory profile: do not retain respawned idle isolates for five minutes.\n"
            "const WORKER_WARM_WINDOW_MS = 6e4;"
        ),
    },
]


def atomic_write(path: Path, data: bytes):
    st = path.stat()
    fd, tmp = tempfile.mkstemp(prefix=".ram-patch-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            os.fchmod(f.fileno(), st.st_mode & 0o777)
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.chown(tmp, st.st_uid, st.st_gid)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def find_target(dist: Path, spec: dict):
    candidates = sorted(dist.glob(spec["glob"]))
    matches = []
    for p in candidates:
        try:
            text = p.read_text(encoding="utf-8")
        except Exception:
            continue
        if spec["anchor"] in text:
            matches.append((p, text))
    return matches


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["verify", "apply", "rollback"])
    parser.add_argument("--dist", type=Path, default=DEFAULT_DIST)
    args = parser.parse_args()

    if not args.dist.is_dir():
        print(f"[ram-patches] OpenClaw dist not found at {args.dist}", file=sys.stderr)
        sys.exit(1)

    ok_count = 0
    changed = 0
    missing = []

    for spec in PATCHES:
        matches = find_target(args.dist, spec)
        if len(matches) != 1:
            print(f"[ram-patches] {spec['id']}: expected 1 matching chunk, found {len(matches)}", file=sys.stderr)
            missing.append(spec["id"])
            continue
        target, text = matches[0]
        is_patched = spec["patched"] in text
        is_original = spec["original"] in text

        if args.action == "verify":
            if is_patched:
                ok_count += 1
                print(f"[ram-patches] OK {spec['id']} ({target.name})")
            else:
                print(f"[ram-patches] MISSING {spec['id']} ({target.name})")
                missing.append(spec["id"])
        elif args.action == "apply":
            if is_patched:
                ok_count += 1
                print(f"[ram-patches] ALREADY APPLIED {spec['id']} ({target.name})")
            elif is_original and text.count(spec["original"]) == 1:
                new_text = text.replace(spec["original"], spec["patched"], 1)
                atomic_write(target, new_text.encode("utf-8"))
                ok_count += 1
                changed += 1
                print(f"[ram-patches] APPLIED {spec['id']} ({target.name})")
            else:
                print(f"[ram-patches] ANCHOR MISMATCH {spec['id']} ({target.name})", file=sys.stderr)
                missing.append(spec["id"])
        elif args.action == "rollback":
            if is_original and not is_patched:
                ok_count += 1
                print(f"[ram-patches] ALREADY ORIGINAL {spec['id']} ({target.name})")
            elif is_patched:
                new_text = text.replace(spec["patched"], spec["original"], 1)
                atomic_write(target, new_text.encode("utf-8"))
                ok_count += 1
                changed += 1
                print(f"[ram-patches] ROLLED BACK {spec['id']} ({target.name})")
            else:
                missing.append(spec["id"])

    if missing:
        sys.exit(2)
    print(f"[ram-patches] {ok_count}/{len(PATCHES)} verified OK" + (f" ({changed} modified — restart openclaw-gateway)" if changed else ""))


if __name__ == "__main__":
    main()
