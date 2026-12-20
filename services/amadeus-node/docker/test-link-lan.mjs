import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isPrivateOrLocalHost, parseInvitation, validateCoreOrigin } from "./link.mjs";

const TOKEN = "node_" + "A".repeat(43);

test("parseInvitation accepts HTTPS invitations with and without port or hash", () => {
  assert.deepEqual(
    parseInvitation(`https://core.example.org/#${TOKEN}`),
    { origin: "https://core.example.org", token: TOKEN }
  );
  assert.deepEqual(
    parseInvitation(`https://core.example.org:8443/#${TOKEN}`),
    { origin: "https://core.example.org:8443", token: TOKEN }
  );
  assert.deepEqual(
    parseInvitation(`https://core.example.org/${TOKEN}`),
    { origin: "https://core.example.org", token: TOKEN }
  );
  assert.deepEqual(
    parseInvitation(`  https://core.example.org:443/#${TOKEN}  \r\n`),
    { origin: "https://core.example.org", token: TOKEN }
  );
});

test("parseInvitation accepts private and local HTTP invitations", () => {
  const allowed = [
    "http://127.0.0.1:24881",
    "http://192.168.1.50:24881",
    "http://10.0.0.5:24881",
    "http://172.16.0.10:24881",
    "http://172.31.255.254:24881",
    "http://169.254.10.20:24881",
    "http://100.64.1.2:24881",
    "http://100.127.255.254:24881",
    "http://localhost:24881",
    "http://core.localhost:24881",
    "http://host.docker.internal:24881",
    "http://my-pc.local:24881",
    "http://router.lan:24881",
    "http://core.home.arpa:24881",
    "http://amadeus-core:24781",
    "http://[::1]:24881",
    "http://[fd00::1]:24881",
    "http://[fe80::1]:24881",
    "http://[::ffff:192.168.1.50]:24881",
  ];
  for (const origin of allowed) {
    const parsed = parseInvitation(`${origin}/#${TOKEN}`);
    assert.equal(parsed.origin, new URL(origin).origin, `expected ${origin} to be accepted`);
    assert.equal(parsed.token, TOKEN);
  }
});

test("parseInvitation rejects public HTTP, unspecified IPs (HTTP and HTTPS), IPv4-mapped public IPv6, and credentials", () => {
  const rejectedPublic = [
    "http://example.org",
    "http://8.8.8.8:24881",
    "http://172.15.0.1:24881",
    "http://172.32.0.1:24881",
    "http://100.63.255.255:24881",
    "http://100.128.0.1:24881",
    "http://[2001:db8::1]:24881",
    "http://[::ffff:8.8.8.8]:24881",
    "http://[::ffff:808:808]:24881",
    "http://134744072:24881",
    "http://0x08080808:24881",
  ];
  for (const origin of rejectedPublic) {
    assert.throws(
      () => parseInvitation(`${origin}/#${TOKEN}`),
      /http:\/\/ разрешён только для локальной сети/,
      `expected ${origin} to be rejected`
    );
  }

  const rejectedUnspecified = [
    "http://0.0.0.0:24881",
    "http://[::]:24881",
    "http://[::ffff:0.0.0.0]:24881",
    "http://[::ffff:0:0]:24881",
    "https://0.0.0.0",
    "https://0.0.0.0:8443",
    "https://[::]",
    "https://[::]:8443",
    "https://[0:0:0:0:0:0:0:0]",
    "https://[::ffff:0.0.0.0]",
    "https://[::ffff:0:0]",
  ];
  for (const origin of rejectedUnspecified) {
    assert.throws(
      () => parseInvitation(`${origin}/#${TOKEN}`),
      /0\.0\.0\.0/,
      `expected unspecified ${origin} to be rejected`
    );
  }

  assert.throws(
    () => parseInvitation(`http://user:pass@127.0.0.1:24881/#${TOKEN}`),
    /логин|одной строкой/
  );
  assert.throws(
    () => parseInvitation(`https://user:pass@core.example.org/#${TOKEN}`),
    /логин|одной строкой/
  );
  assert.throws(
    () => parseInvitation(`http://@127.0.0.1:24881/#${TOKEN}`),
    /логин|одной строкой/
  );
});

test("parseInvitation and validateCoreOrigin reject invalid schemes, paths, queries, and tokens", () => {
  assert.throws(() => parseInvitation(`ftp://127.0.0.1:24881/#${TOKEN}`));
  assert.throws(() => parseInvitation(`javascript:alert(1)`));
  assert.throws(() => parseInvitation(`javascript://127.0.0.1/#${TOKEN}`));
  assert.throws(() => parseInvitation(`http://127.0.0.1:24881/#node_short`));
  assert.throws(() => parseInvitation(`http://127.0.0.1:24881/#bad_${"A".repeat(43)}`));
  assert.throws(() => parseInvitation(`http://127.0.0.1:24881/#NODE_${"A".repeat(43)}`));
  assert.throws(() => parseInvitation(`http://127.0.0.1:24881/extra/#${TOKEN}`));
  assert.throws(() => parseInvitation(`http://127.0.0.1:24881/?x=1#${TOKEN}`));
  assert.throws(() => parseInvitation(""));

  assert.throws(() => validateCoreOrigin("ftp://127.0.0.1:24881"));
  assert.throws(() => validateCoreOrigin("javascript:alert(1)"));
  assert.throws(() => validateCoreOrigin("http://127.0.0.1:24881/app"));
  assert.throws(() => validateCoreOrigin("http://127.0.0.1:24881/?a=1"));
  assert.throws(() => validateCoreOrigin("http://127.0.0.1:24881/#frag"));
  assert.throws(() => validateCoreOrigin("http://user:pass@127.0.0.1:24881"));
  assert.throws(() => validateCoreOrigin("https://0.0.0.0"), /0\.0\.0\.0/);
  assert.throws(() => validateCoreOrigin("https://[::]"), /0\.0\.0\.0/);
  assert.throws(() => validateCoreOrigin("http://example.org"), /http:\/\/ разрешён только для локальной сети/);
  assert.equal(validateCoreOrigin("https://core.example.org/"), "https://core.example.org");
  assert.equal(validateCoreOrigin("http://host.docker.internal:24881/"), "http://host.docker.internal:24881");
});

test("isPrivateOrLocalHost covers IPv4, IPv6, IPv4-mapped IPv6, and local hostnames", () => {
  assert.equal(isPrivateOrLocalHost("localhost"), true);
  assert.equal(isPrivateOrLocalHost("sub.localhost"), true);
  assert.equal(isPrivateOrLocalHost("127.0.0.1"), true);
  assert.equal(isPrivateOrLocalHost("10.1.2.3"), true);
  assert.equal(isPrivateOrLocalHost("172.16.0.1"), true);
  assert.equal(isPrivateOrLocalHost("172.31.255.255"), true);
  assert.equal(isPrivateOrLocalHost("192.168.0.1"), true);
  assert.equal(isPrivateOrLocalHost("169.254.1.1"), true);
  assert.equal(isPrivateOrLocalHost("100.64.0.1"), true);
  assert.equal(isPrivateOrLocalHost("::1"), true);
  assert.equal(isPrivateOrLocalHost("[::1]"), true);
  assert.equal(isPrivateOrLocalHost("fc00::1"), true);
  assert.equal(isPrivateOrLocalHost("fd12:3456::1"), true);
  assert.equal(isPrivateOrLocalHost("fe80::1"), true);
  assert.equal(isPrivateOrLocalHost("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateOrLocalHost("::ffff:7f00:1"), true);
  assert.equal(isPrivateOrLocalHost("host.docker.internal"), true);
  assert.equal(isPrivateOrLocalHost("my-pc.local"), true);
  assert.equal(isPrivateOrLocalHost("box.lan"), true);
  assert.equal(isPrivateOrLocalHost("core.home.arpa"), true);
  assert.equal(isPrivateOrLocalHost("amadeus-core"), true);

  assert.equal(isPrivateOrLocalHost("0.0.0.0"), false);
  assert.equal(isPrivateOrLocalHost("8.8.8.8"), false);
  assert.equal(isPrivateOrLocalHost("172.32.0.1"), false);
  assert.equal(isPrivateOrLocalHost("123456"), false);
  assert.equal(isPrivateOrLocalHost("0x08080808"), false);
  assert.equal(isPrivateOrLocalHost("010.010.010.010"), false);
  assert.equal(isPrivateOrLocalHost("::ffff:010.010.010.010"), false);
  assert.equal(isPrivateOrLocalHost("fe80::1%eth0"), false);
  assert.equal(isPrivateOrLocalHost("example.org"), false);
  assert.equal(isPrivateOrLocalHost("::"), false);
  assert.equal(isPrivateOrLocalHost("::ffff:8.8.8.8"), false);
  assert.equal(isPrivateOrLocalHost("::ffff:808:808"), false);
  assert.equal(isPrivateOrLocalHost("::ffff:0.0.0.0"), false);
  assert.equal(isPrivateOrLocalHost("fec0::1"), false);
  assert.equal(isPrivateOrLocalHost("fd0::1"), false);
  assert.equal(isPrivateOrLocalHost(""), false);
});

test("CLI pair rejects public HTTP origin cleanly without touching network", {
  skip: fs.existsSync("/identity/node.json"),
}, () => {
  const linkPath = fileURLToPath(new URL("./link.mjs", import.meta.url));
  const res = spawnSync(process.execPath, [linkPath, "pair"], {
    input: `http://example.org/#${TOKEN}\n`,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /http:\/\/ разрешён только для локальной сети/);
});
