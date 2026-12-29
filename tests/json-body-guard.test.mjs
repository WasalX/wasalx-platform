import assert from "node:assert/strict";
import test from "node:test";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { registerJsonBodyGuard } from "../services/control-api/dist/json-body-guard.js";

test("JSON body guard rejects invalid JSON body values before the handler", async () => {
  const adapter = new FastifyAdapter();
  const fastify = adapter.getInstance();
  registerJsonBodyGuard(adapter);
  let handlerCalls = 0;
  fastify.post("/body", async (request) => {
    handlerCalls += 1;
    return request.body;
  });
  try {
    for (const value of [null, "text", 42, true]) {
      const response = await fastify.inject({
        method: "POST",
        url: "/body",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify(value),
      });
      assert.equal(response.statusCode, 400);
      assert.deepEqual(response.json(), {
        statusCode: 400,
        message: "JSON request body must be an object or array",
        error: "Bad Request",
      });
    }
    assert.equal(handlerCalls, 0);
  } finally {
    await fastify.close();
  }
});

test("JSON body guard preserves object, array, and non-JSON body handling", async () => {
  const adapter = new FastifyAdapter();
  const fastify = adapter.getInstance();
  registerJsonBodyGuard(adapter);
  fastify.post("/body", async (request) => request.body);
  try {
    const object = await fastify.inject({
      method: "POST",
      url: "/body",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ ok: true }),
    });
    assert.equal(object.statusCode, 200);
    assert.deepEqual(object.json(), { ok: true });

    const array = await fastify.inject({
      method: "POST",
      url: "/body",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify(["ok"]),
    });
    assert.equal(array.statusCode, 200);
    assert.deepEqual(array.json(), ["ok"]);

    const text = await fastify.inject({
      method: "POST",
      url: "/body",
      headers: { "content-type": "text/plain" },
      payload: "text",
    });
    assert.equal(text.statusCode, 200);
    assert.equal(text.body, "text");
  } finally {
    await fastify.close();
  }
});
