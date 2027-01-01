// Runs only against the disposable, network-isolated compatibility database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  adminBaseUrl,
  adminRequest,
  readJson,
  required,
} from "./admin-rest.mjs";

const subject = required("PROBE_ID");
const base = adminBaseUrl();
const response = await fetch(
  `${base}/realms/wasalx/protocol/openid-connect/token`,
  {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: "wasalx-account-provisioner",
      client_secret: required("PROVISIONER_SECRET"),
    }),
  },
);
assert.equal(response.status, 200);
const { access_token: token } = await readJson(response);
const call = (...args) => adminRequest(base, token, "wasalx", ...args);
const authority = randomUUID();
const user = `/users/${subject}`;
const reconcile = (revision, active, owner = authority) =>
  call(`/wasalx-membership/${subject}`, "PUT", {
    revision,
    authority: owner,
    active,
  });
async function expect(revision, active, state, enabled, owner) {
  const result = await reconcile(revision, active, owner);
  assert.equal(result.status, 200);
  assert.deepEqual(await readJson(result), { revision, state });
  assert.equal((await readJson(await call(user))).enabled, enabled);
}

await expect("1", false, "DISABLED", false);
await expect("1", false, "DISABLED", false);
await expect("2", true, "RESTORED", true);
await expect("2", true, "ACTIVE", true);
assert.equal((await reconcile("1", false)).status, 409);
await expect("3", false, "DISABLED", false);
// A second administrative disable is authoritative even with no bit transition.
assert.equal((await call(user, "PUT", { enabled: false })).status, 204);
await expect("4", true, "UNOWNED", false);
await expect("5", false, "UNOWNED", false);
await expect("6", true, "UNOWNED", false);
assert.equal((await call(user, "PUT", { enabled: true })).status, 204);
await expect("7", false, "DISABLED", false);
await expect("8", true, "UNOWNED", false, randomUUID());
