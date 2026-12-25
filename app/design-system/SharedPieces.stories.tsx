import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  Avatar,
  Card,
  EmptyNote,
  HUES,
  IconButton,
  IconTile,
  Row,
  SectionHead,
  Segmented,
  Tag,
} from "./kit";
import { Button } from "./primitives";

const copy = {
  en: {
    title: "Shared pieces",
    tags: "Tags",
    more: "More",
    waiting: "Waiting 6 min",
    failed: "Not sent",
    on: "On",
    hues: {
      violet: "Bot",
      teal: "Support",
      amber: "Refund",
      coral: "Urgent",
      sky: "Invoices",
      pink: "VIP",
      lime: "Follow up",
      gray: "Email",
    },
    people: "People",
    names: [
      ["Huda Nasser", "HN"],
      ["Omar Haddad", "OH"],
      ["Sara Khalid", "SK"],
    ],
    group: ["Riyadh branches", "RB"],
    members: "24 people",
    team: "Riyadh support",
    file: "Conversations.csv",
    ready: "Ready to download",
    download: "Download",
    sizes: "Avatars and icons",
    show: "Show",
    choices: { all: "All", waiting: "Waiting", mine: "Mine" },
    count: "3",
    empty: "No conversations yet",
    start: "New conversation",
  },
  ar: {
    title: "العناصر المشتركة",
    tags: "الوسوم",
    more: "المزيد",
    waiting: "بانتظار ٦ د",
    failed: "لم تُرسل",
    on: "مفعّل",
    hues: {
      violet: "بوت",
      teal: "الدعم",
      amber: "استرداد",
      coral: "عاجل",
      sky: "الفواتير",
      pink: "عميل مهم",
      lime: "متابعة",
      gray: "بريد إلكتروني",
    },
    people: "الأشخاص",
    names: [
      ["هدى ناصر", "هن"],
      ["عمر حداد", "عح"],
      ["سارة خالد", "سخ"],
    ],
    group: ["فروع الرياض", "فر"],
    members: "٢٤ شخصًا",
    team: "دعم الرياض",
    file: "Conversations.csv",
    ready: "جاهز للتنزيل",
    download: "تنزيل",
    sizes: "الصور الرمزية والأيقونات",
    show: "عرض",
    choices: { all: "الكل", waiting: "بانتظار الرد", mine: "محادثاتي" },
    count: "٣",
    empty: "لا توجد محادثات بعد",
    start: "محادثة جديدة",
  },
} as const;

const nothing = () => {};
const wrap = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "var(--wx-space-2)",
  paddingBlock: "var(--wx-space-1)",
} as const;

function SharedPieces({ locale = "en" }: { locale?: "en" | "ar" }) {
  const c = copy[locale];
  const [choice, setChoice] = useState<keyof typeof c.choices>("all");
  return (
    <main className="wx-story-section">
      <h1>{c.title}</h1>
      <Card>
        <SectionHead
          action={<IconButton icon="dots" label={c.more} />}
          title={c.tags}
        />
        <div style={wrap}>
          <Tag filled hue="amber" icon="clock">
            {c.waiting}
          </Tag>
          <Tag filled hue="coral" icon="alert">
            {c.failed}
          </Tag>
          <Tag filled hue="teal" icon="checks">
            {c.on}
          </Tag>
        </div>
        {[undefined, "tag" as const].map((icon) => (
          <div key={icon ?? "dot"} style={wrap}>
            {HUES.map((hue) => (
              <Tag hue={hue} icon={icon} key={hue}>
                {c.hues[hue]}
              </Tag>
            ))}
          </div>
        ))}
      </Card>
      <Card aria-label={c.people} flush>
        {c.names.map(([name, initials]) => (
          <Row
            detail={c.team}
            end={<Tag hue="teal">{c.team}</Tag>}
            key={name}
            lead={<Avatar initials={initials} name={name} />}
            onOpen={nothing}
            title={name}
          />
        ))}
        <Row
          detail={c.members}
          lead={
            <Avatar badge="groups" initials={c.group[1]} name={c.group[0]} />
          }
          onOpen={nothing}
          title={c.group[0]}
        />
        <Row
          detail={c.ready}
          end={<Button>{c.download}</Button>}
          lead={<IconTile icon="file" />}
          title={<bdi>{c.file}</bdi>}
        />
      </Card>
      <Card>
        <SectionHead title={c.sizes} />
        <div style={wrap}>
          {(["small", "medium", "large"] as const).map((size) => (
            <Avatar
              initials={c.names[0][1]}
              key={size}
              name={c.names[0][0]}
              size={size}
            />
          ))}
          <IconTile hue="violet" icon="bot" />
          <IconTile filled hue="violet" icon="bot" />
          <IconButton disabled icon="bolt" label={c.more} />
        </div>
      </Card>
      <Segmented
        label={c.show}
        onChange={setChoice}
        options={[
          { label: c.choices.all, value: "all" },
          { count: c.count, label: c.choices.waiting, value: "waiting" },
          { label: c.choices.mine, value: "mine" },
        ]}
        value={choice}
      />
      <Card as="div">
        <EmptyNote
          action={<Button variant="primary">{c.start}</Button>}
          icon="inbox"
          title={c.empty}
        />
      </Card>
    </main>
  );
}

export default {
  title: "Design system/Shared pieces",
  component: SharedPieces,
  args: { locale: "en" },
} satisfies Meta<typeof SharedPieces>;
type Story = StoryObj<typeof SharedPieces>;

const dark = { theme: "dark" };
export const English: Story = {};
export const EnglishDark: Story = { globals: dark };
export const Arabic: Story = { args: { locale: "ar" } };
export const ArabicDark: Story = { args: { locale: "ar" }, globals: dark };
