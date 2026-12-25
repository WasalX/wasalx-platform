import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { getMessages } from "../../lib/i18n/messages";
import { Composer } from "../conversation/Composer";
import type { MenuAction } from "../conversation/contracts";
import { ConversationHeader } from "../conversation/ConversationHeader";
import { EmojiPicker } from "../conversation/EmojiPicker";
import { MessageBubble } from "../conversation/MessageBubble";
import { ThreadMarker } from "../conversation/ThreadMarker";
import { I18nProvider } from "../I18nProvider";
import "../globals.css";
import { Avatar, IconButton } from "./kit";
import { Button } from "./primitives";

type Locale = "en" | "ar";
type State = "ready" | "busy" | "disabled" | "blocked" | "recording";

const copy = {
  en: {
    name: "Huda Nasser",
    group: "Riyadh · Branches",
    waiting: "Waiting 6 min",
    take: "Assign to me",
    close: "Close case",
    unread: "Mark as unread",
    today: "Today",
    fresh: "New",
    event: "Case #10382 handed to Riyadh Support",
    hello:
      "Hello, my request 1234567890 was due yesterday. The page is https://example.com/requests/1234567890.",
    bot: "Your request is in progress. Would you like to talk to a person?",
    yes: "Yes please.",
    noon: "Can it be ready before noon tomorrow?",
    checking: "Checking it with the team now.",
    ready: "Yes, 11 AM is confirmed.",
    note: "Asked the team, 11 AM is possible.",
    failed: "I will message you here as soon as it is done.",
    notSent: "Not sent",
    retry: "Try again",
    mixed: "شكرًا، رقم الطلب 1234567890.",
    emailBody: "Hello, please send the invoice for November.",
    subject: "Invoice for November",
    colleague: "Amal Rahman",
    member: "Maha",
    reply: "Reply",
    copyText: "Copy",
    remove: "Delete",
    write: "Reply to Huda Nasser",
    writeNote: "Write a note for your team",
    attach: "Attach a file",
    saved: "Saved replies",
    voice: "Record a voice message",
    blocked: "The customer wrote more than 24 hours ago.",
    recording: "Recording",
    sendClose: "Send and close #10382",
  },
  ar: {
    name: "هدى ناصر",
    group: "الرياض · الفروع",
    waiting: "بانتظار ٦ د",
    take: "إسناد إليّ",
    close: "إغلاق الحالة",
    unread: "تحديد كغير مقروءة",
    today: "اليوم",
    fresh: "جديد",
    event: "أُحيلت الحالة #10382 إلى دعم الرياض",
    hello:
      "أهلًا، طلبي 1234567890 كان موعده أمس. الصفحة https://example.com/requests/1234567890.",
    bot: "طلبك قيد التنفيذ. هل تريد التحدث مع موظف؟",
    yes: "نعم من فضلك.",
    noon: "هل يمكن أن يكون جاهزًا غدًا قبل الظهر؟",
    checking: "أتحقق مع الفريق الآن.",
    ready: "نعم، الساعة ١١ صباحًا مؤكدة.",
    note: "سألت الفريق، الساعة ١١ ممكنة.",
    failed: "سأراسلك هنا فور الانتهاء.",
    notSent: "لم تُرسل",
    retry: "أعد المحاولة",
    mixed: "Thanks, the number is 1234567890.",
    emailBody: "أهلًا، نرجو إرسال فاتورة نوفمبر.",
    subject: "فاتورة نوفمبر",
    colleague: "أمل رحمن",
    member: "مها",
    reply: "رد",
    copyText: "نسخ",
    remove: "حذف",
    write: "رد على هدى ناصر",
    writeNote: "اكتب ملاحظة لفريقك",
    attach: "إرفاق ملف",
    saved: "ردود محفوظة",
    voice: "تسجيل رسالة صوتية",
    blocked: "مضى أكثر من ٢٤ ساعة على رسالة العميل.",
    recording: "جارٍ التسجيل",
    sendClose: "إرسال وإغلاق #10382",
  },
} as const;

const nothing = () => {};

function Pieces({
  draft = "",
  group = false,
  locale = "en",
  mode: startMode = "reply",
  state = "ready",
}: {
  draft?: string;
  group?: boolean;
  locale?: Locale;
  mode?: "reply" | "note";
  state?: State;
}) {
  const c = copy[locale];
  const [value, setValue] = useState(draft);
  const [mode, setMode] = useState(startMode);
  const [details, setDetails] = useState(false);
  const menu: MenuAction[] = [
    { id: "reply", icon: "reply", label: c.reply, onSelect: nothing },
    { id: "copy", icon: "copy", label: c.copyText, onSelect: nothing },
    {
      id: "delete",
      icon: "trash",
      label: c.remove,
      danger: true,
      onSelect: nothing,
    },
  ];
  const time = (minute: number) =>
    locale === "ar"
      ? `٩:${minute.toLocaleString("ar-SA-u-nu-arab")} م`
      : `9:${minute} PM`;
  const member = group
    ? {
        author: c.member,
        avatar: <Avatar initials={c.member[0]!} name={c.member} size="small" />,
      }
    : {};
  const label = mode === "note" ? c.writeNote : c.write;
  return (
    <I18nProvider
      locale={locale}
      messages={getMessages(locale)}
      renderedAt={1792252800000}
    >
      <div
        dir={locale === "ar" ? "rtl" : "ltr"}
        lang={locale}
        style={{
          display: "flex",
          flexDirection: "column",
          maxInlineSize: "44rem",
          background: "var(--wx-color-wall)",
        }}
      >
        <ConversationHeader
          actions={<Button>{c.take}</Button>}
          detailsOpen={details}
          group={group}
          menu={[
            {
              id: "close",
              icon: "check",
              label: c.close,
              onSelect: nothing,
            },
            {
              id: "unread",
              icon: "message",
              label: c.unread,
              onSelect: nothing,
            },
          ]}
          name={group ? c.group : c.name}
          onBack={nothing}
          onDetails={() => setDetails(!details)}
          status={
            <>
              <span style={{ color: "var(--warning)" }}>{c.waiting}</span> ·{" "}
              <bdi>#10382</bdi>
            </>
          }
        />
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            padding: "var(--wx-space-3)",
          }}
        >
          <ThreadMarker kind="day">{c.today}</ThreadMarker>
          <MessageBubble
            {...member}
            id="first"
            menu={menu}
            showAuthor
            side="customer"
            time={time(51)}
          >
            {c.hello}
          </MessageBubble>
          <MessageBubble side="bot" time={time(51)}>
            {c.bot}
          </MessageBubble>
          <ThreadMarker kind="new">{c.fresh}</ThreadMarker>
          <MessageBubble
            {...member}
            menu={menu}
            showAuthor
            side="customer"
            time={time(53)}
          >
            {c.yes}
          </MessageBubble>
          <MessageBubble
            {...member}
            menu={menu}
            side="customer"
            time={time(54)}
          >
            {c.noon}
          </MessageBubble>
          <ThreadMarker kind="event">{c.event}</ThreadMarker>
          <MessageBubble
            author={c.colleague}
            showAuthor={false}
            side="note"
            time={time(55)}
          >
            {c.note}
          </MessageBubble>
          <MessageBubble author={c.colleague} side="note" time={time(55)}>
            {c.note}
          </MessageBubble>
          <MessageBubble
            author={c.colleague}
            delivery="READ"
            menu={menu}
            showAuthor
            side="team"
            time={time(55)}
          >
            {c.checking}
          </MessageBubble>
          <MessageBubble
            delivery="DELIVERED"
            menu={menu}
            quote={{ author: c.name, onOpen: nothing, text: c.noon }}
            side="team"
            time={time(56)}
          >
            {c.ready}
          </MessageBubble>
          <MessageBubble delivery="SENT" side="team" time={time(56)}>
            {c.mixed}
          </MessageBubble>
          <MessageBubble delivery="QUEUED" side="team" time={time(57)}>
            {c.yes}
          </MessageBubble>
          <MessageBubble delivery="UNKNOWN" side="team" time={time(57)}>
            {c.yes}
          </MessageBubble>
          <MessageBubble
            delivery="FAILED"
            footer={
              <>
                <span style={{ color: "var(--danger)" }}>{c.notSent}</span>
                <Button>{c.retry}</Button>
              </>
            }
            side="team"
            time={time(58)}
          >
            {c.failed}
          </MessageBubble>
          <MessageBubble
            attachments={
              <span
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: "var(--wx-radius-control)",
                  padding: "var(--wx-space-2)",
                }}
              >
                <bdi>november-invoice.pdf</bdi>
              </span>
            }
            highlighted
            overline={<p>{c.subject}</p>}
            quote={{ author: c.colleague, text: c.mixed }}
            side="customer"
            time={time(59)}
          >
            {c.emailBody}
          </MessageBubble>
        </div>
        <div style={{ padding: "var(--wx-space-3)" }}>
          <Composer
            blockedReason={state === "blocked" ? c.blocked : undefined}
            busy={state === "busy"}
            canSend={value.trim() !== "" && state !== "blocked"}
            disabled={state === "disabled"}
            id="story-composer"
            label={label}
            maxLength={4096}
            mode={mode}
            onChange={setValue}
            onModeChange={setMode}
            onSubmit={() => setValue("")}
            placeholder={label}
            quickTool={
              mode === "reply" ? (
                <IconButton icon="bolt" label={c.saved} />
              ) : undefined
            }
            replacement={
              state === "recording" ? (
                <p role="status">{c.recording}</p>
              ) : undefined
            }
            sendMenu={
              mode === "reply"
                ? [
                    {
                      id: "close",
                      icon: "check",
                      label: c.sendClose,
                      shortcut: "mod+enter",
                      onSelect: nothing,
                    },
                  ]
                : undefined
            }
            tools={
              <>
                <IconButton icon="clip" label={c.attach} />
                <EmojiPicker onPick={(emoji) => setValue(value + emoji)} />
              </>
            }
            value={value}
            voiceTool={
              mode === "reply" ? (
                <IconButton icon="mic" label={c.voice} />
              ) : undefined
            }
          />
        </div>
      </div>
    </I18nProvider>
  );
}

export default {
  title: "Product/Conversation pieces",
  component: Pieces,
  args: { locale: "en" },
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof Pieces>;
type Story = StoryObj<typeof Pieces>;

export const Private: Story = {};
export const PrivateDark: Story = { globals: { theme: "dark" } };
export const Group: Story = { args: { group: true } };
export const Arabic: Story = { args: { locale: "ar" } };
export const ArabicDark: Story = {
  args: { locale: "ar" },
  globals: { theme: "dark" },
};
export const ArabicGroup: Story = { args: { group: true, locale: "ar" } };
export const Writing: Story = {
  args: { draft: `${copy.en.ready} ${copy.en.failed}\n\n${copy.en.checking}` },
};
export const Note: Story = {
  args: { mode: "note", draft: copy.en.note },
};
export const ArabicNote: Story = {
  args: { locale: "ar", mode: "note", draft: copy.ar.note },
};
export const Busy: Story = {
  args: { state: "busy", draft: copy.en.ready },
};
export const Disabled: Story = { args: { state: "disabled" } };
export const Blocked: Story = { args: { state: "blocked" } };
export const Recording: Story = { args: { state: "recording" } };
