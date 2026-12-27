import assert from "node:assert/strict";
import test from "node:test";
import {
  customerChanges,
  customerConflicts,
  keepConflictWith,
} from "../lib/customers.ts";
import {
  parseClientRouting,
  type ClientRoute,
  type ClientRoutingDefinition,
} from "../packages/core/src/client-routing.ts";

const customer = (id: string, ...domains: string[]): ClientRoute => ({
  id,
  name: id,
  routeSourceId: "manual",
  zammadGroupId: "2",
  matchers: domains.map((value) => ({
    kind: "DOMAIN",
    value,
    sourceId: "manual",
  })),
});
const list = (
  clients: ClientRoute[],
  change: Partial<ClientRoutingDefinition> = {},
): ClientRoutingDefinition =>
  parseClientRouting({
    schemaVersion: 1,
    name: "Customers",
    supportGroupIds: ["2"],
    fallback: { zammadGroupId: "2" },
    sources: [
      {
        id: "manual",
        name: "Typed in",
        kind: "MANUAL",
        syncMode: "MANUAL",
        fieldMapping: {},
      },
    ],
    clients,
    ...change,
  });

test("the publish bar counts what new conversations would notice", () => {
  const live = list([customer("a", "a.example"), customer("b", "b.example")]);
  assert.equal(customerChanges(live, live).total, 0);
  assert.equal(customerChanges(live, { ...live, name: "Renamed" }).total, 0);
  assert.deepEqual(
    customerChanges(
      live,
      list(
        [customer("a", "a.example", "a2.example"), customer("c", "c.example")],
        {
          fallback: { zammadGroupId: "3" },
          supportGroupIds: ["3", "2"],
        },
      ),
    ),
    { added: 1, changed: 1, removed: 1, settings: 2, total: 5 },
  );
  assert.equal(
    customerChanges(
      { ...live, supportGroupIds: ["2", "3"] },
      { ...live, supportGroupIds: ["3", "2"] },
    ).total,
    0,
    "the order of teams is not a change",
  );
  assert.equal(
    customerChanges(null, live).added,
    2,
    "a first list adds every customer",
  );
});

test("a value two customers claim is named before the server refuses it", () => {
  const clients = [
    customer("a", "shared.example", "a.example"),
    customer("b", "Shared.EXAMPLE"),
    customer("c", "c.example", "c.example"),
  ];
  const conflicts = customerConflicts(clients);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0]!.customers, [0, 1]);
  assert.throws(() => list(clients));
  assert.equal(
    keepConflictWith(clients, conflicts[0]!, 0),
    null,
    "a customer never loses its last match",
  );
  const resolved = keepConflictWith(clients, conflicts[0]!, 1)!;
  assert.deepEqual(
    resolved[0]!.matchers.map(({ value }) => value),
    ["a.example"],
  );
  assert.deepEqual(customerConflicts(resolved), []);
  assert.doesNotThrow(() => list(resolved.slice(0, 2)));
});

test("identifiers and groups conflict only in the same namespace or connection", () => {
  const identifier = (id: string, namespace: string, value = "42") => ({
    ...customer(id),
    matchers: [
      {
        kind: "CLIENT_IDENTIFIER" as const,
        value,
        namespace,
        sourceId: "manual",
      },
    ],
  });
  assert.deepEqual(
    customerConflicts([identifier("a", "crm"), identifier("b", "erp")]),
    [],
  );
  assert.deepEqual(
    customerConflicts([identifier("a", "crm", ""), identifier("b", "crm", "")]),
    [],
    "an empty new row is not a conflict",
  );
  assert.equal(
    customerConflicts([identifier("a", "crm"), identifier("b", "crm")]).length,
    1,
  );
});
