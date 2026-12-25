import { useMemo, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { getMessages } from "../../lib/i18n/messages";
import { I18nProvider } from "../I18nProvider";
import { NewConversation } from "../conversation/NewConversation";
import { UnconfirmedConversationNotice } from "../conversation/UnconfirmedConversationNotice";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import { Button } from "./primitives";
import "../globals.css";

const headers = { "content-type": "application/json" };
const execute: WorkspaceExecutor = async (operation, input, signal) => {
  const response = await fetch("/api/inbox", {
    method: "POST",
    headers,
    body: JSON.stringify({ operation, input }),
    signal,
  });
  if (!response.ok)
    throw Object.assign(new Error("Request failed"), {
      status: response.status,
    });
  return response.json();
};

function Workspace({ locale = "en" }: { locale?: "en" | "ar" }) {
  const [open, setOpen] = useState(false);
  const [ticket, setTicket] = useState("");
  const messages = useMemo(() => getMessages(locale), [locale]);
  return (
    <I18nProvider
      locale={locale}
      messages={messages}
      renderedAt={1792252800000}
    >
      <main
        className="wx-story-section"
        dir={locale === "ar" ? "rtl" : "ltr"}
        lang={locale}
      >
        <UnconfirmedConversationNotice
          onReview={() => setOpen(true)}
          recoveryScope="storybook"
        />
        <Button id="open" onClick={() => setOpen(true)}>
          {messages["newConversation.title"]}
        </Button>
        <output>{ticket}</output>
        {open ? (
          <NewConversation
            canWrite
            execute={execute}
            mutationHeaders={headers}
            onClose={() => setOpen(false)}
            onOpened={setTicket}
            recoveryScope="storybook"
          />
        ) : null}
      </main>
    </I18nProvider>
  );
}

export default {
  title: "Product/New conversation",
  component: Workspace,
  args: { locale: "en" },
} satisfies Meta<typeof Workspace>;
type Story = StoryObj<typeof Workspace>;
export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
