import type { Meta, StoryObj } from "@storybook/react-vite";
import { useLayoutEffect, useState } from "react";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { arabicReview } from "../../lib/i18n/messages/ar/provider-review";
import { englishReview } from "../../lib/i18n/messages/en/provider-review";
import { pingMessages } from "../custom-provider/ProviderPing";
import {
  ProviderWizard,
  type ProviderWizardProps,
} from "../custom-provider/ProviderWizard";
import { providerMessages } from "../custom-provider/configuration";
import { I18nProvider } from "../I18nProvider";
import { Button } from "./primitives";
import "../globals.css";

type Outcome = Awaited<ReturnType<ProviderWizardProps["onPublish"]>>;
type Reply = (outcome: Outcome) => void;
const mutationHeaders = {
  "content-type": "application/json",
  "x-wasalx-csrf": "synthetic",
};

function Example({ locale }: { locale: Locale }) {
  const review = { en: englishReview, ar: arabicReview }[locale];
  const ping = pingMessages[locale];
  const [draft, setDraft] = useState(0);
  const [calls, setCalls] = useState(0);
  const [valid, setValid] = useState<boolean>();
  const [respond, setRespond] = useState<Reply | null>(null);
  const [release, setRelease] = useState<((ok: boolean) => void) | null>(null);

  useLayoutEffect(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (input !== "/api/custom-providers/test-ping")
        return original(input, init);
      if (
        init?.method !== "POST" ||
        new Headers(init.headers).get("x-wasalx-csrf") !==
          mutationHeaders["x-wasalx-csrf"] ||
        init.body !== JSON.stringify({ url: "https://api.example.invalid" })
      )
        return Response.json({}, { status: 400 });

      // Deliberately finish even after abort to exercise stale-response handling.
      const ok = await new Promise<boolean>((resolve) =>
        setRelease(() => resolve),
      );
      setRelease(null);
      return Response.json({
        code: ok ? "REACHABLE" : "TIMEOUT",
        status: ok ? 204 : null,
        latencyMs: 51,
      });
    };
    return () => {
      window.fetch = original;
    };
  }, []);

  const publish: ProviderWizardProps["onPublish"] = async (value) => {
    setCalls((n) => n + 1);
    const { definition, webhookSecretRef } = value;
    setValid(
      definition.identity.id === "example-chat" &&
        definition.outbound.url ===
          "https://api.example.invalid/changed?mode=synthetic" &&
        definition.mappings.inbound[0]?.source === "/event/id" &&
        definition.auth.token === "secret://example/outgoing" &&
        webhookSecretRef === "secret://example/incoming" &&
        !JSON.stringify(value).includes("sample-only"),
    );
    const outcome = await new Promise<Outcome>((resolve) =>
      setRespond(() => resolve),
    );
    setRespond(null);
    if (outcome === "failed") throw new Error("synthetic-private-response");
    return outcome;
  };

  return (
    <I18nProvider locale={locale} messages={getMessages(locale)} renderedAt={0}>
      <main
        lang={locale}
        dir={textDirection(locale)}
        data-calls={calls}
        data-valid={valid}
        data-draft={draft}
      >
        <ProviderWizard
          tenantId="example"
          sessionKey="example-session"
          draftKey={String(draft)}
          mutationHeaders={mutationHeaders}
          onCancel={() => setDraft((n) => n + 1)}
          onPublish={publish}
        />
        {release && (
          <div className="wx-card-actions">
            <Button onClick={() => release(true)}>{ping.release}</Button>
            <Button onClick={() => release(false)}>{ping.TIMEOUT}</Button>
          </div>
        )}
        {respond && (
          <div className="wx-card-actions">
            <Button onClick={() => respond("published")}>
              {review.simulateSuccess}
            </Button>
            <Button onClick={() => respond("conflict")}>
              {review.simulateConflict}
            </Button>
            <Button onClick={() => respond("failed")}>
              {review.simulateFailure}
            </Button>
            <Button onClick={() => setDraft((n) => n + 1)}>
              {providerMessages[locale].title}
            </Button>
          </div>
        )}
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/Provider wizard",
  component: Example,
  args: { locale: "en" },
} satisfies Meta<typeof Example>;

type Story = StoryObj<typeof Example>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
