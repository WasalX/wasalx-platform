// Runs only against the disposable, network-isolated compatibility database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  adminBaseUrl,
  adminRequest,
  login,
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
const administrator = await login(base, {
  username: required("KEYCLOAK_ADMIN"),
  password: required("KEYCLOAK_ADMIN_PASSWORD"),
});
const admin = (...args) => adminRequest(base, administrator, "wasalx", ...args);
const authority = randomUUID();
const user = `/users/${subject}`;
const endpoint = `/wasalx-membership/${subject}`;
const reconcile = (revision, active, owner = authority) =>
  call(endpoint, "PUT", {
    revision,
    authority: owner,
    active,
  });
async function expect(revision, active, state, enabled, owner) {
  const result = await reconcile(revision, active, owner);
  assert.equal(result.status, 200);
  assert.deepEqual(await readJson(result), { revision, state });
  const account = await readJson(await call(user));
  assert.equal(account.enabled, enabled);
  assert.ok(account.requiredActions.includes("CONFIGURE_TOTP"));
}

// Even a master-realm administrator may not act as the provisioner.
assert.equal(
  (await admin(endpoint, "PUT", { revision: "1", authority, active: false }))
    .status,
  403,
);
assert.equal((await reconcile("0", false)).status, 400);
assert.equal((await readJson(await call(user))).enabled, true);
await expect("1", false, "DISABLED", false);
await expect("1", false, "DISABLED", false);
assert.equal((await reconcile("1", true)).status, 409);
await expect("2", true, "RESTORED", true);
await expect("2", true, "ACTIVE", true);
assert.equal((await reconcile("2", false)).status, 409);
assert.equal((await reconcile("1", false)).status, 409);
await expect("3", false, "DISABLED", false);
// A second administrative disable is authoritative even with no bit transition.
assert.equal((await admin(user, "PUT", { enabled: false })).status, 204);
await expect("4", true, "UNOWNED", false);
await expect("5", false, "UNOWNED", false);
await expect("6", true, "UNOWNED", false);
assert.equal((await admin(user, "PUT", { enabled: true })).status, 204);
await expect("7", false, "DISABLED", false);
await expect("8", true, "UNOWNED", false, randomUUID());
assert.equal((await admin(user, "PUT", { enabled: true })).status, 204);
await expect("9", false, "DISABLED", false);
// Either serialization must leave the administrator's disable in effect.
const [override, recovery] = await Promise.all([
  admin(user, "PUT", { enabled: false }),
  reconcile("10", true),
]);
assert.equal(override.status, 204);
assert.equal(recovery.status, 200);
assert.ok(["RESTORED", "UNOWNED"].includes((await readJson(recovery)).state));
await expect("11", true, "UNOWNED", false);
