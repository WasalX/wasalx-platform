import { expect, test, type Page } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index";
import type {
  AlertPreference,
  StoredAlert,
  StoredAlertPage,
} from "../../lib/notifications";
import { expectAxeClean } from "../helpers/axe";
import { captureViewport } from "./viewport-capture";

const alert = (
  number: number,
  category: string,
  view: string,
  text: StoredAlert["text"],
  state: Partial<StoredAlert> = {},
): StoredAlert => ({
  id: `91000000-0000-4000-8000-00000000000${number}`,
  category,
  view,
  target: null,
  raised_at: new Date(Date.now() - number * 3_600_000).toISOString(),
  read_at: null,
  resolved_at: null,
  text,
  ...state,
});

const alerts = () => [
  alert(1, "messages", "deliveries", {
    en: { title: "Messages not sent: 3", body: "Open messages to see why." },
    ar: { title: "رسائل لم تُرسل: ٣", body: "افتح الرسائل لمعرفة السبب." },
  }),
  alert(2, "numbers", "connections", {
    en: { title: "\u2068Riyadh desk\u2069 needs attention", body: "Check it." },
    ar: {
      title: "\u2068Riyadh desk\u2069 يحتاج إلى متابعة",
      body: "تحقق منه.",
    },
  }),
  alert(
    3,
    "numbers",
    "connections",
    {
      en: { title: "\u2068Jeddah desk\u2069 needs attention", body: "Check." },
      ar: { title: "\u2068Jeddah desk\u2069 يحتاج إلى متابعة", body: "تحقق." },
    },
    { resolved_at: new Date().toISOString() },
  ),
  alert(
    4,
    "integrations",
    "settings",
    {
      en: { title: "Events are not reaching hooks.example.com", body: "Open." },
      ar: { title: "الأحداث لا تصل إلى hooks.example.com", body: "افتح." },
    },
    { target: { tab: "developer" } },
  ),
  alert(
    5,
    "messages",
    "inbox",
    {
      en: { title: "Reply target missed: conversation #10042", body: "Reply." },
      ar: { title: "تجاوزت هدف الرد: المحادثة #10042", body: "رد." },
    },
    { target: { ticket: "10042" } },
  ),
];

/** The preview workspace stores no alerts, so the browser answers in place of the service. */
async function serveAlerts(page: Page) {
  const items = alerts();
  const preferences: AlertPreference[] = [
    {
      kind: "connection.attention",
      category: "numbers",
      label: {
        en: "A WhatsApp number stops working",
        ar: "توقف رقم واتساب عن العمل",
      },
      inApp: true,
      email: true,
    },
    {
      kind: "message.not_sent",
      category: "messages",
      label: { en: "A message is not sent", ar: "عدم إرسال رسالة" },
      inApp: true,
      email: false,
    },
  ];
  const saved: unknown[] = [];
  const unread = () =>
    items.filter((item) => !item.read_at && !item.resolved_at).length;
  await page.route("**/api/notifications", (route) =>
    route.fulfill({
      json: {
        notifications: {
          items,
          next_cursor: null,
          unread: unread(),
        } satisfies StoredAlertPage,
      },
    }),
  );
  await page.route("**/api/notifications/read", (route) => {
    const body = route.request().postDataJSON() as {
      ids?: string[];
      throughId?: string;
    };
    for (const item of items)
      if (body.throughId || body.ids?.includes(item.id))
        item.read_at ??= new Date().toISOString();
    return route.fulfill({ json: { updated: 1 } });
  });
  await page.route("**/api/notifications/preferences", (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({ json: { preferences } });
    const body = route.request().postDataJSON() as AlertPreference;
    saved.push(body);
    return route.fulfill({ json: body });
  });
  return saved;
}

export function registerStoredAlertJourney(
  locale: "en" | "ar",
  open: (page: Page, view: string) => Promise<unknown>,
) {
  test("stored alerts open their screen, become read and follow each person's choices", async ({
    page,
  }, testInfo) => {
    const t = getMessages(locale) as Readonly<Record<string, string>>;
    const saved = await serveAlerts(page);
    await open(page, "overview");
    const bell = page.locator("button.notification");
    const panel = page.locator("#notifications");

    await bell.click();
    const fresh = panel.getByRole("list", { name: t["home.notices.new"] });
    await expect(fresh.getByRole("listitem")).toHaveCount(4);
    await expect(
      panel.getByRole("list", { name: t["home.notices.earlier"] }),
    ).toContainText(t["home.notices.solved"]!);
    await expectAxeClean(page);
    await captureViewport(page, fresh, [], {
      path: testInfo.outputPath("alerts.png"),
    });

    // Opening an alert goes to the screen that helps and marks only that alert as read.
    await fresh.getByRole("button").first().click();
    await expect(page).toHaveURL(/view=deliveries/u);
    await bell.click();
    await expect(fresh.getByRole("listitem")).toHaveCount(3);
    await fresh.getByRole("button", { name: /hooks\.example\.com/u }).click();
    await expect(page).toHaveURL(/view=settings&tab=developer/u);
    // On a phone, an open settings section has its own bar in place of the bell.
    await page.goBack();
    await bell.click();
    await expect(fresh.getByRole("listitem")).toHaveCount(2);
    await fresh.getByRole("button", { name: /#10042/u }).click();
    await expect(page).toHaveURL(/view=inbox&ticket=10042/u);
    await page.goBack();
    await bell.click();
    await expect(fresh.getByRole("listitem")).toHaveCount(1);
    await panel
      .getByRole("button", { name: t["home.notices.readAll"], exact: true })
      .click();
    await expect(fresh).toHaveCount(0);

    await panel
      .getByRole("button", { name: t["home.notices.choose"], exact: true })
      .click();
    await expect(panel).toHaveCount(0);
    const card = page.getByRole("region", {
      name: t["alerts.title"],
      exact: true,
    });
    const email = card
      .getByRole("group")
      .nth(1)
      .getByRole("switch", { name: t["alerts.email"] });
    await expect(email).toHaveAttribute("aria-checked", "false");
    await email.click();
    await expect(email).toHaveAttribute("aria-checked", "true");
    await expect
      .poll(() => saved)
      .toEqual([{ kind: "message.not_sent", inApp: true, email: true }]);
    await expectAxeClean(page);
    await captureViewport(page, card, [email], {
      path: testInfo.outputPath("choices.png"),
    });
  });
}
