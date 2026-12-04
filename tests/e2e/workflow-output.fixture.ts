import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { keepOpenPolicyJourney } from "./keep-open-policy.fixture";

const clock = new Date("2026-11-29T00:00:00.000Z");

async function expectFlowAudit(page: Page, action: string, id: string) {
  const response = await page.request.get("/api/audit");
  expect(response.ok()).toBe(true);
  const entries = (await response.json()) as {
    action: string;
    target: string;
  }[];
  expect(
    entries.filter((row) => row.action === action && row.target === id),
  ).toHaveLength(1);
}

export function registerWorkflowOutputJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));

  if (locale === "ar") {
    test(
      "Arabic desktop keep-open saves immutable policy versions and audits each write",
      { tag: "@desktop-only" },
      async ({ page }, testInfo) => {
        await page.clock.setFixedTime(clock);
        await keepOpenPolicyJourney(page, testInfo, locale);

        const response = await page.request.get(
          "/api/bot-flows/catalog?limit=25",
        );
        expect(response.ok()).toBe(true);
        const { items } = (await response.json()) as {
          items: { name: string; flow_version_id: string; version: number }[];
        };
        const versions = items.filter(
          (item) => item.name === "Keep-open ar desktop",
        );
        expect(versions.map((item) => item.version).sort()).toEqual([1, 2, 3]);
        for (const version of versions) {
          await expectFlowAudit(
            page,
            version.version === 1 ? "bot_flow.created" : "bot_flow.cloned",
            version.flow_version_id,
          );
        }
      },
    );
  }

  test("workflow media rejects unsupported MIME and keeps the saved asset after reload", async ({
    page,
  }, testInfo) => {
    const path = "/api/bot-flows/media-assets";
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1sAAAAASUVORK5CYII=",
      "base64",
    );
    const asset = {
      id: "64700000-0000-4000-8000-000000000099",
      filename: "workflow-fixture.png",
      mime_type: "image/png",
      byte_size: png.length,
      state: "READY",
    };
    let stored = false;
    const readbacks: string[][] = [];
    await page.clock.setFixedTime(clock);
    // The local portal fixture has no media store. Keep the binary boundary
    // simulated and let the real portal routes save and audit the workflow.
    await page.route(`**${path}*`, async (route) => {
      const request = route.request();
      if (request.method() === "GET") {
        const ids = new URL(request.url()).searchParams.getAll("id");
        readbacks.push(ids);
        await route.fulfill({ json: stored ? [asset] : [] });
        return;
      }
      if (request.headers()["content-type"] !== asset.mime_type) {
        await route.fallback();
        return;
      }
      expect(request.method()).toBe("POST");
      expect(stored).toBe(false);
      expect(request.headers()["x-file-name"]).toBe(asset.filename);
      expect(request.headers()["x-content-sha256"]).toBe(
        createHash("sha256").update(png).digest("hex"),
      );
      stored = true;
      await route.fulfill({ json: { id: asset.id, state: asset.state } });
    });

    await open(page, "automation");
    await page
      .getByRole("button", { name: t("bot.flows.new"), exact: true })
      .click();
    const editor = page.locator("form.bot-flow-editor");
    await expect(
      editor.getByRole("heading", { name: t("bot.editor.title"), exact: true }),
    ).toBeFocused();
    const name = `Workflow media ${locale} ${testInfo.project.name}`;
    await editor.getByLabel(t("bot.editor.name"), { exact: true }).fill(name);
    await editor
      .getByRole("combobox", { name: t("bot.editor.newStepType"), exact: true })
      .selectOption("send_media");
    await editor
      .getByRole("button", { name: t("bot.editor.addStep"), exact: true })
      .click();
    const savedMedia = page.getByRole("combobox", {
      name: t("bot.media.file"),
      exact: true,
    });
    const media = editor.locator(".bot-node-card").filter({ has: savedMedia });
    const mediaNodeId = (await media.getAttribute("id"))!.replace(
      /^bot-node-/u,
      "",
    );
    await editor
      .locator("#bot-node-location select[id$='-next']")
      .selectOption(mediaNodeId);
    await media.locator("select[id$='-next']").selectOption("handoff");
    const picker = media.locator(savedMedia);
    const upload = media.getByLabel(t("bot.media.upload"));
    await expect(upload).toBeEnabled();
    const invalid = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === path &&
        response.request().method() === "POST",
    );
    expectFailure(page, path, 400);
    await upload.setInputFiles({
      name: "unsupported.exe",
      mimeType: "application/x-msdownload",
      buffer: Buffer.from("Synthetic unsupported file"),
    });
    expect((await invalid).status()).toBe(400);
    await expect(media.getByRole("alert")).toBeVisible();
    await expect(picker).toHaveValue("");
    expect(stored).toBe(false);

    await expect(upload).toBeEnabled();
    await upload.setInputFiles({
      name: asset.filename,
      mimeType: asset.mime_type,
      buffer: png,
    });
    await expect(picker).toHaveValue(asset.id);
    await expect(picker.locator("option:checked")).toHaveText(asset.filename);
    await expect(media.getByRole("alert")).toHaveCount(0);
    expect(readbacks).toContainEqual([asset.id]);

    await editor
      .getByRole("button", { name: t("bot.editor.save"), exact: true })
      .click();
    await expect(editor).toHaveCount(0);
    const catalog = await page.request.get("/api/bot-flows/catalog?limit=25");
    expect(catalog.ok()).toBe(true);
    const { items } = (await catalog.json()) as {
      items: { name: string; flow_version_id: string }[];
    };
    const saved = items.filter((item) => item.name === name);
    expect(saved).toHaveLength(1);
    const id = saved[0].flow_version_id;
    const detail = await page.request.get(`/api/bot-flows/${id}`);
    expect(detail.ok()).toBe(true);
    expect(await detail.json()).toMatchObject({
      state: "DRAFT",
      definition: {
        name,
        nodes: expect.arrayContaining([
          expect.objectContaining({
            id: mediaNodeId,
            type: "send_media",
            assetId: asset.id,
            next: "handoff",
          }),
          expect.objectContaining({ id: "location", next: mediaNodeId }),
        ]),
      },
    });
    await expectFlowAudit(page, "bot_flow.created", id);

    await open(page, "automation");
    await page
      .locator(".bot-version-list button")
      .filter({ hasText: name })
      .click();
    await page
      .locator(".bot-flow-detail")
      .getByRole("button", { name: t("bot.flow.clone"), exact: true })
      .click();
    await expect(picker).toHaveValue(asset.id);
    await expect(picker.locator("option:checked")).toHaveText(asset.filename);
    await editor
      .getByRole("button", { name: t("bot.editor.close"), exact: true })
      .click();
  });
}
