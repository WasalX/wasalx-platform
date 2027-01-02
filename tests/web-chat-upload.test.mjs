import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  reserveWebChatUpload,
  resolveWebChatMedia,
} from "../services/control-api/dist/web-chat-media.js";
import { MediaService } from "../services/connector-worker/dist/packages/core/src/media.js";
import { storeWebChatUpload } from "../services/connector-worker/dist/services/connector-worker/src/web-chat-upload.js";

const scope = {
  tenantId: randomUUID(),
  connectionId: randomUUID(),
  visitorAddress: "anonymous:" + "a".repeat(64),
  direction: "INBOUND",
};
const authorized = {
  ...scope,
  lockVisitor: async () => ({ ...scope, expiresAt: 1_900_000_000 }),
};
const id = randomUUID();
const bytes = Buffer.from("%PDF-synthetic");
const input = {
  bytes,
  mimeType: "application/pdf",
  operationId: "upload_1",
  requestId: "request",
  traceId: "trace",
};

test("reject invalid identifiers, direction, size, signatures and MIME before reserving or resolving", async () => {
  let calls = 0;
  const client = {
    getTransactionStatus: () => "T",
    query: async () => {
      calls++;
      throw new Error("unexpected query");
    },
  };
  for (const patch of [
    { operationId: "" },
    { operationId: "token/path" },
    { operationId: "x".repeat(129) },
    { mimeType: "toString" },
    { mimeType: "image/jpeg" },
    { mimeType: "application/pdf; charset=utf-8" },
    { bytes: new Uint8Array() },
    { bytes: new Uint8Array(25_000_001) },
  ])
    await assert.rejects(
      reserveWebChatUpload(client, scope, { ...input, ...patch }),
    );
  for (const ids of [
    [],
    [id, id],
    ["opaque/path"],
    Array.from({ length: 17 }, () => randomUUID()),
  ])
    await assert.rejects(resolveWebChatMedia(client, authorized, ids));
  const outbound = { ...scope, direction: "OUTBOUND" };
  await assert.rejects(reserveWebChatUpload(client, outbound, input));
  await assert.rejects(resolveWebChatMedia(client, outbound, [id]));
  client.getTransactionStatus = () => "I";
  await assert.rejects(reserveWebChatUpload(client, scope, input));
  await assert.rejects(resolveWebChatMedia(client, scope, [id]));
  assert.equal(calls, 0);
  client.getTransactionStatus = () => "T";
  client.query = async () => {
    calls++;
    return {};
  };
  for (const visitor of [
    null,
    {
      ...scope,
      visitorAddress: "verified:" + "b".repeat(64),
      expiresAt: 1_900_000_000,
    },
  ]) {
    const denied = { ...scope, lockVisitor: async () => visitor };
    await assert.rejects(
      reserveWebChatUpload(client, denied, input),
      /media unavailable/,
    );
    await assert.rejects(
      resolveWebChatMedia(client, denied, [id]),
      /media unavailable/,
    );
  }
  assert.equal(calls, 4);
});

test("a rejected scan, failed storage or mismatched reservation can never promote a grant", async () => {
  for (const state of ["INFECTED", "ERROR", "CLEAN", "MISSING"]) {
    const writes = [];
    let scans = 0;
    const media = new MediaService(
      {
        scan: async () => {
          scans++;
          return { state, engine: "synthetic" };
        },
      },
      {
        put: async () => {
          writes.push("put");
          throw new Error("sensitive storage details");
        },
        signedUrl: async () => writes.push("signed"),
      },
      {
        findByHash: async () => null,
        reserve: async (record) => ({ ...record, scanState: "STAGING" }),
        promote: async () => writes.push("promote"),
      },
    );
    const client = {
      getTransactionStatus: () => "T",
      query: async (sql) => {
        if (sql.startsWith("SELECT pg_advisory")) return {};
        if (sql.includes("FOR UPDATE"))
          return {
            rows:
              state === "MISSING"
                ? []
                : [{ mime: input.mimeType, days: 2, ready: false }],
          };
        writes.push("grant");
      },
    };
    await assert.rejects(
      storeWebChatUpload(client, media, {
        tenantId: scope.tenantId,
        id,
        bytes,
      }),
      {
        message:
          { INFECTED: "Malware detected", ERROR: "Media scanner unavailable" }[
            state
          ] ?? "Web chat upload unavailable",
      },
    );
    assert.equal(scans, state === "MISSING" ? 0 : 1);
    assert.deepEqual(writes, state === "CLEAN" ? ["put"] : []);
  }
});

test("a full batch resolves in one ordered media read with only adapter fields", async () => {
  const ids = Array.from({ length: 16 }, () => randomUUID());
  const expiresAt = new Date("2030-01-02T00:00:00Z");
  const rows = ids.map((id) => ({
    id,
    mimeType: input.mimeType,
    byteSize: bytes.length,
    expiresAt,
    objectKey: "private",
  }));
  let reads = 0;
  const client = {
    getTransactionStatus: () => "T",
    query: async (sql, values) => {
      if (sql.startsWith("SELECT pg_advisory")) return {};
      if (sql.includes("retention_policies")) return { rows: [{ days: 1 }] };
      reads++;
      assert.deepEqual(values, [
        scope.tenantId,
        scope.connectionId,
        scope.visitorAddress,
        ids,
        1,
        1_900_000_000,
      ]);
      return { rows };
    },
  };
  assert.deepEqual(
    await resolveWebChatMedia(client, authorized, ids),
    ids.map((id) => ({
      ...scope,
      id,
      mimeType: input.mimeType,
      byteSize: bytes.length,
      scanState: "CLEAN",
      expiresAt: expiresAt.toISOString(),
    })),
  );
  assert.equal(reads, 1);
  rows[0].byteSize = 0;
  await assert.rejects(resolveWebChatMedia(client, authorized, ids));
  rows[0].byteSize = bytes.length;
  rows.reverse();
  await assert.rejects(resolveWebChatMedia(client, authorized, ids));
  rows.pop();
  await assert.rejects(resolveWebChatMedia(client, authorized, ids));
});
