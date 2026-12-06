import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";

const routing = "/api/client-routing";
const assignments = "/api/bot-flows/assignments";

async function json(response, status = 200) {
  assert.equal(response.status(), status);
  return response.json();
}

export async function assertSignedRoutingAndAttribution(
  t,
  { withRole, readTenant, origin, tenantId, assignmentId, actor },
) {
  const audit = (action, id) =>
    readTenant((client) =>
      client.query(
        `SELECT actor_id,new_value FROM audit_events
         WHERE tenant_id=$1 AND action=$2 AND target_id=$3 ORDER BY created_at,id`,
        [tenantId, action, id],
      ),
    ).then(({ rows }) => rows);

  await withRole("tenant_admin", async ({ context, get, post }) => {
    for (const locale of ["en", "ar"]) {
      const copy = createTranslator(getMessages(locale));
      await context.addCookies([
        { name: "wasalx_locale", value: locale, url: origin },
      ]);
      for (const width of [1440, 390]) {
        await t.test(
          `signed routing activation readback in ${locale} at ${width}px`,
          async () => {
            const page = await context.newPage();
            try {
              await page.setViewportSize({ width, height: 844 });
              await page.clock.setFixedTime(
                new Date("2026-11-29T00:00:00.000Z"),
              );
              const catalogPath = `${routing}/catalog?limit=25`;
              const before = (await json(await get(catalogPath))).items;
              const oldActive = before.find((row) => row.state === "ACTIVE");
              assert.ok(oldActive);
              const name = `Signed routing ${locale} ${width}`;

              await page.goto(`${origin}/app?view=routing`);
              await expect(page.locator("html")).toHaveAttribute(
                "lang",
                locale,
              );
              await expect(page.locator("html")).toHaveAttribute(
                "dir",
                locale === "ar" ? "rtl" : "ltr",
              );
              const workspace = await waitForTenantView(page, "routing");
              await workspace
                .getByRole("button", {
                  name: copy("routing.versions.new"),
                  exact: true,
                })
                .click();
              const editor = workspace.locator("form.routing-editor");
              await editor
                .getByLabel(copy("routing.editor.versionName"), { exact: true })
                .fill(name);
              await editor
                .getByRole("button", {
                  name: copy("routing.editor.create"),
                  exact: true,
                })
                .click();
              await expect(editor).toHaveCount(0);
              await expect(
                workspace.getByText(copy("routing.notice.created"), {
                  exact: true,
                }),
              ).toBeVisible();

              const draftRows = (await json(await get(catalogPath))).items;
              const newDrafts = draftRows.filter(
                (row) => !before.some((item) => item.id === row.id),
              );
              assert.equal(newDrafts.length, 1);
              const [draft] = newDrafts;
              assert.equal(draft.state, "DRAFT");
              const versionPath = `${routing}/${draft.id}`;
              const details = await json(await get(versionPath));
              assert.equal(details.definition.name, name);
              const version = formatNumber(Number(draft.version), locale);
              const versionLabel = copy("routing.versions.version", {
                version,
              });
              const versionButton = workspace.getByRole("button").filter({
                has: page.getByText(versionLabel, { exact: true }),
              });
              await versionButton.click();
              await workspace
                .getByRole("button", {
                  name: copy("routing.detail.review"),
                  exact: true,
                })
                .click();
              const confirmation = page.getByRole("dialog", {
                name: copy("routing.activation.title", { version }),
                exact: true,
              });
              await confirmation
                .getByRole("button", {
                  name: copy("routing.activation.confirm"),
                  exact: true,
                })
                .click();
              await expect(confirmation).toHaveCount(0);
              await expect(
                workspace.getByText(copy("routing.notice.activated"), {
                  exact: true,
                }),
              ).toBeVisible();

              const active = await json(await get(versionPath));
              assert.equal(active.state, "ACTIVE");
              assert.equal(Number(active.revision), Number(draft.revision) + 1);
              assert.deepEqual(active.definition, details.definition);
              const after = (await json(await get(catalogPath))).items;
              assert.deepEqual(
                after
                  .filter((row) => row.state === "ACTIVE")
                  .map((row) => row.id),
                [draft.id],
              );
              assert.equal(
                after.find((row) => row.id === oldActive.id).state,
                "RETIRED",
              );
              for (const action of [
                "client_routing.created",
                "client_routing.activated",
              ]) {
                const events = await audit(action, draft.id);
                assert.equal(events.length, 1);
                assert.equal(events[0].actor_id, actor);
              }
              await page.reload();
              await waitForTenantView(page, "routing");
              await expect(
                workspace.locator(".routing-detail").getByRole("heading", {
                  name: copy("routing.detail.title", { version, name }),
                  exact: true,
                }),
              ).toBeVisible();
            } finally {
              await page.close();
            }
          },
        );

        await t.test(
          `signed administrator attribution recovers from 409 in ${locale} at ${width}px`,
          async () => {
            const page = await context.newPage();
            try {
              await page.setViewportSize({ width, height: 844 });
              await page.clock.setFixedTime(
                new Date("2026-11-29T00:00:00.000Z"),
              );
              const read = async () =>
                (await json(await get(assignments))).find(
                  (row) => row.id === assignmentId,
                );
              const before = await read();
              assert.ok(before);
              const path = `${assignments}/${assignmentId}/attribution`;
              const dialog = page.getByRole("dialog", {
                name: copy("bot.assignments.attribution.title", {
                  name: before.connection_name,
                }),
                exact: true,
              });
              const openAssignment = async () => {
                await expect(page.locator("html")).toHaveAttribute(
                  "lang",
                  locale,
                );
                const workspace = await waitForTenantView(page, "automation");
                await workspace
                  .getByRole("tab", {
                    name: copy("bot.tabs.assignments"),
                    exact: true,
                  })
                  .click();
                await workspace
                  .locator(".bot-assignment-list article")
                  .filter({ hasText: before.connection_name })
                  .getByRole("button", {
                    name: copy("bot.assignments.attribution.configure"),
                    exact: true,
                  })
                  .click();
              };
              const prefix = dialog.locator("#bot-assignment-agent-prefix");
              const placement = dialog.locator(
                "#bot-assignment-agent-placement",
              );
              const save = dialog.getByRole("button", {
                name: copy("bot.assignments.attribution.save"),
                exact: true,
              });
              const requested = `Support ${locale} ${width}:`;
              const updatedElsewhere = `Dispatch ${locale} ${width}:`;
              const action = "bot_assignment.attribution_updated";
              const beforeAudit = await audit(action, assignmentId);

              await page.goto(`${origin}/app?view=automation`);
              await openAssignment();
              await prefix.fill(requested);
              await placement.selectOption("FOOTER");
              await json(
                await post(path, {
                  agentPrefix: updatedElsewhere,
                  agentIdentityPlacement: "HEADER",
                  expectedRevision: Number(before.revision),
                }),
              );
              const conflict = page.waitForResponse(
                (response) =>
                  new URL(response.url()).pathname === path &&
                  response.request().method() === "POST",
              );
              await save.click();
              assert.equal((await conflict).status(), 409);
              await expect(dialog.getByRole("alert")).toBeVisible();
              await expect(prefix).toHaveValue(requested);
              await expect(placement).toHaveValue("FOOTER");
              const changed = await read();
              assert.equal(changed.agent_prefix, updatedElsewhere);
              assert.equal(
                Number(changed.revision),
                Number(before.revision) + 1,
              );
              assert.equal(
                (await audit(action, assignmentId)).length,
                beforeAudit.length + 1,
              );

              await dialog
                .getByRole("button", {
                  name: copy("automation.common.cancel"),
                  exact: true,
                })
                .click();
              await page.reload();
              await openAssignment();
              await expect(prefix).toHaveValue(updatedElsewhere);
              await prefix.fill(requested);
              await placement.selectOption("FOOTER");
              await save.click();
              await expect(dialog).toHaveCount(0);
              const saved = await read();
              const revision = Number(changed.revision) + 1;
              assert.equal(saved.agent_prefix, requested);
              assert.equal(saved.agent_identity_placement, "FOOTER");
              assert.equal(Number(saved.revision), revision);
              const events = await audit(action, assignmentId);
              assert.equal(events.length, beforeAudit.length + 2);
              assert.deepEqual(events.at(-1), {
                actor_id: actor,
                new_value: {
                  agent_prefix: requested,
                  agent_identity_placement: "FOOTER",
                  revision,
                },
              });
            } finally {
              await page.close();
            }
          },
        );
      }
    }
  });
}
