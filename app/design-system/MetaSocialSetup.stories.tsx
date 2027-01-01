import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { metaSocialModes } from "../../packages/core/src/meta-social-setup";
import { I18nProvider } from "../I18nProvider";
import {
  MetaSocialSetupForm,
  type MetaSocialSetupInput,
} from "../channels/MetaSocialSetupForm";
import { Button } from "./primitives";
import "../globals.css";

const { direct, linked, messenger } = metaSocialModes;
const scenarios = {
  both: [direct, linked, messenger],
  direct: [direct],
  linked: [linked],
  messenger: [messenger],
  unavailable: [],
  readOnly: [direct, linked, messenger],
};

function Workspace({ locale }: { locale: Locale }) {
  const [scenario, setScenario] = useState<keyof typeof scenarios>("both");
  const [requests, setRequests] = useState<MetaSocialSetupInput[]>([]);
  const [pending, setPending] = useState<{
    resolve: () => void;
    reject: () => void;
  } | null>(null);
  const simulate = (input: MetaSocialSetupInput) =>
    new Promise<void>((resolve, reject) => {
      setRequests((rows) => [...rows, input]);
      setPending({
        resolve,
        reject: () => reject(new Error("synthetic private detail")),
      });
    });
  const ar = locale === "ar";
  return (
    <I18nProvider locale={locale} messages={getMessages(locale)} renderedAt={0}>
      <main
        className="wx-story-section"
        style={{ maxInlineSize: "44rem" }}
        dir={textDirection(locale)}
        lang={locale}
        data-requests={JSON.stringify(requests)}
      >
        <div className="wx-story-card">
          <MetaSocialSetupForm
            provider={scenario === "messenger" ? "messenger" : "instagram"}
            availability={scenarios[scenario]}
            onSubmit={scenario === "readOnly" ? undefined : simulate}
          />
        </div>
        <div className="wx-card-actions">
          <label className="wx-field">
            <span>{ar ? "حالة المحاكاة" : "Simulation"}</span>
            <select
              value={scenario}
              onChange={(event) =>
                setScenario(event.target.value as keyof typeof scenarios)
              }
            >
              <option value="both">{ar ? "الطريقتان" : "Both methods"}</option>
              <option value="direct">
                {ar ? "إنستغرام فقط" : "Instagram only"}
              </option>
              <option value="linked">
                {ar ? "صفحة مرتبطة فقط" : "Linked Page only"}
              </option>
              <option value="messenger">{ar ? "ماسنجر" : "Messenger"}</option>
              <option value="unavailable">
                {ar ? "غير متاح" : "Unavailable"}
              </option>
              <option value="readOnly">
                {ar ? "للقراءة فقط" : "Read only"}
              </option>
            </select>
          </label>
          {pending && (
            <>
              <Button
                onClick={() => {
                  pending.reject();
                  setPending(null);
                }}
              >
                {ar ? "رفض" : "Reject"}
              </Button>
              <Button
                onClick={() => {
                  pending.resolve();
                  setPending(null);
                }}
              >
                {ar ? "قبول" : "Accept"}
              </Button>
            </>
          )}
        </div>
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/Meta social setup",
  component: Workspace,
  args: { locale: "en" },
} satisfies Meta<typeof Workspace>;

type Story = StoryObj<typeof Workspace>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
