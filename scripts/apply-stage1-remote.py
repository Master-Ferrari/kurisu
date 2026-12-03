#!/usr/bin/env python3
"""
Idempotent Stage 1 deploy & rollback script for OpenClaw on `minebot`.
- Preserves all live secrets (botToken, gateway auth token, google webSearch apiKey).
- Preserves all existing user sessions and workspace repos/.
- Preserves the 3 Nov-7 RAM worker patches and unrelated services (kaleido, secret-drop).
- Auto-rolls back if `openclaw config validate` fails.
"""
import argparse
import datetime
import json
import os
import pwd
import shutil
import subprocess
import sys
import time
from pathlib import Path

USER = "nv1c56f5f39540"
UID = pwd.getpwnam(USER).pw_uid
GID = pwd.getpwnam(USER).pw_gid
HOME = Path(f"/home/{USER}")
OC_DIR = HOME / ".openclaw"
OC_CONFIG = OC_DIR / "openclaw.json"
MAIN_WS = OC_DIR / "workspace"
ADMIN_WS = OC_DIR / "workspace-admin"
CODEX_TOML = HOME / ".codex" / "config.toml"
BOT_MSG_FILE = HOME / ".local/lib/node_modules/openclaw/dist/bot-message-D8YOSV-y.mjs"
BOT_MSG_ORIG = HOME / ".local/lib/node_modules/openclaw/dist/bot-message-D8YOSV-y.mjs.before-static-status"
AMADEUS_BRIDGE_DST = Path("/opt/kurisu-connect/plugins/amadeus-bridge")
NODE_BIN = HOME / ".local/opt/node-v24.22.2-linux-x64/bin/node"
OC_ENTRY = HOME / ".local/lib/node_modules/openclaw/dist/index.js"
BACKUPS_DIR = OC_DIR / "backups"

LEGACY_WS_FILES = [
    "AGENTS.md",
    "AGENTS.md.before-static-status",
    "DREAMS.md",
    "HEARTBEAT.md",
    "IDENTITY.md",
    "MEMORY.md",
    "SOUL.md",
    "USER.md",
]


def chown_user(path: Path, mode=None):
    os.chown(path, UID, GID)
    if mode is not None:
        os.chmod(path, mode)


def run_oc(*args, check=True):
    env = {
        "HOME": str(HOME),
        "PATH": f"{HOME}/.local/opt/node-v24.22.2-linux-x64/bin:{HOME}/.local/bin:/usr/bin:/bin",
        "XDG_RUNTIME_DIR": f"/run/user/{UID}",
    }
    cmd = ["sudo", "-u", USER, "env"] + [f"{k}={v}" for k, v in env.items()] + [str(NODE_BIN), str(OC_ENTRY), *args]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if check and res.returncode != 0:
        raise RuntimeError(f"openclaw {' '.join(args)} failed ({res.returncode}):\n{res.stdout}\n{res.stderr}")
    return res


def run_systemctl_user(*args, check=True):
    cmd = [
        "sudo", "-u", USER, "env",
        f"HOME={HOME}",
        f"XDG_RUNTIME_DIR=/run/user/{UID}",
        f"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{UID}/bus",
        "systemctl", "--user", *args,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if check and res.returncode != 0:
        raise RuntimeError(f"systemctl --user {' '.join(args)} failed ({res.returncode}):\n{res.stdout}\n{res.stderr}")
    return res


def backup_current() -> Path:
    ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
    bdir = BACKUPS_DIR / f"stage1-{ts}"
    bdir.mkdir(parents=True, exist_ok=True)
    chown_user(BACKUPS_DIR, 0o700)
    chown_user(bdir, 0o700)

    if OC_CONFIG.exists():
        shutil.copy2(OC_CONFIG, bdir / "openclaw.json")
        chown_user(bdir / "openclaw.json", 0o600)

    if CODEX_TOML.exists():
        shutil.copy2(CODEX_TOML, bdir / "codex-config.toml")
        chown_user(bdir / "codex-config.toml", 0o600)

    if BOT_MSG_FILE.exists():
        shutil.copy2(BOT_MSG_FILE, bdir / "bot-message-D8YOSV-y.mjs")
        chown_user(bdir / "bot-message-D8YOSV-y.mjs", 0o600)

    ws_bdir = bdir / "workspace-md"
    ws_bdir.mkdir(exist_ok=True)
    chown_user(ws_bdir, 0o700)
    for name in LEGACY_WS_FILES:
        src = MAIN_WS / name
        if src.exists():
            shutil.copy2(src, ws_bdir / name)
            chown_user(ws_bdir / name, 0o600)

    print(f"[backup] Created backup at {bdir}")
    return bdir


def rollback(bdir: Path, restart=True):
    print(f"[rollback] Restoring from {bdir}")
    if (bdir / "openclaw.json").exists():
        shutil.copy2(bdir / "openclaw.json", OC_CONFIG)
        chown_user(OC_CONFIG, 0o600)
    if (bdir / "codex-config.toml").exists():
        shutil.copy2(bdir / "codex-config.toml", CODEX_TOML)
        chown_user(CODEX_TOML, 0o600)
    if (bdir / "bot-message-D8YOSV-y.mjs").exists():
        shutil.copy2(bdir / "bot-message-D8YOSV-y.mjs", BOT_MSG_FILE)
        chown_user(BOT_MSG_FILE, 0o600)
    ws_bdir = bdir / "workspace-md"
    if ws_bdir.exists():
        for src in ws_bdir.iterdir():
            dst = MAIN_WS / src.name
            shutil.copy2(src, dst)
            chown_user(dst, 0o600)
    if restart:
        run_systemctl_user("restart", "openclaw-gateway.service", check=False)
    print("[rollback] Done.")


def build_merged_config(live: dict, overlay: dict) -> dict:
    # Preserve secrets & metadata from live config
    bot_token = live["channels"]["telegram"]["accounts"]["default"]["botToken"]
    gateway_cfg = live["gateway"]
    google_entry = live.get("plugins", {}).get("entries", {}).get("google", {})
    google_ws_cfg = google_entry.get("config", {})
    meta_cfg = live.get("meta", {})
    wizard_cfg = live.get("wizard", {})
    auth_cfg = live.get("auth", {"profiles": {}})
    disabled_skills = live.get("skills", {}).get("entries", {})

    merged = {
        "meta": meta_cfg,
        "wizard": wizard_cfg,
        "auth": auth_cfg,
        "models": overlay["models"],
        "agents": overlay["agents"],
        "tools": overlay["tools"],
        "bindings": overlay["bindings"],
        "messages": overlay["messages"],
        "commands": overlay["commands"],
        "session": overlay["session"],
        "hooks": overlay["hooks"],
        "channels": json.loads(json.dumps(overlay["channels"])),
        "gateway": gateway_cfg,
        "skills": {
            "install": overlay["skills"]["install"],
            "workshop": overlay["skills"]["workshop"],
            "entries": disabled_skills,
        },
        "plugins": json.loads(json.dumps(overlay["plugins"])),
        "memory": overlay["memory"],
    }

    # Re-inject live secrets
    merged["channels"]["telegram"]["accounts"]["default"]["botToken"] = bot_token
    if google_ws_cfg:
        merged["plugins"]["entries"]["google"]["config"] = google_ws_cfg

    return merged


def write_workspace(src_dir: Path, dst_dir: Path, remove_legacy=False):
    dst_dir.mkdir(parents=True, exist_ok=True)
    chown_user(dst_dir, 0o700)

    if remove_legacy:
        for name in LEGACY_WS_FILES:
            p = dst_dir / name
            if p.exists():
                p.unlink()

    for root, dirs, files in os.walk(src_dir):
        rel_root = Path(root).relative_to(src_dir)
        target_root = dst_dir / rel_root
        target_root.mkdir(parents=True, exist_ok=True)
        chown_user(target_root, 0o700)
        for fname in files:
            src_f = Path(root) / fname
            dst_f = target_root / fname
            data = src_f.read_text(encoding="utf-8").replace("\r\n", "\n")
            dst_f.write_text(data, encoding="utf-8")
            chown_user(dst_f, 0o600)


def install_amadeus_bridge(staging: Path):
    src = staging / "plugins" / "amadeus-bridge"
    if not src.exists():
        return
    # Run plugin unit tests before installing
    test_file = src / "test.mjs"
    if test_file.exists():
        print("[test] Running amadeus-bridge unit tests...")
        res = subprocess.run([str(NODE_BIN), "--test", str(test_file)], capture_output=True, text=True)
        print(res.stdout.strip())
        if res.stderr.strip():
            print(res.stderr.strip())
        if res.returncode != 0:
            raise RuntimeError("amadeus-bridge unit tests FAILED")

    AMADEUS_BRIDGE_DST.mkdir(parents=True, exist_ok=True)
    os.chmod(AMADEUS_BRIDGE_DST, 0o755)
    for fname in ("package.json", "openclaw.plugin.json", "core.mjs", "index.mjs"):
        s = src / fname
        d = AMADEUS_BRIDGE_DST / fname
        data = s.read_text(encoding="utf-8").replace("\r\n", "\n")
        d.write_text(data, encoding="utf-8")
        os.chown(d, 0, 0)
        os.chmod(d, 0o644)
    print(f"[apply] Installed amadeus-bridge plugin to {AMADEUS_BRIDGE_DST}")


def apply_stage1(staging: Path):
    overlay_path = staging / "config" / "openclaw.stage1.json"
    if not overlay_path.exists():
        raise FileNotFoundError(f"Missing {overlay_path}")

    bdir = backup_current()

    try:
        # 0. Test and install amadeus-bridge plugin (if bundled)
        install_amadeus_bridge(staging)

        # 1. Merge and write openclaw.json
        live = json.loads(OC_CONFIG.read_text(encoding="utf-8"))
        overlay = json.loads(overlay_path.read_text(encoding="utf-8"))
        merged = build_merged_config(live, overlay)

        tmp_cfg = OC_DIR / "openclaw.json.stage1.tmp"
        tmp_cfg.write_text(json.dumps(merged, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        chown_user(tmp_cfg, 0o600)
        os.replace(tmp_cfg, OC_CONFIG)
        print("[apply] Updated openclaw.json (secrets preserved)")

        # 2. Update workspaces
        write_workspace(staging / "config" / "workspaces" / "main", MAIN_WS, remove_legacy=True)
        write_workspace(staging / "config" / "workspaces" / "admin", ADMIN_WS, remove_legacy=False)
        print("[apply] Updated main and admin workspaces (legacy MD moved to backup)")

        # 3. Restore original bot-message-D8YOSV-y.mjs (removes "Готовлю ответ…" monkey-patch only)
        if BOT_MSG_ORIG.exists():
            shutil.copy2(BOT_MSG_ORIG, BOT_MSG_FILE)
            chown_user(BOT_MSG_FILE, 0o600)
            print("[apply] Restored original bot-message-D8YOSV-y.mjs (removed static waiting message patch)")
        else:
            print("[apply] WARN: .before-static-status not found, skipping bot-message restore")

        # 4. Sync ~/.codex/config.toml
        codex_toml_content = (
            'model = "gpt-6.2-astra"\n'
            'model_reasoning_effort = "medium"\n'
            "[tui]\n"
            "screen_reader_detection_done = true\n"
        )
        CODEX_TOML.write_text(codex_toml_content, encoding="utf-8")
        chown_user(CODEX_TOML, 0o600)
        print("[apply] Synced ~/.codex/config.toml to gpt-6.2-astra / medium")

        # 5. Validate OpenClaw config BEFORE restarting
        print("[validate] Running openclaw config validate...")
        val = run_oc("config", "validate", check=False)
        print(val.stdout.strip())
        if val.stderr.strip():
            print(val.stderr.strip())
        if val.returncode != 0:
            raise RuntimeError("openclaw config validate FAILED")
        print("[validate] Config is valid!")
        subprocess.run([sys.executable, str(staging / "scripts/omit-agent-timezone.py")], check=True)

    except Exception as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        rollback(bdir, restart=False)
        sys.exit(1)

    # 6. Disable Memory Dreaming cron job if present
    cron_res = run_oc("cron", "list", "--json", check=False)
    if cron_res.returncode == 0:
        try:
            data = json.loads(cron_res.stdout)
            jobs = data if isinstance(data, list) else data.get("jobs", [])
            for job in jobs:
                name = str(job.get("name", "")) + " " + str(job.get("declaration", ""))
                if "dream" in name.lower() and job.get("enabled", True):
                    jid = job.get("id")
                    if jid:
                        r = run_oc("cron", "disable", jid, check=False)
                        print(f"[cron] Disabled dreaming job {jid}: rc={r.returncode}")
        except Exception as e:
            print(f"[cron] Note: could not parse cron list json: {e}")

    # 7. Restart gateway and verify health
    print("[service] Restarting openclaw-gateway.service...")
    run_systemctl_user("restart", "openclaw-gateway.service")
    time.sleep(5)
    st = run_systemctl_user("is-active", "openclaw-gateway.service", check=False)
    print(f"[service] openclaw-gateway.service state: {st.stdout.strip()}")
    if st.stdout.strip() != "active":
        print("[ERROR] Gateway did not become active! Rolling back...", file=sys.stderr)
        rollback(bdir, restart=True)
        sys.exit(1)

    print(f"[done] Stage 1 deployed successfully! Backup: {bdir}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", type=Path, help="Staging directory containing config/")
    parser.add_argument("--rollback", type=Path, help="Backup directory to restore")
    args = parser.parse_args()

    if args.rollback:
        rollback(args.rollback, restart=True)
    elif args.apply:
        apply_stage1(args.apply)
    else:
        parser.error("Specify --apply <dir> or --rollback <backup_dir>")


if __name__ == "__main__":
    main()
