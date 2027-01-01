import { expect, test } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import { interpolateMessage } from "../../lib/i18n/translate.ts";
import { arabicMappingMessages as ar } from "../../lib/i18n/messages/ar/provider-mapping.ts";
import { englishMappingMessages as en } from "../../lib/i18n/messages/en/provider-mapping.ts";
import { CANONICAL_FIELDS } from "../../packages/connectors/src/custom-http/schema.ts";
import { readStableLayout } from "../helpers/browser-readiness.mjs";

for (const locale of ["en", "ar"] as const) {
  test(`map both directions with a local sample (${locale})`, async ({
    page,
  }) => {
    const m = { en, ar }[locale];
    const phone = locale === "ar";
    if (phone) await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      `/iframe.html?id=product-provider-mapping--${phone ? "arabic" : "english"}&viewMode=story`,
    );
    const main = page.getByRole("main");
    const button = (name: string) =>
      main.getByRole("button", { name, exact: true });
    const pointer = main.getByRole("textbox", { name: m.pointer });
    const field = main.getByRole("combobox", { name: m.field });
    const required = main.getByRole("checkbox", { name: m.required });
    const sample = main.getByLabel(m.sample);
    const incoming = main.getByLabel(m.incomingResult);
    const outgoing = main.getByLabel(m.outgoingResult);
    const status = main.getByRole("status");
    const pretty = (value: unknown) => JSON.stringify(value, null, 2);
    await expect(main).toHaveCSS("direction", phone ? "rtl" : "ltr");
    for (const control of [pointer.first(), field.first(), sample, incoming])
      await expect(control).toHaveAttribute("dir", "ltr");
    await expect(field.first().locator("option")).toHaveText([
      ...CANONICAL_FIELDS,
    ]);
    await expect(incoming).toHaveValue(
      pretty({
        messageId: "msg-1",
        text: m.example,
        participantId: "sender-1",
      }),
    );
    expect(
      await readStableLayout(page, () =>
        main.evaluate((root) => {
          const row = root.querySelector("input")!.getBoundingClientRect();
          const sample = root
            .querySelector("textarea")!
            .getBoundingClientRect();
          return {
            overflow: document.documentElement.scrollWidth > window.innerWidth,
            stacked: sample.top > row.bottom,
          };
        }),
      ),
    ).toEqual({ overflow: false, stacked: phone });

    const requests: string[] = [];
    page.on("request", (request) => {
      if (["fetch", "xhr"].includes(request.resourceType()))
        requests.push(request.method());
    });
    const original = await sample.inputValue();
    await sample.fill("{");
    await expect(status).toHaveText(m.INVALID_SAMPLE);
    await expect(incoming).toHaveCount(0);
    await sample.fill("{}");
    await expect(status).toHaveText(m.MISSING_REQUIRED);
    await sample.fill(original);
    await button(m.add).click();
    await expect(pointer.last()).toBeFocused();
    await pointer.last().fill("/a~2b");
    await expect(pointer.last()).toHaveAccessibleDescription(m.invalidPointer);
    await button(m.outbound).click();
    await expect(status).toHaveText(
      interpolateMessage(m.other, { direction: m.inbound }),
    );
    await button(m.inbound).click();
    await pointer.last().fill("/deep".repeat(9));
    await expect(status).toHaveText(
      interpolateMessage(m.depth, { depth: formatNumber(8, locale) }),
    );
    await pointer.last().fill("/a~1b");
    await field.last().selectOption("/text");
    await expect(status).toHaveText(m.collision);
    await field.last().selectOption("/media/type");
    await required.last().check();
    await expect(status).toHaveText(m.MISSING_REQUIRED);
    const edited = JSON.stringify({ ...JSON.parse(original), "a/b": "image" });
    await sample.fill(edited);
    await expect(incoming).toHaveValue(
      pretty({
        messageId: "msg-1",
        text: m.example,
        participantId: "sender-1",
        media: { type: "image" },
      }),
    );

    await button(m.outbound).click();
    await expect(outgoing).toHaveValue(
      pretty({ message: m.example, recipient: "sender-1" }),
    );
    await field.first().selectOption("/messageId");
    await expect(outgoing).toHaveValue(
      pretty({ message: "msg-1", recipient: "sender-1" }),
    );
    await pointer.first().fill("/recipient/nested");
    await expect(status).toHaveText(m.collision);
    await pointer.first().fill("/text");
    await sample.fill('{"messageId":"sample-only","participantId":"sender-2"}');
    await expect(outgoing).toHaveValue(
      pretty({ message: "sample-only", recipient: "sender-2" }),
    );
    await button(m.inbound).click();
    await expect(sample).toHaveValue(edited);
    await expect(required.last()).toBeChecked();
    await expect(field.last()).toHaveValue("/media/type");
    await main.getByRole("group").last().getByRole("button").click();
    await expect(pointer).toHaveCount(5);
    await expect(pointer.last()).toBeFocused();
    await expect(incoming).toHaveValue(
      pretty({
        messageId: "msg-1",
        text: m.example,
        participantId: "sender-1",
      }),
    );
    await button(m.outbound).click();
    await expect(outgoing).toHaveValue(
      pretty({ message: "sample-only", recipient: "sender-2" }),
    );
    await sample.fill(
      '{"messageId":"secret://test/hidden","participantId":"sender-2"}',
    );
    await expect(status).toHaveText(m.INVALID_MAPPING);
    await expect(outgoing).toHaveCount(0);
    await sample.fill('{"messageId":"sample-only","participantId":"sender-2"}');
    expect(requests).toEqual([]);
    await page.reload();
    await expect(sample).toHaveValue(original);
    await button(m.outbound).click();
    await expect(outgoing).toHaveValue(
      pretty({ message: m.example, recipient: "sender-1" }),
    );
  });
}
