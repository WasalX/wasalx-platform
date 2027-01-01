import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { getMessages } from "../../lib/i18n/messages";
import { I18nProvider } from "../I18nProvider";
import {
  ProviderConfiguration,
  type ProviderDraft,
} from "../custom-provider/ProviderConfiguration";
import { providerMessages } from "../custom-provider/configuration";
import { Button } from "./primitives";
import "../globals.css";

function Workspace({ locale }: { locale: "en" | "ar" }) {
  const messages = getMessages(locale);
  const [index, move] = useState(0);
  const back = () => move(index - 1);
  const step = ([1, 2, 3, 4] as const)[index];
  const [value, setValue] = useState<ProviderDraft | null>(null);
  return (
    <I18nProvider locale={locale} messages={messages} renderedAt={0}>
      <main className="wx-story-section" style={{ maxInlineSize: "48rem" }}>
        <h1>{providerMessages[locale].title}</h1>
        {step ? (
          <ProviderConfiguration
            step={step}
            value={value}
            onChange={setValue}
            onNext={() => move(index + 1)}
            onBack={back}
          />
        ) : (
          <>
            <p role="status">{providerMessages[locale].complete}</p>
            <Button onClick={back}>{messages["shell.back"]}</Button>
          </>
        )}
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/Provider configuration",
  component: Workspace,
  args: { locale: "en" },
} satisfies Meta<typeof Workspace>;

type Story = StoryObj<typeof Workspace>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
