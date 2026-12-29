import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import { StringDecoder } from "node:string_decoder";
import { test } from "node:test";
import tls from "node:tls";

import {
  buildMimeEmail,
  dotStuffSmtpData,
  encodeMimeHeaderUtf8,
  isEmailDeliveryConfigured,
  isLoopbackHost,
  isValidEmailAddress,
  maskEmailConfig,
  normalizeEmailAddress,
  normalizeEmailConfig,
  sendAuthNoticeEmail,
  sendEmailMessage,
  sendLoginCodeEmail,
  sendTestEmail,
} from "./email-sender.mjs";

/**
 * Generate an ephemeral localhost X.509 v3 self-signed certificate in pure Node.js
 * (SAN: DNS:localhost, IP:127.0.0.1, IP:::1) so tests require neither external openssl CLI
 * nor static private key PEM blocks in git.
 */
function generateLocalhostTlsCredentials() {
  const derLen = (n) => {
    if (n < 0x80) return Buffer.from([n]);
    const hex = n.toString(16);
    const bytes = Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
    return Buffer.concat([Buffer.from([0x80 | bytes.length]), bytes]);
  };
  const asn1 = (tag, ...chunks) => {
    const body = Buffer.concat(chunks);
    return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
  };
  const seq = (...c) => asn1(0x30, ...c);
  const set = (...c) => asn1(0x31, ...c);
  const oid = (nums) => {
    const out = [40 * nums[0] + nums[1]];
    for (let i = 2; i < nums.length; i++) {
      let v = nums[i];
      const parts = [v & 0x7f];
      v >>>= 7;
      while (v > 0) {
        parts.unshift((v & 0x7f) | 0x80);
        v >>>= 7;
      }
      out.push(...parts);
    }
    return asn1(0x06, Buffer.from(out));
  };
  const intBuf = (buf) =>
    asn1(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
  const utf8 = (s) => asn1(0x0c, Buffer.from(s, "utf8"));
  const gentime = (s) => asn1(0x18, Buffer.from(s, "ascii"));
  const bitstr = (b) => asn1(0x03, Buffer.from([0]), b);
  const octstr = (b) => asn1(0x04, b);

  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const ecdsaWithSha256 = seq(oid([1, 2, 840, 10045, 4, 3, 2]));
  const subjectName = seq(set(seq(oid([2, 5, 4, 3]), utf8("localhost"))));
  const validity = seq(gentime("20240101000000Z"), gentime("20491231235959Z"));

  const ipv6Loopback = Buffer.alloc(16);
  ipv6Loopback[15] = 1;
  const sanExtValue = seq(
    asn1(0x82, Buffer.from("localhost", "ascii")),
    asn1(0x87, Buffer.from([127, 0, 0, 1])),
    asn1(0x87, ipv6Loopback)
  );
  const basicConstraintsCa = seq(asn1(0x01, Buffer.from([0xff])));
  const extensions = asn1(
    0xa3,
    seq(
      seq(oid([2, 5, 29, 19]), asn1(0x01, Buffer.from([0xff])), octstr(basicConstraintsCa)),
      seq(oid([2, 5, 29, 17]), octstr(sanExtValue))
    )
  );

  const tbsCert = seq(
    asn1(0xa0, intBuf(Buffer.from([2]))),
    intBuf(crypto.randomBytes(12)),
    ecdsaWithSha256,
    subjectName,
    validity,
    subjectName,
    spki,
    extensions
  );
  const signature = crypto.sign("sha256", tbsCert, privateKey);
  const certDer = seq(tbsCert, ecdsaWithSha256, bitstr(signature));
  const b64Lines = certDer.toString("base64").match(/.{1,64}/g) || [];
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64Lines.join("\n")}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });

  return { key: keyPem, cert: certPem };
}

const TEST_TLS = generateLocalhostTlsCredentials();

function decodeRfc2047Utf8Base64(encodedHeader) {
  const unfolded = encodedHeader.replace(/\r?\n[ \t]+/g, "");
  const chunks = [];
  const re = /=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/gi;
  let match;
  while ((match = re.exec(unfolded)) !== null) {
    chunks.push(Buffer.from(match[1], "base64"));
  }
  assert.ok(chunks.length > 0, `Expected RFC 2047 UTF-8 Base64 word in: ${encodedHeader}`);
  return Buffer.concat(chunks).toString("utf8");
}

function parseReceivedMime(rawUnstuffed) {
  const sepIdx = rawUnstuffed.indexOf("\r\n\r\n");
  assert.ok(sepIdx > 0, "Expected MIME header/body separator");
  const rawHeaderBlock = rawUnstuffed.slice(0, sepIdx);
  const rawBody = rawUnstuffed.slice(sepIdx + 4);

  const unfoldedLines = [];
  for (const line of rawHeaderBlock.split("\r\n")) {
    if (/^[ \t]/.test(line) && unfoldedLines.length > 0) {
      unfoldedLines[unfoldedLines.length - 1] += `\r\n${line}`;
    } else {
      unfoldedLines.push(line);
    }
  }

  const headers = new Map();
  for (const line of unfoldedLines) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      const key = line.slice(0, colon).trim().toLowerCase();
      const val = line.slice(colon + 1).trim();
      headers.set(key, val);
    }
  }
  return { headers, rawHeaderBlock, rawBody };
}

/**
 * Flexible local mock SMTP server supporting plain TCP, direct TLS, STARTTLS upgrade,
 * multiline EHLO, AUTH PLAIN, AUTH LOGIN, custom error codes, and stall/timeout simulation.
 */
async function startMockSmtpServer(options = {}) {
  const {
    directTls = false,
    advertiseStartTls = false,
    tlsCreds = TEST_TLS,
    plainEhloAuth = ["PLAIN", "LOGIN"],
    tlsEhloAuth = ["PLAIN", "LOGIN"],
    expectedUser = "kurisu",
    expectedPass = "amadeus-secret",
    rejectRcptCode = null,
    rejectDataEndCode = null,
    stallOnStep = null,
  } = options;

  const sessions = [];
  const openSockets = new Set();

  function attachSession(initialSocket, initialTls) {
    const session = {
      commands: [],
      ehloCount: 0,
      upgradedToTls: initialTls,
      authenticatedMechanism: null,
      authenticatedUser: null,
      mailFrom: null,
      rcptTo: [],
      rawWireDataLines: [],
      unstuffedData: "",
      quitReceived: false,
    };
    sessions.push(session);

    let sock = initialSocket;
    let inDataMode = false;
    let loginStage = 0; // 0 = none, 1 = waiting username, 2 = waiting password
    let pendingLoginUser = "";
    let lineBuf = "";
    let rawDataWireLines = [];
    let unstuffedLines = [];

    openSockets.add(sock);
    sock.on("close", () => openSockets.delete(sock));
    sock.on("error", () => {});

    const sendLines = (code, lines, finalSep = " ") => {
      const arr = Array.isArray(lines) ? lines : [lines];
      const out = arr
        .map((text, idx) => {
          const sep = idx < arr.length - 1 ? "-" : finalSep;
          return `${code}${sep}${text}\r\n`;
        })
        .join("");
      sock.write(out);
    };

    const bindReader = (targetSocket) => {
      const decoder = new StringDecoder("utf8");
      const onData = (chunk) => {
        lineBuf += decoder.write(chunk);
        while (true) {
          const nlIdx = lineBuf.indexOf("\n");
          if (nlIdx === -1) break;
          const line = lineBuf.slice(0, nlIdx).replace(/\r$/, "");
          lineBuf = lineBuf.slice(nlIdx + 1);

          if (inDataMode) {
            if (line === ".") {
              inDataMode = false;
              session.rawWireDataLines = rawDataWireLines.slice();
              session.unstuffedData = unstuffedLines.join("\r\n");
              if (stallOnStep === "DATA_END") return;
              if (rejectDataEndCode) {
                sendLines(rejectDataEndCode, "Transaction failed");
              } else {
                sendLines(250, "2.0.0 Queued as mock-msg-1");
              }
            } else {
              rawDataWireLines.push(line);
              unstuffedLines.push(line.startsWith("..") ? line.slice(1) : line);
            }
            continue;
          }

          if (loginStage === 1) {
            session.commands.push("<AUTH_LOGIN_USER>");
            pendingLoginUser = Buffer.from(line, "base64").toString("utf8");
            loginStage = 2;
            sendLines(334, Buffer.from("Password:", "utf8").toString("base64"));
            continue;
          }

          if (loginStage === 2) {
            session.commands.push("<AUTH_LOGIN_PASS>");
            const pass = Buffer.from(line, "base64").toString("utf8");
            loginStage = 0;
            if (pendingLoginUser === expectedUser && pass === expectedPass) {
              session.authenticatedMechanism = "LOGIN";
              session.authenticatedUser = pendingLoginUser;
              sendLines(235, "2.7.0 Authentication successful");
            } else {
              sendLines(535, "5.7.8 Authentication credentials invalid");
            }
            continue;
          }

          session.commands.push(line);
          const upper = line.toUpperCase();

          if (upper.startsWith("EHLO ")) {
            session.ehloCount += 1;
            if (stallOnStep === "EHLO") return;
            const ehloLines = ["mock.amadeus.local Hello client", "SIZE 10485760", "8BITMIME"];
            if (!session.upgradedToTls && advertiseStartTls) {
              ehloLines.push("STARTTLS");
            }
            const authList = session.upgradedToTls ? tlsEhloAuth : plainEhloAuth;
            if (Array.isArray(authList) && authList.length > 0) {
              ehloLines.push(`AUTH ${authList.join(" ")}`);
            }
            ehloLines.push("HELP");
            sendLines(250, ehloLines);
            continue;
          }

          if (upper === "STARTTLS" && !session.upgradedToTls && advertiseStartTls) {
            targetSocket.off("data", onData);
            sendLines(220, "2.0.0 Ready to start TLS");
            const secureContext = tls.createSecureContext(tlsCreds);
            const tlsSocket = new tls.TLSSocket(targetSocket, {
              isServer: true,
              secureContext,
            });
            openSockets.add(tlsSocket);
            tlsSocket.on("close", () => openSockets.delete(tlsSocket));
            tlsSocket.on("error", () => {});
            sock = tlsSocket;
            session.upgradedToTls = true;
            lineBuf = "";
            bindReader(tlsSocket);
            return;
          }

          if (upper.startsWith("AUTH PLAIN ")) {
            const b64 = line.slice("AUTH PLAIN ".length).trim();
            const decoded = Buffer.from(b64, "base64").toString("utf8");
            const parts = decoded.split("\0");
            const user = parts[1] ?? "";
            const pass = parts[2] ?? "";
            if (user === expectedUser && pass === expectedPass) {
              session.authenticatedMechanism = "PLAIN";
              session.authenticatedUser = user;
              sendLines(235, "2.7.0 Authentication successful");
            } else {
              sendLines(535, "5.7.8 Authentication credentials invalid");
            }
            continue;
          }

          if (upper === "AUTH LOGIN") {
            loginStage = 1;
            sendLines(334, Buffer.from("Username:", "utf8").toString("base64"));
            continue;
          }

          if (upper.startsWith("MAIL FROM:")) {
            session.mailFrom = line.slice("MAIL FROM:".length).trim();
            sendLines(250, "2.1.0 Sender OK");
            continue;
          }

          if (upper.startsWith("RCPT TO:")) {
            const rcpt = line.slice("RCPT TO:".length).trim();
            session.rcptTo.push(rcpt);
            if (rejectRcptCode) {
              sendLines(rejectRcptCode, "5.1.1 Recipient rejected");
            } else {
              sendLines(250, "2.1.5 Recipient OK");
            }
            continue;
          }

          if (upper === "DATA") {
            inDataMode = true;
            rawDataWireLines = [];
            unstuffedLines = [];
            sendLines(354, "End data with <CR><LF>.<CR><LF>");
            continue;
          }

          if (upper === "QUIT") {
            session.quitReceived = true;
            sendLines(221, "2.0.0 Bye");
            sock.end();
            continue;
          }

          sendLines(500, "5.5.1 Unrecognized command");
        }
      };

      targetSocket.on("data", onData);
    };

    bindReader(sock);
    if (stallOnStep !== "GREETING") {
      sendLines(220, "mock.amadeus.local ESMTP ready");
    }
  }

  const server = directTls
    ? tls.createServer(tlsCreds, (tlsSock) => attachSession(tlsSock, true))
    : net.createServer((rawSock) => attachSession(rawSock, false));

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    port,
    sessions,
    async close() {
      for (const s of openSockets) {
        try {
          s.destroy();
        } catch {}
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test("email validation & normalization: strict RFC/practical checks and loopback detection", () => {
  assert.equal(normalizeEmailAddress("  Kurisu.Makise+Lab@Amadeus.ORG \n"), "kurisu.makise+lab@amadeus.org");
  assert.equal(normalizeEmailAddress(null), "");
  assert.equal(normalizeEmailAddress(undefined), "");

  const validAddresses = [
    "kurisu@amadeus.org",
    "user.name+tag_01@sub-domain.example.co.uk",
    "a@b.cd",
    "admin@почта.xn--p1ai".replace("почта", "mail"),
    `${"a".repeat(64)}@example.com`,
  ];
  for (const addr of validAddresses) {
    assert.equal(isValidEmailAddress(addr), true, `Expected valid: ${addr}`);
  }

  const invalidAddresses = [
    "",
    "plainaddress",
    "@example.com",
    "user@",
    "user@localhost",
    "user@127.0.0.1",
    "user@.example.com",
    "user@example..com",
    "user@-example.com",
    "user@example-.com",
    "user@example.c",
    ".user@example.com",
    "user.@example.com",
    "us..er@example.com",
    "user name@example.com",
    " user@example.com",
    "user@example.com ",
    "user@example.com\r\n",
    "user@example.com\nBcc:evil@attacker.org",
    "user\0@example.com",
    "<user@example.com>",
    '"user"@example.com',
    "o'connor@example.com",
    "a`b@example.com",
    "a@b@example.com",
    `${"a".repeat(65)}@example.com`,
    `a@${"b".repeat(62)}.${"c".repeat(62)}.${"d".repeat(62)}.${"e".repeat(62)}.com`,
  ];
  for (const addr of invalidAddresses) {
    assert.equal(isValidEmailAddress(addr), false, `Expected invalid: ${JSON.stringify(addr)}`);
  }

  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("127.0.1.5"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("192.168.1.1"), false);
  assert.equal(isLoopbackHost("smtp.example.com"), false);
});

test("email config helpers: normalizeEmailConfig, secret retention/clearing, maskEmailConfig, isEmailDeliveryConfigured", () => {
  const defaultCfg = normalizeEmailConfig(null);
  assert.equal(defaultCfg.mode, "disabled");
  assert.equal(isEmailDeliveryConfigured(defaultCfg), false);

  const smtpCfg = normalizeEmailConfig({
    mode: "smtp",
    host: "SMTP.Example.com",
    port: 587,
    secure: false,
    user: "mailer",
    pass: "SuperSecretPass99",
    from: "  NoReply@Example.com ",
    fromName: "Amadeus",
    timeoutMs: 12000,
  });
  assert.equal(smtpCfg.host, "smtp.example.com");
  assert.equal(smtpCfg.from, "noreply@example.com");
  assert.equal(smtpCfg.starttls, true);
  assert.equal(isEmailDeliveryConfigured(smtpCfg), true);

  const maskedSmtp = maskEmailConfig(smtpCfg);
  assert.equal("pass" in maskedSmtp, false);
  assert.equal("apiKey" in maskedSmtp, false);
  assert.equal(maskedSmtp.hasPass, true);
  assert.equal(maskedSmtp.hasApiKey, false);
  assert.ok(maskedSmtp.passMasked.startsWith("***"));
  assert.equal(JSON.stringify(maskedSmtp).includes("SuperSecretPass99"), false);

  // Preserve secret when pass is empty, "***", or echoes masked hint
  const updatedEmpty = normalizeEmailConfig(
    { mode: "smtp", host: "smtp.example.com", port: 587, from: "noreply@example.com", pass: "" },
    smtpCfg
  );
  assert.equal(updatedEmpty.pass, "SuperSecretPass99");

  const updatedStars = normalizeEmailConfig(
    { mode: "smtp", host: "smtp.example.com", port: 587, from: "noreply@example.com", pass: "***" },
    smtpCfg
  );
  assert.equal(updatedStars.pass, "SuperSecretPass99");

  const updatedEchoHint = normalizeEmailConfig(
    {
      mode: "smtp",
      host: "smtp.example.com",
      port: 587,
      from: "noreply@example.com",
      pass: maskedSmtp.passMasked,
    },
    smtpCfg
  );
  assert.equal(updatedEchoHint.pass, "SuperSecretPass99");

  // Clear secret via clearSecret: true or keepSecret: false
  const clearedByFlag = normalizeEmailConfig(
    { mode: "smtp", host: "smtp.example.com", port: 587, from: "noreply@example.com", pass: "***", clearSecret: true },
    smtpCfg
  );
  assert.equal(clearedByFlag.pass, "");

  const clearedByKeepFalse = normalizeEmailConfig(
    { mode: "smtp", host: "smtp.example.com", port: 587, from: "noreply@example.com", pass: "", keepSecret: false },
    smtpCfg
  );
  assert.equal(clearedByKeepFalse.pass, "");

  // HTTP config secret masking & retention
  const httpCfg = normalizeEmailConfig({
    mode: "http",
    apiUrl: "https://api.resend.com/emails",
    apiKey: "re_live_1234567890abcdef",
    from: "auth@amadeus.org",
    fromName: "Amadeus",
  });
  assert.equal(isEmailDeliveryConfigured(httpCfg), true);
  const maskedHttp = maskEmailConfig(httpCfg);
  assert.equal("apiKey" in maskedHttp, false);
  assert.equal(maskedHttp.hasApiKey, true);
  assert.equal(maskedHttp.apiKeyMasked, "re_***ef");
  assert.equal(JSON.stringify(maskedHttp).includes("1234567890abcd"), false);

  const retainedHttp = normalizeEmailConfig(
    { mode: "http", apiUrl: "https://api.resend.com/emails", apiKey: "***", from: "auth@amadeus.org" },
    httpCfg
  );
  assert.equal(retainedHttp.apiKey, "re_live_1234567890abcdef");
});

test("SMTP mock server: multiline EHLO, AUTH PLAIN, Base64 UTF-8 Cyrillic subject & login code body, QUIT", async (t) => {
  const srv = await startMockSmtpServer({
    plainEhloAuth: ["PLAIN", "LOGIN"],
    expectedUser: "kurisu",
    expectedPass: "amadeus-secret",
  });
  t.after(() => srv.close());

  const cfg = normalizeEmailConfig({
    mode: "smtp",
    host: "127.0.0.1",
    port: srv.port,
    secure: false,
    starttls: false,
    allowPlainLocal: true,
    user: "kurisu",
    pass: "amadeus-secret",
    from: "auth@amadeus.org",
    fromName: "Курису",
  });

  const res = await sendLoginCodeEmail(cfg, {
    to: "Okabe@Lab.org",
    code: "ABCD-2345",
    handle: "@okarin",
    coreOrigin: "https://amadeus.example.org",
    ttlMinutes: 15,
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, "smtp");
  assert.equal(res.to, "okabe@lab.org");
  assert.equal(srv.sessions.length, 1);

  const sess = srv.sessions[0];
  assert.equal(sess.ehloCount, 1);
  assert.equal(sess.authenticatedMechanism, "PLAIN");
  assert.equal(sess.authenticatedUser, "kurisu");
  assert.equal(sess.mailFrom, "<auth@amadeus.org>");
  assert.deepEqual(sess.rcptTo, ["<okabe@lab.org>"]);
  assert.equal(sess.quitReceived, true);

  const parsed = parseReceivedMime(sess.unstuffedData);
  assert.equal(parsed.headers.get("mime-version"), "1.0");
  assert.equal(parsed.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(parsed.headers.get("content-transfer-encoding"), "base64");
  assert.ok(parsed.headers.get("message-id")?.endsWith("@amadeus.org>"));
  assert.ok(parsed.headers.get("date"));

  // Cyrillic display name & subject encoded as RFC 2047 UTF-8 Base64
  const fromHeader = parsed.headers.get("from") || "";
  assert.ok(fromHeader.includes("=?UTF-8?B?"));
  assert.equal(decodeRfc2047Utf8Base64(fromHeader), "Курису");

  const decodedSubject = decodeRfc2047Utf8Base64(parsed.headers.get("subject") || "");
  assert.equal(decodedSubject, "код входа в Amadeus");

  const decodedBody = Buffer.from(parsed.rawBody.replace(/\s+/g, ""), "base64").toString("utf8");
  assert.ok(decodedBody.includes("ABCD-2345"));
  assert.ok(decodedBody.includes("@okarin"));
  assert.ok(decodedBody.includes("https://amadeus.example.org"));
  assert.ok(decodedBody.includes("15 мин."));
});

test("SMTP mock server: fallback to AUTH LOGIN when server advertises only LOGIN + templates", async (t) => {
  const srv = await startMockSmtpServer({
    plainEhloAuth: ["LOGIN"],
    expectedUser: "login-only-user",
    expectedPass: "login-only-pass",
  });
  t.after(() => srv.close());

  const cfg = {
    mode: "smtp",
    host: "127.0.0.1",
    port: srv.port,
    secure: false,
    starttls: false,
    allowPlainLocal: true,
    user: "login-only-user",
    pass: "login-only-pass",
    from: "noreply@amadeus.org",
    fromName: "Amadeus",
  };

  await sendTestEmail(cfg, { to: "admin@amadeus.org", coreOrigin: "https://core.amadeus.org" });
  await sendAuthNoticeEmail(cfg, {
    to: "admin@amadeus.org",
    handle: "@admin",
    notice: "выполнен вход с нового устройства.",
    coreOrigin: "https://core.amadeus.org",
  });

  assert.equal(srv.sessions.length, 2);
  assert.equal(srv.sessions[0].authenticatedMechanism, "LOGIN");
  assert.equal(srv.sessions[0].authenticatedUser, "login-only-user");

  const testMail = parseReceivedMime(srv.sessions[0].unstuffedData);
  assert.equal(decodeRfc2047Utf8Base64(testMail.headers.get("subject")), "проверка почты Amadeus");
  const testBody = Buffer.from(testMail.rawBody.replace(/\s+/g, ""), "base64").toString("utf8");
  assert.ok(testBody.includes("тестовое письмо Amadeus."));
  assert.ok(testBody.includes("режим: smtp"));

  const noticeMail = parseReceivedMime(srv.sessions[1].unstuffedData);
  assert.equal(decodeRfc2047Utf8Base64(noticeMail.headers.get("subject")), "уведомление Amadeus");
  const noticeBody = Buffer.from(noticeMail.rawBody.replace(/\s+/g, ""), "base64").toString("utf8");
  assert.ok(noticeBody.includes("выполнен вход с нового устройства."));
});

test("SMTP mock server: RFC 5321 dot-stuffing over TCP DATA (leading dots & lone dot line)", async (t) => {
  // Direct unit check on dotStuffSmtpData
  const unitStuffed = dotStuffSmtpData("Header: 1\r\n\r\nnormal\r\n.leading\r\n.\r\n..double\r\nend");
  assert.equal(
    unitStuffed,
    "Header: 1\r\n\r\nnormal\r\n..leading\r\n..\r\n...double\r\nend\r\n.\r\n"
  );

  // Full TCP wire check with 8bit body containing lone "." and ".commands" so wire dot-stuffing prevents premature DATA termination
  const srv = await startMockSmtpServer({ plainEhloAuth: [] });
  t.after(() => srv.close());

  const cfg = {
    mode: "smtp",
    host: "127.0.0.1",
    port: srv.port,
    secure: false,
    starttls: false,
    allowPlainLocal: true,
    from: "noreply@amadeus.org",
  };

  const trickyText = [
    "первая строка",
    ".строка с точкой",
    ".",
    "..две точки",
    "финальная строка после одиночной точки",
  ].join("\n");

  await sendEmailMessage(
    cfg,
    {
      to: "dot@amadeus.org",
      subject: "проверка dot-stuffing и длинной кириллической темы письма для теста переноса слов RFC 2047",
      text: trickyText,
    },
    { bodyEncoding: "8bit" }
  );

  const sess = srv.sessions[0];
  // Verify actual wire lines inside DATA had doubled leading dots
  assert.ok(sess.rawWireDataLines.includes("..строка с точкой"));
  assert.ok(sess.rawWireDataLines.includes(".."));
  assert.ok(sess.rawWireDataLines.includes("...две точки"));

  // And after server un-stuffing, full body including the line after lone "." arrived intact
  const parsed = parseReceivedMime(sess.unstuffedData);
  assert.equal(
    decodeRfc2047Utf8Base64(parsed.headers.get("subject")),
    "проверка dot-stuffing и длинной кириллической темы письма для теста переноса слов RFC 2047"
  );
  assert.equal(parsed.rawBody, trickyText.replace(/\n/g, "\r\n"));
});

test("SMTP mock server: errors (535 auth failure, 550 recipient rejected, 554 data rejected) and socket timeouts", async (t) => {
  // 1. 535 bad password
  const authSrv = await startMockSmtpServer({
    expectedUser: "kurisu",
    expectedPass: "right-password",
  });
  t.after(() => authSrv.close());

  await assert.rejects(
    () =>
      sendTestEmail({
        mode: "smtp",
        host: "127.0.0.1",
        port: authSrv.port,
        secure: false,
        starttls: false,
        allowPlainLocal: true,
        user: "kurisu",
        pass: "wrong-password",
        from: "noreply@amadeus.org",
      }, { to: "user@amadeus.org" }),
    (err) => err.code === "EMAIL_SMTP_AUTH_FAILED" && err.smtpCode === 535
  );

  // 2. 550 RCPT rejected
  const rcptSrv = await startMockSmtpServer({ plainEhloAuth: [], rejectRcptCode: 550 });
  t.after(() => rcptSrv.close());

  await assert.rejects(
    () =>
      sendTestEmail({
        mode: "smtp",
        host: "127.0.0.1",
        port: rcptSrv.port,
        secure: false,
        starttls: false,
        allowPlainLocal: true,
        from: "noreply@amadeus.org",
      }, { to: "unknown@amadeus.org" }),
    (err) => err.code === "EMAIL_SMTP_REJECTED" && err.smtpCode === 550
  );

  // 3. 554 DATA rejected
  const dataSrv = await startMockSmtpServer({ plainEhloAuth: [], rejectDataEndCode: 554 });
  t.after(() => dataSrv.close());

  await assert.rejects(
    () =>
      sendTestEmail({
        mode: "smtp",
        host: "127.0.0.1",
        port: dataSrv.port,
        secure: false,
        starttls: false,
        allowPlainLocal: true,
        from: "noreply@amadeus.org",
      }, { to: "user@amadeus.org" }),
    (err) => err.code === "EMAIL_SMTP_REJECTED" && err.smtpCode === 554
  );

  // 4. Timeout on stalled server
  const stallSrv = await startMockSmtpServer({ stallOnStep: "EHLO" });
  t.after(() => stallSrv.close());

  await assert.rejects(
    () =>
      sendTestEmail({
        mode: "smtp",
        host: "127.0.0.1",
        port: stallSrv.port,
        secure: false,
        starttls: false,
        allowPlainLocal: true,
        from: "noreply@amadeus.org",
        timeoutMs: 80,
      }, { to: "user@amadeus.org" }),
    (err) => err.code === "ETIMEDOUT"
  );
});

test("SMTP TLS/STARTTLS & cleartext ban: direct TLS, STARTTLS socket upgrade, untrusted cert rejection, and non-loopback cleartext ban", async (t) => {
  // 1. Direct TLS (secure: true)
  const directTlsSrv = await startMockSmtpServer({
    directTls: true,
    tlsEhloAuth: ["PLAIN"],
    expectedUser: "tls-user",
    expectedPass: "tls-pass",
  });
  t.after(() => directTlsSrv.close());

  const directRes = await sendLoginCodeEmail(
    {
      mode: "smtp",
      host: "localhost",
      port: directTlsSrv.port,
      secure: true,
      user: "tls-user",
      pass: "tls-pass",
      from: "secure@amadeus.org",
    },
    { to: "user@amadeus.org", code: "TLS4-6500" },
    { tlsOptions: { ca: [TEST_TLS.cert] } }
  );
  assert.equal(directRes.ok, true);
  assert.equal(directTlsSrv.sessions[0].upgradedToTls, true);

  // Without trusted CA, strict TLS verification must reject self-signed cert
  await assert.rejects(
    () =>
      sendLoginCodeEmail(
        {
          mode: "smtp",
          host: "localhost",
          port: directTlsSrv.port,
          secure: true,
          user: "tls-user",
          pass: "tls-pass",
          from: "secure@amadeus.org",
        },
        { to: "user@amadeus.org", code: "FAIL-CERT" }
      ),
    (err) => Boolean(err)
  );

  // 2. STARTTLS upgrade (plain EHLO has no AUTH, post-STARTTLS EHLO advertises AUTH PLAIN)
  const startTlsSrv = await startMockSmtpServer({
    directTls: false,
    advertiseStartTls: true,
    plainEhloAuth: [],
    tlsEhloAuth: ["PLAIN"],
    expectedUser: "starttls-user",
    expectedPass: "starttls-pass",
  });
  t.after(() => startTlsSrv.close());

  const startTlsRes = await sendLoginCodeEmail(
    {
      mode: "smtp",
      host: "localhost",
      port: startTlsSrv.port,
      secure: false,
      starttls: true,
      allowPlainLocal: false,
      user: "starttls-user",
      pass: "starttls-pass",
      from: "secure@amadeus.org",
    },
    { to: "user@amadeus.org", code: "STLS-5870" },
    { tlsOptions: { ca: [TEST_TLS.cert] } }
  );
  assert.equal(startTlsRes.ok, true);
  assert.equal(startTlsSrv.sessions[0].upgradedToTls, true);
  assert.equal(startTlsSrv.sessions[0].ehloCount, 2);
  assert.equal(startTlsSrv.sessions[0].authenticatedMechanism, "PLAIN");

  // 3. Server does NOT support STARTTLS when allowPlainLocal is false -> must refuse to send credentials/code in cleartext
  const noTlsSrv = await startMockSmtpServer({
    directTls: false,
    advertiseStartTls: false,
    plainEhloAuth: ["PLAIN"],
  });
  t.after(() => noTlsSrv.close());

  await assert.rejects(
    () =>
      sendLoginCodeEmail(
        {
          mode: "smtp",
          host: "127.0.0.1",
          port: noTlsSrv.port,
          secure: false,
          starttls: true,
          allowPlainLocal: false,
          user: "kurisu",
          pass: "amadeus-secret",
          from: "secure@amadeus.org",
        },
        { to: "user@amadeus.org", code: "NOPE-0000" }
      ),
    (err) => err.code === "EMAIL_TLS_REQUIRED"
  );
  assert.equal(noTlsSrv.sessions[0].authenticatedUser, null);

  // 4. External non-loopback host forbids cleartext even if allowPlainLocal: true
  assert.throws(
    () =>
      normalizeEmailConfig({
        mode: "smtp",
        host: "smtp.external-mail.org",
        port: 587,
        secure: false,
        starttls: false,
        allowPlainLocal: true,
        from: "auth@amadeus.org",
      }),
    (err) => err.code === "EMAIL_TLS_REQUIRED"
  );

  await assert.rejects(
    () =>
      sendLoginCodeEmail(
        {
          mode: "smtp",
          host: "smtp.external-mail.org",
          port: 587,
          secure: false,
          starttls: false,
          allowPlainLocal: true,
          from: "auth@amadeus.org",
        },
        { to: "user@amadeus.org", code: "1234-5678" }
      ),
    (err) => err.code === "EMAIL_TLS_REQUIRED"
  );
});

test("HTTP mode: Resend-compatible POST payload, Authorization Bearer header, 4xx/5xx errors, and HTTPS enforcement", async () => {
  const calls = [];
  const mockFetchOk = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ id: "re_msg_42" });
      },
    };
  };

  const cfg = normalizeEmailConfig({
    mode: "http",
    apiUrl: "https://api.resend.com/emails",
    apiKey: "re_test_secret_token_12345",
    from: "Auth@Amadeus.org",
    fromName: "Amadeus",
  });

  const res = await sendLoginCodeEmail(
    cfg,
    {
      to: "User@Example.com",
      code: "HTTP-9999",
      handle: "@user",
    },
    { fetchImpl: mockFetchOk }
  );

  assert.equal(res.ok, true);
  assert.equal(res.mode, "http");
  assert.equal(res.id, "re_msg_42");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.headers.Authorization, "Bearer re_test_secret_token_12345");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");

  const sentPayload = JSON.parse(calls[0].init.body);
  assert.equal(sentPayload.from, "Amadeus <auth@amadeus.org>");
  assert.deepEqual(sentPayload.to, ["user@example.com"]);
  assert.equal(sentPayload.subject, "код входа в Amadeus");
  assert.ok(sentPayload.text.includes("HTTP-9999"));

  // Local loopback http://127.0.0.1 is allowed without apiKey
  const localHttpRes = await sendTestEmail(
    {
      mode: "http",
      apiUrl: "http://127.0.0.1:18080/webhook/email",
      apiKey: "",
      from: "auth@amadeus.org",
    },
    { to: "dev@example.com" },
    { fetchImpl: mockFetchOk }
  );
  assert.equal(localHttpRes.ok, true);
  assert.equal("Authorization" in calls[1].init.headers, false);
  assert.equal(JSON.parse(calls[1].init.body).from, "auth@amadeus.org");

  // Non-HTTPS external apiUrl is rejected
  assert.throws(
    () =>
      normalizeEmailConfig({
        mode: "http",
        apiUrl: "http://api.resend.com/emails",
        apiKey: "re_key",
        from: "auth@amadeus.org",
      }),
    (err) => err.code === "EMAIL_HTTPS_REQUIRED"
  );

  await assert.rejects(
    () =>
      sendTestEmail(
        {
          mode: "http",
          apiUrl: "http://api.resend.com/emails",
          apiKey: "re_key",
          from: "auth@amadeus.org",
        },
        { to: "dev@example.com" },
        { fetchImpl: mockFetchOk }
      ),
    (err) => err.code === "EMAIL_HTTPS_REQUIRED"
  );

  // Upstream 4xx / 5xx errors
  for (const upstreamStatus of [401, 422, 503]) {
    const mockFetchErr = async () => ({
      ok: false,
      status: upstreamStatus,
      async text() {
        return JSON.stringify({ message: `Upstream failure ${upstreamStatus}` });
      },
    });
    await assert.rejects(
      () =>
        sendTestEmail(cfg, { to: "user@example.com" }, { fetchImpl: mockFetchErr }),
      (err) =>
        err.code === "EMAIL_HTTP_UPSTREAM" &&
        err.upstreamStatus === upstreamStatus &&
        err.message.includes(`Upstream failure ${upstreamStatus}`)
    );
  }

  // HTTP timeout via AbortSignal
  const stalledFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      });
    });
  await assert.rejects(
    () =>
      sendTestEmail(
        { ...cfg, timeoutMs: 60 },
        { to: "user@example.com" },
        { fetchImpl: stalledFetch }
      ),
    (err) => err.code === "ETIMEDOUT"
  );

  // Disabled mode rejects cleanly with EMAIL_DISABLED
  await assert.rejects(
    () => sendTestEmail({ mode: "disabled" }, { to: "user@example.com" }),
    (err) => err.code === "EMAIL_DISABLED"
  );
});

test("CRLF / NUL header injection protection across all header and config fields", async () => {
  const validHttpCfg = {
    mode: "http",
    apiUrl: "https://api.resend.com/emails",
    apiKey: "re_clean_key",
    from: "auth@amadeus.org",
    fromName: "Amadeus",
  };
  let fetchCalled = false;
  const failIfCalledFetch = async () => {
    fetchCalled = true;
    throw new Error("fetchImpl must never be called on header injection inputs");
  };

  const injectionPayloads = [
    { label: "to CRLF Bcc", cfg: validHttpCfg, msg: { to: "victim@example.com\r\nBcc: evil@attacker.org", subject: "ok", text: "hi" } },
    { label: "to trailing CRLF", cfg: validHttpCfg, msg: { to: "victim@example.com\r\n", subject: "ok", text: "hi" } },
    { label: "from CRLF", cfg: { ...validHttpCfg, from: "auth@amadeus.org\r\nBcc: evil@attacker.org" }, msg: { to: "u@example.com", subject: "ok", text: "hi" } },
    { label: "fromName LF", cfg: { ...validHttpCfg, fromName: "Amadeus\nBcc: evil@attacker.org" }, msg: { to: "u@example.com", subject: "ok", text: "hi" } },
    { label: "fromName NUL", cfg: { ...validHttpCfg, fromName: "Amadeus\0Evil" }, msg: { to: "u@example.com", subject: "ok", text: "hi" } },
    { label: "subject CRLF", cfg: validHttpCfg, msg: { to: "u@example.com", subject: "Код\r\nBcc: evil@attacker.org", text: "hi" } },
    { label: "apiKey CRLF", cfg: { ...validHttpCfg, apiKey: "re_key\r\nX-Evil: 1" }, msg: { to: "u@example.com", subject: "ok", text: "hi" } },
    { label: "apiKey trailing CRLF", cfg: { ...validHttpCfg, apiKey: "re_key\r\n" }, msg: { to: "u@example.com", subject: "ok", text: "hi" } },
    {
      label: "smtp user trailing CRLF",
      cfg: {
        mode: "smtp",
        host: "127.0.0.1",
        port: 2525,
        secure: false,
        starttls: false,
        allowPlainLocal: true,
        user: "admin\r\n",
        pass: "secret",
        from: "auth@amadeus.org",
      },
      msg: { to: "u@example.com", subject: "ok", text: "hi" },
    },
  ];

  for (const item of injectionPayloads) {
    await assert.rejects(
      () => sendEmailMessage(item.cfg, item.msg, { fetchImpl: failIfCalledFetch }),
      (err) => err.code === "EMAIL_HEADER_INJECTION",
      `Expected EMAIL_HEADER_INJECTION for ${item.label}`
    );
  }
  assert.equal(fetchCalled, false);

  assert.throws(
    () => encodeMimeHeaderUtf8("Тема\r\nX-Injected: yes"),
    (err) => err.code === "EMAIL_HEADER_INJECTION"
  );
  assert.throws(
    () =>
      buildMimeEmail({
        from: "auth@amadeus.org",
        fromName: "Amadeus\r\nX-Injected: 1",
        to: "user@example.com",
        subject: "Тест",
        text: "Тело",
      }),
    (err) => err.code === "EMAIL_HEADER_INJECTION"
  );
  assert.throws(
    () =>
      normalizeEmailConfig({
        mode: "smtp",
        host: "smtp.example.com\r\nRSET",
        from: "auth@amadeus.org",
      }),
    (err) => err.code === "EMAIL_HEADER_INJECTION"
  );
});
