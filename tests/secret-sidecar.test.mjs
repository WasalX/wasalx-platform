import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { secretHandler, kubernetesTransport } from '../tools/production-secret-sidecar.mjs';
import { messagingSecretOwner } from '../services/connector-worker/dist/packages/core/src/secret-reference.js';
import { bindMessagingSecretResolver, SecretResolutionError, SidecarSecretResolver } from '../services/connector-worker/dist/services/connector-worker/src/secrets.js';

test('secret contract preserves durable values and separates reader/writer authority', async t => {
  const readToken = 'r'.repeat(40), writeToken = 'w'.repeat(40);
  const records = new Map();
  let conflict = false, unavailable = false, pendingDeletion = false, version = 0;
  const signals = [];
  const api = async (method, path, body, signal) => {
    assert.ok(signal instanceof AbortSignal);
    signals.push(signal);
    if (unavailable) return { status: 403, body: { message: 'sensitive backend details' } };
    if (method === 'GET') return records.has(path) ? { status: 200, body: structuredClone(records.get(path)) } : { status: 404 };
    if (conflict) return { status: 409 };
    if (method === 'DELETE') {
      assert.deepEqual(body.preconditions, { uid: 'test-uid', resourceVersion: records.get(path).metadata.resourceVersion });
      if (pendingDeletion) { records.get(path).metadata.deletionTimestamp = '2026-09-11T00:00:00Z'; return { status: 202 }; }
      records.delete(path); return { status: 200 };
    }
    if (method === 'PUT') assert.equal(body.metadata.resourceVersion, records.get(path).metadata.resourceVersion);
    const key = method === 'POST' ? `${path}/${body.metadata.name}` : path;
    records.set(key, { ...body, metadata: { ...body.metadata, uid: 'test-uid', resourceVersion: String(++version) } });
    return { status: method === 'POST' ? 201 : 200 };
  };
  let server;
  async function start() {
    server = createServer(secretHandler({ namespace: 'wasalx-secrets', readToken, writeToken, api }));
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
  }
  await start();
  t.after(() => { server.closeAllConnections(); server.close(); });
  const call = async (route, token, body) => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const reference = 'secret://tenants/example/mail';
  const value = { privateKeyPem: 'test-key\nmultiline', keyVersion: '1' };
  assert.equal((await call('/v1/store', readToken, { reference, value })).status, 401);
  assert.equal((await call('/v1/resolve', writeToken, { reference })).status, 401);
  assert.equal((await call('/v1/store', writeToken, { reference, value })).status, 204);
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await start(); // The adapter owns no in-memory secret store.
  const resolved = await call('/v1/resolve', readToken, { reference });
  assert.equal(resolved.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await resolved.json(), value);
  assert.equal((await call('/v1/store', writeToken, { reference, value: { token: 'updated' } })).status, 204);
  conflict = true;
  assert.equal((await call('/v1/delete', writeToken, { reference })).status, 503);
  assert.equal(records.size, 1);
  conflict = false;
  pendingDeletion = true;
  signals.length = 0;
  assert.equal((await call('/v1/delete', writeToken, { reference })).status, 503);
  assert.equal(signals.length, 3);
  assert.ok(signals.every(signal => signal === signals[0]));
  assert.equal((await call('/v1/resolve', readToken, { reference })).status, 503);
  assert.equal((await call('/v1/store', writeToken, { reference, value })).status, 503);
  pendingDeletion = false;
  delete [...records.values()][0].metadata.deletionTimestamp;
  assert.equal((await call('/v1/delete', writeToken, { reference })).status, 204);
  assert.equal((await call('/v1/delete', writeToken, { reference })).status, 204);
  assert.equal((await call('/v1/resolve', readToken, { reference })).status, 404);
  assert.equal((await call('/v1/store', writeToken, { reference: '../../escape', value })).status, 400);
  assert.equal((await call('/v1/store', writeToken, { reference, value: JSON.parse('{"__proto__":{}}') })).status, 400);
  assert.equal((await call('/v1/store', writeToken, { reference, value })).status, 204);
  const stored = [...records.values()][0];
  stored.data.reference = Buffer.from('secret://another/tenant').toString('base64');
  assert.equal((await call('/v1/resolve', readToken, { reference })).status, 503);
  unavailable = true;
  const failed = await call('/v1/resolve', readToken, { reference });
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'secret_store_unavailable' });
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/health`)).status, 503);
});

test('real HTTPS transport validates certificates, rotates tokens, bounds replies and aborts stalled requests', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wasalx-secret-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const certPath = join(directory, 'cert.pem'), keyPath = join(directory, 'key.pem'), tokenFile = join(directory, 'token');
  const bundled = 'C:/Program Files/Git/usr/bin/openssl.exe';
  const openssl = process.platform === 'win32' && existsSync(bundled) ? bundled : 'openssl';
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  let expectedToken = 'first-test-token';
  let hits = 0;
  const server = createHttpsServer({ cert, key }, (req, res) => {
    hits++;
    if (req.headers.authorization !== `Bearer ${expectedToken}`) { res.writeHead(401); res.end('{}'); return; }
    if (req.url === '/stalled') return;
    if (req.url === '/oversized') { res.end(JSON.stringify({ value: 'x'.repeat(70_000) })); return; }
    if (req.url === '/redirect') { res.writeHead(302, { location: '/must-not-follow' }); res.end('{}'); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `https://127.0.0.1:${server.address().port}`;
  await writeFile(tokenFile, expectedToken, { mode: 0o600 });
  const api = kubernetesTransport({ origin, ca: cert, tokenFile });
  assert.deepEqual(await api('GET', '/ok', undefined, AbortSignal.timeout(1000)), { status: 200, body: { ok: true } });
  expectedToken = 'rotated-test-token';
  await writeFile(tokenFile, expectedToken);
  assert.equal((await api('GET', '/ok', undefined, AbortSignal.timeout(1000))).status, 200);
  let checks = 0;
  const guard = () => { checks++; };
  assert.equal((await api('PUT', '/ok', { synthetic: true }, AbortSignal.timeout(1000), guard)).status, 200);
  assert.equal(checks, 2);
  const beforeExpiry = hits;
  await assert.rejects(api('PUT', '/expired', { synthetic: true }, AbortSignal.timeout(1000), () => {
    if (++checks === 4) throw new Error('expired while queued');
  }), /expired while queued/);
  assert.equal(hits, beforeExpiry);
  const before = hits;
  assert.equal((await api('GET', '/redirect', undefined, AbortSignal.timeout(1000))).status, 302);
  assert.equal(hits, before + 1);
  const untrusted = kubernetesTransport({ origin, tokenFile });
  await assert.rejects(untrusted('GET', '/ok', undefined, AbortSignal.timeout(1000)), /Kubernetes request failed/);
  await assert.rejects(api('GET', '/oversized', undefined, AbortSignal.timeout(1000)), /Kubernetes request failed/);
  const started = performance.now();
  await assert.rejects(api('GET', '/stalled', undefined, AbortSignal.timeout(100)), /Kubernetes request failed/);
  assert.ok(performance.now() - started < 2000, 'shared abort must end the request before the transport fallback timeout');
});

test('production setup rejects shared credentials, invalid namespaces and insecure API origins', () => {
  const config = { namespace: 'wasalx-secrets', readToken: 'r'.repeat(40), writeToken: 'w'.repeat(40), api: async () => ({ status: 404 }) };
  assert.throws(() => secretHandler({ ...config, writeToken: config.readToken }));
  assert.throws(() => secretHandler({ ...config, namespace: '../default' }));
  assert.throws(() => secretHandler({ ...config, readToken: 'short' }));
  for (const origin of ['http://kubernetes/', 'https://user:password@kubernetes/', 'https://kubernetes/path', 'https://kubernetes/?token=x']) {
    assert.throws(() => kubernetesTransport({ origin }));
  }
});

const zammadOwner = tenantId => ({ kind: 'zammad', tenantId, purpose: 'service' });
const zammadReference = tenantId => `secret://tenants/${tenantId}/zammad/service`;
const isTerminal = error => error instanceof SecretResolutionError && !error.retryable;
const isRetryable = error => error instanceof SecretResolutionError && error.retryable;

/** A resolver on a fake clock, over a mock sidecar whose replies the test controls. */
function cachedResolver(t, { trusted = [], ...cache } = {}) {
  const clock = { now: 0 };
  const calls = [];
  const sidecar = { calls, reply: () => Response.json({ token: `token-${calls.length}` }) };
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls.push(JSON.parse(init.body).reference);
    return sidecar.reply();
  });
  const resolver = new SidecarSecretResolver('http://secrets.internal', 'read-token', false, trusted, { ttlMs: 15_000, now: () => clock.now, ...cache });
  return { resolver, sidecar, calls, clock };
}

const tenantId = '10000000-0000-4000-8000-000000000001';
const connectionId = '20000000-0000-4000-8000-000000000002';
const revisionId = '30000000-0000-4000-8000-000000000003';
const nextRevision = '40000000-0000-4000-8000-000000000004';
const credential = '50000000-0000-4000-8000-000000000005';
const replacement = '60000000-0000-4000-8000-000000000006';
const connectionPath = `secret://${tenantId}/connections/${connectionId}`;
const active = { tenantId, connectionId, revisionId, provider: 'telegram', secretReference: `${connectionPath}/telegram/${credential}` };
const exact = expectedReference => ({ kind: 'exact', expectedReference });

test('messaging callbacks pin only the trusted revision fields and reject provider-supplied scope before resolution', async () => {
  const scope = { ...active, configuration: { tenantId: nextRevision }, kind: 'exact' };
  const calls = [];
  const resolve = bindMessagingSecretResolver({
    async resolve(reference, owner) {
      calls.push({ reference, owner });
      return { accessToken: 'synthetic', hmacKey: 'webhook' };
    },
  }, scope);
  const ref = active.secretReference;
  const other = ref.replace(credential, replacement);
  Object.assign(scope, { revisionId: nextRevision, secretReference: other });
  for (const [reference, request] of [
    [other, exact(other)], [other, exact(ref)], [ref, exact(other)], [ref, undefined],
    [ref, messagingSecretOwner(active)], [ref, { ...exact(ref), revisionId: nextRevision }],
    [ref, { ...exact(ref), tenantId: nextRevision }], [ref, { ...exact(ref), provider: 'slack' }],
    [ref, { ...exact(ref), connectionId: nextRevision }], [ref, { ...exact(ref), kind: 'routing' }],
  ]) await assert.rejects(resolve(reference, request), isTerminal);
  assert.deepEqual(calls, []);
  assert.deepEqual(await resolve(ref, exact(ref)), { accessToken: 'synthetic', hmacKey: 'webhook' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reference, ref);
  assert.ok(Object.isFrozen(calls[0].owner));
  assert.deepEqual({ ...calls[0].owner }, { kind: 'messaging-connection', ...active });
});

test('messaging ownership rejects malformed, unreserved and legacy paths even when exact requests agree', async t => {
  const { resolver, calls } = cachedResolver(t);
  const invalid = [
    ...['waha', 'meta', '', 'Slack', 'slack ', '2bots', 'a'.repeat(65), 'slack/../telegram', 'slack%2Fbot'].map(provider =>
      ({ provider, secretReference: `${connectionPath}/${provider}/${credential}` })),
    ...['', credential + '/', credential + '/other', credential + '?token', credential + '#other', '../' + credential,
      credential.replace('-4000-', '-1000-'), credential.replace('-8000-', '-7000-')].map(version =>
      ({ secretReference: `${connectionPath}/telegram/${version}` })),
    { secretReference: `${connectionPath}/webhook` }, { secretReference: `${connectionPath}/meta` },
    { secretReference: `${connectionPath}/meta/rotations/${'a'.repeat(64)}` },
    { secretReference: 'secret://platform/waha/admin' },
    { secretReference: `secret://tenants/${tenantId}/routing/telegram` },
    { tenantId: 'other', secretReference: active.secretReference.replace(tenantId, 'other') },
    { connectionId: 'other', secretReference: active.secretReference.replace(connectionId, 'other') },
    { revisionId: '' }, { revisionId: [revisionId] }, { revisionId: undefined },
  ];
  for (const changed of invalid) {
    const binding = { ...active, ...changed };
    const ref = binding.secretReference;
    await assert.rejects(bindMessagingSecretResolver(resolver, binding)(ref, exact(ref)), isTerminal);
    await assert.rejects(resolver.resolve(ref, messagingSecretOwner(binding), { bypassCache: true }), isTerminal);
  }
  assert.deepEqual(calls, []);
});

test('messaging lookups isolate pending and cached credentials by tenant, connection, provider, revision and reservation', async t => {
  const waha = 'secret://platform/waha/admin';
  const { resolver, sidecar, calls } = cachedResolver(t, { trusted: [waha] });
  const ref = active.secretReference;
  const scopes = [
    active,
    { ...active, revisionId: nextRevision },
    { ...active, tenantId: nextRevision, secretReference: ref.replace(tenantId, nextRevision) },
    { ...active, connectionId: nextRevision, secretReference: ref.replace(connectionId, nextRevision) },
    { ...active, provider: 'slack', secretReference: ref.replace('telegram', 'slack') },
    { ...active, secretReference: ref.replace(credential, replacement) },
  ];
  const release = Promise.withResolvers();
  sidecar.reply = async () => {
    const accessToken = `synthetic-${calls.length}`;
    await release.promise;
    return Response.json({ accessToken });
  };
  const load = binding => bindMessagingSecretResolver(resolver, binding)(binding.secretReference, exact(binding.secretReference));
  const expected = scopes.map((_, i) => ({ accessToken: `synthetic-${i + 1}` }));
  const pending = scopes.map(load);
  const shared = load(active);
  const owner = messagingSecretOwner(active);
  const unauthorized = [
    exact(ref), { ...owner }, { ...owner, revisionId: nextRevision },
    ...[{ tenantId: nextRevision }, { connectionId: nextRevision }, { provider: 'slack' },
      { secretReference: ref.replace(credential, replacement) }].map(change => messagingSecretOwner({ ...active, ...change })),
  ];
  for (const candidate of unauthorized) await assert.rejects(resolver.resolve(ref, candidate), isTerminal);
  release.resolve();
  assert.deepEqual(await Promise.all(pending), expected);
  assert.deepEqual(await shared, expected[0]);
  for (const candidate of unauthorized) await assert.rejects(resolver.resolve(ref, candidate), isTerminal);
  assert.deepEqual(await Promise.all(scopes.map(load)), expected);
  assert.deepEqual(calls, scopes.map(scope => scope.secretReference));
  resolver.invalidate(ref, owner);
  assert.deepEqual(await load(scopes[1]), expected[1]);
  assert.deepEqual(await load(active), { accessToken: 'synthetic-7' });
  await resolver.resolve(waha, exact(waha));
  assert.deepEqual(calls.slice(scopes.length), [ref, waha]);
});

test('an expired dispatch cannot receive a pending or cached credential', async t => {
  const { resolver, sidecar, calls } = cachedResolver(t);
  const controller = new AbortController();
  const resolve = bindMessagingSecretResolver(resolver, { ...active, signal: controller.signal });
  const ref = active.secretReference;
  const release = Promise.withResolvers();
  sidecar.reply = () => release.promise;
  const pending = resolve(ref, exact(ref));
  controller.abort();
  release.resolve(Response.json({ accessToken: 'synthetic' }));
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(resolve(ref, exact(ref)), { name: 'AbortError' });
  assert.deepEqual(calls, [ref]);
});

test('worker secret cache shares one sidecar request between concurrent and repeated lookups', async t => {
  const { resolver, calls } = cachedResolver(t);
  const results = await Promise.all(Array.from({ length: 25 }, () => resolver.resolve(zammadReference('a'), zammadOwner('a'))));
  assert.equal(calls.length, 1);
  assert.ok(results.every(secret => secret.token === 'token-1'));
  // Key order in the owner object is not part of its identity.
  await resolver.resolve(zammadReference('a'), { purpose: 'service', tenantId: 'a', kind: 'zammad' });
  assert.equal(calls.length, 1);
  await resolver.resolve(zammadReference('b'), zammadOwner('b'));
  assert.deepEqual(calls, [zammadReference('a'), zammadReference('b')]);
});

test('worker secret cache checks ownership and trust before any warm or in-flight value', async t => {
  const waha = 'secret://platform/waha/admin';
  const { resolver, sidecar, calls } = cachedResolver(t, { trusted: [waha] });
  const reference = zammadReference('a');
  const release = Promise.withResolvers();
  sidecar.reply = async () => { await release.promise; return Response.json({ token: 'tenant-a-token' }); };
  const inFlight = resolver.resolve(reference, zammadOwner('a'));
  const wrongOwners = [
    zammadOwner('b'),
    { kind: 'zammad', tenantId: 'a', purpose: 'privacy' },
    { kind: 'routing', tenantId: 'a' },
    { kind: 'exact', expectedReference: waha },
    // Matches the reference, but the reference is not in trusted worker configuration.
    { kind: 'exact', expectedReference: reference },
  ];
  for (const owner of wrongOwners) await assert.rejects(resolver.resolve(reference, owner), isTerminal);
  release.resolve();
  assert.deepEqual(await inFlight, { token: 'tenant-a-token' });
  await resolver.resolve(waha, { kind: 'exact', expectedReference: waha });
  assert.equal(calls.length, 2);
  for (const owner of wrongOwners) {
    await assert.rejects(resolver.resolve(reference, owner), isTerminal);
    await assert.rejects(resolver.resolve(reference, owner, { bypassCache: true }), isTerminal);
  }
  await assert.rejects(resolver.resolve(waha, zammadOwner('a')), isTerminal);
  await assert.rejects(resolver.resolve('https://invalid', zammadOwner('a')), isTerminal);
  assert.equal(calls.length, 2);
});

test('worker secret cache keys by owner as well as reference', async t => {
  const { resolver, calls } = cachedResolver(t);
  const reference = 'secret://tenants/a/bot-actions/lookup';
  const owner = actionKind => ({ kind: 'bot-action', tenantId: 'a', actionKey: 'lookup', actionKind });
  await resolver.resolve(reference, owner('HTTP_JSON'));
  await resolver.resolve(reference, owner('NOTION_CREATE_PAGE'));
  assert.equal(calls.length, 2);
  resolver.invalidate(reference, owner('HTTP_JSON'));
  await resolver.resolve(reference, owner('NOTION_CREATE_PAGE'));
  assert.equal(calls.length, 2);
  await resolver.resolve(reference, owner('HTTP_JSON'));
  assert.equal(calls.length, 3);
  resolver.invalidate(reference);
  await resolver.resolve(reference, owner('HTTP_JSON'));
  await resolver.resolve(reference, owner('NOTION_CREATE_PAGE'));
  assert.equal(calls.length, 5);
});

test('worker secret cache never keeps a failure and releases unread error bodies', async t => {
  const { resolver, sidecar, calls } = cachedResolver(t);
  const resolve = () => resolver.resolve(zammadReference('a'), zammadOwner('a'));
  let cancelled = 0;
  const unread = (status, headers) => new Response(new ReadableStream({ cancel() { cancelled++; } }), { status, headers });
  const failures = [
    [() => unread(500), isRetryable, 1],
    [() => unread(404), isTerminal, 1],
    [() => unread(401), isTerminal, 1],
    [() => unread(200, { 'content-type': 'text/html' }), isTerminal, 1],
    [() => unread(200, { 'content-type': 'application/json', 'content-length': '999999' }), isTerminal, 1],
    [() => { throw new TypeError('connection refused'); }, isRetryable, 0],
    [() => Response.json({ unknown: 'field' }), isTerminal, 0],
  ];
  for (const [reply, expected, cancels] of failures) {
    sidecar.reply = reply;
    const before = { calls: calls.length, cancelled };
    // Concurrent callers share the one failure; the next call asks again.
    for (const outcome of await Promise.allSettled([resolve(), resolve()])) assert.ok(outcome.status === 'rejected' && expected(outcome.reason));
    assert.equal(calls.length, before.calls + 1);
    await assert.rejects(resolve(), expected);
    assert.equal(calls.length, before.calls + 2);
    assert.equal(cancelled, before.cancelled + 2 * cancels);
  }
  sidecar.reply = () => Response.json({ token: 'recovered' });
  assert.deepEqual(await resolve(), { token: 'recovered' });
});

test('invalidating a worker secret forces a fresh read and discards an older in-flight value', async t => {
  const { resolver, sidecar, calls } = cachedResolver(t);
  const reference = zammadReference('a'), owner = zammadOwner('a');
  await resolver.resolve(reference, owner);
  resolver.invalidate(reference);
  assert.deepEqual(await resolver.resolve(reference, owner), { token: 'token-2' });
  resolver.invalidate(reference, owner);
  const release = Promise.withResolvers();
  sidecar.reply = async () => { await release.promise; return Response.json({ token: 'rejected-by-provider' }); };
  const older = resolver.resolve(reference, owner);
  resolver.invalidate(reference);
  sidecar.reply = () => Response.json({ token: 'rotated' });
  assert.deepEqual(await resolver.resolve(reference, owner), { token: 'rotated' });
  release.resolve();
  assert.deepEqual(await older, { token: 'rejected-by-provider' });
  assert.deepEqual(await resolver.resolve(reference, owner), { token: 'rotated' });
  assert.equal(calls.length, 4);
});

test('bypassing the worker secret cache always reads the sidecar live', async t => {
  const { resolver, sidecar, calls } = cachedResolver(t);
  const reference = zammadReference('a'), owner = zammadOwner('a');
  await resolver.resolve(reference, owner);
  assert.deepEqual(await resolver.resolve(reference, owner, { bypassCache: true }), { token: 'token-2' });
  assert.deepEqual(await resolver.resolve(reference, owner, { bypassCache: true }), { token: 'token-3' });
  resolver.invalidate(reference);
  const release = Promise.withResolvers();
  sidecar.reply = async () => { await release.promise; return Response.json({ token: 'older' }); };
  const older = resolver.resolve(reference, owner);
  sidecar.reply = () => Response.json({ token: 'live' });
  assert.deepEqual(await resolver.resolve(reference, owner, { bypassCache: true }), { token: 'live' });
  release.resolve();
  assert.deepEqual(await older, { token: 'older' });
  sidecar.reply = () => new Response(null, { status: 503 });
  await assert.rejects(resolver.resolve(reference, owner, { bypassCache: true }), isRetryable);
  assert.equal(calls.length, 6);
});

test('worker secret cache expires on the clock and fails closed when the sidecar is down', async t => {
  const { resolver, sidecar, calls, clock } = cachedResolver(t);
  const resolve = () => resolver.resolve(zammadReference('a'), zammadOwner('a'));
  await resolve();
  clock.now = 14_999;
  assert.deepEqual(await resolve(), { token: 'token-1' });
  clock.now = 15_000;
  assert.deepEqual(await resolve(), { token: 'token-2' });
  clock.now = 30_000;
  sidecar.reply = () => { throw new TypeError('connection refused'); };
  await assert.rejects(resolve(), isRetryable);
  await assert.rejects(resolve(), isRetryable);
  assert.equal(calls.length, 4);
  // A reply slower than the lifetime is returned once and never kept.
  sidecar.reply = () => { clock.now += 15_000; return Response.json({ token: 'slow' }); };
  assert.deepEqual(await resolve(), { token: 'slow' });
  sidecar.reply = () => Response.json({ token: 'next' });
  assert.deepEqual(await resolve(), { token: 'next' });
});

test('changing a returned worker secret leaves the cached copy intact', async t => {
  const { resolver, calls } = cachedResolver(t);
  const resolve = () => resolver.resolve(zammadReference('a'), zammadOwner('a'));
  const [first, joined] = await Promise.all([resolve(), resolve()]);
  first.token = 'changed'; first.apiKey = 'added';
  assert.deepEqual(joined, { token: 'token-1' });
  const warm = await resolve();
  assert.deepEqual(warm, { token: 'token-1' });
  delete warm.token;
  assert.deepEqual(await resolve(), { token: 'token-1' });
  assert.equal(calls.length, 1);
});

test('worker secret cache evicts only the least recently used entry past its limit', async t => {
  const { resolver, calls } = cachedResolver(t);
  const resolve = index => resolver.resolve(zammadReference(`tenant-${index}`), zammadOwner(`tenant-${index}`));
  for (let index = 0; index < 512; index++) await resolve(index);
  await resolve(0); // Now tenant-1 is the oldest.
  assert.equal(calls.length, 512);
  await resolve(512);
  assert.equal(calls.length, 513);
  await resolve(0);
  await resolve(2);
  assert.equal(calls.length, 513);
  await resolve(1);
  assert.equal(calls.length, 514);
});

test('worker secret cache lifetime comes from configuration, and zero turns it off', async t => {
  const previous = process.env.SECRET_CACHE_TTL_MS;
  t.after(() => { if (previous === undefined) delete process.env.SECRET_CACHE_TTL_MS; else process.env.SECRET_CACHE_TTL_MS = previous; });
  const lookups = async resolver => {
    for (let index = 0; index < 1_000; index++) await resolver.resolve(zammadReference('a'), zammadOwner('a'));
    await Promise.all(Array.from({ length: 50 }, () => resolver.resolve(zammadReference('a'), zammadOwner('a'))));
  };
  process.env.SECRET_CACHE_TTL_MS = '0';
  const off = cachedResolver(t, { ttlMs: undefined });
  await lookups(off.resolver);
  assert.equal(off.calls.length, 1_050);
  delete process.env.SECRET_CACHE_TTL_MS;
  const on = cachedResolver(t, { ttlMs: undefined });
  await lookups(on.resolver);
  assert.equal(on.calls.length, 1);
  on.clock.now = 15_000;
  await lookups(on.resolver);
  assert.equal(on.calls.length, 2);
  for (const invalid of ['soon', '-1', 'Infinity', '300001']) {
    process.env.SECRET_CACHE_TTL_MS = invalid;
    assert.throws(() => new SidecarSecretResolver('http://secrets.internal', 'read-token', false), /SECRET_CACHE_TTL_MS/);
  }
  assert.throws(() => cachedResolver(t, { maxEntries: 0 }), /cache size/);
});
