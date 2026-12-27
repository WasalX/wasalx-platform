import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { conversationKey, waitFor } from "../../lib/conversation-list";
import type { Conversation } from "../../lib/conversations-contract";
import { getMessages } from "../../lib/i18n/messages";
import {
  ConversationRow,
  rowTime,
  waitTime,
} from "../conversation/ConversationRow";
import { I18nProvider } from "../I18nProvider";
import "../globals.css";

type Locale = "en" | "ar";
const now = Date.parse("2026-10-17T16:00:00Z");
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

const copy = {
  en: {
    list: "Conversations",
    huda: "Huda Nasser",
    omar: "Omar Haddad",
    sara: "Sara Khalid",
    group: "Riyadh branches",
    long: "The customer with a very long name that has to end before the time",
    team: "Riyadh support",
    owner: "Amal Rahman",
    ask: "Can it be ready before noon tomorrow?",
    answer: "Yes, 11 AM is confirmed.",
    bot: "Would you like to talk to a person?",
    member:
      "Maha: The new list is here, please look at it before the meeting starts",
    invoice: "Invoice for November",
    tags: ["Refund", "VIP", "Follow up"],
  },
  ar: {
    list: "المحادثات",
    huda: "هدى ناصر",
    omar: "عمر حداد",
    sara: "سارة خالد",
    group: "فروع الرياض",
    long: "عميل له اسم طويل جدًا يجب أن ينتهي قبل الوقت حتى يبقى الوقت ظاهرًا",
    team: "دعم الرياض",
    owner: "أمل رحمن",
    ask: "هل يمكن أن يكون جاهزًا غدًا قبل الظهر؟",
    answer: "نعم، الساعة ١١ صباحًا مؤكدة.",
    bot: "هل تريد التحدث مع موظف؟",
    member: "مها: القائمة الجديدة هنا، يرجى الاطلاع عليها قبل بدء الاجتماع",
    invoice: "فاتورة نوفمبر",
    tags: ["استرداد", "عميل مهم", "متابعة"],
  },
} as const;

function conversations(locale: Locale): Conversation[] {
  const c = copy[locale];
  const base: Conversation = {
    kind: "private",
    id: "1",
    ticket_number: "10381",
    title: c.invoice,
    name: c.huda,
    preview: c.ask,
    last_sender: "customer",
    last_at: ago(6),
    waiting_since: null,
    unread: 0,
    state: "open",
    closed: false,
    team: c.team,
    team_id: "2",
    owner: null,
    owner_id: null,
    mine: false,
    bot: false,
    tags: [],
    connection_id: null,
    connection_name: null,
    delivery_failed: false,
  };
  const rows: Partial<Conversation>[] = [
    { waiting_since: ago(6), unread: 2, mine: true, tags: [c.tags[0]] },
    { name: c.omar, waiting_since: ago(95), last_at: ago(95), unread: 120 },
    { name: c.sara, bot: true, last_sender: "bot", preview: c.bot },
    {
      kind: "group",
      name: c.group,
      ticket_number: null,
      preview: c.member,
      unread: 5,
      tags: [...c.tags],
    },
    {
      name: c.omar,
      delivery_failed: true,
      last_sender: "agent",
      preview: c.answer,
      owner: c.owner,
      last_at: ago(3 * 1440),
    },
    {
      kind: "email",
      name: c.sara,
      preview: null,
      owner: c.owner,
      last_at: ago(4 * 1440),
    },
    {
      name: c.long,
      closed: true,
      state: "closed",
      last_sender: "agent",
      preview: c.answer,
      last_at: ago(40 * 1440),
      tags: [...c.tags],
    },
  ];
  return rows.map((row, index) => ({
    ...base,
    id: String(index + 1),
    ticket_number: String(10381 + index),
    ...row,
  }));
}

function Rows({ locale = "en" }: { locale?: Locale }) {
  const [open, setOpen] = useState("case:1");
  return (
    <I18nProvider
      locale={locale}
      messages={getMessages(locale)}
      renderedAt={now}
    >
      <ul
        aria-label={copy[locale].list}
        dir={locale === "ar" ? "rtl" : "ltr"}
        lang={locale}
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr)",
          maxInlineSize: "24rem",
          margin: 0,
          padding: "var(--wx-space-2)",
          background: "var(--surface)",
          listStyle: "none",
        }}
      >
        {conversations(locale).map((item) => (
          <ConversationRow
            item={item}
            key={conversationKey(item)}
            long={
              item.waiting_since !== null &&
              waitFor(item.waiting_since, now).long
            }
            onOpen={(opened) => setOpen(conversationKey(opened))}
            selected={conversationKey(item) === open}
            time={rowTime(item.last_at, now, locale)}
            wait={
              item.waiting_since
                ? waitTime(item.waiting_since, now, locale)
                : null
            }
          />
        ))}
      </ul>
    </I18nProvider>
  );
}

export default {
  title: "Product/Conversation rows",
  component: Rows,
  args: { locale: "en" },
} satisfies Meta<typeof Rows>;
type Story = StoryObj<typeof Rows>;

const dark = { theme: "dark" };
export const English: Story = {};
export const EnglishDark: Story = { globals: dark };
export const Arabic: Story = { args: { locale: "ar" } };
export const ArabicDark: Story = { args: { locale: "ar" }, globals: dark };
