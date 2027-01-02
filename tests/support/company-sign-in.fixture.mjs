import assert from "node:assert/strict";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { expect } from "@playwright/test";
import { companySignInAlias } from "../../packages/core/src/company-sign-in.ts";
import { IdentityProvidersService } from "../../services/control-api/dist/identity-providers.service.js";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { localeMetadata } from "../../lib/i18n/locales.ts";
import { axeOnReady } from "../helpers/browser-readiness.mjs";
import { totp, withIdentityAccounts } from "./invited-account.fixture.mjs";
import {
  sha256,
  storedSession,
  tenantId,
  withTenantTransaction,
} from "./signed-platform-fixture.mjs";

const domain = "acme.example.test";
const pendingDomain = "pending.example.test";
const samlEntityId = "https://identity.acme.example.test/saml";
const alias = companySignInAlias(tenantId);
const settingsView = "/app?view=settings&tab=security";
const execution = (authenticator, priority, change = {}) => ({
  authenticator,
  authenticatorFlow: false,
  requirement: "REQUIRED",
  priority,
  userSetupAllowed: false,
  ...change,
});

/** What `bootstrap-user.mjs` reconciles for company sign-in, expressed as realm import data. */
export function addCompanySignIn(realm) {
  const flow = (alias, authenticationExecutions, topLevel = false) => ({
    alias,
    providerId: "basic-flow",
    topLevel,
    builtIn: false,
    authenticationExecutions,
  });
  const level = (name, condition, authenticator) =>
    flow(name, [
      execution("conditional-level-of-authentication", 10, {
        authenticatorConfig: condition,
      }),
      execution(authenticator, 20),
    ]);
  const [one, two] = realm.authenticatorConfig.map((entry) => entry.alias);
  realm.authenticationFlows
    .find((entry) => entry.alias === realm.browserFlow)
    .authenticationExecutions.push(
      execution("identity-provider-redirector", 15, {
        requirement: "ALTERNATIVE",
      }),
    );
  realm.authenticationFlows.push(
    level("wasalx-company-loa1", one, "allow-access-authenticator"),
    level("wasalx-company-loa2", two, "auth-otp-form"),
    flow(
      "wasalx-company-step-up",
      ["wasalx-company-loa1", "wasalx-company-loa2"].map(
        (flowAlias, index) => ({
          authenticatorFlow: true,
          flowAlias,
          requirement: "CONDITIONAL",
          priority: 10 * (index + 1),
          userSetupAllowed: false,
        }),
      ),
      true,
    ),
  );
  const portal = realm.clients.find(
    (client) => client.clientId === "wasalx-portal",
  );
  for (const [note, claim] of [
    ["identity_provider", "identity_provider"],
    ["identity_provider_identity", "broker_identity"],
    ["company_binding", "company_binding"],
  ]) {
    portal.protocolMappers.push({
      name: claim,
      protocol: "openid-connect",
      protocolMapper: "oidc-usersessionmodel-note-mapper",
      config: {
        "user.session.note": note,
        "claim.name": claim,
        "jsonType.label": "String",
        ...(claim === "identity_provider" && { "id.token.claim": "true" }),
        "access.token.claim": "true",
      },
    });
  }
}

/** A second realm that stands in for a customer's own identity provider. */
export function companyRealm(keycloak, issuer) {
  const secret = randomBytes(24).toString("hex");
  const endpoint = `${issuer}/broker/${alias}/endpoint`;
  const person = (protocol, locale, denial) => ({
    protocol,
    locale,
    denial,
    email: `${protocol}-${locale}-${randomBytes(6).toString("hex")}@${denial ? pendingDomain : domain}`,
    password: randomBytes(16).toString("hex"),
  });
  const people = [
    ...["oidc", "saml"].flatMap((p) => [person(p, "en"), person(p, "ar")]),
    person("saml", "en", "pending"),
    person("saml", "ar", "removed"),
  ];
  return {
    people,
    secret,
    endpoint,
    issuer: `${keycloak}/realms/acme`,
    realm: {
      realm: "acme",
      enabled: true,
      clients: [
        {
          clientId: "wasalx",
          enabled: true,
          publicClient: false,
          secret,
          redirectUris: [endpoint],
        },
        {
          clientId: samlEntityId,
          protocol: "saml",
          enabled: true,
          redirectUris: [endpoint],
          attributes: {
            "saml.client.signature": "false",
            "saml.server.signature": "true",
            "saml.assertion.signature": "true",
            "saml.force.post.binding": "true",
          },
          protocolMappers: [
            {
              name: "email",
              protocol: "saml",
              protocolMapper: "saml-user-property-mapper",
              config: {
                "user.attribute": "email",
                "attribute.name": "email",
                "attribute.nameformat": "Basic",
              },
            },
          ],
        },
      ],
      users: people.map(({ email, password }) => ({
        username: email,
        email,
        emailVerified: true,
        enabled: true,
        firstName: "Synthetic",
        lastName: "Colleague",
        credentials: [{ type: "password", value: password, temporary: false }],
      })),
    },
  };
}

/** People join and return through their company, and the owner requires it from settings. */
export async function assertCompanySignInJourneys(t, resources, native) {
  const { admin } = resources;
  await saveOidcProvider({ admin, ...native });
  await assertProviderJourneys(t, resources, native, "oidc");
  await switchToSaml({ admin, ...native });
  await assertProviderJourneys(t, resources, native, "saml");
}

async function assertProviderJourneys(
  t,
  { admin, browser, redis },
  { origin, company },
  protocol,
) {
  const people = company.people.filter(
    (person) => person.protocol === protocol,
  );
  assert.equal(people.filter(({ denial }) => !denial).length, 2);
  assert.deepEqual(
    people.flatMap(({ denial }) => (denial ? [denial] : [])),
    protocol === "saml" ? ["pending", "removed"] : [],
  );
  for (const [index, person] of people.entries()) {
    const { locale, denial } = person;
    const width = locale === "en" ? 1440 : 390;
    await t.test(
      denial
        ? `saml ${locale}: reject a signed invitation when the domain is ${denial} after routing`
        : `${protocol} ${locale} ${width}px: a colleague joins and returns through company sign-in`,
      async () => {
        const copy = getMessages(locale);
        const token = randomBytes(32).toString("base64url");
        await withTenantTransaction(admin, (client) =>
          client.query(
            "INSERT INTO tenant_invitations (tenant_id,email,display_name,role,token_hash,expires_at,invited_by,create_idempotency_key,create_request_sha256) " +
              "SELECT $1,$2,'Synthetic Colleague','tenant_owner',$3,now()+interval '1 day',user_id,$4,$3 FROM tenant_memberships WHERE tenant_id=$1 AND role='tenant_owner' LIMIT 1",
            [tenantId, person.email, sha256(token), randomUUID()],
          ),
        );
        // Route a matching invitation normally. Withdraw proof before the IdP signs
        // the response, leaving the broker and the invitation untouched.
        if (denial) {
          const result = await withTenantTransaction(admin, (client) =>
            client.query(
              "UPDATE tenant_sign_in_domains SET verified_at=now() WHERE tenant_id=$1 AND domain=$2 AND verified_at IS NULL",
              [tenantId, pendingDomain],
            ),
          );
          assert.equal(result.rowCount, 1);
        }
        const options = { locale, viewport: { width, height: 900 } };
        const open = async () => {
          const context = await browser.newContext(options);
          await context.addCookies([
            { name: "wasalx_locale", value: locale, url: origin },
          ]);
          return { context, page: await context.newPage() };
        };
        const companyPassword = async (page, start) => {
          // Observe the request before Keycloak can redirect to a login action.
          const [request] = await Promise.all([
            protocol === "saml"
              ? page.waitForRequest((request) => {
                  const url = new URL(request.url());
                  return (
                    request.isNavigationRequest() &&
                    url.origin + url.pathname ===
                      `${company.issuer}/protocol/saml` &&
                    url.searchParams.has("SAMLRequest")
                  );
                })
              : undefined,
            start(),
          ]);
          await page.waitForURL((url) =>
            url.href.startsWith(company.issuer + "/"),
          );
          if (denial) {
            const result = await withTenantTransaction(admin, (client) =>
              client.query(
                denial === "pending"
                  ? "UPDATE tenant_sign_in_domains SET verified_at=NULL WHERE tenant_id=$1 AND domain=$2"
                  : "DELETE FROM tenant_sign_in_domains WHERE tenant_id=$1 AND domain=$2",
                [tenantId, pendingDomain],
              ),
            );
            assert.equal(result.rowCount, 1);
          }
          await page.locator("#username").fill(person.email);
          await page.locator("#password").fill(person.password);
          const login = page.locator("#kc-login");
          if (protocol === "oidc") return login.click();
          const [response] = await Promise.all([
            page.waitForResponse(
              (response) =>
                response.url() === company.endpoint &&
                response.request().method() === "POST",
            ),
            login.click(),
          ]);
          const form = new URLSearchParams(response.request().postData());
          const query = new URL(request.url()).searchParams;
          assert.ok(query.get("SAMLRequest"));
          assert.ok(form.get("SAMLResponse"));
          assert.ok(
            query.get("RelayState") &&
              query.get("RelayState") === form.get("RelayState"),
          );
          assert.ok(
            response.status() < 400,
            `SAML broker returned HTTP ${response.status()}`,
          );
        };
        const session = (context) =>
          storedSession(
            context,
            redis,
            origin,
            "wasalx_session",
            "wasalx:portal:session:",
          );
        const assertAccessible = async (page) => {
          await expect(page.locator("html")).toHaveAttribute(
            "dir",
            localeMetadata[locale].direction,
          );
          assert.deepEqual(
            (
              await (
                await axeOnReady(page)
              )
                .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
                .analyze()
            ).violations,
            [],
          );
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= window.innerWidth,
            ),
          );
        };

        let authenticator;
        let userId;
        const first = await open();
        try {
          const { context, page } = first;
          // The invitation goes to the company, which vouches for the address, and then to a second step.
          await companyPassword(page, () =>
            page.goto(`${origin}/invitations/accept#token=${token}`),
          );
          if (protocol === "saml") {
            // The SAML mapper supplies the email. Keycloak collects missing profile names.
            const profile = page.locator("#kc-idp-review-profile-form");
            await expect(profile.locator("#email")).toHaveValue(person.email);
            await profile.locator("#firstName").fill("Synthetic");
            await profile.locator("#lastName").fill("Colleague");
            await profile.locator('[type="submit"]').click();
          }
          await page
            .locator("#mode-manual")
            .click()
            .catch(async (error) => {
              // Name the page without its query, which can carry sign-in codes.
              const { origin: site, pathname } = new URL(page.url());
              throw new Error(
                `No authenticator setup on ${site}${pathname} (${await page.title()})`,
                { cause: error },
              );
            });
          authenticator = await page.locator("#kc-totp-secret-key").innerText();
          await page.locator("#totp").fill(totp(authenticator));
          await page.locator("#saveTOTPBtn").click();
          if (denial) {
            await page.waitForURL(
              `${origin}/invitations/result?state=identity_mismatch`,
            );
            assert.ok(
              !(await context.cookies(origin)).some(
                ({ name }) => name === "wasalx_session",
              ),
            );
            const { rows } = await admin.query(
              "SELECT state,accepted_by,EXISTS(SELECT 1 FROM users WHERE email=$3) AS created FROM tenant_invitations WHERE tenant_id=$1 AND token_hash=$2",
              [tenantId, sha256(token), person.email],
            );
            assert.deepEqual(rows, [
              { state: "PENDING", accepted_by: null, created: false },
            ]);
            return;
          }
          await page.waitForURL(`${origin}/app`);
          const { value } = await session(context);
          assert.equal(value.identityProvider, alias);
          assert.equal(value.role, "tenant_owner");
          assert.equal(value.email, person.email);
          assert.equal(value.tenantId, tenantId);
          assert.equal(value.authenticationContext, "urn:wasalx:loa:2");
          assert.ok(value.userId);
          userId = value.userId;

          await page.goto(origin + settingsView);
          const card = page.getByRole("region", {
            name: copy["tenant.settings.sections.identity"],
          });
          await expect(
            card.getByText(copy["companySignIn.works"]),
          ).toBeVisible();
          await expect(card.getByText(domain, { exact: true })).toBeVisible();
          await expect(card.getByRole("combobox")).toHaveValue(protocol);
          await assertAccessible(page);
          assert.ok(
            await card.evaluate(
              (element) => element.scrollWidth <= element.clientWidth,
            ),
            "Nothing in the card is cut off",
          );
          const require = card.getByRole("button", {
            name: copy["companySignIn.require"],
          });
          // The first owner turns the requirement on, and the second turns it off.
          await expect(require).toHaveAttribute(
            "aria-pressed",
            String(index === 1),
          );
          await require.click();
          await expect(require).toHaveAttribute(
            "aria-pressed",
            String(index === 0),
          );
          assert.deepEqual(
            (
              await admin.query(
                "SELECT required FROM tenant_sign_in_providers WHERE tenant_id=$1",
                [tenantId],
              )
            ).rows,
            [{ required: index === 0 }],
          );
        } finally {
          await first.context.close();
        }

        const second = await open();
        try {
          const { context, page } = second;
          await page.goto(`${origin}/auth/company`);
          const email = page.getByLabel(copy["auth.company.email"]);
          await assertAccessible(page);
          const submit = page.getByRole("button", {
            name: copy["auth.company.submit"],
          });
          const rejectedDomain =
            protocol === "saml" ? pendingDomain : "elsewhere.example.test";
          await email.fill(`someone@${rejectedDomain}`);
          await submit.click();
          await expect(email).toHaveAccessibleDescription(
            copy["auth.company.notFound"],
          );
          await email.fill(person.email);
          await companyPassword(page, () => submit.click());
          // Owners need a second step here, and the company's word does not count as one.
          await expect(page.locator("#otp")).toBeVisible();
          assert.ok(
            !(await context.cookies(origin)).some(
              ({ name }) => name === "wasalx_session",
            ),
          );
          await page.locator("#otp").fill(totp(authenticator, 1));
          await page.locator("#kc-login").click();
          await page.waitForURL(`${origin}/app`);
          const { value } = await session(context);
          assert.equal(value.identityProvider, alias);
          assert.equal(value.tenantId, tenantId);
          assert.equal(value.userId, userId);
          assert.equal(value.authenticationContext, "urn:wasalx:loa:2");
          // The company keeps the password, so there is none to change here.
          await page.goto(`${origin}/app?account=1`);
          await expect(
            page.getByRole("list", { name: copy["account.devices"] }),
          ).toBeVisible();
          await expect(
            page.getByRole("link", { name: copy["account.changePassword"] }),
          ).toHaveCount(0);
        } finally {
          await second.context.close();
        }
      },
    );
  }
}

// Settings reads a provider's configuration over public HTTPS and proves a domain in DNS.
// Neither exists for a local realm, so the journey starts from a saved, verified provider.
async function generationForFixture(admin) {
  const { rows } = await admin.query(
    "SELECT extract(epoch FROM now())::text AS generation",
  );
  return rows[0].generation;
}

async function saveOidcProvider({ admin, issuer, company, provisionerSecret }) {
  const generation = await generationForFixture(admin);
  await withIdentityAccounts(
    { issuer, provisionerSecret },
    async (accounts) => {
      const protocol = `${company.issuer}/protocol/openid-connect`;
      await new IdentityProvidersService(accounts).save({
        alias,
        generation,
        name: "Acme",
        clientId: "wasalx",
        clientSecret: company.secret,
        domains: [domain],
        metadata: {
          issuer: company.issuer,
          authorizationEndpoint: `${protocol}/auth`,
          tokenEndpoint: `${protocol}/token`,
          jwksUri: `${protocol}/certs`,
          userinfoEndpoint: `${protocol}/userinfo`,
          clientAuthentication: "client_secret_post",
          pkce: true,
        },
      });
    },
  );
  await withTenantTransaction(admin, async (client) => {
    const {
      rows: [owner],
    } = await client.query(
      "SELECT user_id FROM tenant_memberships WHERE tenant_id=$1 AND role='tenant_owner' LIMIT 1",
      [tenantId],
    );
    await client.query(
      "INSERT INTO tenant_sign_in_providers (tenant_id,name,issuer,client_id,updated_by,created_at) VALUES ($1,'Acme','https://identity.acme.example.test','wasalx',$2,to_timestamp($3))",
      [tenantId, owner.user_id, generation],
    );
    await client.query(
      "INSERT INTO tenant_sign_in_domains (tenant_id,domain,verification_code,verified_at,created_by) VALUES ($1,$2,$3,now(),$4)",
      [tenantId, domain, randomBytes(16).toString("hex"), owner.user_id],
    );
  });
}

// Replacing the provider must discard the OIDC account links and mappers, as in
// CompanySignInController.save. Keep the workspace's existing verified domain.
async function switchToSaml({ admin, issuer, company, provisionerSecret }) {
  const response = await fetch(
    `${company.issuer}/protocol/openid-connect/certs`,
    {
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    },
  );
  assert.equal(response.status, 200);
  const { keys } = await response.json();
  const signingKey = keys.find(
    (key) => key.use === "sig" && key.alg === "RS256",
  );
  assert.ok(
    signingKey?.x5c?.[0],
    "Missing disposable realm signing certificate",
  );
  const certificate = new X509Certificate(
    Buffer.from(signingKey.x5c[0], "base64"),
  );
  const generation = await generationForFixture(admin);
  const metadata = await withIdentityAccounts(
    { issuer, provisionerSecret },
    async (accounts) => {
      const providers = new IdentityProvidersService(accounts);
      const saml = providers.discoverSaml(
        samlEntityId,
        `${samlEntityId}/sso`,
        certificate.toString(),
      );
      assert.ok(saml);
      await providers.remove(alias);
      await providers.save({
        alias,
        generation,
        name: "Acme SAML",
        protocol: "saml",
        clientId: saml.entityId,
        domains: [domain],
        // Only the browser destination changes for the loopback-only realm.
        metadata: {
          ...saml,
          singleSignOnServiceUrl: `${company.issuer}/protocol/saml`,
        },
      });
      return saml;
    },
  );
  await withTenantTransaction(admin, async (client) => {
    const { rows } = await client.query(
      `UPDATE tenant_sign_in_providers
          SET protocol='saml',name='Acme SAML',issuer=$2,client_id=$2,
              saml_entity_id=$2,saml_sso_url=$3,saml_certificate=$4,
              required=false,version=version+1,created_at=to_timestamp($5),updated_at=now()
        WHERE tenant_id=$1 AND protocol='oidc'
        RETURNING updated_by`,
      [
        tenantId,
        metadata.entityId,
        metadata.singleSignOnServiceUrl,
        metadata.signingCertificate,
        generation,
      ],
    );
    assert.equal(rows.length, 1);
    await client.query(
      `INSERT INTO tenant_sign_in_domains (tenant_id,domain,verification_code,created_by)
       VALUES ($1,$2,$3,$4)`,
      [
        tenantId,
        pendingDomain,
        randomBytes(16).toString("hex"),
        rows[0].updated_by,
      ],
    );
  });
}
