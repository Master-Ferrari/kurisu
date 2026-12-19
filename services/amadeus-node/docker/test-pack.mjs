import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { pack } from "./pack.mjs";
import { key, decode } from "./release.mjs";

async function probeMcpScript(scriptPath, env, expectTools) {
  const proc = spawn(process.execPath, [scriptPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH || "", ...env },
  });
  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8").on("data", d => { stdout += d; });
  proc.stderr.setEncoding("utf8").on("data", d => { stderr += d; });
  const reqs = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  ];
  for (const r of reqs) proc.stdin.write(JSON.stringify(r) + "\n");
  proc.stdin.end();
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(Error("MCP probe timed out: " + scriptPath + " " + stderr)); }, 10_000);
    proc.once("error", err => { clearTimeout(timer); reject(err); });
    proc.once("close", c => { clearTimeout(timer); resolve(c); });
  });
  assert.equal(code, 0, `MCP exited with ${code} (${scriptPath}): ${stderr}`);
  const replies = stdout.trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  const init = replies.find(r => r.id === 1);
  const list = replies.find(r => r.id === 2);
  assert.ok(init?.result?.serverInfo?.name, `missing initialize reply for ${scriptPath}: ${stdout}`);
  assert.ok(Array.isArray(list?.result?.tools), `missing tools/list reply for ${scriptPath}: ${stdout}`);
  if (expectTools) assert.ok(list.result.tools.length > 0, `expected non-empty tools for ${scriptPath}: ${stdout}`);
}

// Mount this fixture over the immutable trust root only in the disposable
// test project. No test signing key or configurable URL in production.
const dir = process.env.AMADEUS_PKI + "/fixtures";
fs.mkdirSync(dir);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
fs.writeFileSync(dir + "/release.mjs", fs.readFileSync("release.mjs", "utf8").replace(key, pub)
  .replace("const res = await fetch(url,", 'return fs.readFileSync("/fixtures/latest"); const res = await fetch(url,'));
let samplePkg;
for (let version = 1; version <= 5; version++) {
  const bytes = pack(version, "a".repeat(40), privateKey, version === 3
    ? { "amadeus-node/docker/link.mjs": 'throw Error("failed trial")' } : {});
  const decoded = decode(bytes, pub);
  if (version === 1) samplePkg = decoded;
  fs.writeFileSync(dir + "/" + version, bytes);
}
fs.copyFileSync(dir + "/1", dir + "/latest");

// Verify bundled MCP scripts start cleanly with ONLY the packaged files (catches missing imports).
const stage = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-pack-mcp-"));
try {
  for (const [name, source] of Object.entries(samplePkg.files)) {
    const file = path.join(stage, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  const pcMcp = path.join(stage, "amadeus-chat-api/amadeus-pc-mcp.mjs");
  const bridgeMcp = path.join(stage, "amadeus-chat-api/amadeus-mcp-bridge.mjs");
  for (const env of [
    { AMADEUS_ONLY_LEGACY: "1" },
    { AMADEUS_ONLY_PLUGINS: "1" },
    { AMADEUS_ONLY_CLIENTS: "1" },
    { AMADEUS_ONLY_PAGES: "1" },
    {},
  ]) {
    await probeMcpScript(pcMcp, env, true);
  }
  await probeMcpScript(bridgeMcp, { AMADEUS_USER_MCP_NAME: "probe" }, false);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
