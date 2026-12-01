import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export async function assertSignedSliceOneUpload(
  t,
  { context, identity, origin, session, instanceId },
) {
  const ticketTeams = new Map([
    ["42", "2"],
    ["43", "3"],
  ]);
  const agentTeam = "2";
  const bytes = "Synthetic signed attachment";
  const filename = "synthetic-signed-attachment.txt";
  const attempts = [];
  const storedTickets = [];
  identity.upload = (message, uploaded) => {
    assert.equal(message.tenant_id, session.tenantId);
    assert.equal(message.instance_id, instanceId);
    assert.equal(message.actor.user_id, session.userId);
    assert.equal(message.actor.subject, "subject-two-workspaces");
    assert.equal(message.actor.native_user_id, "42");
    assert.equal(message.operation, "TICKET_UPLOAD");
    assert.equal(uploaded, bytes);
    assert.deepEqual(message.file, {
      filename,
      mime_type: "text/plain",
      byte_size: Buffer.byteLength(bytes),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    const ticketId = message.input.ticket_id;
    attempts.push(ticketId);
    if (ticketTeams.get(ticketId) !== agentTeam)
      return { status: 403, data: {} };
    storedTickets.push(ticketId);
    return {
      status: 200,
      data: {
        items: [
          {
            id: "70",
            filename,
            mime_type: "text/plain",
            size: Buffer.byteLength(bytes),
          },
        ],
      },
    };
  };

  try {
    for (const locale of ["en", "ar"]) {
      await context.addCookies([
        { name: "wasalx_locale", value: locale, url: origin },
      ]);
      for (const width of [1440, 390]) {
        await t.test(
          "signed agent upload outside the assigned team is denied (" +
            locale +
            ", " +
            width +
            " px)",
          async () => {
            const page = await context.newPage();
            try {
              await page.setViewportSize({ width, height: 844 });
              const app = await page.goto(origin + "/app");
              assert.equal(app.status(), 200);
              assert.equal(
                await page.locator("html").getAttribute("lang"),
                locale,
              );
              assert.equal(page.viewportSize().width, width);
              const attemptCount = attempts.length;
              const storedCount = storedTickets.length;
              const upload = (ticketId) =>
                page.evaluate(
                  async ({ ticketId, csrf, bytes, filename }) => {
                    const form = new FormData();
                    form.set("operation", "TICKET_UPLOAD");
                    form.set(
                      "input",
                      JSON.stringify({
                        ticket_id: ticketId,
                        upload_cache_id: crypto.randomUUID(),
                      }),
                    );
                    form.set(
                      "file",
                      new File([bytes], filename, { type: "text/plain" }),
                    );
                    const response = await fetch("/api/inbox/upload", {
                      method: "POST",
                      headers: { "x-wasalx-csrf": csrf },
                      body: form,
                    });
                    return {
                      status: response.status,
                      data: await response.json(),
                    };
                  },
                  { ticketId, csrf: session.csrfToken, bytes, filename },
                );
              const denied = await upload("43");
              assert.equal(denied.status, 403);
              assert.equal(denied.data.error, "File staging is unavailable");
              assert.deepEqual(storedTickets.slice(storedCount), []);
              const permitted = await upload("42");
              assert.equal(permitted.status, 200);
              assert.equal(permitted.data.items[0].filename, filename);
              assert.deepEqual(attempts.slice(attemptCount), ["43", "42"]);
              assert.deepEqual(storedTickets.slice(storedCount), ["42"]);
            } finally {
              await page.close();
            }
          },
        );
      }
    }
  } finally {
    identity.upload = undefined;
    await context.addCookies([
      { name: "wasalx_locale", value: "en", url: origin },
    ]);
  }
}
