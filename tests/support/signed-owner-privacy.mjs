import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { Pool } from "pg";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { deadlineMessages } from "../../lib/i18n/messages/privacy-deadline.ts";
import { PrivacyProcessor } from "../../services/connector-worker/dist/services/connector-worker/src/privacy-processor.js";
import {
  PrivacyRepository,
  PrivacyRepositoryError,
} from "../../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import { withFixtureTenant } from "../meta-routing-fixture.mjs";
import {
  exportStorageBucket,
  exportStorageOrigin,
  sha256,
  storedSession,
  tenantId,
  withTenantTransaction,
} from "./signed-platform-fixture.mjs";

const rawEnvelope = "fixture-only-raw-inbound-envelope";
const foreignBody = "Fixture message from a different workspace";
const requestsPath = "/api/privacy/requests";

async function seedConnection(client, tenant, id) {
  await client.query(
    "INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference) VALUES ($1,$2,'Privacy fixture','WAHA','GOWS','WORKING','secret://fixture/privacy')",
    [id, tenant],
  );
}

async function seedMessage(
  client,
  tenant,
  connection,
  participant,
  messageText,
) {
  const id = randomUUID();
  const envelope = { fixture: rawEnvelope };
  await client.query(
    "INSERT INTO event_inbox (id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status) " +
      "VALUES ($1,$2,$3,'WAHA',$4,'message.any',$5,$6,'PROCESSED')",
    [id, tenant, connection, id, envelope, sha256(JSON.stringify(envelope))],
  );
  await client.query(
    "INSERT INTO normalized_messages (id,tenant_id,event_inbox_id,connection_id,external_message_id,external_group_id,external_participant_id,message_text,provider_timestamp,processing_status) " +
      "VALUES ($1,$2,$1,$3,$4,'120363000000206@g.us',$5,$6,now(),'COMPLETE')",
    [id, tenant, connection, id, participant, messageText],
  );
  return id;
}

function privacyButton(scope, copy, key) {
  return scope.getByRole("button", {
    name: copy["tenant.privacy.action." + key],
    exact: true,
  });
}

async function submitParticipantRequest(page, copy, kind, participant) {
  const exporting = kind === "EXPORT";
  await privacyButton(
    page,
    copy,
    exporting ? "requestExport" : "requestDeletion",
  ).click();
  const dialog = page.getByRole("dialog", {
    name: copy[
      exporting
        ? "tenant.privacy.requestDialog.exportTitle"
        : "tenant.privacy.requestDialog.deleteTitle"
    ],
  });
  await dialog.getByRole("combobox").selectOption("PARTICIPANT");
  await dialog.locator("#privacy-request-target").fill(participant);
  if (!exporting) {
    await dialog
      .getByRole("textbox", {
        name: copy["tenant.privacy.requestDialog.confirmationAria"].replace(
          "{phrase}",
          "DELETE",
        ),
      })
      .fill("DELETE");
  }
  const [response] = await Promise.all([
    page.waitForResponse(
      (value) =>
        new URL(value.url()).pathname === requestsPath &&
        value.request().method() === "POST",
    ),
    privacyButton(
      dialog,
      copy,
      exporting ? "requestExport" : "permanentDelete",
    ).click(),
  ]);
  assert.equal(response.status(), 202);
  const request = await response.json();
  assert.equal(request.state, "QUEUED");
  await expect(dialog).toHaveCount(0);
  return request.id;
}

async function extendDeadline(page, row, participant, id, locale, copy) {
  const deadline = deadlineMessages[locale];
  const action = deadline("tenant.privacy.extension.action");
  const reason = locale === "ar" ? "بانتظار مراجعة المستندات" : "Awaiting document review";
  await row.getByRole("button", { name: new RegExp(participant, "u") }).click();
  const detail = page.getByRole("dialog", {
    name: copy["tenant.privacy.detail.title"],
    exact: true,
  });
  const due = detail.locator(".privacy-detail-facts time");
  const before = await due.getAttribute("datetime");
  const after = new Date(Date.parse(before) + 7 * 86_400_000).toISOString();
  await detail.getByRole("button", { name: action }).click();
  const editor = page.getByRole("dialog", { name: action, exact: true });
  await editor
    .getByRole("spinbutton", { name: deadline("tenant.privacy.extension.days") })
    .fill("7");
  await editor
    .getByRole("textbox", { name: copy["tenant.privacy.table.reason"] })
    .fill(reason);
  const path = requestsPath + "/" + id;
  const [response] = await Promise.all([
    page.waitForResponse(
      (value) => new URL(value.url()).pathname === path + "/extend",
    ),
    editor.getByRole("button", { name: action }).click(),
  ]);
  assert.equal(response.status(), 200);
  assert.deepEqual(await response.json(), {
    id, due_at: after, extension_days: 7, duplicate: false,
  });
  await expect(detail.getByText(deadline("tenant.privacy.extension.saved"))).toBeVisible();
  await expect(due).toHaveAttribute("datetime", after);
  const read = await page.request.get(new URL(path, page.url()).href);
  assert.equal(read.status(), 200);
  const request = await read.json();
  assert.equal(request.due_at, after);
  assert.equal(request.extensions.length, 1);
  const [entry] = request.extensions;
  assert.equal(entry.reason, reason);
  assert.equal(entry.extension_days, 7);
  assert.equal(new Date(entry.previous_due_at).toISOString(), before);
  assert.equal(new Date(entry.extended_due_at).toISOString(), after);
  await privacyButton(detail, copy, "close")
    .filter({ hasText: copy["tenant.privacy.action.close"] })
    .click();
  return { action, after, reason, history: deadline("tenant.privacy.extension.history") };
}

export async function assertSignedOwnerPrivacy(
  t,
  { admin, browser, identity, redis },
  origin,
  connectorWorkerUrl,
) {
  const connection = randomUUID();
  const foreignTenant = randomUUID();
  const foreignConnection = randomUUID();
  await withTenantTransaction(admin, async (client) => {
    await seedConnection(client, tenantId, connection);
    await client.query(
      "UPDATE retention_policies SET next_sweep_at=now()+interval '1 day' WHERE tenant_id=$1",
      [tenantId],
    );
    await client.query(
      "INSERT INTO tenants (id,name,slug,state) VALUES ($1,'Foreign privacy fixture','foreign-privacy-fixture','ACTIVE')",
      [foreignTenant],
    );
  });
  await withFixtureTenant(admin, foreignTenant, () =>
    seedConnection(admin, foreignTenant, foreignConnection),
  );

  const worker = new Pool({
    connectionString: connectorWorkerUrl,
    options: "-c role=wasalx_connector_worker",
  });
  try {
    const viewports = {
      phone: { width: 390, height: 844 },
      desktop: { width: 1440, height: 900 },
    };
    for (const [locale, device, exportParticipant, deleteParticipant] of [
      ["en", "phone", "12025550110@c.us", "12025550111@c.us"],
      ["ar", "phone", "12025550112@c.us", "12025550113@c.us"],
      ["en", "desktop", "12025550114@c.us", "12025550115@c.us"],
      ["ar", "desktop", "12025550116@c.us", "12025550117@c.us"],
    ]) {
      const viewport = viewports[device];
      const visibleBody = `Fixture export content ${locale} ${device}`;
      const deleteBody = `Fixture deletion content ${locale} ${device}`;
      const { exportId, deleteId } = await withFixtureTenant(
        admin,
        tenantId,
        async () => ({
          exportId: await seedMessage(
            admin,
            tenantId,
            connection,
            exportParticipant,
            visibleBody,
          ),
          deleteId: await seedMessage(
            admin,
            tenantId,
            connection,
            deleteParticipant,
            deleteBody,
          ),
        }),
      );
      const foreignExportId = await withFixtureTenant(
        admin,
        foreignTenant,
        () =>
          seedMessage(
            admin,
            foreignTenant,
            foreignConnection,
            exportParticipant,
            foreignBody,
          ),
      );
      const foreignDeleteId = await withFixtureTenant(
        admin,
        foreignTenant,
        () =>
          seedMessage(
            admin,
            foreignTenant,
            foreignConnection,
            deleteParticipant,
            foreignBody,
          ),
      );

      const context = await browser.newContext({ viewport });
      try {
        identity.profile = "inviter";
        await context.addCookies([
          { name: "wasalx_locale", value: locale, url: origin },
        ]);
        const login = await context.request.get(
          origin + "/auth/login?tenant_id=" + tenantId + "&return_to=/app",
        );
        assert.equal(login.status(), 200);
        const { value: session } = await storedSession(
          context,
          redis,
          origin,
          "wasalx_session",
          "wasalx:portal:session:",
        );
        assert.equal(session.tenantId, tenantId);
        assert.equal(session.role, "tenant_owner");

        const copy = getMessages(locale);
        const newPrivacyPage = async () => {
          const page = await context.newPage();
          await page.goto(origin + "/app?view=settings&tab=privacy");
          await expect(page.locator("html")).toHaveAttribute(
            "dir",
            locale === "ar" ? "rtl" : "ltr",
          );
          assert.equal(await page.evaluate(() => window.innerWidth), viewport.width);
          return page;
        };
        const requestState = async (id) =>
          (
            await admin.query(
              "SELECT r.state, j.state AS job_state, j.stage, j.summary, j.id AS job_id " +
                "FROM privacy_requests r JOIN privacy_jobs j ON j.tenant_id=r.tenant_id AND j.request_id=r.id WHERE r.tenant_id=$1 AND r.id=$2",
              [tenantId, id],
            )
          ).rows[0];
        const objects = new Map();
        let rejectWrite = true;
        const processor = new PrivacyProcessor(
          new PrivacyRepository(worker),
          {
            resolve: async () => ({ token: "synthetic-unneeded-native-token" }),
          },
          {
            put: async (key, bytes, metadata) => {
              if (rejectWrite)
                throw new PrivacyRepositoryError(
                  "PRIVACY_STORAGE_FAILURE",
                  "Synthetic upload interrupted",
                  true,
                );
              assert.equal(metadata.tenant_id, tenantId);
              assert.equal(metadata.sha256, sha256(bytes));
              objects.set(key, Buffer.from(bytes));
            },
            delete: async (key) => {
              objects.delete(key);
            },
          },
        );

        await t.test(
          `signed ${device} owner extends the deadline, retries, reopens history and downloads the scoped export (${locale})`,
          async () => {
            const page = await newPrivacyPage();
            try {
              const id = await submitParticipantRequest(
                page,
                copy,
                "EXPORT",
                exportParticipant,
              );
              assert.equal(
                (await processor.drainTenant(tenantId)).failedRetryable,
                1,
              );
              assert.equal(
                (await requestState(id)).job_state,
                "FAILED_RETRYABLE",
              );
              let refreshed = await newPrivacyPage();
              const row = () =>
                refreshed
                  .getByRole("listitem")
                  .filter({ hasText: exportParticipant });
              const extension = await extendDeadline(
                refreshed, row(), exportParticipant, id, locale, copy,
              );
              await privacyButton(row(), copy, "retry").click();
              const retry = refreshed.getByRole("dialog", {
                name: copy["tenant.privacy.retry.exportTitle"],
                exact: true,
              });
              const [response] = await Promise.all([
                refreshed.waitForResponse(
                  (value) =>
                    new URL(value.url()).pathname ===
                    requestsPath + "/" + id + "/retry",
                ),
                privacyButton(retry, copy, "retryRequest").click(),
              ]);
              assert.equal(response.status(), 202);
              assert.deepEqual(await response.json(), {
                id,
                state: "QUEUED",
                duplicate: false,
              });
              await expect(retry).toHaveCount(0);
              assert.equal((await requestState(id)).job_state, "QUEUED");

              rejectWrite = false;
              assert.equal(
                (await processor.drainTenant(tenantId)).succeeded,
                1,
              );
              const finished = await requestState(id);
              assert.equal(finished.state, "SUCCEEDED");
              assert.equal(finished.job_state, "SUCCEEDED");
              assert.equal(finished.stage, "DONE");
              await refreshed.close();
              refreshed = await newPrivacyPage();
              try {
                await row()
                  .getByRole("button", { name: new RegExp(exportParticipant, "u") })
                  .click();
                const detail = refreshed.getByRole("dialog", {
                  name: copy["tenant.privacy.detail.title"],
                  exact: true,
                });
                await expect(
                  detail.getByText(exportParticipant, { exact: true }),
                ).toBeVisible();
                await expect(detail.locator(".privacy-detail-facts time"))
                  .toHaveAttribute("datetime", extension.after);
                const history = detail.getByRole("region", { name: extension.history });
                await expect(history.getByRole("listitem")).toHaveCount(1);
                await expect(history.getByText(extension.reason, { exact: true })).toBeVisible();
                await expect(detail.getByRole("button", { name: extension.action })).toHaveCount(0);
                const requestUrl = origin + requestsPath + "/" + id;
                const denied = await context.request.post(requestUrl + "/extend", {
                  headers: {
                    origin,
                    "x-wasalx-csrf": session.csrfToken,
                    "idempotency-key": randomUUID(),
                  },
                  data: { extensionDays: 1, reason: "Already completed" },
                });
                assert.equal(denied.status(), 400);
                const unchanged = await (await context.request.get(requestUrl)).json();
                assert.equal(unchanged.due_at, extension.after);
                assert.equal(unchanged.extensions.length, 1);
                await expect(
                  detail.getByText(copy["tenant.status.completed"], {
                    exact: true,
                  }),
                ).toBeVisible();
                // The corner button has the same name, so use the one that shows the word.
                await privacyButton(detail, copy, "close")
                  .filter({ hasText: copy["tenant.privacy.action.close"] })
                  .click();

                const [urlResponse] = await Promise.all([
                  refreshed.waitForResponse(
                    (value) =>
                      new URL(value.url()).pathname ===
                      requestsPath + "/" + id + "/download",
                  ),
                  privacyButton(row(), copy, "download").click(),
                ]);
                assert.equal(urlResponse.status(), 200);
                const signed = await urlResponse.json();
                const url = new URL(signed.url);
                assert.equal(url.origin, exportStorageOrigin);
                assert.equal(signed.expiresIn, 300);
                const [[key, stored]] = objects;
                assert.equal(
                  url.pathname,
                  "/" + exportStorageBucket + "/" + key,
                );
                assert.match(
                  url.searchParams.get("X-Amz-Signature"),
                  /^[a-f0-9]{64}$/u,
                );
                await context.route(signed.url, (route) =>
                  route.fulfill({
                    headers: {
                      "content-type": "application/json",
                      "content-disposition":
                        'attachment; filename="wasalx-privacy-export.json"',
                    },
                    body: stored,
                  }),
                );
                const [download] = await Promise.all([
                  refreshed.waitForEvent("download"),
                  refreshed
                    .getByRole("link", {
                      name: copy["tenant.privacy.action.openExport"],
                      exact: true,
                    })
                    .click(),
                ]);
                const bytes = await readFile(await download.path());
                assert.equal(
                  download.suggestedFilename(),
                  "wasalx-privacy-export.json",
                );
                assert.deepEqual(bytes, stored);
                const artifact = JSON.parse(bytes);
                assert.equal(artifact.tenantId, tenantId);
                assert.equal(artifact.requestId, id);
                assert.deepEqual(artifact.scope, {
                  type: "PARTICIPANT",
                  value: exportParticipant,
                });
                assert.deepEqual(
                  artifact.local.messages.map((message) => [
                    message.id,
                    message.message_text,
                  ]),
                  [[exportId, visibleBody]],
                );
                assert.deepEqual(artifact.zammad.tickets, []);
                for (const excluded of [
                  foreignTenant,
                  foreignExportId,
                  foreignBody,
                  deleteId,
                  deleteBody,
                  rawEnvelope,
                ]) {
                  assert(
                    !bytes.includes(excluded),
                    "Unselected or raw content appeared in the export",
                  );
                }
                const audit = await admin.query(
                  "SELECT action, previous_value, new_value FROM audit_events WHERE tenant_id=$1 AND target_id=$2",
                  [tenantId, id],
                );
                assert(!JSON.stringify(audit.rows).includes(extension.reason));
                assert.deepEqual(audit.rows.map((row) => row.action).sort(), [
                  "privacy.export_downloaded",
                  "privacy.export_requested",
                  "privacy.request_deadline_extended",
                  "privacy.request_retry_requested",
                ]);
              } finally {
                await refreshed.close();
              }
            } finally {
              await page.close();
            }
          },
        );

        await t.test(
          `signed ${device} owner deletion finishes and removes only the selected records (${locale})`,
          async () => {
            const page = await newPrivacyPage();
            try {
              const messageIds = async () =>
                (
                  await admin.query(
                    "SELECT id FROM normalized_messages WHERE id=ANY($1::uuid[]) ORDER BY id",
                    [[deleteId, foreignDeleteId, exportId]],
                  )
                ).rows.map((row) => row.id);
              assert.deepEqual(
                await messageIds(),
                [deleteId, foreignDeleteId, exportId].sort(),
              );
              const id = await submitParticipantRequest(
                page,
                copy,
                "DELETE",
                deleteParticipant,
              );
              assert.equal((await requestState(id)).job_state, "QUEUED");
              assert.equal(
                (await processor.drainTenant(tenantId)).succeeded,
                1,
              );
              const result = await requestState(id);
              assert.equal(result.state, "SUCCEEDED");
              assert.equal(result.job_state, "SUCCEEDED");
              assert.equal(result.stage, "DONE");
              assert.equal(result.summary.normalizedMessages, 1);
              assert.deepEqual(
                await messageIds(),
                [foreignDeleteId, exportId].sort(),
              );
              const events = await admin.query(
                "SELECT status,payload FROM event_inbox WHERE tenant_id=$1 AND id=$2",
                [tenantId, deleteId],
              );
              assert.deepEqual(events.rows, [
                { status: "REDACTED", payload: {} },
              ]);
              const audit = await admin.query(
                "SELECT action FROM audit_events WHERE tenant_id=$1 AND target_id=$2",
                [tenantId, result.job_id],
              );
              assert.deepEqual(audit.rows, [
                { action: "privacy.job_succeeded" },
              ]);
              const refreshed = await newPrivacyPage();
              try {
                const row = refreshed
                  .getByRole("listitem")
                  .filter({ hasText: deleteParticipant });
                await expect(
                  row.getByText(copy["tenant.status.completed"], {
                    exact: true,
                  }),
                ).toBeVisible();
              } finally {
                await refreshed.close();
              }
            } finally {
              await page.close();
            }
          },
        );
      } finally {
        await context.close();
      }
    }
  } finally {
    await worker.end();
  }
}
