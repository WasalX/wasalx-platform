import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { pathToFileURL } from 'node:url';

const LIMIT = 16_384;
const referencePattern = /^secret:\/\/[A-Za-z0-9][A-Za-z0-9._~:/-]*$/u;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const encode = value => Buffer.from(value).toString('base64');
const nameFor = reference => `wasalx-${createHash('sha256').update(reference).digest('hex')}`;

function validSecret(value) {
  if (!record(value)) return false;
  let keys = 0;
  const visit = (item, depth) => {
    if (depth > 8) return false;
    if (Array.isArray(item)) return item.every(child => visit(child, depth + 1));
    if (record(item)) return Object.entries(item).every(([key, child]) =>
      ++keys <= 128 && !['__proto__', 'constructor', 'prototype'].includes(key) && visit(child, depth + 1));
    return item === null || ['string', 'boolean'].includes(typeof item) || (typeof item === 'number' && Number.isFinite(item));
  };
  return visit(value, 0) && Buffer.byteLength(JSON.stringify(value)) <= LIMIT;
}

async function boundedJson(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error('invalid payload');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

function sameToken(actual, expected) {
  const left = Buffer.from(actual ?? '');
  const right = Buffer.from(`Bearer ${expected}`);
  return left.length === right.length && timingSafeEqual(left, right);
}

const reservationOwner = 'wasalx-staging-reservations';
const reservationMark = 'wasalx.io/empty-reservation';

function identity(secret) {
  const { uid, resourceVersion, deletionTimestamp } = secret?.metadata ?? {};
  if (deletionTimestamp || typeof uid !== 'string' || !uid || typeof resourceVersion !== 'string' || !resourceVersion || resourceVersion === '0') {
    throw new Error('Invalid secret identity');
  }
  return { uid, resourceVersion };
}

function emptyReservation(secret, name, namespace) {
  return secret?.type === 'Opaque' && secret.metadata?.annotations?.[reservationMark] === 'true' &&
    secret.metadata.name === name &&
    secret.metadata.namespace === namespace && Object.keys(secret.data ?? {}).length === 0;
}

async function remove(call, path, secret) {
  const result = await call('DELETE', path, { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: identity(secret) });
  if (![200, 202, 204, 404].includes(result.status) || (await call('GET', path)).status !== 404) {
    throw new Error('Deletion not confirmed');
  }
}

// A timed-out POST can still create an empty object after cleanup observed
// absence. Keep a single owner for empty slots. Replace it on restart or
// uncertain reservation, so Kubernetes GC collects even those late orphans.
// The conditional PUT removes the owner atomically with installing the value.
function reservationManager(collection, namespace, api) {
  const path = `${collection}/${reservationOwner}`;
  const blank = name => ({
    apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
    metadata: { name, namespace, annotations: { [reservationMark]: 'true' } },
  });
  async function rotate(call) {
    const previous = await call('GET', path);
    if (previous.status === 200 && emptyReservation(previous.body, reservationOwner, namespace)) {
      await remove(call, path, previous.body);
    } else if (previous.status !== 404) throw new Error('Invalid reservation owner');
    const owner = await call('POST', collection, blank(reservationOwner));
    if (owner.status !== 201 || !emptyReservation(owner.body, reservationOwner, namespace)) throw new Error('Owner not confirmed');
    identity(owner.body);
    return owner.body;
  }

  let current, pending = 0, retire = false;
  return async (call, name, commit) => {
    // Drain concurrent requests before retiring their shared owner.
    if (retire) throw new Error('Reservations unavailable');
    pending++;
    let owner;
    try {
      current ??= rotate(call);
      owner = await current;
      const slot = blank(name);
      const { uid } = owner.metadata;
      slot.metadata.ownerReferences = [{ apiVersion: 'v1', kind: 'Secret', name: reservationOwner, uid }];
      const created = await call('POST', collection, slot);
      if (created.status === 409) return 409;
      if (created.status !== 201 || !emptyReservation(created.body, name, namespace) ||
          created.body.metadata.ownerReferences?.length !== 1 ||
          created.body.metadata.ownerReferences[0].uid !== uid) throw new Error('Slot not confirmed');
      identity(created.body);
      return await commit(created.body);
    } catch (error) {
      if (owner) retire = true;
      throw error;
    } finally {
      pending--;
      if (!pending && !owner) current = undefined;
      if (!pending && retire) {
        // Even a lost reply to an empty create must not need future traffic
        // to trigger GC. If retirement fails, rotate before the next write.
        current = undefined;
        const signal = AbortSignal.timeout(3500);
        try {
          await remove((method, target, payload) => api(method, target, payload, signal), path, owner);
        } finally {
          retire = false;
        }
      }
    }
  };
}

class StageExpiredError extends Error {}

// The transport is injected only for contract tests. Production always uses the
// authenticated HTTPS Kubernetes transport below; no development-store fallback.
export function secretHandler({ namespace, readToken, writeToken, api, now = Date.now }) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(namespace)) throw new Error('Invalid namespace');
  for (const token of [readToken, writeToken]) {
    if (typeof token !== 'string' || token.length < 32 || token.length > 4096 || /\s/u.test(token)) throw new Error('Invalid credential');
  }
  if (readToken === writeToken) throw new Error('Read and write credentials must differ');
  const collection = `/api/v1/namespaces/${namespace}/secrets`;
  const reserve = reservationManager(collection, namespace, api);
  return async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    try {
      const signal = AbortSignal.timeout(3500);
      const call = (method, path, body) => api(method, path, body, signal);
      if (req.method === 'GET' && req.url === '/health') {
        const probe = await call('GET', `${collection}/wasalx-readiness`);
        return reply([200, 404].includes(probe.status) ? 200 : 503, { status: [200, 404].includes(probe.status) ? 'ok' : 'unavailable' });
      }
      if (req.method !== 'POST' || !['/v1/resolve', '/v1/store', '/v1/store-staged', '/v1/delete'].includes(req.url)) return reply(404, { error: 'not_found' });
      const token = req.url === '/v1/resolve' ? readToken : writeToken;
      if (!sameToken(req.headers.authorization, token)) return reply(401, { error: 'unauthorized' });
      let body;
      try { body = await boundedJson(req, LIMIT); } catch { return reply(400, { error: 'invalid_request' }); }
      if (!record(body) || typeof body.reference !== 'string' || Buffer.byteLength(body.reference) > 512 || !referencePattern.test(body.reference)) return reply(400, { error: 'invalid_reference' });
      const staged = req.url === '/v1/store-staged';
      if ((staged || req.url === '/v1/store') && !validSecret(body.value)) return reply(400, { error: 'invalid_secret' });
      const name = nameFor(body.reference);
      const path = `${collection}/${name}`;
      if (staged) {
        const deadline = typeof body.writeBefore === 'string' ? Date.parse(body.writeBefore) : NaN;
        if (!Number.isFinite(deadline) || new Date(deadline).toISOString() !== body.writeBefore) {
          return reply(400, { error: 'invalid_write_before' });
        }
        const checkDeadline = () => {
          if (now() >= deadline) throw new StageExpiredError();
          signal.throwIfAborted();
        };
        const guardedCall = (method, target, payload) => {
          checkDeadline();
          return api(method, target, payload, signal, checkDeadline);
        };
        checkDeadline();
        const status = await reserve(guardedCall, name, async slot => {
          const data = { reference: encode(body.reference), value: encode(JSON.stringify(body.value)) };
          // Secrets disallow create-on-update. Deletion or replacement of the
          // slot fences even a PUT that the API server processes much later.
          let result;
          try {
            result = await guardedCall('PUT', path, {
              apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
              metadata: { name, namespace, ...identity(slot) }, data,
            });
          } catch (error) {
            if (!(error instanceof StageExpiredError)) throw error;
            await remove(call, path, slot);
            return 409;
          }
          const saved = result.body;
          if (result.status !== 200 || identity(saved).uid !== slot.metadata.uid ||
              saved.metadata.name !== name || saved.metadata.namespace !== namespace ||
              saved.metadata.ownerReferences?.length || saved.data?.reference !== data.reference ||
              saved.data.value !== data.value) throw new Error('Storage not confirmed');
          if (now() >= deadline) {
            await remove(call, path, saved);
            return 409;
          }
          return 204;
        });
        return status === 204 ? reply(204) : reply(409, { error: 'stage_rejected' });
      }
      const found = await call('GET', path);
      if (![200, 404].includes(found.status)) return reply(503, { error: 'secret_store_unavailable' });
      if (found.status === 200) {
        identity(found.body);
        if (emptyReservation(found.body, name, namespace)) {
          if (req.url === '/v1/resolve') return reply(404, { error: 'secret_not_found' });
          if (req.url !== '/v1/delete') throw new Error('Reservation in progress');
        } else if (found.body.data?.reference !== encode(body.reference)) throw new Error('Reference mismatch');
      }
      if (req.url === '/v1/resolve') {
        if (found.status === 404) return reply(404, { error: 'secret_not_found' });
        const encoded = found.body.data.value;
        if (typeof encoded !== 'string' || encoded.length > LIMIT * 2) throw new Error('invalid stored value');
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.toString('base64') !== encoded || bytes.length > LIMIT) throw new Error('invalid stored value');
        const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (!validSecret(value)) throw new Error('invalid stored value');
        return reply(200, value);
      }
      if (req.url === '/v1/delete') {
        if (found.status === 200) await remove(call, path, found.body);
        return reply(204);
      }
      const changed = await call(found.status === 404 ? 'POST' : 'PUT', found.status === 404 ? collection : path, {
        apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
        metadata: { name, namespace, ...(found.status === 200 ? { resourceVersion: found.body.metadata.resourceVersion } : {}) },
        data: { reference: encode(body.reference), value: encode(JSON.stringify(body.value)) },
      });
      if ([200, 201, 202, 204].includes(changed.status)) return reply(204);
      // Existing clients retry 503; a Kubernetes resource-version conflict is
      // contention, not a permanently rejected secret write. Never retry here.
      return reply(503, { error: 'secret_store_unavailable' });
    } catch (error) {
      if (error instanceof StageExpiredError) return reply(409, { error: 'stage_rejected' });
      // Kubernetes errors may contain stored data. Never relay or log them.
      if (!res.headersSent) reply(503, { error: 'secret_store_unavailable' });
      else res.destroy();
    }
  };
}

export function kubernetesTransport({ origin, ca, tokenFile }) {
  const base = new URL(origin);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw new Error('Invalid Kubernetes origin');
  return async (method, path, body, signal, beforeSend) => {
    // Read the projected token for each request so Kubernetes rotation is honored.
    const token = (await readFile(tokenFile, 'utf8')).trim();
    if (!token || /\s/u.test(token)) throw new Error('Invalid service credential');
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return await new Promise((resolve, reject) => {
      beforeSend?.();
      const req = request(new URL(path, base), {
        method, ca, signal, minVersion: 'TLSv1.2', rejectUnauthorized: true,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }) },
      }, async res => {
        try {
          // No redirects, retries, or error-body logging. Bound the whole response.
          const parsed = await boundedJson(res, LIMIT * 4);
          resolve({ status: res.statusCode, body: parsed });
        } catch { reject(new Error('Kubernetes request failed')); }
        finally { clearTimeout(deadline); }
      });
      const deadline = setTimeout(() => req.destroy(new Error('Kubernetes timeout')), 4000);
      req.on('error', () => { clearTimeout(deadline); reject(new Error('Kubernetes request failed')); });
      if (!beforeSend) { req.end(payload); return; }
      // Token reads, the HTTPS agent queue and TLS negotiation can all stall.
      // Do not enqueue a credential body until the socket is ready.
      const send = () => {
        try {
          beforeSend();
          req.end(payload);
        } catch (error) {
          reject(error);
          req.destroy();
          clearTimeout(deadline);
        }
      };
      req.once('socket', socket => {
        if (socket.connecting) socket.once('secureConnect', send);
        else send();
      });
    });
  };
}

async function main() {
  const required = name => { if (!process.env[name]) throw new Error('Missing configuration'); return process.env[name]; };
  const [key, cert, ca, readToken, writeToken] = await Promise.all([
    readFile(required('SECRET_TLS_KEY_FILE')), readFile(required('SECRET_TLS_CERT_FILE')),
    readFile(required('KUBERNETES_CA_FILE')), readFile(required('SECRET_READ_TOKEN_FILE'), 'utf8'),
    readFile(required('SECRET_WRITE_TOKEN_FILE'), 'utf8'),
  ]);
  const handler = secretHandler({ namespace: required('SECRET_NAMESPACE'), readToken: readToken.trim(), writeToken: writeToken.trim(), api: kubernetesTransport({ origin: required('KUBERNETES_API_URL'), ca, tokenFile: required('KUBERNETES_TOKEN_FILE') }) });
  const port = Number(process.env.PORT ?? '8443');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
  const server = createServer({ key, cert, minVersion: 'TLSv1.2', requestTimeout: 6000, headersTimeout: 5000, maxHeaderSize: 8192 }, handler);
  server.on('error', () => { process.stderr.write('Production secret sidecar failed.\n'); process.exitCode = 1; });
  server.listen(port, '0.0.0.0');
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => {
  process.stderr.write('Production secret sidecar initialization failed.\n'); process.exitCode = 1;
});
