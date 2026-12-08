import { useLayoutEffect } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { getDashboardData } from "../../lib/fixture-data";
import type { FixtureTenantRole } from "../../lib/fixture-role";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { BoundaryPreferenceSeed } from "../boundary-preferences";
import { I18nProvider } from "../I18nProvider";
import { WasalXApp } from "../WasalXApp";
import "../globals.css";

function PortalShell({
  locale,
  role,
  view,
  initialTheme,
  dashboard,
}: {
  locale: Locale;
  role: FixtureTenantRole;
  view: string;
  initialTheme: "light" | "dark";
  dashboard: Awaited<ReturnType<typeof getDashboardData>>;
}) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previous = { lang: root.lang, dir: root.dir };
    root.lang = locale;
    root.dir = textDirection(locale);
    return () => {
      root.lang = previous.lang;
      root.dir = previous.dir;
    };
  }, [locale]);

  return (
    <div className="wx-portal-story">
      <BoundaryPreferenceSeed
        value={{ locale, tenantTheme: initialTheme, platformTheme: initialTheme }}
      >
        <I18nProvider locale={locale} messages={getMessages(locale)} renderedAt={Date.now()}>
          <WasalXApp
            initialData={{ ...dashboard, tenant: { ...dashboard.tenant, default_theme: initialTheme.toUpperCase() } }}
            initialView={view}
            user={{
              userId: "synthetic-operator",
              email: "operator@example.com",
              displayName: "Synthetic operator",
              fullName: null,
              role,
            }}
          />
        </I18nProvider>
      </BoundaryPreferenceSeed>
    </div>
  );
}

const meta = {
  title: "Product/Portal shell",
  args: { locale: "en", role: "agent", view: "overview", initialTheme: "dark" },
  render: (args, { loaded }) => <PortalShell {...args} dashboard={loaded.dashboard} />,
  loaders: [async ({ args }) => ({ dashboard: await getDashboardData(args.role) })],
} satisfies Meta<Omit<Parameters<typeof PortalShell>[0], "dashboard">>;

export default meta;
export const Workspace: StoryObj<typeof meta> = {};
