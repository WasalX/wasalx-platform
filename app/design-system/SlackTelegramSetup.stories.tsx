import type { Meta, StoryObj } from "@storybook/react-vite";
import { Suspense, useMemo, useState } from "react";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { I18nProvider } from "../I18nProvider";
import {
  createSlackTelegramSetup,
  type SlackTelegramAccess,
} from "../channels/SlackTelegramSetup";
import { Button } from "./primitives";
import "../globals.css";

const telegram = {
  workspaceKey: "session",
  revision: "first",
  provider: "telegram",
  authorized: true,
} as const;
const slack = { ...telegram, provider: "slack" } as const;
const scenarios = {
  telegram: { ...telegram, phase: "setup" },
  revised: { ...telegram, revision: "next", phase: "setup" },
  workspace: { ...telegram, workspaceKey: "other", phase: "setup" },
  slack: { ...slack, phase: "setup" },
  preview: undefined,
  denied: { ...telegram, phase: "setup" },
  stale: { ...slack, phase: "setup" },
  mismatch: {
    ...telegram,
    revision: "checked",
    phase: "diagnostics",
    access: "verified",
    webhook: "mismatch",
  },
  failed: {
    ...slack,
    revision: "checked",
    phase: "diagnostics",
    access: "degraded",
    webhook: "failed",
  },
} satisfies Record<string, SlackTelegramAccess | undefined>;

function Workspace({ locale }: { locale: Locale }) {
  const [scenario, setScenario] = useState<keyof typeof scenarios>("telegram");
  const [calls, setCalls] = useState(0);
  const [changes, setChanges] = useState(0);
  const [pending, setPending] = useState<{
    finish: () => void;
    fail: () => void;
  }>();
  const setup = useMemo(() => {
    const snapshot = scenarios[scenario];
    const { workspaceKey, revision, provider } = snapshot ?? telegram;
    function dispatch() {
      setCalls((count) => count + 1);
      return new Promise<"submitted">((resolve, reject) => {
        setPending({
          finish: () => resolve("submitted"),
          fail: () => reject(new Error("synthetic private detail")),
        });
      });
    }
    return createSlackTelegramSetup(
      { workspaceKey, revision, provider },
      snapshot,
      {
        isCurrent: () => scenario !== "stale",
        startSlackOAuth: dispatch,
        submitTelegramToken: scenario === "denied" ? undefined : dispatch,
        refresh: async () =>
          setScenario(provider === "telegram" ? "mismatch" : "failed"),
      },
    );
  }, [scenario]);
  return (
    <I18nProvider locale={locale} messages={getMessages(locale)} renderedAt={0}>
      <main
        className="wx-story-section"
        style={{ maxInlineSize: "36rem" }}
        lang={locale}
        dir={textDirection(locale)}
        data-calls={calls}
        data-changes={changes}
      >
        <div className="wx-story-card">
          <Suspense fallback={null}>
            {setup.render({
              provider: setup.provider,
              workspaceKey: setup.workspaceKey,
              onChanged: () => setChanges((count) => count + 1),
            })}
          </Suspense>
        </div>
        <label>
          {locale === "ar" ? "حالة المحاكاة" : "Simulation"}
          <select
            value={scenario}
            onChange={(event) =>
              setScenario(event.target.value as keyof typeof scenarios)
            }
          >
            {Object.keys(scenarios).map((key) => (
              <option key={key}>{key}</option>
            ))}
          </select>
        </label>
        {pending && (
          <div className="wx-card-actions">
            <Button
              onClick={() => {
                pending.finish();
                setPending(undefined);
              }}
            >
              OK
            </Button>
            <Button
              onClick={() => {
                pending.fail();
                setPending(undefined);
              }}
            >
              Timeout
            </Button>
          </div>
        )}
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/Slack Telegram setup",
  component: Workspace,
  args: { locale: "en" },
} satisfies Meta<typeof Workspace>;

type Story = StoryObj<typeof Workspace>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
