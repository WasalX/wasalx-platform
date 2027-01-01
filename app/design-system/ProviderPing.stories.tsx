import type { Meta, StoryObj } from "@storybook/react-vite";
import { useLayoutEffect, useState } from "react";
import { getMessages } from "../../lib/i18n/messages";
import { textDirection } from "../../lib/i18n/locales";
import { I18nProvider } from "../I18nProvider";
import {
  ProviderPing,
  pingMessages,
  type ProviderPingResult,
} from "../custom-provider/ProviderPing";
import { Button } from "./primitives";
import "../globals.css";

const mutationHeaders = {
  "content-type": "application/json",
  "x-wasalx-csrf": "synthetic",
};

const examples = {
  REACHABLE: 200,
  REDIRECT_BLOCKED: 200,
  TIMEOUT: 200,
  INVALID_URL: 400,
  limited: 429,
  unavailable: 503,
  pending: 200,
};

function Example({ locale }: { locale: "en" | "ar" }) {
  const labels = pingMessages[locale];
  const [url, setUrl] = useState("https://provider.example.test/messages");
  const [example, setExample] = useState<keyof typeof examples>("REACHABLE");
  const [release, setRelease] = useState<(() => void) | null>(null);
  const [result, setResult] = useState<ProviderPingResult | null>(null);

  useLayoutEffect(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (input !== "/api/custom-providers/test-ping")
        return original(input, init);
      const headers = new Headers(init?.headers);
      if (
        init?.method !== "POST" ||
        headers.get("x-wasalx-csrf") !== mutationHeaders["x-wasalx-csrf"] ||
        init.body !== JSON.stringify({ url: new URL(url).origin })
      )
        return Response.json({}, { status: 400 });
      if (example === "pending")
        await new Promise<void>((resolve) => setRelease(() => resolve));
      const code = example === "pending" ? "REACHABLE" : example;
      const status =
        code === "REACHABLE" ? 503 : code === "REDIRECT_BLOCKED" ? 302 : null;
      return Response.json(
        { code, status, latencyMs: 86 },
        { status: examples[example] },
      );
    };
    return () => {
      window.fetch = original;
    };
  }, [example, url]);

  return (
    <I18nProvider locale={locale} messages={getMessages(locale)} renderedAt={0}>
      <main
        lang={locale}
        dir={textDirection(locale)}
        className="wx-story-section"
        style={{ maxInlineSize: "48rem" }}
        data-result={result?.code}
      >
        <label className="wx-field">
          <span>{labels.address}</span>
          <input
            type="url"
            dir="ltr"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <label className="wx-field">
          <span>{labels.example}</span>
          <select
            style={{
              minHeight: "var(--wx-control-height)",
              width: "100%",
              border: "1px solid var(--wx-color-border-field)",
              borderRadius: "var(--wx-radius-control)",
              paddingInline: "var(--wx-space-2)",
              background: "var(--wx-color-surface)",
              color: "var(--wx-color-text)",
            }}
            value={example}
            onChange={(e) =>
              setExample(e.target.value as keyof typeof examples)
            }
          >
            {(Object.keys(examples) as (keyof typeof examples)[]).map((key) => (
              <option key={key} value={key}>
                {labels[key]}
              </option>
            ))}
          </select>
        </label>
        <ProviderPing
          url={url}
          mutationHeaders={mutationHeaders}
          onResult={setResult}
        />
        {release && (
          <Button
            onClick={() => {
              release();
              setRelease(null);
            }}
          >
            {labels.release}
          </Button>
        )}
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/Provider ping",
  component: Example,
  args: { locale: "en" },
} satisfies Meta<typeof Example>;

type Story = StoryObj<typeof Example>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
