"""Omit the timezone from OpenClaw's per-turn temporal context on minebot."""
import argparse
import os
import tempfile
from pathlib import Path

DIST = Path("/home/nv1c56f5f39540/.local/lib/node_modules/openclaw/dist")
ORIGINAL = '''	const userTimezone = resolveUserTimezone(params.configuredTimezone);
	return [
		"## Temporal Context",
		`Current date: ${formatDateStamp(Date.now(), userTimezone)}`,
		`Time zone: ${userTimezone}`,'''
PRIVATE = '''	return [
		"## Temporal Context",
		`Current date: ${formatDateStamp(Date.now(), "UTC")}`,'''


def apply(dist):
    modules = [p for p in dist.glob("date-time-*.mjs")
               if "function buildTemporalContextText(" in p.read_text()]
    if not modules:
        raise RuntimeError("OpenClaw temporal context builder not found")
    for path in modules:
        source = path.read_text()
        if PRIVATE in source and ORIGINAL not in source:
            continue
        if source.count(ORIGINAL) != 1:
            raise RuntimeError(f"Unrecognized temporal context builder in {path}")
        st = path.stat()
        with tempfile.NamedTemporaryFile(mode="w", dir=dist, delete=False) as out:
            tmp = Path(out.name)
            try:
                out.write(source.replace(ORIGINAL, PRIVATE))
                out.flush()
                os.fchown(out.fileno(), st.st_uid, st.st_gid)
                os.fchmod(out.fileno(), st.st_mode & 0o777)
                os.replace(tmp, path)
            finally:
                tmp.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=DIST)
    apply(parser.parse_args().dist)
