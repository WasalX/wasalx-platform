import { MockAgent } from "undici";
import { getSharedOutboundHttpPool } from "../../services/connector-worker/dist/packages/core/src/http-pool.js";

// Keep native fetch (including its internal HTTP 421 handling) and count
// dispatches below it. No sockets or global dispatcher changes.
export function mockXDispatcher(t) {
  const agent = new MockAgent();
  agent.disableNetConnect();
  t.after(() => agent.close());
  const pool = agent.get("https://api.x.com");
  const calls = [];
  t.mock.method(
    getSharedOutboundHttpPool("x"),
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
