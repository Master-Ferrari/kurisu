#!/usr/bin/env python3
"""
Deploy Stage 3A (amadeus-chat-api + /app proxy in kurisu-relay) on `minebot`.
- Runs unit tests for amadeus-chat-api before installing.
- Creates shared loopback key /etc/kurisu-connect/chat-api.key (0640 root:nv1c56f5f39540).
- Adds LoadCredential drop-in for kurisu-relay.service (preserves DynamicUser & ProtectHome).
- Backs up /opt/kurisu-connect/relay.mjs before replacing.
- Installs & starts amadeus-chat-api.service (systemd user unit under nv1c56f5f39540).
"""
import os
import pwd
import secrets
import shutil
import subprocess
import sys
import time
from pathlib import Path

USER = "nv1c56f5f39540"
UID = pwd.getpwnam(USER).pw_uid
GID = pwd.getpwnam(USER).pw_gid
HOME = Path(f"/home/{USER}")
NODE_BIN = HOME / ".local/opt/node-v24.22.2-linux-x64/bin/node"
CHAT_API_DST = HOME / ".local/share/amadeus-chat-api"
CHAT_UNIT = HOME / ".config/systemd/user/amadeus-chat-api.service"
CHAT_KEY_FILE = Path("/etc/kurisu-connect/chat-api.key")
USER_CHAT_KEY_FILE = HOME / ".config/amadeus-chat-api.key"
RELAY_FILE = Path("/opt/kurisu-connect/relay.mjs")
RELAY_BAK = Path("/opt/kurisu-connect/relay.mjs.before-stage3a")
RELAY_SESSIONS_FILE = Path("/opt/kurisu-connect/device-sessions.mjs")
RELAY_ENROLL_FILE = Path("/opt/kurisu-connect/enrollment.mjs")
BRIDGE_CORE_FILE = Path("/opt/kurisu-connect/plugins/amadeus-bridge/core.mjs")
RELAY_DROPIN_DIR = Path("/etc/systemd/system/kurisu-relay.service.d")
RELAY_DROPIN = RELAY_DROPIN_DIR / "chat-api.conf"


def run_user_systemctl(*args, check=True):
    cmd = [
        "sudo", "-u", USER, "env",
        f"HOME={HOME}",
        f"XDG_RUNTIME_DIR=/run/user/{UID}",
        f"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{UID}/bus",
        "systemctl", "--user", *args,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if check and res.returncode != 0:
        raise RuntimeError(f"systemctl --user {' '.join(args)} failed:\n{res.stdout}\n{res.stderr}")
    return res


BINARY_EXTS = {".ttf", ".otf", ".woff", ".woff2", ".png", ".gif", ".jpg", ".mid", ".kasc", ".ico"}


def copy_tree_text(src: Path, dst: Path, uid: int, gid: int, dir_mode=0o755, file_mode=0o644):
    dst.mkdir(parents=True, exist_ok=True)
    os.chown(dst, uid, gid)
    os.chmod(dst, dir_mode)
    for root, dirs, files in os.walk(src):
        rel = Path(root).relative_to(src)
        target_dir = dst / rel
        target_dir.mkdir(parents=True, exist_ok=True)
        os.chown(target_dir, uid, gid)
        os.chmod(target_dir, dir_mode)
        for fname in files:
            if fname == "test.mjs":
                continue
            s = Path(root) / fname
            d = target_dir / fname
            if s.suffix.lower() in BINARY_EXTS:
                shutil.copy2(s, d)
            else:
                d.write_text(s.read_text(encoding="utf-8").replace("\r\n", "\n"), encoding="utf-8")
            os.chown(d, uid, gid)
            os.chmod(d, file_mode)


def main():
    staging = Path(sys.argv[1])
    chat_src = staging / "services" / "amadeus-chat-api"
    relay_src = staging / "services" / "kurisu-relay" / "relay.mjs"

    # 1. Run automated unit tests for amadeus-chat-api
    print("[test] Running amadeus-chat-api unit tests...")
    t = subprocess.run([str(NODE_BIN), "--test", str(chat_src / "test.mjs")], capture_output=True, text=True)
    print(t.stdout.strip())
    if t.stderr.strip():
        print(t.stderr.strip())
    if t.returncode != 0:
        sys.exit("amadeus-chat-api tests FAILED")

    # 2. Ensure internal shared key exists (root-only for relay LoadCredential + user-only copy for chat-api)
    if not CHAT_KEY_FILE.exists():
        CHAT_KEY_FILE.write_text(secrets.token_hex(32) + "\n", encoding="utf-8")
        print(f"[key] Generated {CHAT_KEY_FILE}")
    os.chown(CHAT_KEY_FILE, 0, 0)
    os.chmod(CHAT_KEY_FILE, 0o600)

    key_val = CHAT_KEY_FILE.read_text(encoding="utf-8").strip()
    USER_CHAT_KEY_FILE.parent.mkdir(parents=True, exist_ok=True)
    USER_CHAT_KEY_FILE.write_text(key_val + "\n", encoding="utf-8")
    os.chown(USER_CHAT_KEY_FILE, UID, GID)
    os.chmod(USER_CHAT_KEY_FILE, 0o600)

    # 3. Install amadeus-chat-api files & systemd user service
    copy_tree_text(chat_src, CHAT_API_DST, UID, GID, dir_mode=0o750, file_mode=0o640)

    # Copy original demoscene assets (kurisu.kasc & Hacking to the Gate.mid) if present on host
    orig_assets = Path("/home/nvowner/amadeus-releases/sshfs-4643c74c60ec/kurisu-connect/assets")
    dst_assets = CHAT_API_DST / "public" / "assets"
    dst_assets.mkdir(parents=True, exist_ok=True)
    os.chown(dst_assets, UID, GID)
    os.chmod(dst_assets, 0o750)
    for src_name, dst_name in [
        ("kurisu.kasc", "kurisu.kasc"),
        ("Hacking to the Gate.mid", "hacking-to-the-gate.mid"),
    ]:
        s = orig_assets / src_name
        d = dst_assets / dst_name
        if s.exists():
            shutil.copy2(s, d)
            os.chown(d, UID, GID)
            os.chmod(d, 0o640)
            print(f"[assets] Installed {dst_name} ({d.stat().st_size} bytes)")
    unit_content = f"""[Unit]
Description=Amadeus v2 Chat API & Web UI (OpenClaw user-scoped proxy)
After=openclaw-gateway.service

[Service]
Type=simple
WorkingDirectory={CHAT_API_DST}
ExecStart={NODE_BIN} --max-old-space-size=128 {CHAT_API_DST}/server.mjs
Environment=AMADEUS_CHAT_HOST=127.0.0.1
Environment=AMADEUS_CHAT_PORT=24785
Environment=OPENCLAW_CONFIG_PATH={HOME}/.openclaw/openclaw.json
Environment=AMADEUS_CHAT_KEY_PATH={USER_CHAT_KEY_FILE}
Environment=PATH={HOME}/.local/bin:{HOME}/.local/opt/node-v24.22.2-linux-x64/bin:/usr/local/bin:/usr/bin:/bin
Restart=always
RestartSec=3
MemoryMax=1024M
UMask=0077

[Install]
WantedBy=default.target
"""
    CHAT_UNIT.write_text(unit_content, encoding="utf-8")
    os.chown(CHAT_UNIT, UID, GID)
    os.chmod(CHAT_UNIT, 0o644)
    run_user_systemctl("daemon-reload")
    run_user_systemctl("enable", "amadeus-chat-api.service")
    run_user_systemctl("restart", "amadeus-chat-api.service")
    print("[service] Started amadeus-chat-api.service")

    # 4. Backup & update kurisu-relay files (multi-device sessions + enrollment + relay)
    if not RELAY_BAK.exists() and RELAY_FILE.exists():
        shutil.copy2(RELAY_FILE, RELAY_BAK)
        print(f"[backup] Saved {RELAY_BAK}")
    RELAY_FILE.write_text(relay_src.read_text(encoding="utf-8").replace("\r\n", "\n"), encoding="utf-8")
    os.chown(RELAY_FILE, 0, 0)
    os.chmod(RELAY_FILE, 0o644)

    for rel_sub, dst_path in [
        ("services/kurisu-relay/device-sessions.mjs", RELAY_SESSIONS_FILE),
        ("services/kurisu-relay/enrollment.mjs", RELAY_ENROLL_FILE),
    ]:
        src_p = staging / rel_sub
        if src_p.exists():
            dst_path.write_text(src_p.read_text(encoding="utf-8").replace("\r\n", "\n"), encoding="utf-8")
            os.chown(dst_path, 0, 0)
            os.chmod(dst_path, 0o644)
            print(f"[relay] Installed {dst_path.name}")

    # 5. Update amadeus-bridge plugin files (multi-device routing + amadeus_subagent tool) if changed
    bridge_changed = False
    for rel_b, dst_b in [
        ("plugins/amadeus-bridge/core.mjs", BRIDGE_CORE_FILE),
        ("plugins/amadeus-bridge/index.mjs", BRIDGE_CORE_FILE.parent / "index.mjs"),
        ("plugins/amadeus-bridge/openclaw.plugin.json", BRIDGE_CORE_FILE.parent / "openclaw.plugin.json"),
    ]:
        src_b = staging / rel_b
        if src_b.exists() and dst_b.parent.exists():
            new_txt = src_b.read_text(encoding="utf-8").replace("\r\n", "\n")
            old_txt = dst_b.read_text(encoding="utf-8") if dst_b.exists() else ""
            if new_txt != old_txt:
                dst_b.write_text(new_txt, encoding="utf-8")
                os.chown(dst_b, 0, 0)
                os.chmod(dst_b, 0o644)
                print(f"[bridge] Updated {dst_b.name}")
                bridge_changed = True

    # Ensure amadeus tools (subagent + dialog/project search) are whitelisted in openclaw.json tools.alsoAllow
    oc_cfg_path = HOME / ".openclaw" / "openclaw.json"
    if oc_cfg_path.exists():
        import json
        cfg = json.loads(oc_cfg_path.read_text(encoding="utf-8"))
        also = cfg.setdefault("tools", {}).setdefault("alsoAllow", [])
        added_tools = []
        for tname in ("amadeus_subagent", "amadeus_search_dialogs", "amadeus_search_project", "amadeus_parent_context"):
            if tname not in also:
                also.append(tname)
                added_tools.append(tname)
        if added_tools:
            oc_cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            os.chown(oc_cfg_path, UID, GID)
            os.chmod(oc_cfg_path, 0o600)
            print(f"[bridge] Added {', '.join(added_tools)} to openclaw.json tools.alsoAllow")
            bridge_changed = True

    if bridge_changed:
        print("[bridge] Restarting openclaw-gateway.service")
        run_user_systemctl("restart", "openclaw-gateway.service")

    # 6. Verify OpenClaw low-memory RAM patches are intact
    ram_patch_script = staging / "scripts/patch-openclaw-ram.py"
    if ram_patch_script.exists():
        rp = subprocess.run([sys.executable, str(ram_patch_script), "verify"], capture_output=True, text=True)
        if rp.stdout.strip():
            print(rp.stdout.strip())
        if rp.returncode != 0:
            print(f"[warn] RAM patch verify exited {rp.returncode}: {rp.stderr.strip()}")

    RELAY_DROPIN_DIR.mkdir(parents=True, exist_ok=True)
    RELAY_DROPIN.write_text(
        "[Service]\nLoadCredential=chat_api_key:/etc/kurisu-connect/chat-api.key\n",
        encoding="utf-8",
    )
    os.chmod(RELAY_DROPIN, 0o644)
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "restart", "kurisu-relay.service"], check=True)
    print("[service] Restarted kurisu-relay.service")

    time.sleep(2)
    s1 = run_user_systemctl("is-active", "amadeus-chat-api.service", check=False).stdout.strip()
    s2 = subprocess.run(["systemctl", "is-active", "kurisu-relay.service"], capture_output=True, text=True).stdout.strip()
    print(f"[status] amadeus-chat-api={s1}, kurisu-relay={s2}")
    if s1 != "active" or s2 != "active":
        sys.exit("Service failed to start cleanly")
    print("[done] Stage 3A deployed successfully!")


if __name__ == "__main__":
    main()
