import type { Meta, StoryObj } from "@storybook/react-vite";
import { useCallback, useState } from "react";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import type { MetaSocialHealth } from "../../packages/core/src/meta-social-setup";
import { I18nProvider } from "../I18nProvider";
import {
  MetaSocialConnectionHealth,
  type MetaSocialHealthCheck,
} from "../channels/MetaSocialConnectionHealth";
import { Card } from "./kit";
import { Button } from "./primitives";
import "../globals.css";

const verified = {
  status: "VERIFIED",
  subscribed: true,
  routeActive: true,
  expiresAt: 1_893_456_000,
} as const;
const outcomes = {
  verified,
  unsubscribed: { ...verified, subscribed: false },
  unrouted: { ...verified, routeActive: false, expiresAt: null },
  expired: { ...verified, expiresAt: 1_600_000_000 },
  unavailable: { status: "UNAVAILABLE" },
  failed: { status: "PROBE_FAILED" },
  malformed: { ...verified, detail: "synthetic private detail" },
} satisfies Record<
  string,
  MetaSocialHealth | (MetaSocialHealth & { detail: string })
>;
type Request = {
  input: Parameters<MetaSocialHealthCheck>[0];
  resolve: (value: MetaSocialHealth) => void;
  reject: () => void;
};

function Workspace({ locale }: { locale: Locale }) {
  const [scenario, setScenario] = useState("instagram");
  const [requests, setRequests] = useState<Request[]>([]);
  const [pending, setPending] = useState<Request[]>([]);
  const simulate = useCallback<MetaSocialHealthCheck>(
    (input) =>
      new Promise((resolve, reject) => {
        const request = {
          input,
          resolve,
          reject: () => reject(new Error("synthetic private detail")),
        };
        setRequests((rows) => [...rows, request]);
        setPending((rows) => [...rows, request]);
      }),
    [],
  );
  const replacement = useCallback<MetaSocialHealthCheck>(
    (input) => simulate(input),
    [simulate],
  );
  const ar = locale === "ar";
  const scenarios = {
    instagram: ar ? "إنستغرام" : "Instagram",
    messenger: ar ? "ماسنجر" : "Messenger",
    workspace: ar ? "مساحة عمل أخرى" : "Other workspace",
    authority: ar ? "صلاحيات جديدة" : "Updated permissions",
    session: ar ? "جلسة جديدة" : "New session",
    connection: ar ? "اتصال آخر" : "Other connection",
    version: ar ? "إصدار جديد" : "New version",
    callback: ar ? "فاحص جديد" : "New checker",
    denied: ar ? "بلا صلاحية" : "No access",
  };
  const latest = pending.at(-1);
  return (
    <I18nProvider locale={locale} messages={getMessages(locale)} renderedAt={0}>
      <main
        className="wx-story-section"
        style={{ maxInlineSize: "36rem" }}
        dir={textDirection(locale)}
        lang={locale}
        data-requests={JSON.stringify(requests.map(({ input }) => input))}
      >
        <Card as="div" flush>
          <MetaSocialConnectionHealth
            workspaceKey={scenario === "workspace" ? "other" : "current"}
            authorityKey={scenario === "authority" ? "updated" : "original"}
            sessionKey={scenario === "session" ? "next" : "initial"}
            binding={{
              provider: scenario === "messenger" ? "messenger" : "instagram",
              connectionId:
                scenario === "connection"
                  ? "bb000000-0000-4000-8000-000000000002"
                  : "aa000000-0000-4000-8000-000000000001",
              expectedVersion: scenario === "version" ? 8 : 7,
            }}
            onCheck={
              scenario === "denied"
                ? undefined
                : scenario === "callback"
                  ? replacement
                  : simulate
            }
          />
        </Card>
        <label className="wx-field">
          <span>{ar ? "حالة المحاكاة" : "Simulation"}</span>
          <select
            value={scenario}
            onChange={(event) => setScenario(event.target.value)}
          >
            {Object.entries(scenarios).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {latest && (
          <div className="wx-card-actions">
            {Object.entries(outcomes).map(([key, outcome]) => (
              <Button
                key={key}
                onClick={() => {
                  latest.resolve(outcome);
                  setPending((rows) => rows.slice(0, -1));
                }}
              >
                {key}
              </Button>
            ))}
            <Button
              onClick={() => {
                latest.reject();
                setPending((rows) => rows.slice(0, -1));
              }}
            >
              reject
            </Button>
          </div>
        )}
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/Meta social health",
  component: Workspace,
  args: { locale: "en" },
} satisfies Meta<typeof Workspace>;

type Story = StoryObj<typeof Workspace>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
