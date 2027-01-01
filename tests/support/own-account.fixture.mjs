import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { SignInHistoryService } from "../../services/control-api/dist/sign-in-history.service.js";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { axeOnReady, pressWhenReady } from "../helpers/browser-readiness.mjs";
import { totp, withIdentityAccounts } from "./invited-account.fixture.mjs";
import { tenantId, withTenantTransaction } from "./signed-platform-fixture.mjs";

const password = () => `Qa9!${randomBytes(12).toString("hex")}`;

/** People who sign in with a password and have no authenticator yet. */
export function addAccountHolders(realm) {
  realm.eventsEnabled = true;
  realm.enabledEventTypes = ["LOGIN", "UPDATE_PASSWORD", "UPDATE_TOTP"];
  const people = ["en", "ar"].map((locale) => ({
    id: randomUUID(),
    locale,
    email: `own-account-${locale}@example.test`,
    password: password(),
  }));
  realm.users.push(
    ...people.map((person) => ({
      id: person.id,
      username: person.email,
      email: person.email,
      emailVerified: true,
      enabled: true,
      firstName: "Synthetic",
      lastName: "Person",
      credentials: [
        { type: "password", value: person.password, temporary: false },
      ],
    })),
  );
  return people;
}

/** A person renames themselves, signs out a device, and changes how they sign in. */
export async function assertOwnAccountJourneys(
  t,
  { admin, browser },
  { issuer, origin, accountHolders, provisionerSecret },
) {
  for (const person of accountHolders) {
    const { locale } = person;
    const width = locale === "en" ? 1440 : 390;
    await t.test(
      `${locale} ${width}px: a person manages their own account`,
      async () => {
        const copy = getMessages(locale);
        await withTenantTransaction(admin, async (client) => {
          await client.query(
            "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1::uuid,$1::uuid::text,$2,'Synthetic Person')",
            [person.id, person.email],
          );
          await client.query(
            "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'auditor')",
            [tenantId, person.id],
          );
        });
        const contexts = [];
        const signIn = async () => {
          const context = await browser.newContext({
            locale,
            viewport: { width, height: 900 },
          });
          contexts.push(context);
          await context.addCookies([
            { name: "wasalx_locale", value: locale, url: origin },
          ]);
          context.setDefaultTimeout(8000);
          const page = await context.newPage();
          await page.goto(
            `${origin}/auth/login?return_to=${encodeURIComponent("/app?account=1")}`,
          );
          await page.locator("#username").fill(person.email);
          await confirmPassword(page);
          await expect(devices(page)).toBeVisible();
          return page;
        };
        const confirmPassword = async (page) => {
          await page.locator("#password").fill(person.password);
          await page.locator("#kc-login").click();
        };
        const devices = (page) =>
          page.getByRole("list", { name: copy["account.devices"] });
        try {
          const other = await signIn();
          const page = await signIn();
          await expect(devices(page).getByRole("listitem")).toHaveCount(2);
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

          await page
            .getByRole("button", { name: copy["account.changeName"] })
            .click();
          const name = page.getByRole("textbox", {
            name: copy["account.name"],
          });
          await expect(name).toBeFocused();
          await name.fill("Renamed Person");
          await pressWhenReady(name, "Enter");
          await expect(name).toHaveCount(0);

          await devices(page).getByRole("button").click();
          await expect(devices(page).getByRole("listitem")).toHaveCount(1);
          // The identity provider tells the portal, so the other device is out at once.
          await other.goto(`${origin}/app`);
          await expect(other.locator("#password")).toBeVisible();

          await page
            .getByRole("link", { name: copy["account.changePassword"] })
            .click();
          await confirmPassword(page);
          person.password = password();
          await page.locator("#password-new").fill(person.password);
          await page.locator("#password-confirm").fill(person.password);
          await page
            .locator('[type="submit"]:not([name="cancel-aia"])')
            .click();
          await expect(devices(page)).toBeVisible();
          assert.equal(new URL(page.url()).search, "");
          // The new name is in the new session and in the page.
          await expect(page.getByText("Renamed Person").first()).toBeVisible();

          await page
            .getByRole("link", { name: copy["account.setUpTwoStep"] })
            .click();
          await confirmPassword(page);
          await page.locator("#mode-manual").click();
          const secret = await page.locator("#kc-totp-secret-key").innerText();
          await page.locator("#totp").fill(totp(secret));
          await page.locator("#saveTOTPBtn").click();
          const apps = page.getByRole("list", {
            name: copy["account.twoStep"],
          });
          await expect(apps.getByRole("listitem")).toHaveCount(1);
          // The only authenticator cannot be removed.
          await expect(apps.getByRole("button")).toHaveCount(0);

          await page
            .getByRole("link", { name: copy["account.addAuthenticator"] })
            .click();
          await confirmPassword(page);
          await page.locator("#otp").fill(totp(secret, 1));
          await page.locator("#kc-login").click();
          await page.locator("#mode-manual").click();
          await page
            .locator("#totp")
            .fill(totp(await page.locator("#kc-totp-secret-key").innerText()));
          await page.locator("#userLabel").fill("Second phone");
          await page.locator("#saveTOTPBtn").click();
          await expect(apps.getByRole("listitem")).toHaveCount(2);
          await apps
            .getByRole("listitem")
            .filter({ hasNotText: "Second phone" })
            .getByRole("button")
            .click();
          await page
            .getByRole("button", { name: copy["account.confirmRemove"] })
            .click();
          await expect(apps.getByRole("listitem")).toHaveText([
            /Second phone/u,
          ]);

          // The control API reads the identity provider's history each minute; read it now.
          const signIns = new Set();
          await withIdentityAccounts(
            { issuer, provisionerSecret },
            (accounts) =>
              new SignInHistoryService(
                {
                  signInHistoryRecordedThrough: async () => undefined,
                  recordSignInChanges: (changes) => {
                    for (const change of changes) {
                      if (
                        change.subject === person.id &&
                        change.kind === "signed_in"
                      )
                        signIns.add(change.id);
                    }
                    return admin.query(
                      "SELECT app.record_sign_in_changes($1::jsonb)",
                      [JSON.stringify(changes)],
                    );
                  },
                },
                accounts,
              ).record(),
          );
          assert.ok(signIns.size >= 2, "both devices signed in with Keycloak");
          assert.deepEqual(
            (
              await admin.query(
                "SELECT action FROM audit_events WHERE tenant_id=$1 AND actor_id=$2 AND action LIKE 'account.%' ORDER BY action",
                [tenantId, person.id],
              )
            ).rows.map(({ action }) => action),
            [
              "account.authenticator_added",
              "account.authenticator_added",
              "account.authenticator_removed",
              "account.name_changed",
              "account.password_changed",
              "account.sessions_ended",
              ...Array(signIns.size).fill("account.signed_in"),
            ],
          );
          // Earlier journeys fill the first page with other entries.
          await page.goto(`${origin}/app?view=audit&actor=${person.id}`);
          await expect(
            page
              .getByText(copy["auditLog.action.account.password_changed"])
              .first(),
          ).toBeVisible();
        } finally {
          await Promise.all(contexts.map((context) => context.close()));
        }
      },
    );
  }
}
