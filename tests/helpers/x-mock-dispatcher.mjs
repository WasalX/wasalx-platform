import { MockAgent } from "undici";
import { getSharedOutboundHttpPool } from "../../services/connector-worker/dist/packages/core/src/http-pool.js";

export function mockXDispatcher(t) {
  return mockPoolDispatcher(t, "x", "https://api.x.com");
}

// Keep native fetch (including its internal HTTP 421 handling) and count
// dispatches below it. No sockets or global dispatcher changes.
export function mockPoolDispatcher(t, name, origin) {
  const agent = new MockAgent();
  agent.disableNetConnect();
  t.after(() => agent.close());
  const pool = agent.get(origin);
  const calls = [];
  t.mock.method(
    getSharedOutboundHttpPool(name),
    "dispatch",
    (options, handler) => {
      calls.push([options.method, options.path]);
      return agent.dispatch(options, handler);
    },
  );
  return {
    calls,
    reply(path, status, body, method = "POST") {
      pool.intercept({ method, path }).reply(status, body).persist();
    },
  };
}
