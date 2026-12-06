import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";

const routing = "/api/client-routing";
const callback = `${routing}/oauth/notion/callback`;
const integrations = `${routing}/integrations`;

async function json(response, status = 200) {
  assert.equal(response.status(), status, new URL(response.url()).pathname);
  return response.json();
}

export async function assertSignedDataServices(
  t,
  { withRole, readTenant, origin, tenantId, actor },
) {
  await withRole("tenant_admin", async ({ context, get }) => {
    const cases = [
      { locale: "en", width: 1440 },
      { locale: "en", width: 390 },
      { locale: "ar", width: 1440 },
      { locale: "ar", width: 390 },
    ];
    const routingVersionId = randomUUID();
    const sources = await readTenant(async (client) => {
      const sources = [];
      for (const [index] of cases.entries()) {
        const integrationId = randomUUID();
        const name = `Synthetic directory ${index + 1}`;
        const secretReference = `secret://tenants/${tenantId}/routing/integrations/${integrationId}`;
        await client.query(
          `INSERT INTO client_routing_integrations
             (id,tenant_id,provider,display_name,secret_reference,auth_scheme,state,revision,created_by)
           VALUES ($1,$2,'HTTP_JSON',$3,$4,'BEARER','CONNECTED',2,$5)`,
          [integrationId, tenantId, name, secretReference, actor],
        );
        sources.push({
          id: `directory-${index + 1}`,
          name,
          kind: "HTTP_JSON",
          syncMode: "SCHEDULED",
          scheduleMinutes: 60,
          endpointUrl: "https://directory.example.test/clients",
          secretReference,
          fieldMapping: {},
        });
      }
      const definition = {
        schemaVersion: 1,
        name: "Signed data-service routes",
        supportGroupIds: ["2"],
        fallback: { zammadGroupId: "2" },
        sources,
        clients: [],
      };
      await client.query(
        `INSERT INTO client_routing_versions
           (id,tenant_id,version,state,revision,definition,snapshot_sha256,created_by,
            activated_by,activated_actor_type,activated_at)
         VALUES ($1,$2,1,'ACTIVE',2,$3,encode(digest($3::jsonb::text,'sha256'),'hex'),$4,$4,'USER',now())`,
        [routingVersionId, tenantId, JSON.stringify(definition), actor],
      );
      await client.query(
        "SELECT app.reconcile_client_routing_sources($1,$2,'{}'::jsonb)",
        [routingVersionId, actor],
      );
      return sources;
    });

    for (const [index, { locale, width }] of cases.entries()) {
      await t.test(
        `signed Notion callback and active source test in ${locale} at ${width}px`,
        async () => {
          const copy = getMessages(locale);
          const number = index + 1;
          const source = sources[index];
          const page = await context.newPage();
          try {
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: origin },
            ]);
            await page.setViewportSize({ width, height: 844 });
            await page.clock.setFixedTime(new Date("2026-11-29T00:00:00Z"));
            await page.route(
              "https://api.notion.com/v1/oauth/authorize?*",
              async (route) => {
                const url = new URL(route.request().url());
                const destination = new URL(
                  url.searchParams.get("redirect_uri"),
                );
                assert.equal(destination.origin, origin);
                assert.equal(destination.pathname, callback);
                const state = url.searchParams.get("state");
                assert.ok(state && /^[A-Za-z0-9_-]{43}$/u.test(state));
                destination.searchParams.set("state", state);
                destination.searchParams.set("code", `qa-notion-${number}`);
                await route.fulfill({
                  status: 302,
                  headers: { location: destination.href },
                });
              },
            );

            const connectionsUrl = `${origin}/app?view=connections`;
            await page.goto(connectionsUrl);
            await expect(page.locator("html")).toHaveAttribute("lang", locale);
            await expect(page.locator("html")).toHaveAttribute(
              "dir",
              locale === "ar" ? "rtl" : "ltr",
            );
            const workspace = await waitForTenantView(page, "connections");
            const panel = workspace.locator(".data-connections");
            const callbackResponse = page.waitForResponse(
              (response) => new URL(response.url()).pathname === callback,
            );
            await panel
              .getByRole("button", {
                name: copy["routing.integrations.connectNotion"],
                exact: true,
              })
              .click();
            const redirect = await callbackResponse;
            assert.equal(redirect.status(), 303);
            assert.equal(
              redirect.headers().location,
              `${connectionsUrl}&routingIntegration=refresh`,
            );
            await expect(
              panel.getByText(copy["routing.notice.integrationConnected"], {
                exact: true,
              }),
            ).toBeVisible();
            await expect(page).toHaveURL(connectionsUrl);
            const notionName = `Synthetic Notion workspace ${number}`;
            await expect(
              panel.getByText(notionName, { exact: true }),
            ).toBeVisible();
            const rows = await json(await get(integrations));
            const notion = rows.find((row) => row.display_name === notionName);
            assert.equal(notion.provider, "NOTION");
            assert.equal(notion.state, "CONNECTED");
            const { rows: callbackAudit } = await readTenant((client) =>
              client.query(
                `SELECT actor_id,new_value->>'provider' AS provider
             FROM audit_events WHERE tenant_id=$1 AND action='client_routing.integration_connected' AND target_id=$2`,
                [tenantId, notion.id],
              ),
            );
            assert.deepEqual(callbackAudit, [
              { actor_id: actor, provider: "NOTION" },
            ]);

            const dataService = panel
              .getByRole("listitem")
              .filter({ has: page.getByText(source.name, { exact: true }) });
            await expect(
              dataService.getByText(copy["routing.integrations.testReady"], {
                exact: true,
              }),
            ).toBeVisible();
            const connection = rows.find((row) => row.source_id === source.id);
            assert.ok(connection);
            assert.equal(connection.state, "CONNECTED");
            const path = `${integrations}/${connection.id}/test`;
            const tested = page.waitForResponse(
              (response) =>
                new URL(response.url()).pathname === path &&
                response.request().method() === "POST",
            );
            await dataService
              .getByRole("button", {
                name: copy["routing.integrations.test"],
                exact: true,
              })
              .click();
            assert.equal((await tested).status(), 202);
            await expect(
              panel.getByText(copy["routing.notice.credentialTestRequested"], {
                exact: true,
              }),
            ).toBeVisible();
            await expect(
              dataService.locator(".data-connection-verification > span"),
            ).toContainText(copy["automation.status.queued"]);

            const readback = (await json(await get(integrations))).find(
              (row) => row.id === connection.id,
            );
            assert.equal(readback.state, "CONNECTED");
            assert.equal(readback.source_id, source.id);
            assert.equal(readback.latest_test_state, "QUEUED");
            const { rows: jobs } = await readTenant((client) =>
              client.query(
                `SELECT job.id,job.state,job.trigger_kind,source.routing_version_id
             FROM client_routing_sync_jobs job JOIN client_routing_source_state source
               ON source.tenant_id=job.tenant_id AND source.id=job.source_state_id
             WHERE job.tenant_id=$1 AND source.source_id=$2 AND job.trigger_kind='MANUAL'`,
                [tenantId, source.id],
              ),
            );
            assert.equal(jobs.length, 1);
            assert.equal(jobs[0].state, "QUEUED");
            assert.equal(jobs[0].routing_version_id, routingVersionId);
            const { rows: jobAudit } = await readTenant((client) =>
              client.query(
                `SELECT actor_id,new_value->>'jobId' AS job_id
             FROM audit_events WHERE tenant_id=$1 AND action='client_routing.sync_requested' AND target_id=$2`,
                [tenantId, source.id],
              ),
            );
            assert.deepEqual(jobAudit, [
              { actor_id: actor, job_id: jobs[0].id },
            ]);
          } finally {
            await page.close();
          }
        },
      );
    }
  });
}
