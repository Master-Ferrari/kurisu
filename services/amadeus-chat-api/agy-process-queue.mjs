import { spawn } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";

function waitForClose(child) {
  let failure;
  child.once("error", err => { failure = err; });
  return new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal, failure })));
}

// Each simultaneous process holds a separate flock, inherited by the command on fd 3.
async function acquireSlot(paths, signal) {
  await mkdir(path.dirname(paths[0]), { recursive: true, mode: 0o700 });
  for (;;) {
    for (const lockPath of paths) {
      signal.throwIfAborted();
      const file = await open(lockPath, "a", 0o600);
      try {
        const waiter = spawn("/usr/bin/flock", ["-x", "-n", "-E", "75", "3"], {
          stdio: ["ignore", "ignore", "ignore", file.fd], signal, killSignal: "SIGKILL",
        });
        const locked = await waitForClose(waiter);
        signal.throwIfAborted();
        if (locked.code === 0) return file;
        if (locked.failure || locked.code !== 75) throw locked.failure || new Error("Не удалось захватить блокировку agy");
      } catch (err) {
        await file.close();
        throw err;
      }
      await file.close();
    }
    // Another service instance (or a child surviving a restart) owns the remaining slots.
    await delay(200, undefined, { signal });
  }
}

export class AgyProcessQueue {
  constructor(lockPath = path.join(os.homedir(), ".local/state/amadeus-chat-api/agy.lock"), capacity = 1) {
    this.lockPath = lockPath;
    this.paths = Array.from({ length: capacity }, (_, i) => i ? lockPath + "." + (i + 1) : lockPath);
    this.reservedPaths = [...this.paths];
    this.pending = [];
    this.active = new Set();
    this.keys = new Set();
    this.stopped = new AbortController();
  }

  dispatch() {
    for (;;) {
      const i = this.pending.findIndex(job =>
        (job.poolReserved || this.active.size < this.paths.length) && (!job.key || !this.keys.has(job.key)));
      if (i < 0) return;
      const [job] = this.pending.splice(i, 1);
      if (job.key) this.keys.add(job.key);
      const done = job.run().finally(() => {
        this.active.delete(done);
        if (job.key) this.keys.delete(job.key);
        this.dispatch();
      });
      this.active.add(done);
    }
  }

  submit(work, cancel, key, poolReserved = false) {
    const signal = cancel ? AbortSignal.any([cancel, this.stopped.signal]) : this.stopped.signal;
    const result = Promise.withResolvers();
    let started = false;
    if (signal.aborted) return Promise.reject(signal.reason);
    const job = { key, poolReserved, run: null };
    const cancelWaiting = () => {
      const index = this.pending.indexOf(job);
      if (index >= 0) this.pending.splice(index, 1);
      if (!started) result.reject(signal.reason);
    };
    signal.addEventListener("abort", cancelWaiting, { once: true });
    job.run = async () => {
      let file, proc, closed;
      const kill = () => proc?.kill("SIGKILL");
      try {
        signal.throwIfAborted();
        // Core already accounted for this turn. Keep a distinct flock per
        // process while leaving standalone CLI tasks on the original paths.
        const paths = poolReserved ? this.reservedPaths : this.paths;
        if (poolReserved) {
          while (paths.length <= this.active.size) paths.push(this.lockPath + "." + (paths.length + 1));
        }
        file = await acquireSlot(paths, signal);
        signal.throwIfAborted();
        started = true;
        signal.addEventListener("abort", kill, { once: true });
        const slot = {
          signal,
          spawn(command, args) {
            signal.throwIfAborted();
            if (proc) throw new Error("AGY process slot already occupied");
            proc = spawn(command, args, {
              stdio: ["pipe", "pipe", "pipe", file.fd], env: { ...process.env, NO_COLOR: "1" },
            });
            closed = waitForClose(proc).then(exit => { proc = null; return exit; });
            return proc;
          },
          async stop() {
            slot.keepAliveUntil = 0;
            if (!proc) return;
            const current = proc;
            const done = closed;
            const timer = setTimeout(() => current.kill("SIGKILL"), 2000);
            timer.unref?.();
            current.kill("SIGTERM");
            try { await done; } finally { clearTimeout(timer); }
          },
          get closed() { return closed; },
          keepAliveUntil: 0,
        };
        result.resolve(await work(slot));
        // A scheduled ACP wakeup still belongs to this slot after the foreground reply.
        while (proc && slot.keepAliveUntil > Date.now() && !signal.aborted) {
          let timer;
          try {
            await Promise.race([closed, new Promise(resolve => {
              timer = setTimeout(resolve, slot.keepAliveUntil - Date.now());
            })]);
          } finally { clearTimeout(timer); }
        }
      } catch (err) {
        result.reject(err);
      } finally {
        signal.removeEventListener("abort", cancelWaiting);
        signal.removeEventListener("abort", kill);
        if (proc) {
          const timer = setTimeout(kill, 2000);
          proc.kill("SIGTERM");
          try { await closed; } finally { clearTimeout(timer); }
        }
        await file?.close();
      }
    };
    this.pending.push(job);
    this.dispatch();
    return result.promise;
  }

  shutdown() {
    this.stopped.abort();
    return Promise.all(this.active);
  }
}

export async function runAgyCommand(slot, bin, args, timeout) {
  const proc = slot.spawn(bin, args);
  const chunks = [];
  let size = 0;
  proc.stderr.resume();
  proc.stdin.end();
  proc.stdout.on("data", chunk => {
    size += chunk.length;
    if (size <= 1024 * 1024) chunks.push(chunk);
    else proc.kill("SIGKILL");
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), timeout);
  try {
    const { code, signal, failure } = await slot.closed;
    if (failure || code !== 0 || size > 1024 * 1024) throw failure || new Error(`agy ${args.join(" ")}: ${signal || code}`);
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    clearTimeout(timer);
  }
}
