import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { addCompanySignIn, companyRealm } from "./company-sign-in.fixture.mjs";
import { addAccountProvisioner } from "./invited-account.fixture.mjs";
import { addAccountHolders } from "./own-account.fixture.mjs";
import { pollFor } from "./poll-for.mjs";
import {
  storedSession,
  tenantId,
  withTenantTransaction,
} from "./signed-platform-fixture.mjs";

const docker = promisify(execFile);
const acr = "urn:wasalx:loa:2";
const supportView = "/app?view=support";
const sessionPrefix = "wasalx:portal:session:";

export async function prepareNativeStepUp({ freePort, nativeTenantRuntime }) {
  const scratch = await mkdtemp(join(tmpdir(), "wasalx-step-up-"));
  const name = "wasalx-keycloak-step-up-" + randomUUID();
  let stopPortal;
  const close = async () => {
    try {
      await stopPortal?.();
    } finally {
      try {
        await docker("docker", ["rm", "-f", name]).catch((error) => {
          if (!/No such container/iu.test(error.stderr ?? "")) throw error;
        });
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
  };

  try {
    const recipe = await readFile("Dockerfile.foundation-keycloak", "utf8");
    const image =
      /^FROM (quay\.io\/keycloak\/keycloak:[^ \r\n]+@sha256:[a-f0-9]{64}) AS keycloak$/mu.exec(
        recipe,
      )?.[1];
    assert.ok(image, "The foundation recipe must pin the Keycloak runtime");
    const keycloakPort = await freePort();
    const keycloak = "http://127.0.0.1:" + keycloakPort;
    const portalPort = await freePort();
    const origin = "http://127.0.0.1:" + portalPort;
    const realm = JSON.parse(
      await readFile("infra/docker/full/keycloak/wasalx-realm.json", "utf8"),
    );
    realm.realm = "step-up-journey";
    const issuer = keycloak + "/realms/" + realm.realm;
    const actors = ["en", "ar"].flatMap((locale) =>
      [1440, 390].map((width) => {
        const label = locale + "-" + width;
        return {
          locale,
          width,
          id: randomUUID(),
          username: "step-up-" + label,
          email: "step-up-" + label + "@example.test",
          password: "Qa9!" + randomBytes(24).toString("hex"),
          secret: randomBytes(32).toString("hex"),
          counter: 23,
        };
      }),
    );
    realm.users = actors.map((actor) => ({
      id: actor.id,
      username: actor.username,
      email: actor.email,
      enabled: true,
      emailVerified: true,
      firstName: "Synthetic",
      lastName: "Owner",
      attributes: { locale: [actor.locale] },
      credentials: [
        { type: "password", value: actor.password, temporary: false },
        {
          type: "otp",
          secretData: JSON.stringify({ value: actor.secret }),
          credentialData: JSON.stringify({
            subType: "hotp",
            algorithm: realm.otpPolicyAlgorithm,
            digits: realm.otpPolicyDigits,
            counter: actor.counter,
          }),
        },
      ],
    }));
    const portal = realm.clients.find(
      (client) => client.clientId === "wasalx-portal",
    );
    assert.ok(portal);
    portal.redirectUris = [
      origin + "/auth/callback",
      origin + "/invitations/callback",
    ];
    portal.webOrigins = [origin];
    portal.attributes = {
      "pkce.code.challenge.method":
        portal.attributes["pkce.code.challenge.method"],
      "backchannel.logout.url": origin + "/auth/backchannel-logout",
      "backchannel.logout.session.required": "true",
    };
    const provisionerSecret = randomBytes(32).toString("hex");
    addAccountProvisioner(realm, provisionerSecret);
    addCompanySignIn(realm);
    const accountHolders = addAccountHolders(realm);
    const company = companyRealm(keycloak, issuer);
    const realms = [realm, company.realm].map((data) => ({
      data,
      file: join(scratch, data.realm + "-realm.json"),
    }));
    for (const { data, file } of realms)
      await writeFile(file, JSON.stringify(data), { mode: 0o644, flag: "wx" });
    const theme = "/opt/keycloak/themes/wasalx";
    const mount = (source, target) => [
      "--mount",
      "type=bind,source=" + resolve(source) + ",target=" + target + ",readonly",
    ];
    await docker(
      "docker",
      [
        "run",
        "--detach",
        "--init",
        "--name",
        name,
        "--log-driver",
        "local",
        // Keycloak calls the company realm and the portal's sign-out address, both on this machine's loopback.
        "--network",
        "host",
        ...realms.flatMap(({ data, file }) =>
          mount(
            file,
            "/opt/keycloak/data/import/" + data.realm + "-realm.json",
          ),
        ),
        ...mount("infra/docker/full/keycloak/themes/wasalx", theme),
        ...mount("app/fonts", theme + "/login/resources/fonts"),
        ...mount("public", theme + "/login/resources/shared"),
        image,
        "start-dev",
        "--db=dev-mem",
        "--import-realm",
        "--hostname=" + keycloak,
        "--http-host=127.0.0.1",
        "--http-port=" + keycloakPort,
      ],
      { timeout: 60_000 },
    );
    await pollFor(
      async () => {
        const response = await fetch(
          issuer + "/.well-known/openid-configuration",
          { signal: AbortSignal.timeout(1000), redirect: "error" },
        ).catch(() => null);
        return response?.ok && (await response.json()).issuer === issuer;
      },
      "Native Keycloak step-up realm did not become ready",
      60_000,
      250,
    );
    stopPortal = await nativeTenantRuntime(issuer, portalPort, {
      IDENTITY_PROVISIONER_CLIENT_SECRET: provisionerSecret,
    });
    return {
      accountHolders,
      actors,
      company,
      issuer,
      origin,
      provisionerSecret,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function assertNativeStepUpJourneys(
  t,
  { admin, browser, redis },
  { actors, issuer, origin },
) {
  await withTenantTransaction(admin, (client) =>
    client.query(
      "UPDATE tenant_settings SET active_mfa_required_roles=ARRAY['agent']::text[] WHERE tenant_id=$1",
      [tenantId],
    ),
  );
  for (const actor of actors) {
    await t.test(
      actor.locale +
        " " +
        actor.width +
        "px: Keycloak step-up returns to a saved support approval",
      async () => {
        const copy = getMessages(actor.locale);
        let requestId;
        const reason = "Synthetic native step-up for " + actor.username;
        await withTenantTransaction(admin, async (client) => {
          await client.query(
            "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1::uuid,$1::uuid::text,$2,'Synthetic Step-up Owner')",
            [actor.id, actor.email],
          );
          await client.query(
            "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'tenant_owner')",
            [tenantId, actor.id],
          );
          const {
            rows: [request],
          } = await client.query(
            "INSERT INTO platform_support_access_requests (tenant_id,operator_subject,operator_email,operator_display_name,reason,requested_duration_seconds) VALUES ($1,$2,'support@example.test','Synthetic Support',$3,900) RETURNING id",
            [tenantId, actor.username, reason],
          );
          requestId = request.id;
        });
        const read = async () =>
          (
            await admin.query(
              "SELECT r.state, r.version::int, r.approved_by, " +
                "(SELECT count(*)::int FROM audit_events a WHERE a.tenant_id=r.tenant_id AND a.target_id=r.id::text " +
                "AND a.action='support_access.approved' AND a.actor_id=$3 AND a.new_value->>'state'='APPROVED') AS approvals " +
                "FROM platform_support_access_requests r WHERE r.tenant_id=$1 AND r.id=$2",
              [tenantId, requestId, actor.id],
            )
          ).rows;

        const context = await browser.newContext({
          locale: actor.locale,
          viewport: { width: actor.width, height: 900 },
        });
        try {
          await context.addCookies([
            { name: "wasalx_locale", value: actor.locale, url: origin },
          ]);
          const page = await context.newPage();
          const submitPassword = async () => {
            await page.locator("#password").fill(actor.password);
            await page.locator("#kc-login").click();
          };
          const session = () =>
            storedSession(
              context,
              redis,
              origin,
              "wasalx_session",
              sessionPrefix,
            );
          const row = page.getByRole("article").filter({ hasText: reason });
          const approve = async () => {
            await row
              .getByRole("button", {
                name: copy["tenant.support.actions.approveEllipsis"],
                exact: true,
              })
              .click();
            const [result] = await Promise.all([
              page.waitForResponse(
                (response) =>
                  response.url() ===
                    origin + "/api/support-access/" + requestId + "/approve" &&
                  response.request().method() === "POST",
              ),
              page
                .getByRole("alertdialog")
                .getByRole("button", {
                  name: copy["tenant.support.actions.approve"],
                  exact: true,
                })
                .click(),
            ]);
            return result;
          };

          await page.goto(
            origin +
              "/auth/login?tenant_id=" +
              tenantId +
              "&return_to=" +
              encodeURIComponent(supportView),
          );
          await expect(page.locator("#kc-form-login")).toBeVisible();
          await page.locator("#username").fill(actor.username);
          await submitPassword();
          await expect(page).toHaveURL(origin + supportView);
          await expect(
            page.locator('[data-application-ready="true"]'),
          ).toBeVisible();
          const initial = await session();
          assert.equal(initial.value.subject, actor.id);
          assert.equal(initial.value.role, "tenant_owner");
          assert.notEqual(initial.value.authenticationContext, acr);

          const denied = await approve();
          assert.equal(denied.status(), 403);
          assert.deepEqual(await read(), [
            { state: "PENDING", version: 1, approved_by: null, approvals: 0 },
          ]);
          const stepUp = page.getByRole("link", {
            name: copy["tenant.support.actions.reauthenticate"],
            exact: true,
          });
          const [authorization] = await Promise.all([
            page.waitForRequest((request) =>
              request
                .url()
                .startsWith(issuer + "/protocol/openid-connect/auth?"),
            ),
            stepUp.click(),
          ]);
          const query = new URL(authorization.url()).searchParams;
          assert.equal(query.get("acr_values"), acr);
          assert.equal(query.get("prompt"), "login");
          assert.equal(query.get("max_age"), "0");
          await expect(page.locator("#kc-attempted-username")).toHaveValue(
            actor.username,
          );
          await submitPassword();
          await expect(page.locator("#otp")).toBeVisible();

          const counter = Buffer.alloc(8);
          counter.writeBigUInt64BE(BigInt(actor.counter));
          const mac = createHmac("sha256", actor.secret)
            .update(counter)
            .digest();
          const value = mac.readUInt32BE(mac.at(-1) & 15);
          await page
            .locator("#otp")
            .fill(String((value & 0x7fffffff) % 1_000_000).padStart(6, "0"));
          const [callback] = await Promise.all([
            page.waitForResponse((response) => {
              const target = new URL(response.url());
              return (
                target.origin === origin &&
                target.pathname === "/auth/callback" &&
                target.searchParams.get("state") === query.get("state")
              );
            }),
            page.locator("#kc-login").click(),
            expect(page).toHaveURL(origin + supportView),
          ]);
          assert.equal(callback.status(), 307);
          assert.ok(new URL(callback.url()).searchParams.has("code"));
          await expect(
            page.locator('[data-application-ready="true"]'),
          ).toBeVisible();
          const upgraded = await session();
          assert.notEqual(upgraded.id, initial.id);
          assert.equal(upgraded.value.subject, actor.id);
          assert.equal(upgraded.value.tenantId, tenantId);
          assert.equal(upgraded.value.authenticationContext, acr);
          assert.equal(await redis.exists(sessionPrefix + initial.id), 0);

          assert.equal((await approve()).ok(), true);
          // The decision closes, and the request offers to end the access it now gives.
          await expect(page.getByRole("alertdialog")).toHaveCount(0);
          await expect(
            row.getByRole("button", {
              name: copy["tenant.support.actions.revokeEllipsis"],
              exact: true,
            }),
          ).toBeVisible();
          assert.deepEqual(await read(), [
            {
              state: "APPROVED",
              version: 2,
              approved_by: actor.id,
              approvals: 1,
            },
          ]);
        } finally {
          await context.close();
        }
      },
    );
  }
}
