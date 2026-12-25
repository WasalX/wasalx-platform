import { useCallback } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { I18nProvider } from "../I18nProvider";
import { PAGE_ACTIONS_ID } from "../PageActions";
import { CustomerRating } from "../settings/CustomerRating";
import { SavedReplies } from "../settings/SavedReplies";
import { TagsAndFields } from "../settings/TagsAndFields";
import { getMessages } from "../../lib/i18n/messages";
import "../globals.css";

const screens = {
  replies: {
    Screen: SavedReplies,
    title: { en: "Saved replies", ar: "ردود محفوظة" },
  },
  tags: {
    Screen: TagsAndFields,
    title: { en: "Tags and fields", ar: "الوسوم والحقول" },
  },
  rating: {
    Screen: CustomerRating,
    title: { en: "Customer rating", ar: "تقييم العملاء" },
  },
};

/** The answers come from the browser journey, which intercepts /api/inbox. */
function Workspace({
  locale = "en",
  screen,
}: {
  locale?: "en" | "ar";
  screen: keyof typeof screens;
}) {
  const { Screen, title } = screens[screen];
  const execute = useCallback(
    async <T,>(
      operation: string,
      input: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<T> => {
      const response = await fetch("/api/inbox", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operation, input }),
        signal,
      });
      const result = (await response.json()) as { code?: string };
      if (!response.ok)
        throw Object.assign(new Error("Synthetic workspace failure"), {
          status: response.status,
          code: result.code,
        });
      return result as T;
    },
    [],
  );
  return (
    <I18nProvider
      locale={locale}
      messages={getMessages(locale)}
      renderedAt={1792252800000}
    >
      <main
        className="wx-story-section"
        dir={locale === "ar" ? "rtl" : "ltr"}
        lang={locale}
      >
        <header
          style={{
            display: "flex",
            justifyContent: "space-between",
            marginBlockEnd: "var(--wx-space-4)",
          }}
        >
          <h1 style={{ margin: 0, fontSize: "var(--wx-font-size-6)" }}>
            {title[locale]}
          </h1>
          <div id={PAGE_ACTIONS_ID} />
        </header>
        <Screen execute={execute} recoveryScope="storybook:synthetic" />
      </main>
    </I18nProvider>
  );
}

const meta = {
  title: "Product/Conversation setup",
  component: Workspace,
  args: { locale: "en", screen: "replies" },
} satisfies Meta<typeof Workspace>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Replies: Story = {};
export const Tags: Story = { args: { screen: "tags" } };
export const Rating: Story = { args: { screen: "rating" } };
