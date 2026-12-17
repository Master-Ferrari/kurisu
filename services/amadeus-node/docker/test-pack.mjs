import fs from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { pack } from "./pack.mjs";
import { key, decode } from "./release.mjs";

// Mount this fixture over the immutable trust root only in the disposable
// test project. No test signing key or configurable URL in production.
const dir = process.env.AMADEUS_PKI + "/fixtures";
fs.mkdirSync(dir);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
fs.writeFileSync(dir + "/release.mjs", fs.readFileSync("release.mjs", "utf8").replace(key, pub)
  .replace("const res = await fetch(url,", 'return fs.readFileSync("/fixtures/latest"); const res = await fetch(url,'));
for (let version = 1; version <= 5; version++) {
  const bytes = pack(version, "a".repeat(40), privateKey, version === 3
    ? { "amadeus-node/docker/link.mjs": 'throw Error("failed trial")' } : {});
  decode(bytes, pub);
  fs.writeFileSync(dir + "/" + version, bytes);
}
fs.copyFileSync(dir + "/1", dir + "/latest");
