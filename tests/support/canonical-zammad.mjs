import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export function newWork() {
  return {
    tenantId: randomUUID(),
    connectionId: randomUUID(),
    revisionId: randomUUID(),
    conversationId: randomUUID(),
    messageId: randomUUID(),
  };
}
export const expectedWrites = [
  "users",
  "tickets",
  "ticket_articles",
  "tickets/47",
];

// Synthetic HTTP boundary shared by the unit and PostgreSQL scenarios.
export function syntheticZammad(tenantId) {
  const writes = [];
  const articles = [];
  const tickets = [];
  let user;
  const secrets = {
    async resolve(reference, owner) {
      assert.deepEqual(owner, { kind: "zammad", tenantId, purpose: "service" });
      assert.equal(reference, `secret://tenants/${tenantId}/zammad/service`);
      return { token: "synthetic" };
    },
  };
  const server = {
    writes,
    articles,
    tickets,
    secrets,
    hidden: false,
    lose: undefined,
    async fetchImpl(url, init) {
      assert.equal(url.origin, "https://zammad.example.invalid");
      assert.equal(init.headers.authorization, "Token token=synthetic");
      const path = url.pathname.slice("/api/v1/".length);
      const data = init.body && JSON.parse(init.body);
      if (data) writes.push(path);
      if (path === "users/search") return Response.json(user ? [user] : []);
      if (path === "users") user = { ...data, id: 22, lastname: "" };
      if (path === "users" || path === "users/22") return Response.json(user);
      if (path === "tickets/search")
        return Response.json(server.hidden ? [] : tickets);
      if (path === "tickets") {
        const { article, ...ticket } = data;
        tickets.push({ ...ticket, state: "open", id: 47 });
        articles.push({ ...article, id: 61, ticket_id: 47 });
      } else if (path === "ticket_articles") {
        articles.push({ ...data, id: 62 });
      } else if (path === "ticket_articles/by_ticket/47") {
        return Response.json(server.hidden ? [] : articles);
      } else if (path === "tickets/47") {
        if (data) Object.assign(tickets[0], data);
      } else assert.fail("Unexpected synthetic request");
      if (server.lose === path) {
        server.lose = undefined;
        throw new Error("Lost synthetic response");
      }
      return Response.json(
        path === "ticket_articles" ? articles.at(-1) : tickets[0],
      );
    },
  };
  return server;
}

export const directText = {
  text: true,
  direct: true,
  groups: false,
  location: false,
  media: false,
  choices: "NONE",
  templates: false,
  flows: false,
  reactions: false,
  customerServiceWindowSeconds: null,
  publicComments: false,
};
