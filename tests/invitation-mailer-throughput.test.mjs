import assert from "node:assert/strict";
import { constants, generateKeyPairSync, publicEncrypt } from "node:crypto";
import {
  chmod,
  mkdtemp,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { rootCertificates } from "node:tls";

import {
  START_WINDOW_MS,
  mapBounded,
  startWindow,
} from "../services/invitation-mailer/dist/bounded-concurrency.js";
import { loadInvitationMailerConfig } from "../services/invitation-mailer/dist/config.js";
import {
  shutdownMailer,
  startPollLoop,
} from "../services/invitation-mailer/dist/lifecycle.js";
import { NotificationMailerProcessor } from "../services/invitation-mailer/dist/notification-processor.js";
import { InvitationMailerProcessor } from "../services/invitation-mailer/dist/processor.js";
import {
  HttpsTransactionalEmailProvider,
  SmtpTransactionalEmailProvider,
  decryptInvitationToken,
  invitationDeliverySecretsReady,
} from "../services/invitation-mailer/dist/provider.js";
import {
  MailerSecretError,
  SidecarMailerSecretResolver,
} from "../services/invitation-mailer/dist/secrets.js";

const nodemailer = createRequire(
  new URL("../services/invitation-mailer/package.json", import.meta.url),
)("nodemailer");

const tenantId = "11111111-1111-4111-8111-111111111111";
const workerId = "22222222-2222-4222-8222-222222222222";
const providerReference = "secret://platform/email/provider";
const keyReference = "secret://platform/invitations/v1";
const sender = ["sender-0001", "example.home.arpa"].join("@");
const recipient = ["recipient-0001", "example.home.arpa"].join("@");
const pool = { maxConnections: 5, maxMessages: 100 };
const privateKeyReferences = new Map([["v1", keyReference]]);

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pemOf = (key) => key.export({ type: "pkcs8", format: "pem" }).toString();
const privateKeyPem = pemOf(keys.privateKey);
const encryptedToken = (publicKey = keys.publicKey) =>
  publicEncrypt(
    {
      key: publicKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    Buffer.from(JSON.stringify({ token: "C".repeat(43) }), "utf8"),
  );
const ciphertext = encryptedToken();

const idOf = (index) =>
  `33333333-3333-4333-8333-${String(index).padStart(12, "0")}`;
const email = (index = 1) => ({
  recipient,
  sender,
  templateId: "invite-v1",
  acceptanceUrl: "https://portal.example.com/invitations/accept#token=opaque",
  idempotencyKey: `job-${index}`,
  deliveryId: idOf(index),
});
const invitationJobs = (count) =>
  Array.from({ length: count }, (_, index) => ({
    id: idOf(index),
    tenant_id: tenantId,
    invitation_id: idOf(index),
    action: "INVITE",
    recipient_email: recipient,
    token_ciphertext: ciphertext,
    token_key_version: "v1",
    idempotency_key: `job-${index}`,
    attempts: 1,
    fencing_token: "1",
  }));
const alertJobs = (count) =>
  Array.from({ length: count }, (_, index) => ({
    id: idOf(index),
    tenant_id: tenantId,
    attempts: 1,
    fencing_token: "1",
    recipient_email: recipient,
    workspace_name: "Fixture",
    kind: "not-a-kind",
    params: {},
    occurrences: 1,
  }));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** Replaces the sidecar with `answer(reference)` and records what was asked. */
function sidecar(t, answer) {
  const reads = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { reference } = JSON.parse(init.body);
    reads.push(reference);
    const value = await answer(reference);
    return value instanceof Response ? value : Response.json(value);
  });
  return reads;
}

function cachingSecrets(options = {}) {
  return new SidecarMailerSecretResolver(
    new URL("https://secrets.internal"),
    "read-only-sidecar-token",
    { cacheTtlMs: 30_000, now: () => 0, ...options },
  );
}

/** Counts transports; `send(message, options)` may replace the accepted delivery. */
function fakeMailers(send) {
  const stats = {
    created: [],
    closed: [],
    inFlight: 0,
    maxInFlight: 0,
    sent: 0,
  };
  stats.factory = (options) => {
    stats.created.push(options);
    const closed = () => stats.closed.includes(options);
    return {
      verify: async () => send?.(undefined, options),
      sendMail: async (message) => {
        assert.equal(closed(), false, "a closed transport must not send");
        stats.inFlight += 1;
        stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        try {
          await nextTurn();
          await send?.(message, options);
          assert.equal(closed(), false, "closed while an email was in flight");
          stats.sent += 1;
          return { accepted: [message.to], messageId: message.messageId };
        } finally {
          stats.inFlight -= 1;
        }
      },
      close: () => stats.closed.push(options),
    };
  };
  return stats;
}

function smtpProvider(secrets, stats, options = {}) {
  return new SmtpTransactionalEmailProvider(
    new URL("smtp://example.home.arpa:587"),
    providerReference,
    secrets,
    sender,
    { mailerFactory: stats.factory, pool, ...options },
  );
}

async function caDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "invitation-throughput-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caFile = join(directory, "ca.pem");
  await writeFile(caFile, rootCertificates[0]);
  return { directory, caFile };
}

const processorConfig = {
  workerId,
  batchSize: 50,
  concurrency: 5,
  maxAttempts: 8,
  privateKeyReferences,
  portalOrigin: "https://portal.example.com",
  sender,
  templateId: "invite-v1",
};
const errorCode = (code) => (error) => error.code === code;
const refusedLogin = () =>
  Object.assign(new Error("refused"), {
    code: "EAUTH",
    command: "AUTH PLAIN",
    responseCode: 535,
  });

test("throughput settings have safe defaults and reject values outside their bounds", () => {
  const load = (extra = {}) =>
    loadInvitationMailerConfig({
      INVITATION_MAILER_DATABASE_URL:
        "postgresql://fixture:placeholder@db.example.test:5432/example_db",
      SECRET_SIDECAR_URL: "https://secrets.internal",
      SECRET_SIDECAR_TOKEN: "read-only-sidecar-token",
      INVITATION_TOKEN_PRIVATE_KEY_REFERENCES_JSON: JSON.stringify({
        v1: keyReference,
      }),
      INVITATION_EMAIL_PROVIDER_URL: "smtp://example.home.arpa:587",
      INVITATION_EMAIL_PROVIDER_SECRET_REFERENCE: providerReference,
      INVITATION_EMAIL_FROM: sender,
      INVITATION_EMAIL_TEMPLATE_ID: "invite-v1",
      PORTAL_PUBLIC_ORIGIN: "https://portal.example.com",
      WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST: "*",
      ...extra,
    });
  for (const [name, field, fallback, minimum, maximum] of [
    ["INVITATION_MAILER_CONCURRENCY", "concurrency", 5, 1, 20],
    ["SMTP_MAX_CONNECTIONS", "smtpMaxConnections", 5, 1, 20],
    ["SMTP_MAX_MESSAGES", "smtpMaxMessages", 100, 1, 1_000],
    [
      "INVITATION_MAILER_SECRET_CACHE_TTL_MS",
      "secretCacheTtlMs",
      30_000,
      0,
      300_000,
    ],
  ]) {
    assert.equal(load()[field], fallback);
    assert.equal(load({ [name]: String(minimum) })[field], minimum);
    assert.equal(load({ [name]: String(maximum) })[field], maximum);
    for (const invalid of [minimum - 1, maximum + 1, 1.5, "many"]) {
      assert.throws(
        () => load({ [name]: String(invalid) }),
        new RegExp(`${name} must be an integer`, "u"),
      );
    }
  }
});

test("a 50-email batch uses one transport, five sends at a time and two secret reads", async (t) => {
  const { caFile } = await caDirectory(t);
  const reads = sidecar(t, (reference) =>
    reference === providerReference
      ? { apiKey: "smtp-secret-sentinel" }
      : { keyVersion: "v1", privateKeyPem },
  );
  const secrets = cachingSecrets();
  const fiveAtOnce = deferred();
  const stats = fakeMailers(async () => {
    if (stats.inFlight === 5) fiveAtOnce.resolve();
    await fiveAtOnce.promise;
  });
  const provider = smtpProvider(secrets, stats, { caFile });
  const completed = [];
  const processor = new InvitationMailerProcessor(
    processorConfig,
    {
      claim: async (_worker, size) => invitationJobs(size),
      complete: async (job) => {
        completed.push(job.id);
        return true;
      },
      fail: async () => assert.fail("no email may fail"),
    },
    secrets,
    provider,
  );
  assert.deepEqual(await processor.drainOnce(), {
    claimed: 50,
    sent: 50,
    retrying: 0,
    terminal: 0,
    stale: 0,
  });
  assert.equal(new Set(completed).size, 50);
  assert.equal(stats.created.length, 1);
  assert.equal(stats.maxInFlight, 5);
  assert.deepEqual(reads.sort(), [providerReference, keyReference]);
  const [options] = stats.created;
  assert.equal(options.pool, true);
  assert.equal(options.maxConnections, 5);
  assert.equal(options.maxMessages, 100);
  assert.equal(options.requireTLS, true);
  assert.equal(options.tls.rejectUnauthorized, true);
  assert.equal(options.tls.ca, rootCertificates[0]);

  assert.equal(stats.closed.length, 0);
  provider.close();
  provider.close();
  assert.equal(stats.closed.length, 1);
  await assert.rejects(
    () => provider.send(email()),
    errorCode("EMAIL_PROVIDER_CLOSED"),
  );
  assert.equal(stats.created.length, 1);
});

test("a changed CA file, password or username replaces the pool, and an unchanged one keeps it", async (t) => {
  const { directory, caFile } = await caDirectory(t);
  let now = 0;
  let password = "smtp-secret-one";
  let smtpUsername = sender;
  sidecar(t, () => ({ apiKey: password, smtpUsername }));
  const stats = fakeMailers();
  const provider = smtpProvider(cachingSecrets({ now: () => now }), stats, {
    caFile,
  });
  await provider.send(email(1));
  await provider.send(email(2));
  assert.equal(stats.created.length, 1);

  const replacement = join(directory, "next.pem");
  await writeFile(replacement, rootCertificates[1]);
  await rename(replacement, caFile);
  await provider.send(email(3));
  assert.equal(stats.created.length, 2);
  assert.deepEqual(stats.closed, [stats.created[0]]);
  assert.equal(stats.created[1].tls.ca, rootCertificates[1]);

  password = "smtp-secret-two";
  now = 29_999;
  await provider.send(email(4));
  assert.equal(stats.created.length, 2);
  now = 30_000;
  await provider.send(email(5));
  assert.equal(stats.created.length, 3);
  assert.deepEqual(stats.closed, stats.created.slice(0, 2));
  assert.equal(stats.created[2].auth.pass, "smtp-secret-two");

  smtpUsername = ["login-0002", "example.home.arpa"].join("@");
  now = 60_000;
  await provider.send(email(6));
  assert.equal(stats.created.length, 4);
  assert.deepEqual(stats.closed, stats.created.slice(0, 3));
  assert.deepEqual(stats.created[3].auth, {
    user: smtpUsername,
    pass: "smtp-secret-two",
  });
  assert.equal(stats.created[3].tls.ca, rootCertificates[1]);

  // Every value was read again and is the same, so the pool stays.
  now = 90_000;
  await provider.send(email(7));
  assert.equal(stats.created.length, 4);
  assert.equal(stats.closed.length, 3);
});

test("a pool that is replaced closes only after its emails have finished", async (t) => {
  const { caFile } = await caDirectory(t);
  const gate = deferred();
  const started = deferred();
  const stats = fakeMailers(async (_message, options) => {
    if (options.tls.ca !== rootCertificates[0]) return;
    started.resolve();
    await gate.promise;
  });
  const provider = smtpProvider(
    { resolve: async () => ({ apiKey: "smtp-secret-sentinel" }) },
    stats,
    { caFile },
  );
  const slow = provider.send(email(1));
  await started.promise;
  await writeFile(caFile, rootCertificates[1]);
  await provider.send(email(2));
  assert.equal(stats.created.length, 2);
  assert.equal(stats.closed.length, 0);
  gate.resolve();
  await slow;
  assert.deepEqual(stats.closed, [stats.created[0]]);
});

test("an open pool never outlives a missing, unreadable or corrupt CA file", async (t) => {
  const { directory, caFile } = await caDirectory(t);
  const stats = fakeMailers();
  const provider = smtpProvider(
    { resolve: async () => ({ apiKey: "smtp-secret-sentinel" }) },
    stats,
    { caFile },
  );
  await provider.send(email());
  const breakCa = {
    corrupt: () => writeFile(caFile, "invalid-certificate-sentinel"),
    truncated: () => writeFile(caFile, rootCertificates[0].slice(0, 400)),
    missing: () => unlink(caFile),
    directory: () => rename(directory, `${directory}-moved`),
  };
  t.after(() => rm(`${directory}-moved`, { recursive: true, force: true }));
  // Root reads every file, so permissions prove nothing there.
  if (process.getuid?.() !== 0) {
    breakCa.unreadable = () => chmod(caFile, 0o000);
  }
  const { directory: moveAway, ...inPlace } = breakCa;
  let sent = 1;
  for (const apply of [...Object.values(inPlace), moveAway]) {
    await apply();
    for (let repeat = 0; repeat < 2; repeat += 1) {
      await assert.rejects(
        () => provider.send(email()),
        (error) =>
          error.code === "EMAIL_PROVIDER_SMTP_CA_UNAVAILABLE" &&
          error.retryable &&
          !error.message.includes(caFile),
      );
    }
    assert.equal(stats.sent, sent);
    if (apply === moveAway) break;
    await rm(caFile, { force: true });
    await writeFile(caFile, rootCertificates[0]);
    await provider.send(email());
    sent += 1;
  }
  assert.equal(stats.created.length, 1);
});

test("a refused login reads the secret again and sends once with the rotated one", async (t) => {
  let password = "smtp-secret-one";
  const reads = sidecar(t, () => ({ apiKey: password }));
  let accepted = "smtp-secret-one";
  const stats = fakeMailers((_message, options) => {
    if (options.auth.pass !== accepted) throw refusedLogin();
  });
  const provider = smtpProvider(cachingSecrets(), stats);
  await provider.send(email(1));
  password = accepted = "smtp-secret-two";
  await Promise.all([2, 3, 4].map((index) => provider.send(email(index))));
  assert.equal(stats.sent, 4);
  assert.equal(stats.created.at(-1).auth.pass, "smtp-secret-two");
  assert.equal(stats.closed.includes(stats.created[0]), true);

  password = accepted = "smtp-secret-three";
  assert.deepEqual(await provider.ready(), { ready: true });

  // The secret did not change, so the refusal is final and nothing loops.
  accepted = "smtp-secret-elsewhere";
  const [readsBefore, createdBefore] = [reads.length, stats.created.length];
  await assert.rejects(
    () => provider.send(email(5)),
    (error) =>
      error.code === "EMAIL_PROVIDER_SMTP_REJECTED" && !error.retryable,
  );
  assert.equal(reads.length, readsBefore + 1);
  assert.equal(stats.created.length, createdBefore + 1);
  assert.equal(stats.closed.length, stats.created.length);
});

test("a TLS failure or an unknown outcome is never sent again", async (t) => {
  for (const [failure, rebuilds] of [
    [{ code: "ESOCKET", cause: { code: "CERT_HAS_EXPIRED" } }, true],
    [{ code: "EMESSAGE", command: "DATA", responseCode: 535 }, true],
    [{ code: "ECONNECTION", command: "CONN" }, false],
  ]) {
    t.mock.restoreAll();
    let password = "smtp-secret-one";
    const reads = sidecar(t, () => ({ apiKey: password }));
    let calls = 0;
    const stats = fakeMailers(() => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("failed"), failure);
    });
    const provider = smtpProvider(cachingSecrets(), stats);
    const first = provider.send(email());
    password = "smtp-secret-two";
    await assert.rejects(
      first,
      (error) =>
        error.code === "EMAIL_PROVIDER_SMTP_OUTCOME_UNKNOWN" &&
        !error.retryable,
    );
    assert.equal(calls, 1);
    await provider.send(email(2));
    assert.equal(stats.created.length, rebuilds ? 2 : 1);
    assert.equal(reads.length, rebuilds ? 2 : 1);
  }
});

test("the real SMTP pool reuses a connection and never resends after message data", async (t) => {
  let connections = 0;
  let messages = 0;
  let dropAfterData = false;
  const server = createServer((socket) => {
    connections += 1;
    let data = false;
    let buffered = "";
    socket.on("error", () => {});
    socket.write("220 fixture ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffered += chunk;
      if (data) {
        if (!buffered.endsWith("\r\n.\r\n")) return;
        data = false;
        buffered = "";
        messages += 1;
        if (dropAfterData) return socket.destroy();
        return socket.write("250 accepted\r\n");
      }
      let end;
      while ((end = buffered.indexOf("\r\n")) !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        if (line.startsWith("EHLO")) {
          socket.write("250-fixture\r\n250 AUTH PLAIN\r\n");
        } else if (line.startsWith("AUTH")) socket.write("235 ok\r\n");
        else if (line === "DATA") {
          data = true;
          socket.write("354 go\r\n");
        } else if (line === "QUIT") socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const provider = smtpProvider(
    { resolve: async () => ({ apiKey: "smtp-secret-sentinel" }) },
    {
      factory: (options) =>
        nodemailer.createTransport({
          ...options,
          host: "127.0.0.1",
          port: server.address().port,
          requireTLS: false,
          ignoreTLS: true,
        }),
    },
    { pool: { maxConnections: 1, maxMessages: 100 } },
  );
  // The server closes only after its connections do.
  t.after(async () => {
    provider.close();
    await new Promise((resolve) => server.close(resolve));
  });
  await Promise.all([1, 2, 3].map((index) => provider.send(email(index))));
  assert.deepEqual({ connections, messages }, { connections: 1, messages: 3 });

  dropAfterData = true;
  await assert.rejects(
    () => provider.send(email(4)),
    (error) =>
      error.code === "EMAIL_PROVIDER_SMTP_OUTCOME_UNKNOWN" && !error.retryable,
  );
  dropAfterData = false;
  await provider.send(email(5));
  assert.deepEqual({ connections, messages }, { connections: 2, messages: 5 });
});

test("cached secrets expire, stay isolated from callers and share one request", async (t) => {
  let now = 0;
  let version = 0;
  let failing = false;
  const reads = sidecar(t, () => {
    if (failing) return new Response("down", { status: 503 });
    version += 1;
    return { value: `secret-value-${version}` };
  });
  const secrets = cachingSecrets({ now: () => now });
  const [first, second] = await Promise.all([
    secrets.resolve(providerReference),
    secrets.resolve(providerReference),
  ]);
  assert.equal(reads.length, 1);
  assert.notEqual(first, second);
  first.value = "changed-by-caller";
  assert.equal(
    (await secrets.resolve(providerReference)).value,
    "secret-value-1",
  );

  now = 29_999;
  failing = true;
  assert.equal(
    (await secrets.resolve(providerReference)).value,
    "secret-value-1",
  );
  now = 30_000;
  const unavailable = (error) =>
    error instanceof MailerSecretError &&
    error.code === "SECRET_RESOLVER_REJECTED" &&
    error.retryable;
  await assert.rejects(() => secrets.resolve(providerReference), unavailable);
  await assert.rejects(() => secrets.resolve(providerReference), unavailable);
  assert.equal(reads.length, 3);
  failing = false;
  assert.equal(
    (await secrets.resolve(providerReference)).value,
    "secret-value-2",
  );

  await assert.rejects(
    () => secrets.resolve("https://not-a-reference"),
    errorCode("SECRET_REFERENCE_INVALID"),
  );
  assert.equal(reads.length, 4);

  secrets.close();
  await assert.rejects(
    () => secrets.resolve(providerReference),
    errorCode("SECRET_RESOLVER_UNAVAILABLE"),
  );
  assert.equal(reads.length, 4);
});

test("a secret read that started before invalidation or shutdown is never cached", async (t) => {
  const answers = [deferred(), deferred(), deferred()];
  const reads = sidecar(t, () => answers[reads.length - 1].promise);
  const secrets = cachingSecrets();
  const stale = secrets.resolve(providerReference);
  secrets.invalidate(providerReference);
  const fresh = secrets.resolve(providerReference);
  assert.equal(reads.length, 2);
  answers[1].resolve({ value: "new-secret" });
  assert.equal((await fresh).value, "new-secret");
  answers[0].resolve({ value: "old-secret" });
  assert.equal((await stale).value, "old-secret");
  assert.equal((await secrets.resolve(providerReference)).value, "new-secret");
  assert.equal(reads.length, 2);

  secrets.invalidate(providerReference);
  const late = secrets.resolve(providerReference);
  secrets.close();
  answers[2].resolve({ value: "late-secret" });
  assert.equal((await late).value, "late-secret");
  assert.equal(secrets.cache.size, 0);
  assert.equal(secrets.inFlight.size, 0);
});

test("the secret cache is bounded by recent use and a zero lifetime turns it off", async (t) => {
  const reads = sidecar(t, (reference) => ({ value: reference }));
  const secrets = cachingSecrets({ maxEntries: 2 });
  const [a, b, c] = ["a", "b", "c"].map((name) => `secret://fixture/${name}`);
  for (const reference of [a, b, a, c, a, b]) await secrets.resolve(reference);
  assert.deepEqual(reads, [a, b, c, b]);

  reads.length = 0;
  const uncached = cachingSecrets({ cacheTtlMs: 0 });
  await Promise.all([uncached.resolve(a), uncached.resolve(a)]);
  await uncached.resolve(a);
  assert.equal(reads.length, 3);
});

test("refused sidecar and provider responses release their bodies", async (t) => {
  let cancelled = 0;
  const refusal = (status) =>
    new Response(new ReadableStream({ cancel: () => void (cancelled += 1) }), {
      status,
    });
  t.mock.method(globalThis, "fetch", async () => refusal(503));
  await assert.rejects(
    () => cachingSecrets().resolve(providerReference),
    errorCode("SECRET_RESOLVER_REJECTED"),
  );
  assert.equal(cancelled, 1);
  const provider = new HttpsTransactionalEmailProvider(
    new URL("https://email.internal/send"),
    providerReference,
    { resolve: async () => ({ apiKey: "provider-api-key" }) },
  );
  await assert.rejects(
    () => provider.send(email()),
    errorCode("EMAIL_PROVIDER_503"),
  );
  assert.equal(cancelled, 2);
  provider.close();
});

test("an HTTPS provider that refuses a cached key gets the rotated key once", async (t) => {
  let current = "provider-key-one";
  const secrets = {
    cached: current,
    resolve: async () => ({ apiKey: secrets.cached }),
    invalidate: () => void (secrets.cached = current),
  };
  const used = [];
  t.mock.method(globalThis, "fetch", async (_url, { headers }) => {
    used.push(headers.authorization);
    return headers.authorization === "Bearer provider-key-two"
      ? Response.json({ id: "receipt" })
      : new Response("refused", { status: 401 });
  });
  const provider = new HttpsTransactionalEmailProvider(
    new URL("https://email.internal/send"),
    providerReference,
    secrets,
  );
  await assert.rejects(
    () => provider.send(email()),
    errorCode("EMAIL_PROVIDER_401"),
  );
  assert.equal(used.length, 1);
  current = "provider-key-two";
  assert.deepEqual(await provider.send(email()), { messageId: "receipt" });
  assert.equal(used.length, 3);
});

test("a corrected private key or credential replaces the cached one at once", async (t) => {
  const next = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let pem = privateKeyPem;
  let apiKey = "short";
  const reads = sidecar(t, (reference) =>
    reference === keyReference
      ? { keyVersion: "v1", privateKeyPem: pem }
      : { apiKey },
  );
  const secrets = cachingSecrets();
  const decrypt = (value) =>
    decryptInvitationToken({
      ciphertext: value,
      keyVersion: "v1",
      privateKeyReferences,
      secrets,
    });
  assert.equal(await decrypt(ciphertext), "C".repeat(43));
  pem = pemOf(next.privateKey);
  assert.equal(await decrypt(encryptedToken(next.publicKey)), "C".repeat(43));
  await assert.rejects(
    () => decrypt(ciphertext),
    errorCode("INVITATION_DECRYPTION_FAILED"),
  );

  const provider = smtpProvider(secrets, fakeMailers());
  await assert.rejects(
    () => provider.send(email()),
    errorCode("EMAIL_PROVIDER_CREDENTIAL_INVALID"),
  );
  apiKey = "long-enough-key";
  await provider.send(email());

  const readiness = () =>
    invitationDeliverySecretsReady({
      providerSecretReference: providerReference,
      privateKeyReferences,
      secrets,
    });
  assert.equal(await readiness(), true);
  secrets.invalidate(keyReference);
  pem = "not-a-key";
  assert.equal(await readiness(), false);
  pem = privateKeyPem;
  assert.equal(await readiness(), true);
  const before = reads.length;
  assert.equal(await readiness(), true);
  assert.equal(reads.length, before);
});

test("readiness reads the credential and every private key at the same time", async () => {
  const references = new Map(
    ["v1", "v2", "v3"].map((version) => [
      version,
      `secret://platform/invitations/${version}`,
    ]),
  );
  const gate = deferred();
  const asked = [];
  const ready = invitationDeliverySecretsReady({
    providerSecretReference: providerReference,
    privateKeyReferences: references,
    secrets: {
      resolve: async (reference) => {
        asked.push(reference);
        await gate.promise;
        return reference === providerReference
          ? { apiKey: "provider-key" }
          : { privateKeyPem };
      },
    },
  });
  assert.deepEqual(asked, [providerReference, ...references.values()]);
  gate.resolve();
  assert.equal(await ready, true);
});

test("bounded work keeps order, isolates failures and reports the first one after all settle", async () => {
  let running = 0;
  let most = 0;
  const seen = [];
  const work = async (item) => {
    running += 1;
    most = Math.max(most, running);
    await nextTurn();
    running -= 1;
    seen.push(item);
    if (item % 4 === 1) throw new Error(`failed ${item}`);
    return item * 2;
  };
  await assert.rejects(
    () => mapBounded([0, 1, 2, 3, 4, 5, 6], 2, work),
    /failed 1/u,
  );
  assert.equal(seen.length, 7);
  assert.equal(most, 2);
  assert.deepEqual(await mapBounded([2, 3, 4], 20, work), [4, 6, 8]);
  assert.deepEqual(await mapBounded([], 5, work), []);
});

test("jobs that cannot start inside the lease window or before shutdown return to the queue", async () => {
  let now = 0;
  const mayStart = startWindow(undefined, () => now);
  now = START_WINDOW_MS - 1;
  assert.equal(mayStart(), true);
  now = START_WINDOW_MS;
  assert.equal(mayStart(), false);

  const stopping = new AbortController();
  const failures = [];
  let sends = 0;
  const invitations = new InvitationMailerProcessor(
    { ...processorConfig, concurrency: 1 },
    {
      claim: async () => invitationJobs(3),
      complete: async () => true,
      fail: async (job, _worker, input) => {
        failures.push([job.id, input.code, input.retryable]);
        return true;
      },
    },
    { resolve: async () => ({ privateKeyPem }) },
    {
      send: async () => {
        sends += 1;
        stopping.abort();
        return { messageId: "receipt" };
      },
    },
  );
  assert.deepEqual(await invitations.drainOnce(stopping.signal), {
    claimed: 3,
    sent: 1,
    retrying: 2,
    terminal: 0,
    stale: 0,
  });
  assert.equal(sends, 1);
  assert.deepEqual(failures, [
    [idOf(1), "EMAIL_DELIVERY_DEFERRED", true],
    [idOf(2), "EMAIL_DELIVERY_DEFERRED", true],
  ]);

  let running = 0;
  let most = 0;
  const alerts = new NotificationMailerProcessor(
    processorConfig,
    {
      claimNotifications: async () => alertJobs(50),
      completeNotification: async () => assert.fail("nothing is sent"),
      failNotification: async () => {
        running += 1;
        most = Math.max(most, running);
        await nextTurn();
        running -= 1;
        return true;
      },
    },
    { sendNotification: async () => assert.fail("nothing is sent") },
  );
  assert.equal((await alerts.drainOnce()).terminal, 50);
  assert.equal(most, 5);
  assert.equal((await alerts.drainOnce(stopping.signal)).retrying, 50);
});

/** Runs the loop by hand: `fire()` runs the pending timer and returns the next delay. */
function manualLoop(drain) {
  const errors = [];
  let pending;
  let scheduled = deferred();
  const loop = startPollLoop({
    drain,
    pollIntervalMs: 2_000,
    onError: (error) => errors.push(error.message),
    setTimer: (run, delay) => {
      pending = { run, delay };
      scheduled.resolve(delay);
      return { unref() {} };
    },
  });
  return {
    loop,
    errors,
    firstDelay: pending.delay,
    run: () => pending.run(),
    fire: () => {
      scheduled = deferred();
      pending.run();
      return scheduled.promise;
    },
  };
}

test("a full batch is followed at once and an idle or failed drain waits for the poll interval", async () => {
  const claims = [50, 50, 12, 0, new Error("database unavailable"), 50];
  const { firstDelay, fire, errors, loop } = manualLoop(async () => {
    const claimed = claims.shift();
    if (claimed instanceof Error) throw claimed;
    return { backlog: claimed >= 50 };
  });
  const delays = [firstDelay];
  while (claims.length) delays.push(await fire());
  assert.deepEqual(delays, [0, 0, 0, 2_000, 2_000, 2_000, 0]);
  assert.deepEqual(errors, ["database unavailable"]);
  await loop.stop();
});

test("shutdown waits for the current drain, then closes the provider, secrets and store", async () => {
  const order = [];
  const drain = deferred();
  const { loop, run } = manualLoop(async () => {
    await drain.promise;
    order.push("drained");
    return { backlog: true };
  });
  run();
  const closes = (name) => () => void order.push(name);
  const finished = shutdownMailer({
    loop,
    closeServer: async () => closes("server")(),
    provider: { close: closes("provider") },
    secrets: { close: closes("secrets") },
    store: { close: async () => closes("store")() },
  });
  await nextTurn();
  assert.deepEqual(order, ["server"]);
  drain.resolve();
  await finished;
  assert.deepEqual(order, [
    "server",
    "drained",
    "provider",
    "secrets",
    "store",
  ]);
  run();
  await nextTurn();
  assert.equal(order.length, 5);
});
