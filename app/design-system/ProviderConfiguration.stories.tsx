import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { I18nProvider } from "../I18nProvider";
import {
  ProviderConfiguration,
  type ProviderDraft,
} from "../custom-provider/ProviderConfiguration";
import { providerMessages } from "../custom-provider/configuration";
import { Button } from "./primitives";
import "../globals.css";

function Workspace({ locale }: { locale: Locale }) {
  const messages = getMessages(locale);
  const [index, move] = useState(0);
  const onBack = () => move(index - 1);
  const step = ([1, 2, 3, 4] as const)[index];
  const [value, onChange] = useState<ProviderDraft | null>(null);
  const props = { value, onChange, onBack, onNext: () => move(index + 1) };
  return (
    <I18nProvider locale={locale} messages={messages} renderedAt={0}>
      <main
        lang={locale}
        dir={textDirection(locale)}
        className="wx-story-section"
        style={{ maxInlineSize: "48rem" }}
      >
        <h1>{providerMessages[locale].title}</h1>
        {step ? (
          <ProviderConfiguration step={step} {...props} />
        ) : (
          <>
            <p role="status">{providerMessages[locale].complete}</p>
            <Button onClick={onBack}>{messages["shell.back"]}</Button>
          </>
        )}
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/Provider configuration",
  component: Workspace,
} satisfies Meta<typeof Workspace>;

type Story = StoryObj<typeof Workspace>;
export const English: Story = { args: { locale: "en" } };
export const Arabic: Story = { args: { locale: "ar" } };
