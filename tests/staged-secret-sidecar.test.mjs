import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { developmentHandler } from "../tools/dev-secret-sidecar.mjs";
import { secretHandler } from "../tools/production-secret-sidecar.mjs";

const readToken = "r".repeat(40),
  writeToken = "w".repeat(40);
const reference = "secret://tenant/connections/example/telegram/stage";
const deadline = Date.parse("2030-04-06T14:00:00.000Z");
const stage = {
  reference,
  value: { token: "synthetic" },
  writeBefore: new Date(deadline).toISOString(),
};

function client(handler) {
  return async (
    url,
    body = { reference },
    token = url === "/v1/resolve" ? readToken : writeToken,
  ) => {
    const request = {
      method: "POST",
      url,
      headers: { authorization: `Bearer ${token}` },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(body));
      },
    };
    const response = {};
    await handler(request, {
      writeHead(status, headers) {
        response.status = status;
        response.cache = headers["cache-control"];
      },
      end(data) {
        if (data) response.body = JSON.parse(data);
      },
    });
    assert.equal(response.cache, "no-store");
    delete response.cache;
    return response;
  };
}

async function development(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "staged-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const environment = {
    DEV_SECRET_SIDECAR_READ_TOKEN: readToken,
    DEV_SECRET_SIDECAR_WRITE_TOKEN: writeToken,
    DEV_SECRET_STORE_PATH: join(directory, "store"),
    DEV_SECRET_STORE_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  };
  const clock = { time: deadline - 1 };
  const restart = async () =>
    client(
      await developmentHandler(environment, {
        now: () => clock.time,
        ...options,
      }),
    );
  return { directory, clock, restart, call: await restart() };
}

// A deterministic API server model. POST can create only an empty reservation,
// PUT cannot create, and replacement changes both UID and resource version.
function kubernetes() {
  const records = new Map(),
    calls = [],
    clock = { time: deadline - 1 };
  const hooks = {};
  let version = 0;
  const api = async (method, path, body, signal, beforeSend) => {
    const name =
      method === "POST" ? body.metadata.name : path.split("/").at(-1);
    const action =
      method === "POST" && body.metadata.ownerReferences ? "reserve" : method;
    await hooks.queued?.(action);
    beforeSend?.();
    signal.throwIfAborted();
    calls.push({ action, name, body });
    await hooks.sent?.(action);
    const previous = records.get(name);
    if (method === "GET")
      return previous
        ? { status: 200, body: structuredClone(previous) }
        : { status: 404 };
    if (method === "POST") {
      if (previous) return { status: 409 };
    } else {
      if (!previous) return { status: 404 };
      const expected = method === "DELETE" ? body.preconditions : body.metadata;
      if (
        previous.metadata.uid !== expected.uid ||
        previous.metadata.resourceVersion !== expected.resourceVersion
      ) {
        return { status: 409 };
      }
      if (method === "DELETE") {
        records.delete(name);
        // Model background garbage collection by owner UID.
        for (const [key, record] of records) {
          if (
            record.metadata.ownerReferences?.some(
              (owner) => owner.uid === previous.metadata.uid,
            )
          )
            records.delete(key);
        }
        return { status: 200 };
      }
    }
    version++;
    const stored = structuredClone(body);
    stored.metadata.uid = previous?.metadata.uid ?? `object-${version}`;
    stored.metadata.resourceVersion = String(version);
    records.set(name, stored);
    const reply = {
      status: method === "POST" ? 201 : 200,
      body: structuredClone(stored),
    };
    await hooks.committed?.(action, reply);
    return reply;
  };
  const restart = () =>
    client(
      secretHandler({
        namespace: "test",
        readToken,
        writeToken,
        api,
        now: () => clock.time,
      }),
    );
  return { records, calls, clock, hooks, restart, call: restart() };
}

for (const backend of [development, kubernetes]) {
  test(`${backend.name} authenticates, validates and rejects late dispatch after absent cleanup`, async (t) => {
    const { call, clock } = await backend(t);
    assert.equal(
      (await call("/v1/store-staged", stage, readToken)).status,
      401,
    );
    for (const writeBefore of [
      undefined,
      deadline,
      "invalid",
      "2030-02-30T14:00:00.000Z",
      "2030-04-06T15:00:00.000+01:00",
    ]) {
      assert.equal(
        (await call("/v1/store-staged", { ...stage, writeBefore })).status,
        400,
      );
    }
    assert.equal(
      (await call("/v1/store-staged", { ...stage, value: [] })).status,
      400,
    );
    assert.equal(
      (await call("/v1/store-staged", { ...stage, reference: "../invalid" }))
        .status,
      400,
    );
    clock.time = deadline;
    assert.deepEqual(await call("/v1/delete"), { status: 204 });
    assert.deepEqual(await call("/v1/store-staged", stage), {
      status: 409,
      body: { error: "stage_rejected" },
    });
    clock.time++;
    assert.equal((await call("/v1/store-staged", stage)).status, 409);
    assert.equal((await call("/v1/resolve")).status, 404);
  });

  test(`${backend.name} persists once, resolves after expiry and deletes only the matching record`, async (t) => {
    const { call, clock, restart } = await backend(t);
    assert.deepEqual(await call("/v1/store-staged", stage), { status: 204 });
    assert.equal(
      (
        await call("/v1/store-staged", {
          ...stage,
          value: { token: "replacement" },
        })
      ).status,
      409,
    );
    const other = {
      ...stage,
      reference: reference + "-other",
      value: { token: "other" },
    };
    assert.deepEqual(await call("/v1/store-staged", other), { status: 204 });
    clock.time++;
    const resumed = await restart();
    assert.deepEqual(await resumed("/v1/resolve"), {
      status: 200,
      body: stage.value,
    });
    assert.deepEqual(await resumed("/v1/delete"), { status: 204 });
    assert.deepEqual(await resumed("/v1/delete"), { status: 204 });
    assert.equal((await resumed("/v1/resolve")).status, 404);
    assert.deepEqual(
      await resumed("/v1/resolve", { reference: other.reference }),
      { status: 200, body: other.value },
    );
  });
}

test("development rechecks an admitted write queued behind another file commit", async (t) => {
  const syncing = Promise.withResolvers(),
    release = Promise.withResolvers(),
    admitted = Promise.withResolvers();
  let time = deadline - 1;
  let blockCommit = false;
  const { call } = await development(t, {
    async sync() {
      if (!blockCommit) return;
      syncing.resolve();
      await release.promise;
    },
    now() {
      admitted.resolve();
      return time;
    },
  });
  blockCommit = true;
  const first = call("/v1/store", { ...stage, reference: "secret://other" });
  await syncing.promise;
  const second = call("/v1/store-staged", stage);
  await admitted.promise;
  time = deadline;
  release.resolve();
  assert.deepEqual(await first, { status: 204 });
  assert.equal((await second).status, 409);
  assert.equal((await call("/v1/resolve")).status, 404);
});

test("development rejects expiry after writing the temporary file and before rename", async (t) => {
  const times = [deadline - 1, deadline - 1, deadline];
  const { call, directory, restart } = await development(t, {
    now: () => times.shift() ?? deadline,
  });
  assert.equal((await call("/v1/store-staged", stage)).status, 409);
  assert.deepEqual(await readdir(directory), ["store"]);
  assert.equal((await (await restart())("/v1/resolve")).status, 404);
});

test("development cleanup handles an uncertain rename and failed directory sync", async (t) => {
  let fail = false;
  const { call, restart } = await development(t, {
    async sync() {
      if (fail) throw new Error("sync failed");
    },
  });
  fail = true;
  assert.equal((await call("/v1/store-staged", stage)).status, 503);
  assert.equal((await call("/v1/resolve")).status, 503);
  assert.equal((await call("/v1/delete")).status, 503);
  fail = false;
  assert.deepEqual(await call("/v1/delete"), { status: 204 });
  assert.equal((await (await restart())("/v1/resolve")).status, 404);
});

test("development refuses recovery after an unsynced delete until directory sync succeeds", async (t) => {
  let failing = false;
  const attempts = [];
  const { call, directory, restart } = await development(t, {
    async sync(path) {
      attempts.push(path);
      if (failing) throw new Error("directory sync unavailable");
    },
  });
  assert.equal((await call("/v1/store-staged", stage)).status, 204);
  failing = true;
  assert.equal((await call("/v1/delete")).status, 503);
  assert.equal((await call("/v1/delete")).status, 503);
  attempts.length = 0;
  await assert.rejects(restart(), /directory sync unavailable/);
  assert.deepEqual(attempts, [directory]);
  failing = false;
  const recovered = await restart();
  assert.deepEqual(attempts, [directory, directory]);
  assert.equal((await recovered("/v1/delete")).status, 204);
  assert.equal((await recovered("/v1/resolve")).status, 404);
  assert.equal((await (await restart())("/v1/resolve")).status, 404);
});

test("Kubernetes rejects expiry while the credential PUT waits for transport", async () => {
  const { call, calls, hooks, clock, records } = kubernetes();
  hooks.queued = (action) => {
    if (action === "PUT") clock.time = deadline;
  };
  const result = await call("/v1/store-staged", stage);
  assert.equal(result.status, 409);
  assert.deepEqual(
    calls.map((entry) => entry.action),
    ["GET", "POST", "reserve", "DELETE", "GET"],
  );
  assert.equal(records.size, 1);
  assert.ok(calls.every((entry) => !entry.body?.data));
});

for (const paused of ["reserve", "PUT"]) {
  test(`Kubernetes cleanup fences an in-flight ${paused} even on another handler`, async () => {
    const { call, calls, hooks, clock, restart, records } = kubernetes();
    const sent = Promise.withResolvers(),
      resume = Promise.withResolvers();
    hooks.sent = async (action) => {
      if (action === paused) {
        sent.resolve();
        await resume.promise;
      }
    };
    const pending = call("/v1/store-staged", stage);
    await sent.promise;
    clock.time = deadline;
    const cleanup = restart();
    assert.equal((await cleanup("/v1/resolve")).status, 404);
    assert.deepEqual(await cleanup("/v1/delete"), { status: 204 });
    resume.resolve();
    assert.equal((await pending).status, paused === "reserve" ? 409 : 503);
    assert.equal((await cleanup("/v1/resolve")).status, 404);
    assert.equal(records.size, paused === "reserve" ? 1 : 0);
    assert.ok(
      calls
        .filter((x) => x.action === "reserve" || x.action === "POST")
        .every((x) => !x.body.data),
    );
    assert.equal(
      calls.filter((x) => x.action === "PUT").length,
      paused === "reserve" ? 0 : 1,
    );
  });
}

test("Kubernetes removes a confirmed late PUT using the committed version", async () => {
  const { call, calls, hooks, clock, records } = kubernetes();
  hooks.sent = (action) => {
    if (action === "PUT") clock.time = deadline;
  };
  assert.equal((await call("/v1/store-staged", stage)).status, 409);
  assert.deepEqual(calls.at(-2).body.preconditions, {
    uid: "object-2",
    resourceVersion: "3",
  });
  assert.equal(records.size, 1);
  assert.equal((await call("/v1/resolve")).status, 404);
});

test("Kubernetes cleanup fails closed if the conditional update wins between read and delete", async () => {
  const { call, hooks, clock } = kubernetes();
  const sent = Promise.withResolvers(),
    resume = Promise.withResolvers();
  hooks.sent = async (action) => {
    if (action === "PUT") {
      sent.resolve();
      await resume.promise;
    }
  };
  const pending = call("/v1/store-staged", stage);
  await sent.promise;
  clock.time = deadline;
  hooks.committed = (action) => {
    if (action === "PUT") throw new Error("unknown result");
  };
  hooks.sent = async (action) => {
    if (action === "DELETE") {
      delete hooks.sent;
      resume.resolve();
      await pending;
    }
  };
  assert.equal((await call("/v1/delete")).status, 503);
  assert.equal((await pending).status, 503);
  assert.deepEqual(await call("/v1/delete"), { status: 204 });
  assert.equal((await call("/v1/resolve")).status, 404);
});

test("Kubernetes never overwrites a replacement with an older conditional PUT", async () => {
  const { call, calls, hooks, records } = kubernetes();
  hooks.sent = (action) => {
    if (action !== "PUT") return;
    const { name, body } = calls.at(-1);
    // A published replacement has no dependency on the old reservation owner.
    records.set(name, {
      ...body,
      metadata: {
        ...body.metadata,
        uid: "replacement",
        resourceVersion: "100",
      },
      data: {
        ...body.data,
        value: Buffer.from('{"token":"other"}').toString("base64"),
      },
    });
  };
  assert.equal((await call("/v1/store-staged", stage)).status, 503);
  assert.deepEqual(await call("/v1/resolve"), {
    status: 200,
    body: { token: "other" },
  });
});

test("Kubernetes retains no credential or permanent per-key marker after an ambiguous late POST", async () => {
  const { call, calls, hooks, records, clock } = kubernetes();
  const sent = Promise.withResolvers(),
    resume = Promise.withResolvers();
  hooks.sent = async (action) => {
    if (action === "reserve") {
      sent.resolve();
      await resume.promise;
    }
  };
  hooks.committed = (action) => {
    if (action === "reserve") throw new Error("private backend detail");
  };
  const pending = call("/v1/store-staged", stage);
  await sent.promise;
  clock.time = deadline;
  assert.deepEqual(await call("/v1/delete"), { status: 204 });
  resume.resolve();
  assert.deepEqual(await pending, {
    status: 503,
    body: { error: "secret_store_unavailable" },
  });
  const lateSlot = calls.find((x) => x.action === "reserve").name;
  assert.equal(records.size, 0);
  assert.equal(
    calls.some((x) => x.action === "PUT"),
    false,
  );
  delete hooks.committed;
  const other = {
    ...stage,
    reference: reference + "-next",
    writeBefore: new Date(deadline + 1).toISOString(),
  };
  assert.deepEqual(await call("/v1/store-staged", other), { status: 204 });
  assert.equal(records.has(lateSlot), false);
  assert.equal(records.size, 2);
});

test("Kubernetes drains concurrent writes before retiring an uncertain slot owner", async () => {
  const { call, hooks, records } = kubernetes();
  const sent = Promise.withResolvers(),
    resume = Promise.withResolvers();
  hooks.sent = async (action) => {
    if (action === "PUT") {
      sent.resolve();
      await resume.promise;
    }
  };
  const first = call("/v1/store-staged", stage);
  await sent.promise;
  hooks.committed = (action) => {
    if (action === "reserve") throw new Error("unknown result");
  };
  const other = { ...stage, reference: reference + "-next" };
  assert.equal((await call("/v1/store-staged", other)).status, 503);
  assert.equal(records.size, 3);
  resume.resolve();
  assert.equal((await first).status, 204);
  assert.equal(records.size, 1);
  assert.equal((await call("/v1/resolve")).status, 200);
  assert.equal(
    (await call("/v1/resolve", { reference: other.reference })).status,
    404,
  );
});

test("Kubernetes never adopts an orphaned slot after ambiguous create and failed retirement", async () => {
  const { call, calls, hooks, records, clock } = kubernetes();
  hooks.committed = (action) => {
    if (action === "reserve") throw new Error("unknown result");
  };
  hooks.sent = (action) => {
    if (action === "DELETE") throw new Error("unavailable");
  };
  assert.equal((await call("/v1/store-staged", stage)).status, 503);
  const slot = calls.find((x) => x.action === "reserve").name;
  assert.equal(records.get(slot).data, undefined);
  clock.time = deadline;
  assert.equal((await call("/v1/store-staged", stage)).status, 409);
  assert.equal((await call("/v1/store", stage)).status, 503);
  assert.equal((await call("/v1/resolve")).status, 404);
  assert.equal(
    calls.some((x) => x.action === "PUT"),
    false,
  );
  delete hooks.committed;
  delete hooks.sent;
  const other = {
    ...stage,
    reference: reference + "-next",
    writeBefore: new Date(deadline + 1).toISOString(),
  };
  assert.equal((await call("/v1/store-staged", other)).status, 204);
  assert.equal(records.has(slot), false);
});

test("Kubernetes fails closed on ambiguous PUT results without replay and cleanup still works", async () => {
  for (const ambiguous of ["lost", "accepted", "missing", "mismatched"]) {
    const { call, calls, hooks } = kubernetes();
    hooks.committed = (action, reply) => {
      if (action !== "PUT") return;
      if (ambiguous === "lost") throw new Error("private backend detail");
      if (ambiguous === "accepted") reply.status = 202;
      if (ambiguous === "missing") delete reply.body;
      if (ambiguous === "mismatched") reply.body.metadata.uid = "wrong";
    };
    assert.deepEqual(await call("/v1/store-staged", stage), {
      status: 503,
      body: { error: "secret_store_unavailable" },
    });
    assert.equal(calls.filter((entry) => entry.action === "PUT").length, 1);
    assert.deepEqual(await call("/v1/delete"), { status: 204 });
    assert.equal((await call("/v1/resolve")).status, 404);
  }
});
