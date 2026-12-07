import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { languageTag, textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { withFixtureTenant } from "../meta-routing-fixture.mjs";

const seededCount = 105;
const memberPageSize = 100;
const candidatePageSize = 20;

// Exercises workspace access status and adoption candidate paging through signed HTTP and Chromium in EN and AR.
export async function assertSignedWorkspaceAccessPaging(
  t,
  { admin, browser, identity },
  origin,
  tenantId,
  ownerUserId,
) {
  const inTenant = (work) => withFixtureTenant(admin, tenantId, work);
  const seededIds = [];
  for (let i = 1; i <= seededCount; i += 1) {
    const tail = String(i).padStart(12, "0");
    seededIds.push(`e0000000-0000-4000-8000-${tail}`);
  }
  // Place the adoption target on page 2 so the browser must page accounts first.
  const targetUserId = seededIds.at(-1);
  const targetEmail = "wa-paging-target@example.test";
  const targetName = "Workspace Access Target";

  const rawCandidateIds = [
    "105",
    "2",
    "10",
    "100",
    "3",
    "21",
    "19",
    "8",
    "14",
    "1",
    "99",
    "11",
    "7",
    "55",
    "4",
    "18",
    "12",
    "6",
    "9",
    "5",
    "20",
  ];
  const unsortedCandidates = rawCandidateIds.map((id) => ({
    id,
    name: `Candidate ${id}`,
    email: `candidate-${id}@example.test`,
    active: true,
  }));
  const byNumericId = (a, b) => Number(a) - Number(b);
  const expectedCandIds = [...rawCandidateIds].sort(byNumericId);

  const setRole = async (value) => {
    await inTenant(async () => {
      const sql = `UPDATE tenant_memberships SET role = $1
        WHERE tenant_id = $2 AND user_id = $3`;
      const updated = await admin.query(sql, [value, tenantId, ownerUserId]);
      assert.equal(updated.rowCount, 1);
      await admin.query(
        `UPDATE native_membership_projections SET sync_state = 'PROTECTED'
         WHERE tenant_id = $1 AND user_id = $2 AND sync_state = 'PENDING'`,
        [tenantId, ownerUserId],
      );
    });
  };
  const signIn = async () => {
    const context = await browser.newContext();
    const query = `tenant_id=${tenantId}&return_to=/app`;
    const login = await context.request.get(`${origin}/auth/login?${query}`);
    assert.equal(login.status(), 200);
    assert.equal(login.url(), `${origin}/app`);
    return context;
  };

  const priorRoleRow = await inTenant(async () => {
    const sql = `SELECT role FROM tenant_memberships
      WHERE tenant_id = $1 AND user_id = $2`;
    return (await admin.query(sql, [tenantId, ownerUserId])).rows[0];
  });
  const previousRole = priorRoleRow?.role ?? "tenant_owner";

  await inTenant(async () => {
    await admin.query(
      `UPDATE tenant_memberships SET role = 'tenant_owner'
       WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, ownerUserId],
    );
    await admin.query(
      `INSERT INTO users (id, oidc_subject, email, display_name)
       SELECT u, 'wa-paging-' || u::text,
              CASE WHEN u = $2 THEN $3 ELSE 'wa-paging-' || u::text || '@example.test' END,
              CASE WHEN u = $2 THEN $4 ELSE 'Paging Account ' || right(u::text, 4) END
       FROM unnest($1::uuid[]) AS u`,
      [seededIds, targetUserId, targetEmail, targetName],
    );
    await admin.query(
      `INSERT INTO tenant_memberships (tenant_id, user_id, role)
       SELECT $1, u, 'agent' FROM unnest($2::uuid[]) AS u`,
      [tenantId, seededIds],
    );
    await admin.query(
      `UPDATE native_membership_projections
       SET sync_state = CASE WHEN user_id = $2 THEN 'ADOPTION_REQUIRED' ELSE 'PROTECTED' END
       WHERE tenant_id = $1 AND (user_id = ANY($3::uuid[]) OR user_id = $4)`,
      [tenantId, targetUserId, seededIds, ownerUserId],
    );
  });

  const previousMembership = identity.membership;
  identity.membership = async (message) => {
    if (message.action !== "DISCOVER") return { state: "PROTECTED" };
    assert.equal(message.tenant_id, tenantId);
    if (message.user_id === targetUserId) {
      return { state: "ADOPTION_REQUIRED", candidates: unsortedCandidates };
    }
    return {
      state: "READY",
      revision: message.revision,
      native_user_id: message.native_user_id ?? "42",
    };
  };

  try {
    const orderQuery = await inTenant(async () => {
      return admin.query(
        `SELECT user_id FROM native_membership_projections
         WHERE tenant_id = $1 ORDER BY user_id`,
        [tenantId],
      );
    });
    const expectedUsers = orderQuery.rows.map((row) => row.user_id);
    assert.ok(expectedUsers.length >= seededCount);
    assert.ok(expectedUsers.indexOf(targetUserId) >= memberPageSize);

    const owner = await signIn();
    try {
      const httpCase = "signed workspace access status and candidates paginate";
      await t.test(httpCase, async () => {
        const readJson = async (path, status = 200) => {
          const opts = { maxRedirects: 0 };
          const response = await owner.request.get(`${origin}${path}`, opts);
          assert.equal(response.status(), status, path);
          if (status === 200) {
            const cacheControl = response.headers()["cache-control"];
            assert.equal(cacheControl, "private, no-store");
          }
          return response.json();
        };
        const first = await readJson("/api/team/workspace-access");
        assert.equal(first.enabled, true);
        const firstIds = first.members.map((row) => row.user_id);
        assert.deepEqual(firstIds, expectedUsers.slice(0, memberPageSize));
        assert.equal(first.next_cursor, expectedUsers[memberPageSize - 1]);

        const nextCursor = first.next_cursor;
        const nextPath = `/api/team/workspace-access?cursor=${nextCursor}`;
        const second = await readJson(nextPath);
        const secondIds = second.members.map((row) => row.user_id);
        assert.deepEqual(secondIds, expectedUsers.slice(memberPageSize));
        assert.equal(second.next_cursor, null);

        const bounded = await readJson("/api/team/workspace-access?limit=40");
        assert.equal(bounded.members.length, 40);
        assert.equal(bounded.next_cursor, expectedUsers[39]);

        const badStatusQueries = [
          "/api/team/workspace-access?cursor=bad",
          "/api/team/workspace-access?limit=0",
          "/api/team/workspace-access?limit=201",
        ];
        for (const path of badStatusQueries) {
          await readJson(path, 400);
        }

        const candBase = `/api/team/workspace-access?userId=${targetUserId}`;
        const cFirst = await readJson(candBase);
        const cFirstIds = cFirst.candidates.map((row) => row.id);
        const firstCandExpected = expectedCandIds.slice(0, candidatePageSize);
        assert.deepEqual(cFirstIds, firstCandExpected);
        const firstCandCursor = expectedCandIds[candidatePageSize - 1];
        assert.equal(cFirst.next_cursor, firstCandCursor);

        const nextCand = cFirst.next_cursor;
        const cLast = await readJson(`${candBase}&cursor=${nextCand}`);
        const cLastIds = cLast.candidates.map((row) => row.id);
        const lastCandExpected = expectedCandIds.slice(candidatePageSize);
        assert.deepEqual(cLastIds, lastCandExpected);
        assert.equal(cLast.next_cursor, null);

        const cSlice = await readJson(`${candBase}&limit=7`);
        assert.equal(cSlice.candidates.length, 7);
        assert.equal(cSlice.next_cursor, expectedCandIds[6]);

        const badCandidateQueries = [
          `${candBase}&cursor=bad`,
          `${candBase}&cursor=0`,
          `${candBase}&limit=201`,
        ];
        for (const path of badCandidateQueries) {
          await readJson(path, 400);
        }
      });

      for (const locale of ["en", "ar"]) {
        const label = "owner pages workspace access and adoption candidates";
        await t.test(`${locale}: ${label}`, async () => {
          const copy = getMessages(locale);
          const storageState = await owner.storageState();
          const localized = await browser.newContext({
            locale: languageTag(locale),
            storageState,
          });
          try {
            const cookie = {
              name: "wasalx_locale",
              value: locale,
              url: origin,
            };
            await localized.addCookies([cookie]);
            const page = await localized.newPage();
            const statusReads = [];
            page.on("response", (response) => {
              const url = new URL(response.url());
              if (url.pathname !== "/api/team/workspace-access") return;
              if (url.searchParams.has("userId")) return;
              statusReads.push(url.searchParams.get("cursor"));
            });
            await page.goto(`${origin}/app?view=team&tab=accounts`);
            const ready = page.locator('[data-application-ready="true"]');
            await expect(ready).toBeVisible();
            await expect(page.locator("html")).toHaveAttribute("lang", locale);
            const dir = textDirection(locale);
            await expect(page.locator("html")).toHaveAttribute("dir", dir);

            const regionOpts = {
              name: copy["tenant.workspaceAccess.title"],
              exact: true,
            };
            const section = page.getByRole("region", regionOpts);
            const items = section.locator(".team-invite");
            await expect(items).toHaveCount(memberPageSize);

            const moreOpts = {
              name: copy["tenant.workspaceAccess.loadMore"],
              exact: true,
            };
            const moreAccounts = section.getByRole("button", moreOpts);
            await expect(moreAccounts).toBeVisible();
            await moreAccounts.click();
            await expect(items).toHaveCount(expectedUsers.length);
            await expect(moreAccounts).toHaveCount(0);

            const beforeReload = statusReads.length;
            const reloadOpts = {
              name: copy["tenant.team.actions.reload"],
              exact: true,
            };
            await section.getByRole("button", reloadOpts).click();
            const targetReads = beforeReload + 2;
            const readCount = () => statusReads.length;
            await expect.poll(readCount).toBeGreaterThanOrEqual(targetReads);
            await expect(items).toHaveCount(expectedUsers.length);

            const targetItem = items.filter({ hasText: targetEmail });
            const reviewOpts = {
              name: copy["tenant.workspaceAccess.review"],
              exact: true,
            };
            await targetItem.getByRole("button", reviewOpts).click();

            const dialog = page.getByRole("dialog", reviewOpts);
            const select = dialog.getByRole("combobox");
            const options = select.locator("option:not([value=''])");
            await expect(options).toHaveCount(candidatePageSize);

            const moreCandOpts = {
              name: copy["tenant.workspaceAccess.loadMoreCandidates"],
              exact: true,
            };
            const moreCandidates = dialog.getByRole("button", moreCandOpts);
            await expect(moreCandidates).toBeVisible();
            await moreCandidates.click();
            await expect(options).toHaveCount(expectedCandIds.length);
            await expect(moreCandidates).toHaveCount(0);

            const readValues = (list) => list.map((item) => item.value);
            const rendered = await options.evaluateAll(readValues);
            assert.deepEqual(rendered, expectedCandIds);
            const lastId = expectedCandIds.at(-1);
            await select.selectOption(lastId);
            await expect(select).toHaveValue(lastId);
          } finally {
            await localized.close();
          }
        });
      }
    } finally {
      await owner.close();
    }

    await setRole("agent");
    try {
      const agent = await signIn();
      try {
        const url = `${origin}/api/team/workspace-access`;
        const denied = await agent.request.get(url, { maxRedirects: 0 });
        assert.equal(denied.status(), 403);
      } finally {
        await agent.close();
      }
    } finally {
      await setRole("tenant_owner");
    }

    await setRole("tenant_admin");
    try {
      const adminCtx = await signIn();
      try {
        const path = `/api/team/workspace-access?userId=${targetUserId}`;
        const opts = { maxRedirects: 0 };
        const denied = await adminCtx.request.get(`${origin}${path}`, opts);
        assert.equal(denied.status(), 403);
      } finally {
        await adminCtx.close();
      }
    } finally {
      await setRole("tenant_owner");
    }
  } finally {
    identity.membership = previousMembership;
    await inTenant(async () => {
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query(
        `UPDATE tenant_memberships SET role = $1
         WHERE tenant_id = $2 AND user_id = $3`,
        [previousRole, tenantId, ownerUserId],
      );
      await admin.query(
        `DELETE FROM native_membership_projections
         WHERE tenant_id = $1 AND user_id = ANY($2::uuid[])`,
        [tenantId, seededIds],
      );
      await admin.query(
        `DELETE FROM tenant_memberships
         WHERE tenant_id = $1 AND user_id = ANY($2::uuid[])`,
        [tenantId, seededIds],
      );
      const deleteUsers = "DELETE FROM users WHERE id = ANY($1::uuid[])";
      await admin.query(deleteUsers, [seededIds]);
    });
  }
}
