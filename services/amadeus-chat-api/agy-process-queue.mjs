import { spawn } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function waitForClose(child) {
  let failure;
  child.once("error", err => { failure = err; });
  return new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal, failure })));
}

// One FIFO for the service. flock on a shared open file description also
// protects two service instances. The command inherits the lock on fd 3.
export class AgyProcessQueue {
  constructor(lockPath = path.join(os.homedir(), ".local/state/amadeus-chat-api/agy.lock")) {
    this.lockPath = lockPath;
    this.tail = Promise.resolve();
    this.stopped = new AbortController();
  }

  submit(work, cancel) {
    const signal = cancel ? AbortSignal.any([cancel, this.stopped.signal]) : this.stopped.signal;
    const result = Promise.withResolvers();
    let started = false;
    const cancelWaiting = () => { if (!started) result.reject(signal.reason); };
    signal.addEventListener("abort", cancelWaiting, { once: true });
    if (signal.aborted) cancelWaiting();
    const run = async () => {
      let file, proc, closed;
      const kill = () => proc?.kill("SIGKILL");
      try {
        signal.throwIfAborted();
        await mkdir(path.dirname(this.lockPath), { recursive: true, mode: 0o700 });
        file = await open(this.lockPath, "a", 0o600);
        signal.throwIfAborted();
        const waiter = spawn("/usr/bin/flock", ["-x", "3"], {
          stdio: ["ignore", "ignore", "ignore", file.fd], signal, killSignal: "SIGKILL",
        });
        const locked = await waitForClose(waiter);
        signal.throwIfAborted();
        if (locked.failure || locked.code !== 0) throw locked.failure || new Error("Не удалось захватить блокировку agy");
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
    this.tail = this.tail.then(run, run);
    return result.promise;
  }

  shutdown() { this.stopped.abort(); return this.tail; }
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
