import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { localeMetadata } from "../../lib/i18n/locales.ts";
import { IdentityAccountsService } from "../../services/control-api/dist/identity-accounts.service.js";
import { axeOnReady } from "../helpers/browser-readiness.mjs";
import {
  sha256,
  storedSession,
  tenantId,
  withTenantTransaction,
} from "./signed-platform-fixture.mjs";

const clientId = "wasalx-account-provisioner";
const provisionerRoles = [
  "manage-users",
  "manage-identity-providers",
  "view-events",
];
const inviteeEmail = (locale, width) =>
  `new-invitee-${locale}-${width}@example.test`;
const reservedEmail = inviteeEmail("ar", 390);

/** The client that `bootstrap-user.mjs` reconciles, expressed as realm import data. */
export function addAccountProvisioner(realm, secret) {
  realm.clients.push({
    clientId,
    enabled: true,
    publicClient: false,
    standardFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: true,
    fullScopeAllowed: false,
    clientAuthenticatorType: "client-secret",
    secret,
    defaultClientScopes: ["basic", "roles", "kc-admin-api"],
  });
  realm.users.push({
    username: `service-account-${clientId}`,
    enabled: true,
    serviceAccountClientId: clientId,
    clientRoles: { "realm-management": provisionerRoles },
  });
  // A workspace owner's account exists before the owner sets it up.
  realm.users.push({
    username: reservedEmail,
    email: reservedEmail,
    emailVerified: false,
    enabled: true,
    requiredActions: ["UPDATE_PASSWORD", "CONFIGURE_TOTP"],
  });
  realm.clientScopeMappings = {
    ...realm.clientScopeMappings,
    "realm-management": [{ client: clientId, roles: provisionerRoles }],
  };
}

/** An invitee without an account creates one, enrolls two-step sign-in, and lands in the workspace. */
export async function assertInvitedAccountJourneys(
  t,
  { admin, browser, redis },
  { issuer, origin },
) {
  for (const locale of ["en", "ar"]) {
    for (const width of [1440, 390]) {
      await t.test(
        `${locale} ${width}px: an invitee creates their account from the invitation`,
        async () => {
          const copy = getMessages(locale);
          const token = randomBytes(32).toString("base64url");
          const email = inviteeEmail(locale, width);
          const password = `Qa9!${randomBytes(12).toString("hex")}`;
          const { invitationId, workspace } = await withTenantTransaction(
            admin,
            async (client) => {
              const {
                rows: [invitation],
              } = await client.query(
                "INSERT INTO tenant_invitations (tenant_id,email,display_name,role,token_hash,expires_at,invited_by,create_idempotency_key,create_request_sha256) " +
                  "SELECT $1,$2,'Synthetic Invitee','agent',$3,now()+interval '1 day',user_id,$4,$3 FROM tenant_memberships WHERE tenant_id=$1 AND role='tenant_owner' LIMIT 1 RETURNING id",
                [tenantId, email, sha256(token), randomUUID()],
              );
              const {
                rows: [tenant],
              } = await client.query("SELECT name FROM tenants WHERE id=$1", [
                tenantId,
              ]);
              return { invitationId: invitation.id, workspace: tenant.name };
            },
          );
          const accountEvents = async () =>
            (
              await admin.query(
                "SELECT actor_type,actor_id,new_value FROM audit_events WHERE tenant_id=$1 AND target_id=$2 AND action='account.sign_in_created'",
                [tenantId, invitationId],
              )
            ).rows;

          const context = await browser.newContext({
            locale,
            viewport: { width, height: 900 },
          });
          try {
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: origin },
            ]);
            const page = await context.newPage();
            const link = `${origin}/invitations/accept#token=${token}`;
            await page.goto(link);
            const field = (name) =>
              page.getByLabel(copy[`invitation.account.${name}`], {
                exact: true,
              });
            await expect(page.getByRole("heading", { level: 1 })).toHaveText(
              copy["invitation.account.title"].replace(
                "{workspace}",
                workspace,
              ),
            );
            await expect(page.locator("html")).toHaveAttribute(
              "dir",
              localeMetadata[locale].direction,
            );
            assert.equal(new URL(page.url()).hash, "");
            await expect(field("email")).toHaveValue(email);
            await expect(field("firstName")).toHaveValue("Synthetic");
            await expect(field("lastName")).toHaveValue("Invitee");
            assert.deepEqual(
              (await (await axeOnReady(page)).analyze()).violations,
              [],
            );
            assert.ok(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth,
              ),
            );

            const submit = page.getByRole("button", {
              name: copy["invitation.account.submit"],
              exact: true,
            });
            await field("password").fill("too-short");
            await submit.click();
            await expect(field("password")).toBeFocused();
            await expect(field("password")).toHaveAccessibleDescription(
              copy["invitation.account.passwordError"],
            );
            assert.deepEqual(await accountEvents(), []);

            await field("password").fill(password);
            await submit.click();
            await page.waitForURL((url) =>
              url.href.startsWith(`${issuer}/protocol/openid-connect/auth`),
            );
            assert.deepEqual(await accountEvents(), [
              {
                actor_type: "SYSTEM",
                actor_id: "invitation-account-setup",
                new_value: { source: "INVITATION" },
              },
            ]);
            await expect(page.locator("#username")).toHaveValue(email);
            await page.locator("#password").fill(password);
            await page.locator("#kc-login").click();
            await page.locator("#mode-manual").click();
            const secret = await page
              .locator("#kc-totp-secret-key")
              .innerText();
            await page.locator("#totp").fill(totp(secret));
            await page.locator("#saveTOTPBtn").click();
            await page.waitForURL(`${origin}/app`);

            const session = await storedSession(
              context,
              redis,
              origin,
              "wasalx_session",
              "wasalx:portal:session:",
            );
            assert.equal(session.value.tenantId, tenantId);
            assert.equal(session.value.role, "agent");
            assert.deepEqual(
              (
                await admin.query(
                  "SELECT i.state,u.email,m.role FROM tenant_invitations i JOIN users u ON u.id=i.accepted_by " +
                    "JOIN tenant_memberships m ON m.user_id=u.id AND m.tenant_id=i.tenant_id WHERE i.id=$1",
                  [invitationId],
                )
              ).rows,
              [{ state: "ACCEPTED", email, role: "agent" }],
            );

            await page.goto(link);
            await page.waitForURL(
              "**/invitations/result?state=expired_or_used",
            );
          } finally {
            await context.close();
          }
        },
      );
    }
  }
}

/** A code for the current period, or for a later one because Keycloak accepts each code once. */
export function totp(base32, later = 0) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...base32.replace(/\s/gu, "")]
    .map((character) =>
      alphabet.indexOf(character).toString(2).padStart(5, "0"),
    )
    .join("");
  const key = Buffer.from(
    bits.match(/.{8}/gu).map((byte) => Number.parseInt(byte, 2)),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + later));
  const mac = createHmac("sha256", key).update(counter).digest();
  const value = mac.readUInt32BE(mac.at(-1) & 15) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, "0");
}

/** Calls the identity provider from this process as the control API's provisioner client. */
export async function withIdentityAccounts(
  { issuer, provisionerSecret },
  operation,
) {
  const previous = {
    OIDC_ISSUER: process.env.OIDC_ISSUER,
    IDENTITY_PROVISIONER_CLIENT_SECRET:
      process.env.IDENTITY_PROVISIONER_CLIENT_SECRET,
  };
  process.env.OIDC_ISSUER = issuer;
  process.env.IDENTITY_PROVISIONER_CLIENT_SECRET = provisionerSecret;
  try {
    return await operation(new IdentityAccountsService());
  } finally {
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}
