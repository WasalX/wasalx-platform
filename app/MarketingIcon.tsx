type ChannelName = "slack" | "whatsapp" | "x" | "tiktok" | "instagram";
// WasalX-authored generic channel placeholder.
const channelPath = "M4 5h16v14H4ZM8 9h8M8 13h5";

const paths = {
  filter: "M4 7h16M7 12h10M10 17h4",
  group: "M3 4h6v6H3ZM15 4h6v6h-6ZM3 15h6v6H3ZM15 15h6v6h-6Z",
  sort: "M7 4v16m-4-4 4 4 4-4M14 5h7M14 10h5M14 15h3",
  settings: "M4 7h16M4 17h16M9 4v6M15 14v6",
  ticket:
    "M4 4h16v5a3 3 0 0 0 0 6v5H4v-5a3 3 0 0 0 0-6V4ZM14 7v2M14 12v2M14 17v1",
  reply: "m9 4-6 6 6 6M3 10h10a7 7 0 0 1 7 7v3",
  close: "M6 6l12 12M18 6L6 18",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2M12 20v2M2 12h2M20 12h2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42",
  moon: "M19 14A8 8 0 0110 5a7 7 0 109 9z",
  bell: "M6 16v-5a6 6 0 0 1 12 0v5l2 2H4l2-2ZM10 21h4",
  pause: "M9 5v14M15 5v14",
  shield: "M12 4l7 3v5c0 4-3 7-7 8-4-1-7-4-7-8V7z",
  play: "m8 5 11 7-11 7V5Z",
  groups:
    "M9 11a3 3 0 100-6 3 3 0 000 6zM3 19a6 6 0 0112 0M16 5.5a3 3 0 010 5.5M18 13.5a6 6 0 013 5.5",
  chat: "M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z",
  email: "M4 6h16v12H4zM4 7l8 6 8-6",
  person: "M12 12a4 4 0 100-8 4 4 0 000 8zM5 20a7 7 0 0114 0",
  bot: "M8 8h8a3 3 0 013 3v5a3 3 0 01-3 3H8a3 3 0 01-3-3v-5a3 3 0 013-3zM12 8V4M9.5 13v1M14.5 13v1",
  monitor: "M4 20v-5M10 20V9M16 20V4M22 20V1",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  check: "M5 12l5 5 9-10",
  alert: "M12 4l9 16H3zM12 10v4M12 17v.5",
  clock: "M12 4a8 8 0 100 16 8 8 0 000-16zM12 8v4l3 2",
  plus: "M12 5v14M5 12h14",
  plugin: "M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8ZM12 17v4",
  route: "M12 21v-7m0 0-6-6m6 6 6-6M4 4h4v4H4ZM16 4h4v4h-4Z",
  send: "M4 12l16-7-6 15-3-6z",
  signOut: "M10 5H5v14h5M14 8l4 4-4 4M18 12H9",
  support:
    "M12 4a8 8 0 100 16 8 8 0 000-16zM12 9a3 3 0 100 6 3 3 0 000-6zM6.5 6.5l3.3 3.3M14.2 14.2l3.3 3.3M17.5 6.5l-3.3 3.3M9.8 14.2l-3.3 3.3",
  search: "M11 5a6 6 0 100 12 6 6 0 000-12zM20 20l-4.5-4.5",
  link: "M10 14a4 4 0 006 0l3-3a4 4 0 00-6-6l-1 1M14 10a4 4 0 00-6 0l-3 3a4 4 0 006 6l1-1",
  // Product icons of the 2026 redesign.
  inbox: "M4 13h4l2 3h4l2-3h4M4 13l3-8h10l3 8v6H4z",
  home: "M4 11l8-7 8 7v9h-5v-6H9v6H4z",
  phone:
    "M8 3h8a2 2 0 012 2v14a2 2 0 01-2 2H8a2 2 0 01-2-2V5a2 2 0 012-2zM11 18h2",
  bolt: "M13 3L5 14h6l-1 7 8-11h-6z",
  sliders: "M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4",
  tag: "M4 4h8l8 8-8 8-8-8zM8 8h.01",
  cases: "M4 8h16v11H4zM9 8V5h6v3M4 13h16",
  trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v5M14 11v5",
  camera: "M4 8h4l2-3h4l2 3h4v11H4zM12 16.5a3 3 0 100-6 3 3 0 000 6z",
  clip: "M19 11l-7.5 7.5a4 4 0 01-6-6L13 5a2.7 2.7 0 014 4l-7.5 7.5a1.3 1.3 0 01-2-2L14 8",
  smile: "M12 4a8 8 0 100 16 8 8 0 000-16zM9 10v.5M15 10v.5M8.5 14a4 4 0 007 0",
  mic: "M12 4a3 3 0 00-3 3v5a3 3 0 006 0V7a3 3 0 00-3-3zM6 12a6 6 0 0012 0M12 18v3",
  info: "M12 4a8 8 0 100 16 8 8 0 000-16zM12 11v5M12 8v.5",
  chevrondown: "M6 9l6 6 6-6",
  chevronend: "M9 5l7 7-7 7",
  chevronstart: "M15 5l-7 7 7 7",
  dots: "M6 12h.01M12 12h.01M18 12h.01",
  file: "M6 3h8l4 4v14H6zM14 3v4h4",
  star: "M12 4l2.5 5.2 5.5.8-4 4 1 5.6-5-2.7-5 2.7 1-5.6-4-4 5.5-.8z",
  heart: "M12 20s-7-4.5-7-10a4 4 0 017-2.5A4 4 0 0119 10c0 5.5-7 10-7 10z",
  globe:
    "M12 4a8 8 0 100 16 8 8 0 000-16zM4 12h16M12 4c5 5 5 11 0 16M12 4c-5 5-5 11 0 16",
  list: "M8 7h12M8 12h12M8 17h12M4 7h.01M4 12h.01M4 17h.01",
  box: "M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8",
  money: "M4 7h16v10H4zM12 14a2 2 0 100-4 2 2 0 000 4z",
  lock: "M6 11h12v9H6zM8 11V8a4 4 0 018 0v3",
  calendar: "M4 6h16v14H4zM4 10h16M8 4v4M16 4v4",
  chart: "M5 20V11M12 20V5M19 20v-7",
  key: "M8 16a4 4 0 100-8 4 4 0 000 8zM12 12h9M18 12v3",
  eye: "M3 12s3-6 9-6 9 6 9 6-3 6-9 6-9-6-9-6zM12 14a2 2 0 100-4 2 2 0 000 4z",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  at: "M12 8a4 4 0 100 8 4 4 0 000-8zM16 8v5a2.5 2.5 0 005 0v-1a9 9 0 10-4 7.5",
  checks: "M2 12.5l4.5 4.5 8-9M11 16l1.5 1 8-9",
  pin: "M12 21s-6-6-6-11a6 6 0 0112 0c0 5-6 11-6 11zM12 12a2 2 0 100-4 2 2 0 000 4z",
  message: "M5 5h14v11H11l-4 4v-4H5z",
  people:
    "M9 11a3 3 0 100-6 3 3 0 000 6zM3 19a6 6 0 0112 0M16 5.5a3 3 0 010 5.5M18 13.5a6 6 0 013 5.5",
  user: "M12 12a4 4 0 100-8 4 4 0 000 8zM5 20a7 7 0 0114 0",
} as const;

export type IconName = keyof typeof paths;

export function MarketingIcon({
  name,
}: {
  name: keyof typeof paths | ChannelName;
}) {
  return (
    <svg
      className={`marketing-icon marketing-icon-${name}`}
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path
        d={name in paths ? paths[name as keyof typeof paths] : channelPath}
      />
    </svg>
  );
}
