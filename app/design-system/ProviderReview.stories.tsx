import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { arabicReview } from "../../lib/i18n/messages/ar/provider-review";
import { englishReview } from "../../lib/i18n/messages/en/provider-review";
import { customHttpPresets } from "../../packages/connectors/src/custom-http/presets";
import {
  ProviderReview,
  type ProviderReviewProps,
} from "../custom-provider/ProviderReview";
import { I18nProvider } from "../I18nProvider";
import { Button } from "./primitives";
import "../globals.css";

const origin = "https://gateway.example.test";
const starter = customHttpPresets.genericRestWebhookChat;
type Scenario =
  "ready" | "stale" | "timeout" | "unsafe" | "unsigned" | "collision";
type Outcome = Awaited<ReturnType<ProviderReviewProps["onPublish"]>>;

function Example({ locale, scenario }: { locale: Locale; scenario: Scenario }) {
  const m = { en: englishReview, ar: arabicReview }[locale];
  const [step, setStep] = useState("");
  const [calls, setCalls] = useState(0);
  const [respond, setRespond] = useState<((result: Outcome) => void) | null>(
    null,
  );

  const definition: ProviderReviewProps["definition"] = {
    ...starter,
    identity: {
      ...starter.identity,
      name: "secret://synthetic/name",
      version: "2.3.1",
    },
    capabilities: { ...starter.capabilities, groups: false, media: false },
    auth: {
      scheme: "HMAC",
      algorithm: "SHA256",
      signatureHeader: "X-Synthetic-Outgoing",
      timestampHeader: "X-Synthetic-Date",
      secret: "secret://synthetic/signing",
    },
    inbound: {
      ...starter.inbound,
      path: "/synthetic-inbound",
      signatureHeader: "X-Synthetic-Signature",
      timestampHeader:
        scenario === "collision" ? "x-synthetic-signature" : "X-Synthetic-Time",
      hmacAlgorithm: scenario === "unsigned" ? undefined : "SHA512",
    },
    outbound: {
      ...starter.outbound,
      url:
        scenario === "unsafe"
          ? "https://synthetic-user:synthetic-password@gateway.example.test/"
          : origin + "/synthetic-path?mode=synthetic-query",
      headers: { "X-Synthetic-Header": "synthetic-value" },
      body: { text: "{{/synthetic-template}}" },
    },
    mappings: {
      ...starter.mappings,
      outbound: [
        {
          source: "/text",
          target: "/synthetic-pointer",
          required: false,
          default: "synthetic-sample",
        },
      ],
    },
  };

  async function publish(): Promise<Outcome> {
    setCalls((n) => n + 1);
    const result = await new Promise<Outcome>((resolve) =>
      setRespond(() => resolve),
    );
    setRespond(null);
    if (result === "failed") throw new Error("synthetic-response");
    return result;
  }

  return (
    <I18nProvider locale={locale} messages={getMessages(locale)} renderedAt={0}>
      <main
        lang={locale}
        dir={textDirection(locale)}
        className="wx-story-section"
        style={{ maxInlineSize: "48rem" }}
        data-step={step}
        data-calls={calls}
      >
        <ProviderReview
          key={scenario}
          definition={definition}
          ping={{
            origin:
              scenario === "stale" ? "https://previous.example.test" : origin,
            result:
              scenario === "timeout"
                ? { code: "TIMEOUT", status: null, latencyMs: 5000 }
                : { code: "REACHABLE", status: 503, latencyMs: 86 },
          }}
          onBack={() => setStep("back")}
          onEdit={setStep}
          onPublish={publish}
        />
        {respond && (
          <div className="wx-card-actions">
            <Button onClick={() => respond("published")}>
              {m.simulateSuccess}
            </Button>
            <Button onClick={() => respond("conflict")}>
              {m.simulateConflict}
            </Button>
            <Button onClick={() => respond("failed")}>
              {m.simulateFailure}
            </Button>
          </div>
        )}
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/Provider review",
  component: Example,
  args: { locale: "en", scenario: "ready" },
} satisfies Meta<typeof Example>;

type Story = StoryObj<typeof Example>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
