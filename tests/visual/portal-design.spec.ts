import { test } from "@playwright/test";
import { supportedLocales } from "../../lib/i18n/locales";
import { verifyPortalForcedColors } from "../e2e/ui-regression.fixture";
import {
  installPortalStoryReads,
  openPortalStory,
  portalBrowserOptions,
} from "./portal-story.fixture";

for (const locale of supportedLocales) {
  test.describe(locale, () => {
    test.describe.configure({ timeout: 10_000 });
    test.use(portalBrowserOptions(locale));

    test("tenant_admin portal navigation, tabs, switches and dialogs stay visible in forced colors", async ({
      page,
    }) => {
      await installPortalStoryReads(page, "tenant_admin");
      await verifyPortalForcedColors(
        page,
        (target, view) => openPortalStory(target, locale, "tenant_admin", view),
        locale,
      );
    });
  });
}
