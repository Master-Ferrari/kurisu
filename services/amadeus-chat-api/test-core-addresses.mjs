import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { test } from "node:test";

import {
  allowedHostnames,
  allowedOrigins,
  isLanEnabled,
  isLanNodesEnabled,
  isPrivateOrLocalHost,
  isUnspecifiedHost,
  isValidDomain,
  lanOrigin,
  normalizeDomain,
  normalizeLanAddress,
  normalizeOrigin,
  publicOrigin,
} from "./public-origin.mjs";
import { parseSnapshotRef } from "./chat-snapshots.mjs";
import { createChatApiServer } from "./server.mjs";

function withEnv(overrides, fn) {
  const prev = {};
  for (const key of Object.keys(overrides)) {
    prev[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  const restore = () => {
    for (const key of Object.keys(overrides)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === "function") {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test("public-origin: isPrivateOrLocalHost covers IPv4, IPv6, IPv4-mapped IPv6, local suffixes and rejects public/obfuscated/unspecified", () => {
  const shouldBePrivate = [
    "localhost",
    "LOCALHOST",
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "10.255.0.5",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.0.1",
    "192.168.1.50",
    "169.254.1.10",
    "100.64.0.1",
    "100.127.255.254",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "[fe80::1]",
    "::ffff:192.168.1.1",
    "::ffff:c0a8:0101",
    "::ffff:10.0.0.1",
    "::ffff:0a00:0001",
    "::ffff:127.0.0.1",
    "mybox.local",
    "server.lan",
    "core.home.arpa",
    "host.docker.internal",
    "app.localhost",
    "my-nas",
  ];
  for (const host of shouldBePrivate) {
    assert.equal(isPrivateOrLocalHost(host), true, `expected private/local: ${host}`);
  }

  const shouldBePublic = [
    "",
    "0.0.0.0",
    "::ffff:0.0.0.0",
    "::ffff:0000:0000",
    "8.8.8.8",
    "1.1.1.1",
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "192.169.1.1",
    "256.0.0.1",
    "0x08080808",
    "010.010.010.010",
    "fe80::1%eth0",
    "fe80:evil.com",
    "::ffff:8.8.8.8",
    "::ffff:0808:0808",
    "2001:4860:4860::8888",
    "::",
    "example.com",
    "amadeus.master-ferrari.com",
    "12345",
    "evil.org",
    "192.168.1.1/foo",
  ];
  for (const host of shouldBePublic) {
    assert.equal(isPrivateOrLocalHost(host), false, `expected public/invalid: ${host}`);
  }

  assert.equal(isUnspecifiedHost("0.0.0.0"), true);
  assert.equal(isUnspecifiedHost("::"), true);
  assert.equal(isUnspecifiedHost("[::]"), true);
  assert.equal(isUnspecifiedHost("0:0:0:0:0:0:0:0"), true);
  assert.equal(isUnspecifiedHost("::ffff:0.0.0.0"), true);
  assert.equal(isUnspecifiedHost("192.168.1.1"), false);
  assert.equal(isUnspecifiedHost("core.example.org"), false);
});

test("public-origin: normalizeLanAddress, isValidDomain, normalizeOrigin, isLanNodesEnabled, and allowedOrigins", () => {
  assert.equal(normalizeLanAddress(""), "");
  assert.equal(normalizeLanAddress("192.168.1.50:24881"), "http://192.168.1.50:24881");
  assert.equal(
    normalizeLanAddress("192.168.1.50", { defaultPort: 24881 }),
    "http://192.168.1.50:24881"
  );
  assert.equal(normalizeLanAddress("http://192.168.1.50:24881"), "http://192.168.1.50:24881");
  assert.equal(normalizeLanAddress("https://mybox.local:8443"), "https://mybox.local:8443");
  assert.equal(normalizeLanAddress("http://host.docker.internal:24881"), "http://host.docker.internal:24881");
  assert.throws(() => normalizeLanAddress("http://8.8.8.8:24881"));
  assert.throws(() => normalizeLanAddress("http://evil.example.org"));
  assert.throws(() => normalizeLanAddress("https://evil.example.org"));
  assert.throws(() => normalizeLanAddress("http://192.168.1.50:24881/app"));
  assert.throws(() => normalizeLanAddress("http://user:pass@192.168.1.50:24881"));
  assert.throws(() => normalizeLanAddress("http://0.0.0.0:24881"));

  assert.equal(isValidDomain("core.example.org"), true);
  assert.equal(normalizeDomain("CORE.Example.ORG"), "core.example.org");
  assert.equal(isValidDomain("http://core.example.org"), false);
  assert.equal(isValidDomain("localhost"), false);
  assert.equal(isValidDomain("box.local"), false);
  assert.equal(isValidDomain("host.docker.internal"), false);

  assert.throws(() => normalizeOrigin("https://0.0.0.0"));
  assert.throws(() => normalizeOrigin("https://[::]"));
  assert.throws(() => normalizeOrigin("http://evil.example.org", { allowLocalHttp: true }));

  const envMulti = {
    AMADEUS_PUBLIC_URL: "https://core.example.org",
    AMADEUS_EXTRA_ORIGINS: "alt.example.org, https://third.example.org",
    AMADEUS_LAN_ENABLED: "1",
    AMADEUS_LAN_ORIGIN: "http://192.168.1.50:24881",
  };
  assert.deepEqual(allowedOrigins(envMulti), [
    "https://core.example.org",
    "https://alt.example.org",
    "https://third.example.org",
    "http://192.168.1.50:24881",
  ]);
  const hosts = allowedHostnames(envMulti);
  assert.equal(hosts.has("core.example.org"), true);
  assert.equal(hosts.has("alt.example.org"), true);
  assert.equal(hosts.has("third.example.org"), true);
  assert.equal(hosts.has("192.168.1.50"), true);

  // isLanNodesEnabled must be false when AMADEUS_LAN_ENABLED=0, even if AMADEUS_LAN_NODES=1
  const envNoLan = {
    AMADEUS_CORE_ONLY: "1",
    AMADEUS_PUBLIC_URL: "https://core.example.org",
    AMADEUS_EXTRA_ORIGINS: "alt.example.org, http://192.168.1.50:24881",
    AMADEUS_LAN_ENABLED: "0",
    AMADEUS_LAN_NODES: "1",
    AMADEUS_LAN_ORIGIN: "http://192.168.1.50:24881",
  };
  assert.equal(isLanEnabled(envNoLan), false);
  assert.equal(isLanNodesEnabled(envNoLan), false);
  assert.deepEqual(allowedOrigins(envNoLan), [
    "https://core.example.org",
    "https://alt.example.org",
  ]);
  assert.equal(lanOrigin(envNoLan), "http://192.168.1.50:24881");

  // AMADEUS_CORE_ONLY=1 with AMADEUS_LAN_ENABLED=0 must reject local HTTP in publicOrigin
  assert.throws(() =>
    publicOrigin({
      AMADEUS_CORE_ONLY: "1",
      AMADEUS_LAN_ENABLED: "0",
      AMADEUS_PUBLIC_URL: "http://192.168.1.50:24881",
    })
  );

  const envLanOnly = {
    AMADEUS_CORE_ONLY: "1",
    AMADEUS_PUBLIC_URL: "http://192.168.1.50:24881",
  };
  assert.equal(publicOrigin(envLanOnly), "http://192.168.1.50:24881");
});

async function createCoreTestServer(t, { fetchImpl } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-core-addr-"));
  const admin = "12345";
  const owner = "54321";
  const internalKey = "k".repeat(48);
  const restartRequests = [];
  const srv = createChatApiServer({
    baseOwner: admin,
    internalKey,
    openclawDir: root,
    dbPath: path.join(root, "amadeus.db"),
    adminMetaPath: path.join(root, "meta.json"),
    enableTelegramPoller: false,
    vmOpts: { userBase: root },
    codexEngine: {},
    agyEngine: {},
    fetchImpl:
      fetchImpl ||
      (async () => new Response("ok", { status: 200 })),
    onSafeRestart: (info) => restartRequests.push(info),
    openclawConfig: {
      channels: {
        telegram: {
          allowFrom: [admin, owner],
          accounts: { default: { botToken: "123456:abcdefghijklmnopqrstuvwxyz" } },
        },
      },
      bindings: [
        { agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: admin } } },
      ],
    },
  });
  srv.server.listen(0, "127.0.0.1");
  await once(srv.server, "listening");
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
  t.after(() => {
    srv.shutdown();
    srv.server.closeAllConnections();
    srv.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const api = async (reqPath, { method = "GET", body = undefined } = {}) => {
    const headers = {
      "x-amadeus-internal-key": internalKey,
      "x-amadeus-owner": admin,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    };
    const r = await fetch(baseUrl + reqPath, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await r.json().catch(() => null);
    return { status: r.status, json };
  };

  return { root, admin, owner, baseUrl, srv, api, restartRequests };
}

test("routes/admin: multi-domain settings, LAN-only mode, lockout prevention, host LAN IP filtering, and multi-domain check", async (t) => {
  const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-core-data-"));
  const settingsPath = path.join(settingsDir, "core-settings.json");
  t.after(() => fs.rmSync(settingsDir, { recursive: true, force: true }));

  const fetchedUrls = [];
  await withEnv(
    {
      AMADEUS_CORE_ONLY: "1",
      AMADEUS_CORE_DATA_DIR: settingsDir,
      AMADEUS_CORE_SETTINGS_PATH: settingsPath,
      AMADEUS_PUBLIC_URL: "https://core.example.org",
      AMADEUS_EXTRA_ORIGINS: "alt.example.org, https://ported.example.org:8443",
      AMADEUS_LAN_ENABLED: "1",
      AMADEUS_LAN_ORIGIN: "http://192.168.1.50:24881",
      AMADEUS_LAN_NODES: "1",
      AMADEUS_LISTEN_PORT: "24881",
      AMADEUS_HOST_LAN_IP: "192.168.50.10",
    },
    async () => {
      const { api } = await createCoreTestServer(t, {
        fetchImpl: async (url) => {
          fetchedUrls.push(String(url));
          if (String(url).includes("ok.example.org")) {
            return new Response("ok", { status: 200 });
          }
          if (String(url).includes("down.example.org")) {
            return new Response("bad gateway", { status: 502 });
          }
          throw Object.assign(new Error("connect failed"), { cause: { code: "ECONNREFUSED" } });
        },
      });

      // 1. Initial GET picks up env domains (skipping custom-port https://ported.example.org:8443) + LAN + AMADEUS_HOST_LAN_IP
      const initial = await api("/admin/api/core/settings");
      assert.equal(initial.status, 200);
      assert.equal(initial.json.supported, true);
      assert.deepEqual(initial.json.domains, ["core.example.org", "alt.example.org"]);
      assert.equal(initial.json.domain, "core.example.org");
      assert.equal(initial.json.lanEnabled, true);
      assert.equal(initial.json.lanAddress, "http://192.168.1.50:24881");
      assert.equal(initial.json.lanNodes, true);
      assert.equal(initial.json.listenPort, 24881);
      assert.ok(Array.isArray(initial.json.detectedLanIps));
      assert.equal(initial.json.detectedLanIps[0], "192.168.50.10");
      for (const ip of initial.json.detectedLanIps) {
        assert.equal(isPrivateOrLocalHost(ip), true, `detectedLanIps must only contain private IPs: ${ip}`);
      }
      assert.deepEqual(initial.json.addresses, [
        { kind: "https", origin: "https://core.example.org", primary: true },
        { kind: "https", origin: "https://alt.example.org", primary: false },
        { kind: "lan", origin: "http://192.168.1.50:24881", primary: false },
      ]);

      // Public IP in AMADEUS_HOST_LAN_IP must NOT appear in detectedLanIps
      process.env.AMADEUS_HOST_LAN_IP = "203.0.113.10";
      const pubHostIpRes = await api("/admin/api/core/settings");
      assert.equal(pubHostIpRes.status, 200);
      assert.equal(pubHostIpRes.json.detectedLanIps.includes("203.0.113.10"), false);
      process.env.AMADEUS_HOST_LAN_IP = "192.168.50.10";

      // 2. Save multi-domains; disabling lanEnabled forces lanNodes=false even if lanNodes=true passed
      const savedNoLan = await api("/admin/api/core/settings", {
        method: "POST",
        body: {
          domains: ["Core.Example.ORG", "second.example.org", "core.example.org"],
          lanEnabled: false,
          lanAddress: "192.168.1.60",
          lanNodes: true,
          poll: true,
        },
      });
      assert.equal(savedNoLan.status, 200);
      assert.deepEqual(savedNoLan.json.domains, ["core.example.org", "second.example.org"]);
      assert.equal(savedNoLan.json.domain, "core.example.org");
      assert.equal(savedNoLan.json.lanEnabled, false);
      assert.equal(savedNoLan.json.lanAddress, "http://192.168.1.60:24881");
      assert.equal(savedNoLan.json.lanNodes, false);
      assert.equal(savedNoLan.json.restarting, true);

      const persisted1 = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.deepEqual(persisted1, {
        domains: ["core.example.org", "second.example.org"],
        domain: "core.example.org",
        lanEnabled: false,
        lanAddress: "http://192.168.1.60:24881",
        lanNodes: false,
        poll: true,
      });

      // 3. Reject lockout: domains=[] && lanEnabled=false (and no parentheses in error text)
      const lockout = await api("/admin/api/core/settings", {
        method: "POST",
        body: { domains: [], lanEnabled: false },
      });
      assert.equal(lockout.status, 400);
      assert.match(lockout.json.error, /хотя бы один домен/i);
      assert.equal(/[()]/.test(lockout.json.error), false);
      assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, "utf8")), persisted1);

      // 4. Reject public HTTP in lanAddress (no parentheses in error text)
      const badLan1 = await api("/admin/api/core/settings", {
        method: "POST",
        body: { lanAddress: "http://8.8.8.8:24881" },
      });
      assert.equal(badLan1.status, 400);
      assert.equal(/[()]/.test(badLan1.json.error), false);
      const badLan2 = await api("/admin/api/core/settings", {
        method: "POST",
        body: { lanAddress: "http://evil.example.org" },
      });
      assert.equal(badLan2.status, 400);

      // 5. Switch to LAN-only mode with bare IP -> defaultPort applied
      const lanOnly = await api("/admin/api/core/settings", {
        method: "POST",
        body: {
          domains: [],
          lanEnabled: true,
          lanAddress: "192.168.1.77",
          lanNodes: true,
        },
      });
      assert.equal(lanOnly.status, 200);
      assert.deepEqual(lanOnly.json.domains, []);
      assert.equal(lanOnly.json.domain, "");
      assert.equal(lanOnly.json.lanEnabled, true);
      assert.equal(lanOnly.json.lanAddress, "http://192.168.1.77:24881");
      assert.equal(lanOnly.json.lanNodes, true);
      assert.deepEqual(lanOnly.json.addresses, [
        { kind: "lan", origin: "http://192.168.1.77:24881", primary: true },
      ]);

      // 6. check-domain with empty configured domains returns 400 when no domains passed
      const emptyCheck = await api("/admin/api/core/check-domain", {
        method: "POST",
        body: {},
      });
      assert.equal(emptyCheck.status, 400);

      // 7. check-domain with list of domains
      const listCheck = await api("/admin/api/core/check-domain", {
        method: "POST",
        body: { domains: ["ok.example.org", "down.example.org", "dead.example.org"] },
      });
      assert.equal(listCheck.status, 200);
      assert.equal(listCheck.json.domain, "ok.example.org");
      assert.equal(listCheck.json.reachable, true);
      assert.equal(listCheck.json.status, 200);
      assert.equal(listCheck.json.results.length, 3);
      assert.deepEqual(listCheck.json.results[0], {
        domain: "ok.example.org",
        reachable: true,
        status: 200,
        error: "",
      });
      assert.deepEqual(listCheck.json.results[1], {
        domain: "down.example.org",
        reachable: false,
        status: 502,
        error: "",
      });
      assert.equal(listCheck.json.results[2].domain, "dead.example.org");
      assert.equal(listCheck.json.results[2].reachable, false);
      assert.equal(listCheck.json.results[2].error, "ECONNREFUSED");
      assert.ok(fetchedUrls.includes("https://ok.example.org/app/"));

      // 8. Legacy file format `{ domain, poll }` replaces env domains (does not merge)
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ domain: "legacy.example.org", poll: false })
      );
      const legacyRead = await api("/admin/api/core/settings");
      assert.equal(legacyRead.status, 200);
      assert.deepEqual(legacyRead.json.domains, ["legacy.example.org"]);
    }
  );
});

test("node-enrollment: HTTPS primary/extra, LAN HTTP toggle, custom LAN, and strict public HTTP rejection", async (t) => {
  await withEnv(
    {
      AMADEUS_PUBLIC_URL: "https://core.example.org",
      AMADEUS_EXTRA_ORIGINS: "alt.example.org",
      AMADEUS_LAN_ENABLED: "1",
      AMADEUS_LAN_ORIGIN: "http://192.168.1.50:24881",
      AMADEUS_LAN_NODES: "1",
    },
    async () => {
      const { api, owner } = await createCoreTestServer(t);

      // List returns availableOrigins with HTTPS + LAN
      const listed = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "list" },
      });
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.json.availableOrigins, [
        "https://core.example.org",
        "https://alt.example.org",
        "http://192.168.1.50:24881",
      ]);
      assert.equal(listed.json.lanNodesEnabled, true);

      // Default issue uses primary HTTPS
      const invPrimary = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "issue" },
      });
      assert.equal(invPrimary.status, 200);
      assert.ok(invPrimary.json.invitation.startsWith("https://core.example.org/#node_"));

      // Issue for extra HTTPS domain
      const invExtra = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "issue", origin: "https://alt.example.org" },
      });
      assert.equal(invExtra.status, 200);
      assert.ok(invExtra.json.invitation.startsWith("https://alt.example.org/#node_"));

      // Issue for configured LAN HTTP when AMADEUS_LAN_NODES=1
      const invLan = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "issue", origin: "http://192.168.1.50:24881" },
      });
      assert.equal(invLan.status, 200);
      assert.ok(invLan.json.invitation.startsWith("http://192.168.1.50:24881/#node_"));

      // Issue for custom local HTTP (e.g. host.docker.internal) when AMADEUS_LAN_NODES=1
      const invDocker = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "issue", origin: "http://host.docker.internal:24881" },
      });
      assert.equal(invDocker.status, 200);
      assert.ok(invDocker.json.invitation.startsWith("http://host.docker.internal:24881/#node_"));

      // Reject public HTTP always, even when AMADEUS_LAN_NODES=1
      const invEvilHttp = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "issue", origin: "http://evil.example.org" },
      });
      assert.equal(invEvilHttp.status, 400);

      const invPublicIpHttp = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "issue", origin: "http://8.8.8.8:24881" },
      });
      assert.equal(invPublicIpHttp.status, 400);

      // Reject foreign public HTTPS not in allowedOrigins
      const invForeignHttps = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "issue", origin: "https://evil.example.org" },
      });
      assert.equal(invForeignHttps.status, 400);

      // Disable AMADEUS_LAN_NODES: LAN HTTP must be rejected
      process.env.AMADEUS_LAN_NODES = "0";
      const listedNoLan = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "list" },
      });
      assert.deepEqual(listedNoLan.json.availableOrigins, [
        "https://core.example.org",
        "https://alt.example.org",
      ]);

      const invLanDisabled = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "issue", origin: "http://192.168.1.50:24881" },
      });
      assert.equal(invLanDisabled.status, 400);

      // Default issue when primary is LAN HTTP and AMADEUS_LAN_NODES=0 must fail with 400
      process.env.AMADEUS_PUBLIC_URL = "http://192.168.1.50:24881";
      const invDefaultLanDisabled = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "issue" },
      });
      assert.equal(invDefaultLanDisabled.status, 400);

      // And succeeds when AMADEUS_LAN_NODES=1
      process.env.AMADEUS_LAN_NODES = "1";
      const invDefaultLanEnabled = await api("/admin/api/nodes", {
        method: "POST",
        body: { owner, action: "issue" },
      });
      assert.equal(invDefaultLanEnabled.status, 200);
      assert.ok(invDefaultLanEnabled.json.invitation.startsWith("http://192.168.1.50:24881/#node_"));
    }
  );
});

test("chat-snapshots: parseSnapshotRef supports extra HTTPS domains, LAN HTTP with port, dynamic origin, and rejects credentials", () => {
  const id = "f76g4f73fg12ab34";

  withEnv(
    {
      AMADEUS_PUBLIC_URL: "https://core.example.org",
      AMADEUS_EXTRA_ORIGINS: "alt.example.org,third.example.org",
      AMADEUS_LAN_ENABLED: "1",
      AMADEUS_LAN_ORIGIN: "http://192.168.1.50:24881",
    },
    () => {
      const rExtra = parseSnapshotRef(`https://alt.example.org/snapshots/${id}/4`);
      assert.equal(rExtra.isSnapshot, true);
      assert.equal(rExtra.snapshotId, id);
      assert.equal(rExtra.messageNum, 4);
      assert.equal(rExtra.baseRef, `https://core.example.org/snapshots/${id}`);

      const rExtraBare = parseSnapshotRef(`third.example.org/snapshots/${id}#msg-7`);
      assert.equal(rExtraBare.isSnapshot, true);
      assert.equal(rExtraBare.snapshotId, id);
      assert.equal(rExtraBare.messageNum, 7);

      const rLan = parseSnapshotRef(`http://192.168.1.50:24881/snapshots/${id}/2`);
      assert.equal(rLan.isSnapshot, true);
      assert.equal(rLan.snapshotId, id);
      assert.equal(rLan.messageNum, 2);

      const rLanIpv6 = parseSnapshotRef(`http://[::1]:24881/snapshots/${id}`);
      assert.equal(rLanIpv6.isSnapshot, true);
      assert.equal(rLanIpv6.snapshotId, id);
      assert.equal(rLanIpv6.messageNum, null);

      // URLs with credentials must be rejected
      const rCredHttps = parseSnapshotRef(`https://user:pass@core.example.org/snapshots/${id}`);
      assert.equal(rCredHttps.isSnapshot, true);
      assert.equal(rCredHttps.snapshotId, "");

      const rCredLan = parseSnapshotRef(`http://user@192.168.1.50:24881/snapshots/${id}`);
      assert.equal(rCredLan.isSnapshot, true);
      assert.equal(rCredLan.snapshotId, "");

      // Foreign domain must not be accepted as a valid snapshotId
      const rForeign = parseSnapshotRef(`https://evil.example.org/snapshots/${id}`);
      assert.equal(rForeign.isSnapshot, true);
      assert.equal(rForeign.snapshotId, "");
    }
  );

  // When LAN is disabled, arbitrary private LAN HTTP URL must not parse as valid snapshotId
  withEnv(
    {
      AMADEUS_PUBLIC_URL: "https://core.example.org",
      AMADEUS_EXTRA_ORIGINS: "",
      AMADEUS_LAN_ENABLED: "0",
      AMADEUS_CORE_ONLY: "0",
    },
    () => {
      const rLanOff = parseSnapshotRef(`http://192.168.1.50:24881/snapshots/${id}`);
      assert.equal(rLanOff.isSnapshot, true);
      assert.equal(rLanOff.snapshotId, "");
    }
  );
});
