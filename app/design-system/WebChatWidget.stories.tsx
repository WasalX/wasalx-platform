import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import type { Locale } from "../../lib/i18n/locales";
import type { ChatTransport } from "../web-chat/chat";
import { WebChatWidget } from "../web-chat/WebChatWidget";
import { Button } from "./primitives";

// Synthetic only. Lose the first acknowledgement to exercise manual retry.
function Example({ locale }: { locale: Locale }) {
  const [open, setOpen] = useState(true);
  const ar = locale === "ar";
  const name = ar ? "دعم المدار" : "Northwind Support";
  const transport: ChatTransport = {
    scope: locale,
    async start() {
      let first = true;
      return {
        subscribe(receive) {
          receive({ type: "connection", connected: true });
          receive({
            type: "reply",
            id: "welcome",
            text: ar ? "مرحبًا، كيف يمكننا مساعدتك؟" : "Hi, how can we help?",
          });
        },
        async upload() {
          return "fixture";
        },
        async send() {
          if (first) {
            first = false;
            throw new Error("Response lost");
          }
        },
      };
    },
  };
  return (
    <main
      style={{
        inlineSize: "min(100%, 390px)",
        blockSize: "min(100dvh, 560px)",
      }}
    >
      {open ? (
        <WebChatWidget
          brand={{ name }}
          locale={locale}
          transport={transport}
          onClose={() => setOpen(false)}
        />
      ) : (
        <Button onClick={() => setOpen(true)}>{name}</Button>
      )}
    </main>
  );
}

export default {
  title: "Product/Web chat",
  component: Example,
  args: { locale: "en" },
} satisfies Meta<typeof Example>;
type Story = StoryObj<typeof Example>;

export const English: Story = {};
export const Arabic: Story = { args: { locale: "ar" } };
