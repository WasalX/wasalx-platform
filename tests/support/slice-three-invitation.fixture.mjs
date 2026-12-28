import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { Client } from "pg";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { localizedUiError } from "../../lib/ui-error.ts";
import { pollFor } from "./poll-for.mjs";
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

async function waitBounded(label, action, timeoutMs = 10_000) {
  let timer;
  try {
    return await Promise.race([
      action(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${timeoutMs}ms at ${label}`)),
          timeoutMs,
        );
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function assertSignedInvitationBrowserJourneys(
  t,
  { admin, browser, costDatabase, identity, redis },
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

    await t.test(
      `${locale}: tenant owner invites an owner and reads back the saved role and invitation state`,
      async () => {
        phase(`owner-role-invite-start-${locale}`);
        const context = await browser.newContext({
          locale,
          viewport: { width: 1440, height: 900 },
        });
        context.setDefaultTimeout(10_000);
        try {
          await context.addCookies([
            { name: "wasalx_locale", value: locale, url: origin },
          ]);
          identity.profile = "inviter";
          const page = await context.newPage();
          phase(`owner-role-invite-login-${locale}`);
          await page.goto(
            `${origin}/auth/login?tenant_id=${tenantId}&return_to=%2Fapp%3Fview%3Dteam`,
            { timeout: 10_000 },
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
          phase(`owner-role-invite-prepare-${locale}`);
          await expect(page.locator("html")).toHaveAttribute(
            "dir",
            locale === "ar" ? "rtl" : "ltr",
            { timeout: 10_000 },
          );
          await expect(
            page.getByRole("heading", {
              name: copy["shell.settings.people"],
              level: 1,
            }),
          ).toBeVisible({ timeout: 10_000 });
          const email = `owner-invite-${locale}@example.test`;
          await page
            .getByRole("button", {
              name: copy["tenant.team.actions.invite"],
              exact: true,
            })
            .click({ timeout: 10_000 });
          const dialog = page.getByRole("dialog", {
            name: copy["tenant.team.invite.title"],
          });
          await dialog
            .getByRole("textbox", {
              name: copy["tenant.team.invite.email"],
              exact: true,
            })
            .fill(email, { timeout: 10_000 });
          await dialog
            .getByRole("combobox", { name: copy["tenant.team.invite.role"] })
            .selectOption("tenant_owner", { timeout: 10_000 });
          await expect(dialog.locator("#invite-role-hint")).toHaveText(
            copy["people.roles.everything"],
            { timeout: 10_000 },
          );
          const sendButton = dialog.getByRole("button", {
            name: copy["tenant.team.invite.send"],
          });
          await expect(sendButton).toBeEnabled({ timeout: 10_000 });
          phase(`owner-role-invite-submit-${locale}`);
          const [response] = await Promise.all([
            page.waitForResponse(
              (candidate) =>
                candidate.url() === origin + invites &&
                candidate.request().method() === "POST",
              { timeout: 10_000 },
            ),
            sendButton.click({ timeout: 10_000 }),
          ]);
          assert.equal(response.status(), 202, "owner invitation rejected");
          // InviteDialog checks response.ok without reading the body, so match the save by key.
          const createKey = response.request().headers()["idempotency-key"];
          assert.ok(createKey);
          await expect(dialog).toHaveCount(0, { timeout: 10_000 });

          phase(`owner-role-invite-reload-${locale}`);
          await page.reload({ timeout: 10_000 });
          const reloaded = await waitForTenantView(page, "team");
          const row = reloaded
            .locator(".team-members-table tbody tr")
            .filter({ hasText: email });
          await expect(row.getByText(email, { exact: true })).toBeVisible({
            timeout: 10_000,
          });
          await expect(
            row.getByText(copy["tenant.role.tenant_owner"], { exact: true }),
          ).toBeVisible({ timeout: 10_000 });
          await expect(
            row.getByText(copy["people.invited"], { exact: true }),
          ).toBeVisible({ timeout: 10_000 });

          phase(`owner-role-invite-api-readback-${locale}`);
          const readBackResponse = await context.request.get(
            `${origin}/api/team`,
            { timeout: 10_000 },
          );
          assert.equal(readBackResponse.status(), 200);
          const { invitations } = await waitBounded(
            `owner-role-invite-api-json-${locale}`,
            () => readBackResponse.json(),
          );
          const readBack = invitations.find(
            (candidate) => candidate.email === email,
          );
          assert.ok(readBack, "owner invitation missing from Team read-back");
          assert.equal(readBack.role, "tenant_owner");
          assert.equal(readBack.state, "PENDING");
          assert.equal(readBack.version, 1);

          phase(`owner-role-invite-db-readback-${locale}`);
          const { rows } = await waitBounded(
            `owner-role-invite-db-row-${locale}`,
            () =>
              admin.query(
                "SELECT id, email, role, state, version::int FROM tenant_invitations WHERE tenant_id=$1 AND create_idempotency_key=$2",
                [tenantId, createKey],
              ),
          );
          assert.deepEqual(rows, [
            {
              id: readBack.id,
              email,
              role: "tenant_owner",
              state: "PENDING",
              version: 1,
            },
          ]);
          const audit = await waitBounded(
            `owner-role-invite-db-audit-${locale}`,
            () =>
              admin.query(
                "SELECT actor_id, new_value->>'role' AS role, new_value->>'state' AS state FROM audit_events WHERE tenant_id=$1 AND target_type='tenant_invitation' AND target_id=$2 AND action='team.invitation_created'",
                [tenantId, readBack.id],
              ),
          );
          assert.deepEqual(audit.rows, [
            {
              actor_id: owner.userId,
              role: "tenant_owner",
              state: "PENDING",
            },
          ]);
          const outbox = await waitBounded(
            `owner-role-invite-db-outbox-${locale}`,
            () =>
              admin.query(
                "SELECT action, state FROM tenant_invitation_email_outbox WHERE tenant_id=$1 AND invitation_id=$2 ORDER BY action",
                [tenantId, readBack.id],
              ),
          );
          assert.deepEqual(
            outbox.rows.map((job) => [job.action, job.state]),
            [["INVITE", "PENDING"]],
          );
          phase(`owner-role-invite-done-${locale}`);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      `${locale}: two active owners concurrently suspending each other retain one active owner`,
      async () => {
        phase(`concurrent-last-owner-start-${locale}`);
        const raceTenantId = randomUUID();
        const ownerSpecs = ["a", "b"].map((slot) => ({
          slot,
          profile: `concurrent-owner-${slot}-${locale}`,
          email: `concurrent-owner-${slot}-${locale}@invitation.test`,
          name: `Concurrent Owner ${slot.toUpperCase()}`,
          userId: randomUUID(),
        }));
        const members = [];
        await waitBounded(`concurrent-last-owner-seed-${locale}`, async () => {
          await admin.query("BEGIN");
          try {
            await admin.query(
              "INSERT INTO tenants (id,name,slug,state) VALUES ($1,$2,$3,'ACTIVE')",
              [
                raceTenantId,
                `Concurrent Owners ${locale.toUpperCase()}`,
                `owner-race-${locale}-${raceTenantId.slice(0, 8)}`,
              ],
            );
            await admin.query("SELECT set_config('app.tenant_id',$1,true)", [
              raceTenantId,
            ]);
            for (const spec of ownerSpecs) {
              await admin.query(
                "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$2,$3,$4)",
                [spec.userId, spec.profile, spec.email, spec.name],
              );
              const {
                rows: [membership],
              } = await admin.query(
                "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'tenant_owner') RETURNING id,version::int",
                [raceTenantId, spec.userId],
              );
              members.push({
                ...spec,
                memberId: membership.id,
                version: membership.version,
              });
            }
            await admin.query("COMMIT");
          } catch (error) {
            await admin.query("ROLLBACK");
            throw error;
          }
        });

        const contexts = [];
        const barrier = new Client({ connectionString: costDatabase.adminUrl });
        let barrierOpen = false;
        let barrierConnected = false;
        try {
          const actors = [];
          for (const [index, self] of members.entries()) {
            const target = members[1 - index];
            const context = await browser.newContext({
              locale,
              viewport: { width: 1440, height: 900 },
            });
            context.setDefaultTimeout(10_000);
            contexts.push(context);
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: origin },
            ]);
            identity.profile = self.profile;
            const page = await context.newPage();
            phase(`concurrent-last-owner-login-${locale}-${self.slot}`);
            await page.goto(
              `${origin}/auth/login?tenant_id=${raceTenantId}&return_to=%2Fapp%3Fview%3Dteam`,
              { timeout: 10_000 },
            );
            const { value: session } = await storedSession(
              context,
              redis,
              origin,
              "wasalx_session",
              sessionKey,
              phase,
            );
            assert.equal(session.tenantId, raceTenantId);
            assert.equal(session.role, "tenant_owner");
            assert.equal(session.userId, self.userId);
            await expect(page.locator("html")).toHaveAttribute(
              "dir",
              locale === "ar" ? "rtl" : "ltr",
              { timeout: 10_000 },
            );
            const workspace = await waitForTenantView(page, "team");
            const targetRow = workspace
              .locator(".team-members-table tbody tr")
              .filter({ hasText: target.email });
            await expect(
              targetRow.getByText(target.email, { exact: true }),
            ).toBeVisible({ timeout: 10_000 });
            await targetRow
              .getByRole("button", {
                name: copy["tenant.team.actions.manage"],
                exact: true,
              })
              .click({ timeout: 10_000 });
            const dialog = page.getByRole("dialog");
            await dialog.locator("#member-state").click({ timeout: 10_000 });
            const confirmButton = dialog.getByRole("button", {
              name: copy["people.member.suspendConfirm"],
              exact: true,
            });
            await expect(confirmButton).toBeVisible({ timeout: 10_000 });
            actors.push({
              self,
              target,
              context,
              page,
              workspace,
              targetRow,
              dialog,
              confirmButton,
            });
          }

          const bothIntercepted = Promise.withResolvers();
          let interceptedCount = 0;
          for (const actor of actors) {
            await actor.page.route("**/api/team/members/*", async (route) => {
              if (route.request().method() !== "PATCH") {
                return route.continue();
              }
              interceptedCount += 1;
              if (interceptedCount === 2) bothIntercepted.resolve();
              await bothIntercepted.promise;
              await route.continue();
            });
          }

          phase(`concurrent-last-owner-barrier-${locale}`);
          await waitBounded(`concurrent-last-owner-barrier-connect-${locale}`, () =>
            barrier.connect(),
          );
          barrierConnected = true;
          const {
            rows: [{ pid: barrierPid }],
          } = await waitBounded(`concurrent-last-owner-barrier-pid-${locale}`, () =>
            barrier.query("SELECT pg_backend_pid()::int AS pid"),
          );
          await barrier.query("BEGIN");
          barrierOpen = true;
          // Hold FOR SHARE on the tenant row so the winning PATCH transaction blocks
          // inside preserve_last_active_tenant_owner() while holding the tenant
          // membership serialization lock, and the second PATCH blocks on that lock.
          await barrier.query("SELECT 1 FROM tenants WHERE id=$1 FOR SHARE", [
            raceTenantId,
          ]);

          phase(`concurrent-last-owner-submit-${locale}`);
          const pendingResponses = actors.map((actor) =>
            actor.page.waitForResponse(
              (candidate) =>
                new URL(candidate.url()).pathname ===
                  `/api/team/members/${actor.target.memberId}` &&
                candidate.request().method() === "PATCH",
              { timeout: 10_000 },
            ),
          );
          await Promise.all(
            actors.map((actor) => actor.confirmButton.click({ timeout: 10_000 })),
          );
          await waitBounded(
            `concurrent-last-owner-intercept-${locale}`,
            () => bothIntercepted.promise,
          );

          phase(`concurrent-last-owner-await-lock-${locale}`);
          let blockedCount = 0;
          let settledEarly = false;
          const early = Promise.race(pendingResponses).then(() => {
            settledEarly = true;
          });
          await Promise.race([
            pollFor(
              async () => {
                if (settledEarly) return true;
                // Follow transitive tuple-lock chains: the second FOR UPDATE waiter on
                // the same tenant row blocks on the first waiter's tuple lock.
                const {
                  rows: [{ blocked }],
                } = await admin.query(
                  `WITH RECURSIVE blocked(pid) AS (
                     SELECT pid
                       FROM pg_stat_activity
                      WHERE $1::int = ANY(pg_blocking_pids(pid))
                     UNION
                     SELECT next.pid
                       FROM pg_stat_activity next
                       JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(next.pid))
                   )
                   SELECT count(*)::int AS blocked FROM blocked`,
                  [barrierPid],
                );
                blockedCount = blocked;
                return blocked === 2;
              },
              "Both concurrent owner suspensions did not reach the last-owner database lock",
              10_000,
              25,
            ),
            early,
          ]);
          phase(`concurrent-last-owner-release-${locale}`);
          await waitBounded(`concurrent-last-owner-commit-${locale}`, () =>
            barrier.query("COMMIT"),
          );
          barrierOpen = false;

          const responses = await Promise.all(pendingResponses);

          // Assert the saved database outcome first, then HTTP statuses, and only
          // then the lock contention count so a lost last owner is reported directly.
          phase(`concurrent-last-owner-db-readback-${locale}`);
          const savedMembers = await waitBounded(
            `concurrent-last-owner-db-members-${locale}`,
            () =>
              admin.query(
                "SELECT id, role, state, version::int FROM tenant_memberships WHERE tenant_id=$1 ORDER BY state, id",
                [raceTenantId],
              ),
          );
          const activeOwners = savedMembers.rows.filter(
            (row) => row.role === "tenant_owner" && row.state === "ACTIVE",
          );
          assert.equal(
            activeOwners.length,
            1,
            `Expected exactly 1 active owner after concurrent mutual suspension, found ${activeOwners.length} (${JSON.stringify(savedMembers.rows)})`,
          );

          const outcomes = actors.map((actor, index) => ({
            ...actor,
            response: responses[index],
          }));
          const statuses = outcomes.map((outcome) => outcome.response.status()).sort((left, right) => left - right);
          assert.deepEqual(
            statuses,
            [200, 403],
            `Expected one accepted suspension (200) and one inactive-actor refusal (403), got ${JSON.stringify(statuses)}`,
          );
          assert.equal(
            blockedCount,
            2,
            "Both concurrent owner suspensions must contend on the tenant membership lock chain",
          );
          const winner = outcomes.find(
            (outcome) => outcome.response.status() === 200,
          );
          const loser = outcomes.find(
            (outcome) => outcome.response.status() === 403,
          );
          assert.ok(winner && loser);
          const loserBody = await waitBounded(
            `concurrent-last-owner-loser-json-${locale}`,
            () => loser.response.json(),
          );
          assert.match(loserBody.error, /active tenant membership is required/u);
          assert.deepEqual(savedMembers.rows, [
            {
              id: winner.self.memberId,
              role: "tenant_owner",
              state: "ACTIVE",
              version: 1,
            },
            {
              id: loser.self.memberId,
              role: "tenant_owner",
              state: "SUSPENDED",
              version: 2,
            },
          ]);

          phase(`concurrent-last-owner-ui-readback-${locale}`);
          await expect(winner.dialog).toHaveCount(0, { timeout: 10_000 });
          await expect(
            winner.targetRow.getByText(copy["tenant.status.suspended"], {
              exact: true,
            }),
          ).toBeVisible({ timeout: 10_000 });
          await expect(
            loser.dialog
              .getByRole("alert")
              .getByText(localizedUiError(locale, { status: 403 }).message, {
                exact: true,
              }),
          ).toBeVisible({ timeout: 10_000 });

          phase(`concurrent-last-owner-api-readback-${locale}`);
          const winnerTeam = await winner.context.request.get(
            `${origin}/api/team`,
            { timeout: 10_000 },
          );
          assert.equal(winnerTeam.status(), 200);
          const { members: readBackMembers } = await waitBounded(
            `concurrent-last-owner-winner-team-json-${locale}`,
            () => winnerTeam.json(),
          );
          assert.deepEqual(
            readBackMembers
              .map(({ id, role, state, version }) => ({
                id,
                role,
                state,
                version,
              }))
              .sort((left, right) => left.state.localeCompare(right.state)),
            [
              {
                id: winner.self.memberId,
                role: "tenant_owner",
                state: "ACTIVE",
                version: 1,
              },
              {
                id: loser.self.memberId,
                role: "tenant_owner",
                state: "SUSPENDED",
                version: 2,
              },
            ],
          );
          const loserTeam = await loser.context.request.get(
            `${origin}/api/team`,
            { timeout: 10_000 },
          );
          assert.equal(loserTeam.status(), 403);

          const audit = await waitBounded(
            `concurrent-last-owner-db-audit-${locale}`,
            () =>
              admin.query(
                "SELECT actor_id, target_id, new_value->>'role' AS role, new_value->>'state' AS state FROM audit_events WHERE tenant_id=$1 AND target_type='tenant_membership' AND action='team.membership_updated'",
                [raceTenantId],
              ),
          );
          assert.deepEqual(audit.rows, [
            {
              actor_id: winner.self.userId,
              target_id: loser.self.memberId,
              role: "tenant_owner",
              state: "SUSPENDED",
            },
          ]);
          phase(`concurrent-last-owner-done-${locale}`);
        } finally {
          if (barrierOpen)
            await barrier.query("ROLLBACK").catch(() => undefined);
          if (barrierConnected) await barrier.end().catch(() => undefined);
          await Promise.allSettled(contexts.map((context) => context.close()));
        }
      },
    );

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
                name: copy["shell.settings.people"],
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
                  name: copy["shell.place.home"],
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
