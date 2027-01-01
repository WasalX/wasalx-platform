import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { providerCapabilities } from "../../packages/core/src/messaging-providers";
import { I18nProvider } from "../I18nProvider";
import {
  ChannelsCatalog,
  type ChannelSetup,
} from "../channels/ChannelsCatalog";
import {
  createXTikTokRenderer,
  XTikTokSetup,
  type XTikTokAccess,
  type XTikTokStageInput,
} from "../channels/XTikTokSetup";
import { Button } from "./primitives";
import "../globals.css";

const scope = { workspaceKey: "one", revision: "first" };
const x = { ...scope, provider: "x" } as const;
const tiktok = { ...scope, provider: "tiktok" } as const;
const scenarios = {
  x: { ...x, phase: "available" },
  tiktok: { ...tiktok, phase: "available" },
  workspace: { ...x, phase: "available", workspaceKey: "two" },
  preview: undefined,
  catalog: undefined,
  revoked: undefined,
  authorize: { ...x, phase: "authorize" },
  throttle: {
    ...x,
    phase: "blocked",
    reason: "X_RATE_LIMIT",
    rate: {
      "x-rate-limit-limit": 150,
      "x-rate-limit-remaining": 0,
      "retry-after": 42,
    },
  },
  region: { ...tiktok, phase: "blocked", reason: "TIKTOK_REGION_DENIED" },
  verified: {
    ...tiktok,
    phase: "verified",
    status: "TIKTOK_READY",
    capabilities: providerCapabilities.tiktok,
  },
  mentions: {
    ...x,
    phase: "verified",
    status: "READY",
    capabilities: {
      ...providerCapabilities.x,
      text: true,
      publicComments: true,
    },
  },
} satisfies Record<string, XTikTokAccess | undefined>;

function Workspace({ locale }: { locale: Locale }) {
  const [scenario, setScenario] = useState<keyof typeof scenarios>("x");
  const [setups] = useState<ChannelSetup[]>(() =>
    [x, tiktok].map((binding) => {
      const authority = { ...binding, authorized: true };
      return {
        ...binding,
        authority,
        render: createXTikTokRenderer(authority, {
          "x-wasalx-csrf": "synthetic",
        }),
      };
    }),
  );
  const [requests, setRequests] = useState<XTikTokStageInput[]>([]);
  const [pending, setPending] = useState<{
    finish: () => void;
    fail: (code: string) => void;
  }>();
  const [authorizations, setAuthorizations] = useState(0);
  const access = scenarios[scenario];
  const ar = locale === "ar";
  return (
    <I18nProvider locale={locale} messages={getMessages(locale)} renderedAt={0}>
      <main
        className="wx-story-section"
        style={{ maxInlineSize: "36rem" }}
        lang={locale}
        dir={textDirection(locale)}
        data-requests={JSON.stringify(requests)}
        data-authorizations={authorizations}
      >
        {(scenario === "catalog" || scenario === "revoked") && (
          <ChannelsCatalog
            workspaceKey={scope.workspaceKey}
            refreshKey={scope}
            canConfigure
            setups={scenario === "catalog" ? setups : []}
          />
        )}
        <div
          className="wx-story-card"
          hidden={scenario === "catalog" || scenario === "revoked"}
        >
          <XTikTokSetup
            workspaceKey={access?.workspaceKey ?? scope.workspaceKey}
            provider={access?.provider ?? "x"}
            access={access}
            onStage={(input) =>
              new Promise((resolve, reject) => {
                setRequests((rows) => [...rows, input]);
                setPending({
                  finish: () =>
                    resolve({
                      connectionId: "44000000-0000-4000-8000-000000000001",
                      version: 1,
                    }),
                  fail: (code) =>
                    reject({ code, message: "synthetic private detail" }),
                });
              })
            }
            onAuthorize={async () => setAuthorizations((count) => count + 1)}
            onRefresh={
              scenario === "x"
                ? async () => setScenario("authorize")
                : undefined
            }
          />
        </div>
        <label className="wx-field">
          {ar ? "حالة المحاكاة" : "Simulation"}
          <select
            value={scenario}
            onChange={(event) =>
              setScenario(event.target.value as keyof typeof scenarios)
            }
          >
            {Object.keys(scenarios).map((key) => (
              <option key={key} value={key}>
                {key}
              </option>
            ))}
          </select>
        </label>
        {pending && (
          <div className="wx-card-actions">
            {[
              "OK",
              "VALIDATION_ERROR",
              "REAUTHENTICATION_REQUIRED",
              "FORBIDDEN",
              "TIMEOUT",
            ].map((code) => (
              <Button
                key={code}
                onClick={() => {
                  if (code === "OK") pending.finish();
                  else pending.fail(code);
                  setPending(undefined);
                }}
              >
                {code}
              </Button>
            ))}
          </div>
        )}
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/X TikTok setup",
  component: Workspace,
  args: { locale: "en" },
} satisfies Meta<typeof Workspace>;

type Story = StoryObj<typeof Workspace>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
