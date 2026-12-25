import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { companySignInAlias } from "../../packages/core/src/company-sign-in.ts";
import { IdentityAccountsService } from "../../services/control-api/dist/identity-accounts.service.js";
import { IdentityProvidersService } from "../../services/control-api/dist/identity-providers.service.js";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { localeMetadata } from "../../lib/i18n/locales.ts";
import { axeOnReady } from "../helpers/browser-readiness.mjs";
import { totp } from "./invited-account.fixture.mjs";
import {
  sha256,
  storedSession,
  tenantId,
  withTenantTransaction,
} from "./signed-platform-fixture.mjs";

const domain = "acme.example.test";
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
  realm.clients
    .find((client) => client.clientId === "wasalx-portal")
    .protocolMappers.push({
      name: "company-sign-in",
      protocol: "openid-connect",
      protocolMapper: "oidc-usersessionmodel-note-mapper",
      config: {
        "user.session.note": "identity_provider",
        "claim.name": "identity_provider",
        "jsonType.label": "String",
        "id.token.claim": "true",
        "access.token.claim": "true",
      },
    });
}

/** A second realm that stands in for a customer's own identity provider. */
export function companyRealm(keycloak, issuer) {
  const secret = randomBytes(24).toString("hex");
  const people = ["en", "ar"].map((locale) => ({
    locale,
    email: `person-${locale}@${domain}`,
    password: randomBytes(16).toString("hex"),
  }));
  return {
    people,
    secret,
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
          redirectUris: [`${issuer}/broker/${alias}/endpoint`],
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
export async function assertCompanySignInJourneys(
  t,
  { admin, browser, redis },
  { issuer, origin, company, provisionerSecret },
) {
  await saveProvider({ admin, issuer, company, provisionerSecret });
  for (const [index, person] of company.people.entries()) {
    const { locale } = person;
    const width = locale === "en" ? 1440 : 390;
    await t.test(
      `${locale} ${width}px: a colleague joins and returns through company sign-in`,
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
        const options = { locale, viewport: { width, height: 900 } };
        const open = async () => {
          const context = await browser.newContext(options);
          await context.addCookies([
            { name: "wasalx_locale", value: locale, url: origin },
          ]);
          return { context, page: await context.newPage() };
        };
        const companyPassword = async (page) => {
          await page.waitForURL((url) => url.href.startsWith(company.issuer));
          await page.locator("#username").fill(person.email);
          await page.locator("#password").fill(person.password);
          await page.locator("#kc-login").click();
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
        const first = await open();
        try {
          const { context, page } = first;
          // The invitation goes to the company, which vouches for the address, and then to a second step.
          await page.goto(`${origin}/invitations/accept#token=${token}`);
          await companyPassword(page);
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
          await page.waitForURL(`${origin}/app`);
          const { value } = await session(context);
          assert.equal(value.identityProvider, alias);
          assert.equal(value.role, "tenant_owner");

          await page.goto(origin + settingsView);
          const card = page.getByRole("region", {
            name: copy["tenant.settings.sections.identity"],
          });
          await expect(
            card.getByText(copy["companySignIn.works"]),
          ).toBeVisible();
          await expect(card.getByText(domain, { exact: true })).toBeVisible();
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
          await email.fill("someone@elsewhere.example.test");
          await submit.click();
          await expect(email).toHaveAccessibleDescription(
            copy["auth.company.notFound"],
          );
          await email.fill(person.email);
          await submit.click();
          await companyPassword(page);
          // Owners need a second step here, and the company's word does not count as one.
          await page.locator("#otp").fill(totp(authenticator, 1));
          await page.locator("#kc-login").click();
          await page.waitForURL(`${origin}/app`);
          const { value } = await session(context);
          assert.equal(value.identityProvider, alias);
          assert.equal(value.tenantId, tenantId);
        } finally {
          await second.context.close();
        }
      },
    );
  }
}

// Settings reads a provider's configuration over public HTTPS and proves a domain in DNS.
// Neither exists for a local realm, so the journey starts from a saved, verified provider.
async function saveProvider({ admin, issuer, company, provisionerSecret }) {
  const previous = {
    OIDC_ISSUER: process.env.OIDC_ISSUER,
    IDENTITY_PROVISIONER_CLIENT_SECRET:
      process.env.IDENTITY_PROVISIONER_CLIENT_SECRET,
  };
  process.env.OIDC_ISSUER = issuer;
  process.env.IDENTITY_PROVISIONER_CLIENT_SECRET = provisionerSecret;
  try {
    const protocol = `${company.issuer}/protocol/openid-connect`;
    await new IdentityProvidersService(new IdentityAccountsService()).save({
      alias,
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
  } finally {
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
  await withTenantTransaction(admin, async (client) => {
    const {
      rows: [owner],
    } = await client.query(
      "SELECT user_id FROM tenant_memberships WHERE tenant_id=$1 AND role='tenant_owner' LIMIT 1",
      [tenantId],
    );
    await client.query(
      "INSERT INTO tenant_sign_in_providers (tenant_id,name,issuer,client_id,updated_by) VALUES ($1,'Acme','https://identity.acme.example.test','wasalx',$2)",
      [tenantId, owner.user_id],
    );
    await client.query(
      "INSERT INTO tenant_sign_in_domains (tenant_id,domain,verification_code,verified_at,created_by) VALUES ($1,$2,repeat('a',32),now(),$3)",
      [tenantId, domain, owner.user_id],
    );
  });
}
