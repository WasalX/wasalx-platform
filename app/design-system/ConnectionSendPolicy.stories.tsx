import type { Meta, StoryObj } from "@storybook/react-vite";
import { getMessages } from "../../lib/i18n/messages";
import { WahaGroupInitiationPolicy } from "../number/WahaGroupInitiationPolicy";
import { I18nProvider, useI18n } from "../I18nProvider";
import "../globals.css";

const connectionId = "12000000-0000-4000-8000-000000001516";
const headers = { "content-type": "application/json" };

function PolicyFixture() {
  const { t } = useI18n();
  return (
    <main className="wx-story-section">
      <h1>{t("tenant.connection.detailsLabel")}</h1>
      <div className="panel">
        <WahaGroupInitiationPolicy
          connectionId={connectionId}
          canWrite={true}
          mutationHeaders={headers}
          draftChanged={() => {}}
        />
      </div>
    </main>
  );
}

function Workspace({ locale = "en" }: { locale?: "en" | "ar" }) {
  return (
    <I18nProvider
      locale={locale}
      messages={getMessages(locale)}
      renderedAt={1792252800000}
    >
      <div lang={locale} dir={locale === "ar" ? "rtl" : "ltr"}>
        <PolicyFixture />
      </div>
    </I18nProvider>
  );
}

export default {
  title: "Product/Connection send policy",
  component: Workspace,
  args: { locale: "en" },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Real WAHA group-messaging policy form with write permission and synthetic browser-controlled responses.",
      },
    },
  },
} satisfies Meta<typeof Workspace>;

type Story = StoryObj<typeof Workspace>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
