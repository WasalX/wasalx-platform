import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { textDirection } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { customHttpPresets } from "../../packages/connectors/src/custom-http/presets";
import { ProviderMapping } from "../custom-provider/ProviderMapping";
import { I18nProvider } from "../I18nProvider";
import "../globals.css";

function Workspace({ locale }: { locale: "en" | "ar" }) {
  const [definition, onChange] = useState<
    typeof customHttpPresets.genericRestWebhookChat
  >(() => {
    const starter = customHttpPresets.genericRestWebhookChat;
    return {
      ...starter,
      outbound: {
        ...starter.outbound,
        body: {
          message: "{{/payload/text}}",
          recipient: "{{/payload/recipient}}",
        },
      },
    };
  });
  return (
    <I18nProvider locale={locale} messages={getMessages(locale)} renderedAt={0}>
      <main
        lang={locale}
        dir={textDirection(locale)}
        className="wx-story-section"
      >
        <ProviderMapping definition={definition} onChange={onChange} />
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/Provider mapping",
  component: Workspace,
  args: { locale: "en" },
} satisfies Meta<typeof Workspace>;

type Story = StoryObj<typeof Workspace>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
