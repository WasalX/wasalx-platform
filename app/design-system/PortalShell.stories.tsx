import { useLayoutEffect, type ComponentProps } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { FixtureTenantRole } from "../../lib/fixture-role";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { BoundaryPreferenceSeed } from "../boundary-preferences";
import { I18nProvider } from "../I18nProvider";
import { WasalXApp } from "../WasalXApp";
import "../globals.css";

type Dashboard = ComponentProps<typeof WasalXApp>["initialData"];
type ShellArgs = {
  locale: Locale;
  role: FixtureTenantRole;
  view: string;
  initialTheme: "light" | "dark";
  fixtureReads: boolean;
};

const previewDashboard: Dashboard = {
  tenant: {
    id: "synthetic-workspace",
    name: "Synthetic workspace",
    slug: "synthetic-workspace",
    runtime: "FIXTURE",
  },
  connections: [],
  groups: [],
  rules: [],
  deliveries: [],
  audit: [],
};

function PortalShell({
  locale,
  role,
  view,
  initialTheme,
  dashboard,
  renderedAt,
}: Omit<ShellArgs, "fixtureReads"> & {
  dashboard: Dashboard;
  renderedAt: number;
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
        value={{
          locale,
          tenantTheme: initialTheme,
          platformTheme: initialTheme,
        }}
      >
        <I18nProvider
          locale={locale}
          messages={getMessages(locale)}
          renderedAt={renderedAt}
        >
          <WasalXApp
            initialData={{
              ...dashboard,
              tenant: {
                ...dashboard.tenant,
                default_theme: initialTheme.toUpperCase(),
              },
            }}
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
  args: {
    locale: "en",
    role: "agent",
    view: "overview",
    initialTheme: "dark",
    fixtureReads: false,
  },
  render: (args, { loaded }) => (
    <PortalShell
      {...args}
      dashboard={loaded.dashboard}
      renderedAt={loaded.renderedAt}
    />
  ),
  loaders: [
    async ({ args }) => {
      const renderedAt = Date.now();
      if (!args.fixtureReads)
        return { dashboard: previewDashboard, renderedAt };
      const response = await fetch("/api/dashboard");
      if (!response.ok)
        throw new Error(`Portal fixture returned ${response.status}`);
      const { data } = (await response.json()) as { data: Dashboard };
      return { dashboard: data, renderedAt };
    },
  ],
} satisfies Meta<ShellArgs>;

export default meta;
export const Workspace: StoryObj<typeof meta> = {};
