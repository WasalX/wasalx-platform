import { channel } from "node:diagnostics_channel";
import { mkdirSync, openSync, readFileSync, writeSync } from "node:fs";

const teamPath = "/api/team";
const journalPath = (port) => `.wrangler/e2e-team-sockets-${port}.jsonl`;

const fixturePort = Number(process.env.WASALX_E2E_TEAM_SOCKET_PORT);
if (fixturePort) {
  mkdirSync(".wrangler", { recursive: true });
  const journal = openSync(journalPath(fixturePort), "w");
  const record = (event, fields = {}) => {
    writeSync(
      journal,
      JSON.stringify({ event, at: Date.now(), pid: process.pid, ...fields }) +
        "\n",
    );
  };

  record("server-start");
  process.once("exit", (code) => record("server-exit", { code }));
  channel("net.server.socket").subscribe(({ socket }) => {
    if (socket.localPort !== fixturePort) return;
    const socketId = socket.remotePort;
    socket.once("timeout", () => record("server-socket-timeout", { socketId }));
    socket.once("close", (hadError) =>
      record("server-socket-close", { socketId, hadError }),
    );
  });
  channel("http.server.request.start").subscribe(
    ({ request, socket, response }) => {
      if (socket.localPort !== fixturePort) return;
      // Close after the response so Playwright cannot pool a socket that may time out.
      response.setHeader("Connection", "close");
      if (request.method !== "GET" || request.url !== teamPath) return;
      const socketId = socket.remotePort;
      record("server-request", { socketId });
      response.once("finish", () =>
        record("server-response", { socketId, status: response.statusCode }),
      );
    },
  );
}

/**
 * @param {import("@playwright/test").Route} route
 * @param {import("@playwright/test").Page} page
 */
export async function fetchTeamPassThrough(route, page) {
  if (
    process.env.WASALX_E2E_PLATFORM_URL ||
    process.env.WASALX_E2E_REUSE_SERVER === "1"
  ) {
    return route.fetch();
  }

  const url = new URL(route.request().url());
  const startedAt = Date.now();
  const clientSockets = [];
  const requests = channel("http.client.request.created");
  const observe = ({ request }) => {
    if (
      request.method !== "GET" ||
      request.path !== teamPath ||
      request.getHeader("host") !== url.host
    )
      return;
    request.once("socket", (socket) => {
      const event = {
        at: Date.now(),
        socketId: socket.localPort,
        reusedSocket: request.reusedSocket,
      };
      clientSockets.push(event);
      if (socket.connecting) {
        socket.once("connect", () => {
          event.socketId = socket.localPort;
        });
      }
    });
  };

  requests.subscribe(observe);
  try {
    return await route.fetch();
  } catch (error) {
    let serverEvents = null;
    try {
      const socketIds = new Set(clientSockets.map(({ socketId }) => socketId));
      const journal = readFileSync(journalPath(url.port), "utf8");
      serverEvents = journal
        .slice(0, journal.lastIndexOf("\n") + 1)
        .trimEnd()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter(
          ({ event, socketId, at }) =>
            event === "server-start" ||
            event === "server-exit" ||
            (socketId !== undefined && socketIds.has(socketId)) ||
            (event === "server-request" && at >= startedAt),
        );
    } catch {
      // Keep the original pass-through error if the fixture journal is unavailable.
    }
    process.stderr.write(
      JSON.stringify({
        event: "team-pass-through-failed",
        at: Date.now(),
        pid: process.pid,
        startedAt,
        pageClosed: page.isClosed(),
        clientSockets,
        serverEvents,
      }) + "\n",
    );
    throw error;
  } finally {
    requests.unsubscribe(observe);
  }
}
