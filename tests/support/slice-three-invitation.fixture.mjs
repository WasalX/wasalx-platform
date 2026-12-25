import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import {
  expiredInvitationToken,
  sha256,
  storedSession,
  tenantId,
  withTenantTransaction,
} from "./signed-platform-fixture.mjs";

const invites = "/api/team/invitations";
const sessionKey = "wasalx:portal:session:";
// Emit fixed names while the case is running, before node:test reports its result.
const phase = (name) => process.stderr.write(`INVITATION_PHASE ${name}\n`);

export async function assertSignedInvitationBrowserJourneys(
  t,
  { admin, browser, identity, redis },
  origin,
) {
  phase("suite-start");
  const readInvitation = (id, subject) => {
    phase("read-invitation-membership-and-audit");
    return admin
      .query(
        "SELECT i.state, i.version::int, i.role, " +
          "(SELECT count(*)::int FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=i.tenant_id AND u.oidc_subject=$3 ) AS memberships, " +
          "ARRAY(SELECT m.role FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=i.tenant_id AND u.oidc_subject=$3 AND m.state='ACTIVE') AS active_roles, " +
          "(SELECT count(*)::int FROM audit_events a WHERE a.tenant_id=i.tenant_id AND a.target_id=i.id::text AND a.action='team.invitation_accepted') AS redemptions " +
          "FROM tenant_invitations i WHERE i.tenant_id=$1 AND i.id=$2",
        [tenantId, id, subject],
      )
      .then((result) => result.rows);
  };

  for (const locale of ["en", "ar"]) {
    const copy = getMessages(locale);
    for (const width of [1440, 390]) {
      const label = locale + "-" + width;
      const contextFor = async () => {
        phase("create-browser-context");
        const context = await browser.newContext({
          locale,
          viewport: { width, height: 900 },
        });
        // These cases run under node:test, without Playwright Test's case deadline.
        context.setDefaultTimeout(10_000);
        phase("set-browser-locale");
        await context.addCookies([
          { name: "wasalx_locale", value: locale, url: origin },
        ]);
        return context;
      };

      await t.test(
        label + ": owner queues, resends and revokes a Team invitation",
        async () => {
          phase("owner-case-start");
          const context = await contextFor();
          try {
            identity.profile = "inviter";
            phase("create-owner-page");
            const page = await context.newPage();
            phase("navigate-owner-to-team");
            await page.goto(
              origin +
                "/auth/login?tenant_id=" +
                tenantId +
                "&return_to=%2Fapp%3Fview%3Dteam",
            );
            const { value: owner } = await storedSession(
              context,
              redis,
              origin,
              "wasalx_session",
              sessionKey,
              phase,
            );
            assert.equal(owner.role, "tenant_owner");
            phase("prepare-owner-invite-form");
            await expect(
              page.getByRole("heading", {
                name: copy["tenant.title.team"],
                level: 1,
              }),
            ).toBeVisible();
            const email = "team-invite-" + label + "@example.test";
            await page
              .getByRole("button", {
                name: copy["tenant.team.actions.invite"],
                exact: true,
              })
              .click();
            const dialog = page.getByRole("dialog", {
              name: copy["tenant.team.invite.title"],
            });
            await dialog
              .getByRole("textbox", {
                name: copy["tenant.team.invite.email"],
                exact: true,
              })
              .fill(email);
            await dialog
              .getByRole("combobox", { name: copy["tenant.team.invite.role"] })
              .selectOption("supervisor");
            const post = async (path, button) => {
              await expect(button).toBeEnabled();
              phase("observe-owner-mutation-response");
              const [response] = await Promise.all([
                page.waitForResponse(
                  (candidate) =>
                    candidate.url() === origin + path &&
                    candidate.request().method() === "POST",
                ),
                button.click(),
              ]);
              assert.equal(response.ok(), true, path + " rejected");
              return response.request();
            };
            phase("owner-create-invitation");
            const createRequest = await post(
              invites,
              dialog.getByRole("button", {
                name: copy["tenant.team.invite.send"],
              }),
            );
            phase("verify-created-invitation-in-team");
            await expect(dialog).toHaveCount(0);
            const workspace = await waitForTenantView(page, "team");
            const invite = workspace
              .locator(".team-members-table tbody tr")
              .filter({ hasText: email });
            await expect(
              invite.getByText(email, { exact: true }),
            ).toBeVisible();
            const panel = page.getByRole("dialog", {
              name: copy["people.invitation.title"],
              exact: true,
            });
            const openPanel = async () => {
              await invite
                .getByRole("button", {
                  name: copy["tenant.team.actions.manage"],
                  exact: true,
                })
                .click();
              await panel.waitFor();
            };

            // Team uses the POST status and reloads the list. Match the save to that POST.
            phase("read-created-invitation-id");
            const createKey = createRequest.headers()["idempotency-key"];
            assert.ok(createKey);
            const {
              rows: [created],
            } = await admin.query(
              "SELECT id FROM tenant_invitations WHERE tenant_id=$1 AND create_idempotency_key=$2",
              [tenantId, createKey],
            );
            assert.ok(created?.id);

            const saved = async (state, version, audit, jobs) => {
              phase("read-owner-invitation-row");
              const { rows } = await admin.query(
                "SELECT email, state, version::int, role FROM tenant_invitations WHERE tenant_id=$1 AND id=$2",
                [tenantId, created.id],
              );
              assert.deepEqual(rows, [
                { email, state, version, role: "supervisor" },
              ]);
              phase("read-owner-invitation-audit");
              const events = await admin.query(
                "SELECT actor_id, new_value->>'state' AS state FROM audit_events WHERE tenant_id=$1 AND target_type='tenant_invitation' AND target_id=$2 AND action=$3",
                [tenantId, created.id, "team.invitation_" + audit],
              );
              assert.deepEqual(events.rows, [
                { actor_id: owner.userId, state },
              ]);
              phase("read-owner-invitation-outbox");
              const delivery = await admin.query(
                "SELECT action, state FROM tenant_invitation_email_outbox WHERE tenant_id=$1 AND invitation_id=$2 ORDER BY action",
                [tenantId, created.id],
              );
              assert.deepEqual(
                delivery.rows.map((job) => [job.action, job.state]),
                jobs,
              );
            };

            await saved("PENDING", 1, "created", [["INVITE", "PENDING"]]);
            phase("owner-resend-invitation");
            await openPanel();
            await post(
              invites + "/" + created.id + "/resend",
              panel.getByRole("button", {
                name: copy["tenant.team.actions.resend"],
                exact: true,
              }),
            );
            await saved("PENDING", 2, "resent", [
              ["INVITE", "CANCELLED"],
              ["RESEND", "PENDING"],
            ]);
            phase("verify-invitation-delivery-label");
            await expect(panel).toHaveCount(0);
            await openPanel();
            await panel
              .locator(".team-delivery")
              .filter({ hasText: copy["people.invitation.email"] })
              .waitFor();
            phase("owner-revoke-invitation");
            await post(
              invites + "/" + created.id + "/revoke",
              panel.getByRole("button", {
                name: copy["tenant.team.actions.revoke"],
                exact: true,
              }),
            );
            phase("verify-revoked-invitation-in-team");
            await expect(panel).toHaveCount(0);
            await workspace.locator("details summary").click();
            await expect(
              invite.getByText(copy["tenant.status.revoked"], { exact: true }),
            ).toBeVisible();
            await saved("REVOKED", 3, "revoked", [
              ["INVITE", "CANCELLED"],
              ["RESEND", "CANCELLED"],
            ]);
          } catch (error) {
            phase("owner-case-failed-before-close");
            throw error;
          } finally {
            phase("close-owner-context");
            await context.close();
          }
        },
      );

      await t.test(
        label + ": expired link cannot create membership",
        async () => {
          phase("expired-link-case-start");
          const context = await contextFor();
          try {
            phase("create-expired-link-page");
            const page = await context.newPage();
            const expiredId = "32000000-0000-4000-8000-000000000004";
            identity.profile = "expired-invitee";
            phase("navigate-expired-link");
            await page.goto(
              origin + "/invitations/accept#token=" + expiredInvitationToken,
            );
            await page.waitForURL(
              "**/invitations/result?state=expired_or_used",
            );
            await expect(
              page.getByRole("heading", {
                name: copy["invitation.result.expired.title"],
              }),
            ).toBeVisible();
            assert.deepEqual(
              await readInvitation(expiredId, "expired-invitee-subject"),
              [
                {
                  state: "PENDING",
                  version: 1,
                  role: "agent",
                  memberships: 0,
                  active_roles: [],
                  redemptions: 0,
                },
              ],
            );
            phase("read-expired-link-cookies");
            assert.equal(
              (await context.cookies(origin)).some(
                ({ name }) => name === "wasalx_session",
              ),
              false,
            );
          } finally {
            phase("close-expired-link-context");
            await context.close();
          }
        },
      );

      for (const role of ["supervisor", "auditor"]) {
        await t.test(
          label +
            ": signed " +
            role +
            " acceptance persists membership and audit",
          async () => {
            phase("acceptance-case-start");
            const subject = "slice-three-invite-" + role + "-" + label;
            const token = randomBytes(32).toString("base64url");
            const digest = sha256(token);
            let id;
            phase("seed-pending-invitation");
            await withTenantTransaction(admin, async (client) => {
              const {
                rows: [row],
              } = await client.query(
                "INSERT INTO tenant_invitations (tenant_id,email,role,token_hash,expires_at,invited_by,create_idempotency_key,create_request_sha256) " +
                  "SELECT $1,$2,$3,$4,now()+interval '1 day',user_id,$5,$4 FROM tenant_memberships WHERE tenant_id=$1 AND role='tenant_owner' RETURNING id",
                [
                  tenantId,
                  subject + "@example.test",
                  role,
                  digest,
                  randomUUID(),
                ],
              );
              id = row.id;
            });
            const url = origin + "/invitations/accept#token=" + token;
            if (role === "supervisor") {
              phase("wrong-account-case-start");
              const wrong = await contextFor();
              try {
                identity.profile = "wrong-invitee";
                phase("create-wrong-account-page");
                const page = await wrong.newPage();
                phase("navigate-wrong-account");
                await page.goto(url);
                await page.waitForURL(
                  "**/invitations/result?state=identity_mismatch",
                );
                await expect(
                  page.getByRole("heading", {
                    name: copy["invitation.result.mismatch.title"],
                  }),
                ).toBeVisible();
                phase("read-wrong-account-cookies");
                assert.equal(
                  (await wrong.cookies(origin)).some(
                    ({ name }) => name === "wasalx_session",
                  ),
                  false,
                );
                assert.deepEqual(
                  await readInvitation(id, "wrong-invitee-subject"),
                  [
                    {
                      state: "PENDING",
                      version: 1,
                      role,
                      memberships: 0,
                      active_roles: [],
                      redemptions: 0,
                    },
                  ],
                );
              } finally {
                phase("close-wrong-account-context");
                await wrong.close();
              }
            }

            const context = await contextFor();
            try {
              identity.profile = subject;
              phase("create-acceptance-page");
              const page = await context.newPage();
              phase("navigate-acceptance-link");
              await page.goto(url);
              await page.waitForURL(origin + "/app");
              await expect(
                page.getByRole("heading", {
                  name: copy["tenant.title.overview"],
                  level: 1,
                }),
              ).toBeVisible();
              const { value: session } = await storedSession(
                context,
                redis,
                origin,
                "wasalx_session",
                sessionKey,
                phase,
              );
              assert.equal(session.subject, subject);
              assert.equal(session.tenantId, tenantId);
              assert.equal(session.role, role);
              assert.deepEqual(await readInvitation(id, subject), [
                {
                  state: "ACCEPTED",
                  version: 2,
                  role,
                  memberships: 1,
                  active_roles: [role],
                  redemptions: 1,
                },
              ]);
              phase("read-acceptance-actor-audit");
              const actor = await admin.query(
                "SELECT actor_id FROM audit_events WHERE tenant_id=$1 AND target_id=$2 AND action='team.invitation_accepted'",
                [tenantId, id],
              );
              assert.deepEqual(actor.rows, [{ actor_id: session.userId }]);
            } finally {
              phase("close-acceptance-context");
              await context.close();
            }
          },
        );
      }
    }
  }
  phase("suite-complete");
}
