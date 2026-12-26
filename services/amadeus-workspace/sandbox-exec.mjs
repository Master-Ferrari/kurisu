import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { isValidOwner } from "../amadeus-chat-api/user-scope.mjs";

export const DEFAULT_BWRAP_BIN = process.env.AMADEUS_BWRAP_BIN || "/usr/bin/bwrap";
export const DEFAULT_USERS_ROOT = process.env.AMADEUS_WORKSPACE_USERS_DIR || "/users";

export const MIN_EXEC_TIMEOUT_MS = 1_000;
export const MAX_EXEC_TIMEOUT_MS = 132_000;
export const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
export const MAX_EXEC_OUTPUT_CHARS = 32 * 1024;
const EXEC_TRUNC_SUFFIX = "\n...[truncated]";

const SAFE_ETC_ENTRIES = [
  "resolv.conf",
  "hosts",
  "localtime",
  "timezone",
  "passwd",
  "group",
  "nsswitch.conf",
  "host.conf",
  "gai.conf",
  "services",
  "protocols",
  "rpc",
  "ssl",
  "ca-certificates",
  "ca-certificates.conf",
  "alternatives",
  "gitconfig",
  "ld.so.cache",
  "ld.so.conf",
  "ld.so.conf.d",
  "bash.bashrc",
  "profile",
  "profile.d",
  "ssh/ssh_config",
  "ssh/ssh_config.d",
];

const DEFAULT_PROFILE = `if [ -n "$BASH_VERSION" ] && [ -f "$HOME/.bashrc" ]; then
  . "$HOME/.bashrc"
fi
export PATH="$HOME/.local/bin:$PATH"
`;

const DEFAULT_BASHRC = `export PATH="$HOME/.local/bin:$PATH"
case $- in
  *i*) PS1='user@amadeus:\\w\\$ ' ;;
esac
`;

const PYTHON_PTY_HELPER = `
import errno, fcntl, json, os, pty, select, signal, struct, sys, termios

cols = max(20, min(500, int(sys.argv[1])))
rows = max(5, min(300, int(sys.argv[2])))
master_fd, slave_fd = pty.openpty()

def set_winsize(fd, r, c):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))

set_winsize(master_fd, rows, cols)

pid = os.fork()
if pid == 0:
    os.close(master_fd)
    try:
        os.close(3)
    except OSError:
        pass
    os.setsid()
    fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    os.environ["TERM"] = "xterm-256color"
    os.execv("/bin/bash", ["/bin/bash", "-l"])

os.close(slave_fd)
os.set_blocking(1, True)
os.set_blocking(master_fd, False)
os.set_blocking(0, False)
ctrl_open = True
try:
    os.set_blocking(3, False)
except OSError:
    ctrl_open = False

stdin_open = True
ctrl_buf = b""
to_master = bytearray()

def terminate_child():
    try:
        os.killpg(pid, signal.SIGHUP)
    except OSError:
        try:
            os.kill(pid, signal.SIGHUP)
        except OSError:
            pass

signal.signal(signal.SIGTERM, lambda *_: terminate_child())
signal.signal(signal.SIGINT, lambda *_: terminate_child())

def write_stdout(data):
    view = memoryview(data)
    while view:
        n = os.write(1, view)
        view = view[n:]

while True:
    rfds = [master_fd]
    if stdin_open and len(to_master) < 65536:
        rfds.append(0)
    if ctrl_open:
        rfds.append(3)
    wfds = [master_fd] if to_master else []
    try:
        rlist, wlist, _ = select.select(rfds, wfds, [], 0.5)
    except InterruptedError:
        continue
    except OSError:
        break

    if master_fd in wlist and to_master:
        try:
            n = os.write(master_fd, to_master)
            del to_master[:n]
        except BlockingIOError:
            pass
        except OSError:
            break

    if 0 in rlist:
        try:
            chunk = os.read(0, 16384)
        except BlockingIOError:
            chunk = None
        except OSError:
            chunk = b""
        if chunk == b"":
            stdin_open = False
            terminate_child()
        elif chunk:
            to_master.extend(chunk)

    if 3 in rlist:
        try:
            cchunk = os.read(3, 4096)
        except BlockingIOError:
            cchunk = None
        except OSError:
            cchunk = b""
        if cchunk == b"":
            ctrl_open = False
        elif cchunk:
            ctrl_buf += cchunk
            while b"\\n" in ctrl_buf:
                line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                    if msg.get("close"):
                        terminate_child()
                    elif "cols" in msg and "rows" in msg:
                        c = max(20, min(500, int(msg["cols"])))
                        r = max(5, min(300, int(msg["rows"])))
                        set_winsize(master_fd, r, c)
                except Exception:
                    pass

    if master_fd in rlist:
        try:
            out = os.read(master_fd, 24576)
        except BlockingIOError:
            out = None
        except OSError as e:
            if e.errno == errno.EIO:
                break
            raise
        if out == b"":
            break
        if out:
            write_stdout(out)

    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        while True:
            try:
                rem = os.read(master_fd, 24576)
                if not rem:
                    break
                write_stdout(rem)
            except OSError:
                break
        try:
            os.close(master_fd)
        except OSError:
            pass
        if os.WIFEXITED(status):
            sys.exit(os.WEXITSTATUS(status))
        sys.exit(128 + (os.WTERMSIG(status) if os.WIFSIGNALED(status) else 1))

while True:
    try:
        rem = os.read(master_fd, 24576)
        if not rem:
            break
        write_stdout(rem)
    except OSError:
        break
try:
    os.close(master_fd)
except OSError:
    pass
terminate_child()
_, status = os.waitpid(pid, 0)
if os.WIFEXITED(status):
    sys.exit(os.WEXITSTATUS(status))
sys.exit(128 + (os.WTERMSIG(status) if os.WIFSIGNALED(status) else 1))
`.trim();

export function isInsideRoot(rootReal, targetPath) {
  const rel = path.relative(rootReal, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function safeResolvePath(rootReal, relPath = ".", { allowMissing = false } = {}) {
  if (typeof relPath !== "string") throw new Error("Path must be a string");
  const normalized = relPath.trim() === "" ? "." : relPath.replace(/\\/g, "/");
  if (normalized.includes("\0")) throw new Error("Invalid null byte in path");
  if (path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    throw new Error("Absolute paths are not allowed");
  }
  const candidate = path.resolve(rootReal, normalized);
  if (!isInsideRoot(rootReal, candidate)) {
    throw new Error("Path escapes project root");
  }
  try {
    const realTarget = await fsp.realpath(candidate);
    if (!isInsideRoot(rootReal, realTarget)) {
      throw new Error("Symlink escapes project root");
    }
    return realTarget;
  } catch (err) {
    if (!allowMissing || err?.code !== "ENOENT") throw err;
    let probe = path.dirname(candidate);
    const missing = [path.basename(candidate)];
    while (true) {
      try {
        const realParent = await fsp.realpath(probe);
        if (!isInsideRoot(rootReal, realParent)) {
          throw new Error("Parent escapes project root");
        }
        return path.join(realParent, ...missing.reverse());
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
        const next = path.dirname(probe);
        if (next === probe) throw new Error("Cannot resolve parent directory");
        missing.push(path.basename(probe));
        probe = next;
      }
    }
  }
}

export async function ensureOwnerDirs(owner, usersRoot = DEFAULT_USERS_ROOT) {
  const ownerStr = String(owner ?? "").trim();
  if (!isValidOwner(ownerStr)) {
    throw new Error("Invalid owner identifier");
  }
  await fsp.mkdir(usersRoot, { recursive: true, mode: 0o700 });
  const usersRootReal = await fsp.realpath(usersRoot);
  const ownerDir = path.join(usersRootReal, ownerStr);
  const homeDir = path.join(ownerDir, "home");
  const homeProjectsStub = path.join(homeDir, "projects");
  const projectsDir = path.join(ownerDir, "projects");

  await fsp.mkdir(ownerDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(homeDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(homeProjectsStub, { recursive: true, mode: 0o700 });
  await fsp.mkdir(projectsDir, { recursive: true, mode: 0o700 });

  for (const [name, body] of [[".profile", DEFAULT_PROFILE], [".bashrc", DEFAULT_BASHRC]]) {
    const target = path.join(homeDir, name);
    try {
      await fsp.writeFile(target, body, { flag: "wx", mode: 0o644 });
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }

  const homeRootReal = await fsp.realpath(homeDir);
  const projectsRootReal = await fsp.realpath(projectsDir);
  if (!isInsideRoot(usersRootReal, homeRootReal) || !isInsideRoot(usersRootReal, projectsRootReal)) {
    throw new Error("Owner storage symlink escape blocked");
  }
  return { ownerDir, homeRootReal, projectsRootReal };
}

export function buildBaseBwrapArgs() {
  const args = [];
  if (fs.existsSync("/usr")) {
    args.push("--ro-bind", "/usr", "/usr");
  }
  for (const sysDir of ["/bin", "/sbin", "/lib", "/lib64"]) {
    if (!fs.existsSync(sysDir)) continue;
    try {
      const lst = fs.lstatSync(sysDir);
      if (lst.isSymbolicLink() && fs.realpathSync(sysDir).startsWith("/usr/")) {
        args.push("--symlink", fs.readlinkSync(sysDir), sysDir);
        continue;
      }
    } catch {}
    args.push("--ro-bind", sysDir, sysDir);
  }

  args.push("--dir", "/etc");
  if (fs.existsSync("/etc/ssh")) {
    args.push("--dir", "/etc/ssh");
  }
  for (const rel of SAFE_ETC_ENTRIES) {
    const hostEtc = "/etc/" + rel;
    if (fs.existsSync(hostEtc)) {
      args.push("--ro-bind", hostEtc, hostEtc);
    }
  }

  args.push(
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--dir", "/var",
    "--symlink", "../tmp", "/var/tmp",
    "--unshare-user",
    "--unshare-pid",
    "--die-with-parent",
    "--clearenv"
  );
  return args;
}

export function canIsolate({ bwrapBin = DEFAULT_BWRAP_BIN } = {}) {
  if (process.platform !== "linux" || !fs.existsSync(bwrapBin)) {
    return { ok: false, error: "bwrap binary missing" };
  }
  const probeScript = [
    "test -L /proc/self/exe",
    "test -w /tmp",
    "test ! -e /identity",
    "test ! -e /channel",
    "test ! -e /users",
    "test ! -e /data",
    "test ! -e /opt/amadeus",
    "! grep -qaE '[a]madeus-supervise|[b]ootstrap\\.mjs|[l]ink\\.mjs|[w]orker\\.mjs' /proc/[0-9]*/cmdline 2>/dev/null",
  ].join(" && ");

  const args = [
    ...buildBaseBwrapArgs(),
    "--tmpfs", "/home/user",
    "--tmpfs", "/workspace",
    "--chdir", "/workspace",
    "--setenv", "HOME", "/home/user",
    "--setenv", "PWD", "/workspace",
    "--setenv", "USER", "user",
    "--setenv", "PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "--setenv", "LANG", "C.UTF-8",
    "--",
    "/bin/bash", "-ec", probeScript,
  ];
  const res = spawnSync(bwrapBin, args, { timeout: 8_000, encoding: "utf8", env: {} });
  if (res.status === 0) return { ok: true, error: "" };
  const detail = res.error?.message || (res.stderr || "").trim() || `status ${res.status}`;
  return { ok: false, error: detail };
}

export function runSandboxedExec({
  homeRootReal,
  projectDirReal,
  command,
  timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
  readOnly = false,
  bwrapBin = DEFAULT_BWRAP_BIN,
  onSpawn = null,
}) {
  const clampedTimeout = Math.min(
    Math.max(Math.floor(Number(timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS), MIN_EXEC_TIMEOUT_MS),
    MAX_EXEC_TIMEOUT_MS
  );
  const bindFlag = readOnly ? "--ro-bind" : "--bind";
  const args = [
    ...buildBaseBwrapArgs(),
    bindFlag, homeRootReal, "/home/user",
    bindFlag, projectDirReal, "/workspace",
    "--chdir", "/workspace",
    "--setenv", "HOME", "/home/user",
    "--setenv", "PWD", "/workspace",
    "--setenv", "USER", "user",
    "--setenv", "LOGNAME", "user",
    "--setenv", "PATH", "/home/user/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "--setenv", "LANG", "C.UTF-8",
    "--setenv", "TERM", "dumb",
    "--",
    "/bin/bash", "-lc", command,
  ];

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let outOverflow = false;
    let errOverflow = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const keepMax = MAX_EXEC_OUTPUT_CHARS - EXEC_TRUNC_SUFFIX.length;
    const proc = spawn(bwrapBin, args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {},
    });

    const killAll = (isAbort = false) => {
      if (isAbort) aborted = true;
      try {
        if (proc.pid) process.kill(-proc.pid, "SIGKILL");
      } catch {}
      try {
        proc.kill("SIGKILL");
      } catch {}
    };

    onSpawn?.({ kill: () => killAll(true), pid: proc.pid });

    const timer = setTimeout(() => {
      timedOut = true;
      killAll(false);
    }, clampedTimeout);
    timer.unref?.();

    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("error", () => {});
    proc.stderr.on("error", () => {});

    proc.stdout.on("data", (chunk) => {
      if (outOverflow) return;
      if (stdout.length + chunk.length > keepMax) {
        stdout += chunk.slice(0, Math.max(0, keepMax - stdout.length));
        outOverflow = true;
      } else {
        stdout += chunk;
      }
    });

    proc.stderr.on("data", (chunk) => {
      if (errOverflow) return;
      if (stderr.length + chunk.length > keepMax) {
        stderr += chunk.slice(0, Math.max(0, keepMax - stderr.length));
        errOverflow = true;
      } else {
        stderr += chunk;
      }
    });

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const finalOut = outOverflow ? stdout + EXEC_TRUNC_SUFFIX : stdout;
      const finalErr = errOverflow ? stderr + EXEC_TRUNC_SUFFIX : stderr;
      const exitCode = typeof code === "number" ? code : (timedOut ? 124 : 137);
      resolve({
        ok: exitCode === 0 && !timedOut && !aborted,
        exitCode,
        stdout: finalOut,
        stderr: finalErr,
        timedOut,
        ...(aborted ? { aborted: true } : {}),
      });
    };

    proc.once("error", (err) => {
      stderr = stderr ? `${stderr}\n${err.message}` : err.message;
      finish(126);
    });
    proc.once("close", (code) => finish(code));
  });
}

export function openSandboxedPty({
  homeRootReal,
  projectsRootReal,
  target = "home",
  projectRel = "",
  projectDirReal = null,
  cols = 80,
  rows = 24,
  bwrapBin = DEFAULT_BWRAP_BIN,
  onData,
  onExit,
}) {
  const safeCols = Math.min(Math.max(20, Math.floor(Number(cols) || 80)), 500);
  const safeRows = Math.min(Math.max(5, Math.floor(Number(rows) || 24)), 300);
  const args = [
    ...buildBaseBwrapArgs(),
    "--bind", homeRootReal, "/home/user",
  ];

  if (target === "project" && projectRel && projectRel !== "." && projectDirReal) {
    const guestProj = "/home/user/projects/" + projectRel;
    args.push(
      "--tmpfs", "/home/user/projects",
      "--bind", projectDirReal, guestProj,
      "--chdir", guestProj,
      "--setenv", "PWD", guestProj
    );
  } else {
    const guestCwd = target === "project" ? "/home/user/projects" : "/home/user";
    args.push(
      "--bind", projectsRootReal, "/home/user/projects",
      "--chdir", guestCwd,
      "--setenv", "PWD", guestCwd
    );
  }

  args.push(
    "--setenv", "HOME", "/home/user",
    "--setenv", "USER", "user",
    "--setenv", "LOGNAME", "user",
    "--setenv", "PATH", "/home/user/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "--setenv", "LANG", "C.UTF-8",
    "--setenv", "TERM", "xterm-256color",
    "--",
    "/usr/bin/python3", "-c", PYTHON_PTY_HELPER, String(safeCols), String(safeRows)
  );

  const proc = spawn(bwrapBin, args, {
    detached: true,
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    env: {},
  });

  const ctrl = proc.stdio[3];
  for (const s of [proc.stdin, proc.stdout, proc.stderr, ctrl]) {
    s?.on("error", () => {});
  }

  let closed = false;
  let forceKillTimer = null;

  proc.stdout.on("data", (chunk) => {
    if (!closed && chunk?.length) {
      onData?.(chunk);
    }
  });

  const cleanupKill = () => {
    try {
      if (proc.pid) process.kill(-proc.pid, "SIGKILL");
    } catch {}
    try {
      proc.kill("SIGKILL");
    } catch {}
  };

  proc.once("error", () => {
    if (closed) return;
    closed = true;
    if (forceKillTimer) clearTimeout(forceKillTimer);
    onExit?.(126);
  });

  proc.once("close", (code) => {
    if (closed) return;
    closed = true;
    if (forceKillTimer) clearTimeout(forceKillTimer);
    onExit?.(typeof code === "number" ? code : 0);
  });

  return {
    write(buf) {
      if (closed || !proc.stdin || proc.stdin.destroyed) return false;
      return proc.stdin.write(buf);
    },
    resize(nextCols, nextRows) {
      if (closed || !ctrl || ctrl.destroyed) return false;
      const c = Math.min(Math.max(20, Math.floor(Number(nextCols) || 80)), 500);
      const r = Math.min(Math.max(5, Math.floor(Number(nextRows) || 24)), 300);
      ctrl.write(JSON.stringify({ cols: c, rows: r }) + "\n");
      return true;
    },
    pause() {
      proc.stdout?.pause();
    },
    resume() {
      if (!closed) proc.stdout?.resume();
    },
    close(immediate = false) {
      if (closed) return;
      try {
        ctrl?.write('{"close":true}\n');
        ctrl?.end();
      } catch {}
      try {
        proc.stdin?.end();
      } catch {}
      if (immediate) {
        cleanupKill();
      } else if (!forceKillTimer) {
        forceKillTimer = setTimeout(cleanupKill, 1500);
        forceKillTimer.unref?.();
      }
    },
  };
}
