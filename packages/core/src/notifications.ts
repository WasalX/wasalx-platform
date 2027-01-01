import type { Permission } from "./tenant-permissions.js";

export type NotificationLocale = "en" | "ar";
export type NotificationParams = Record<string, string | number>;
type NotificationText = { title: string; body: string };

export type NotificationKindDefinition = {
  category:
    | "numbers"
    | "messages"
    | "security"
    | "billing"
    | "workspace"
    | "integrations";
  /** Only people whose role has this permission receive the alert. */
  permission: Permission;
  /** Email starts on for people whose role has this permission, and off for everyone else. */
  emailPermission: Permission | null;
  /** The workspace screen that helps, as in /app?view=connections. */
  view: string;
  /** The section of that screen, as in /app?view=settings&tab=developer. */
  tab?: string;
  /** The record that the screen can open: the connection whose ID is the alert key, or the ticket number in params.ticket. */
  target?: "connection" | "ticket";
  /** The preference label, then the alert itself. {count} is how often it was raised since it was last read. */
  label: Record<NotificationLocale, string>;
  text: Record<NotificationLocale, NotificationText>;
};

/**
 * Every alert that WasalX can send. To add one, add an entry here and raise it
 * with raiseNotification, or app.raise_notification in SQL. The text must never
 * need message content, customer names, phone numbers or email addresses.
 */
export const notificationKinds = {
  "connection.attention": {
    category: "numbers",
    permission: "connection:read",
    emailPermission: "connection:write",
    view: "connections",
    target: "connection",
    label: {
      en: "A WhatsApp number stops working",
      ar: "توقف رقم واتساب عن العمل",
    },
    text: {
      en: {
        title: "{name} needs attention",
        body: "This WhatsApp number may not send or receive messages until someone checks it.",
      },
      ar: {
        title: "{name} يحتاج إلى متابعة",
        body: "قد لا يرسل رقم واتساب هذا الرسائل أو يستقبلها حتى يتحقق منه أحد.",
      },
    },
  },
  "message.not_sent": {
    category: "messages",
    permission: "delivery:read",
    emailPermission: null,
    view: "deliveries",
    label: { en: "A message is not sent", ar: "عدم إرسال رسالة" },
    text: {
      en: {
        title: "Messages not sent: {count}",
        body: "WhatsApp did not accept them. Open messages to see why and what to do.",
      },
      ar: {
        title: "رسائل لم تُرسل: {count}",
        body: "لم يقبلها واتساب. افتح الرسائل لمعرفة السبب وما يمكن فعله.",
      },
    },
  },
  "message.needs_review": {
    category: "messages",
    permission: "review:read",
    emailPermission: null,
    view: "deliveries",
    label: { en: "A message needs a review", ar: "حاجة رسالة إلى مراجعة" },
    text: {
      en: {
        title: "Messages to review: {count}",
        body: "WasalX could not finish handling them on its own.",
      },
      ar: {
        title: "رسائل بانتظار المراجعة: {count}",
        body: "لم يتمكن WasalX من إكمال معالجتها تلقائيًا.",
      },
    },
  },
  // People who can open the conversation are named with raiseNotificationOnce.
  "reply_target.due_soon": {
    category: "messages",
    permission: "ticket:read",
    emailPermission: null,
    view: "inbox",
    target: "ticket",
    label: {
      en: "Your conversation is close to its reply target",
      ar: "اقتراب محادثتك من هدف الرد",
    },
    text: {
      en: {
        title: "Reply soon: conversation {ticket}",
        body: "The customer is waiting, and the reply target is about to run out.",
      },
      ar: {
        title: "الرد مطلوب قريبًا: المحادثة {ticket}",
        body: "العميل في الانتظار، ووقت هدف الرد على وشك الانتهاء.",
      },
    },
  },
  "reply_target.missed": {
    category: "messages",
    permission: "ticket:read",
    emailPermission: "ticket:read",
    view: "inbox",
    target: "ticket",
    label: {
      en: "A conversation misses its reply target",
      ar: "تجاوز محادثة هدف الرد",
    },
    text: {
      en: {
        title: "Reply target missed: conversation {ticket}",
        body: "The customer is still waiting for a reply.",
      },
      ar: {
        title: "تجاوزت هدف الرد: المحادثة {ticket}",
        body: "ما زال العميل ينتظر الرد.",
      },
    },
  },
  "webhook.failing": {
    category: "integrations",
    permission: "developer:write",
    emailPermission: "developer:write",
    view: "settings",
    tab: "developer",
    label: {
      en: "A webhook keeps failing",
      ar: "استمرار فشل إشعار آلي",
    },
    text: {
      en: {
        title: "Events are not reaching {host}",
        body: "The last tries failed. WasalX keeps trying for about two days. Open the webhook to see why in its log.",
      },
      ar: {
        title: "الأحداث لا تصل إلى {host}",
        body: "فشلت المحاولات الأخيرة. يستمر WasalX في المحاولة لنحو يومين. افتح الإشعار الآلي لمعرفة السبب من سجل الأحداث.",
      },
    },
  },
  "support.access_requested": {
    category: "security",
    permission: "support:approve",
    emailPermission: "support:approve",
    view: "support",
    label: {
      en: "WasalX support asks for access",
      ar: "طلب دعم WasalX الوصول",
    },
    text: {
      en: {
        title: "WasalX support asks for access",
        body: "Nobody can see your workspace until you approve the request.",
      },
      ar: {
        title: "يطلب دعم WasalX الوصول",
        body: "لا يمكن لأحد رؤية مساحة عملك حتى توافق على الطلب.",
      },
    },
  },
  "billing.trial_expiring": {
    category: "billing",
    permission: "billing:read",
    emailPermission: "billing:read",
    view: "billing",
    label: { en: "Your trial is ending", ar: "تنتهي الفترة التجريبية" },
    text: {
      en: {
        title: "Your trial ends on {date}",
        body: "Choose a plan before your trial ends to keep using your workspace.",
      },
      ar: {
        title: "تنتهي فترتك التجريبية في {date}",
        body: "اختر خطة قبل انتهاء الفترة التجريبية لمواصلة استخدام مساحة العمل.",
      },
    },
  },
  "billing.invoice_issued": {
    category: "billing",
    permission: "billing:read",
    emailPermission: "billing:read",
    view: "billing",
    label: { en: "A billing invoice was issued", ar: "صدرَت فاتورة" },
    text: {
      en: {
        title: "A new invoice is ready",
        body: "Open billing to review the invoice and its due date.",
      },
      ar: {
        title: "فاتورة جديدة جاهزة",
        body: "افتح الفوترة لمراجعة الفاتورة وتاريخ استحقاقها.",
      },
    },
  },
  "billing.renewal_upcoming": {
    category: "billing",
    permission: "billing:read",
    emailPermission: "billing:read",
    view: "billing",
    label: { en: "A renewal is coming up", ar: "اقترب موعد التجديد" },
    text: {
      en: {
        title: "Your plan renews on {date}",
        body: "Review your plan and billing details before renewal.",
      },
      ar: {
        title: "تتجدد خطتك في {date}",
        body: "راجع خطتك وتفاصيل الفوترة قبل التجديد.",
      },
    },
  },
  "billing.dunning": {
    category: "billing",
    permission: "billing:read",
    emailPermission: "billing:read",
    view: "billing",
    label: { en: "Billing needs attention", ar: "تحتاج الفوترة إلى متابعة" },
    text: {
      en: {
        title: "Billing needs attention",
        body: "Update payment details or settle the overdue invoice to keep your workspace active.",
      },
      ar: {
        title: "تحتاج الفوترة إلى متابعة",
        body: "حدّث تفاصيل الدفع أو سدّد الفاتورة المتأخرة للحفاظ على نشاط مساحة العمل.",
      },
    },
  },
  "billing.quota_warning": {
    category: "billing",
    permission: "billing:read",
    emailPermission: "billing:read",
    view: "billing",
    label: {
      en: "A plan limit reaches 80%",
      ar: "وصول أحد حدود الباقة إلى 80%",
    },
    text: {
      en: {
        title: "{name} reached 80% of its plan limit",
        body: "Usage for {name} is approaching its plan limit. Open billing to review usage or upgrade your plan.",
      },
      ar: {
        title: "وصل {name} إلى ٨٠٪ من حد الباقة",
        body: "اقترب استخدام {name} من حد الباقة. افتح الفوترة لمراجعة الاستخدام أو ترقية باقتك.",
      },
    },
  },
  "billing.quota_reached": {
    category: "billing",
    permission: "billing:read",
    emailPermission: "billing:read",
    view: "billing",
    label: {
      en: "A plan limit is reached",
      ar: "بلوغ أحد حدود الباقة",
    },
    text: {
      en: {
        title: "{name} reached its plan limit",
        body: "Usage for {name} reached 100% of its plan limit. Open billing to review usage or change your plan.",
      },
      ar: {
        title: "بلغ {name} حد الباقة",
        body: "وصل استخدام {name} إلى ١٠٠٪ من حد الباقة. افتح الفوترة لمراجعة الاستخدام أو تغيير باقتك.",
      },
    },
  },
  "workspace.closing": {
    category: "workspace",
    permission: "privacy:read",
    emailPermission: "privacy:export",
    view: "settings",
    tab: "privacy",
    label: {
      en: "This workspace is being closed",
      ar: "إغلاق مساحة العمل هذه",
    },
    text: {
      en: {
        title: "This workspace closes on {date}",
        body: "Its data is deleted from that day. Download the export under Privacy before then.",
      },
      ar: {
        title: "تُغلق مساحة العمل هذه في {date}",
        body: "تُحذف بياناتها ابتداءً من ذلك اليوم. نزّل ملف التصدير من صفحة الخصوصية قبل ذلك.",
      },
    },
  },
  "workspace.upgrade_required": {
    category: "workspace",
    permission: "settings:read",
    emailPermission: null,
    view: "settings",
    tab: "platform",
    label: {
      en: "A workspace setting needs review",
      ar: "إعداد مساحة العمل يحتاج إلى مراجعة",
    },
    text: {
      en: {
        title: "A workspace setting needs review",
        body: "A platform update made a saved draft out of date. Open settings to review and save it.",
      },
      ar: {
        title: "يحتاج إعداد مساحة العمل إلى مراجعة",
        body: "جعل تحديث المنصة مسودة محفوظة قديمة. افتح الإعدادات لمراجعتها وحفظها.",
      },
    },
  },
} as const satisfies Record<string, NotificationKindDefinition>;

export type NotificationKind = keyof typeof notificationKinds;

export function isNotificationKind(value: unknown): value is NotificationKind {
  return typeof value === "string" && Object.hasOwn(notificationKinds, value);
}

const MAX_NOTIFICATION_FORMATTERS = 16;
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const numberFormatters = new Map<string, Intl.NumberFormat>();

function notificationDateFormatter(
  locale: NotificationLocale,
): Intl.DateTimeFormat {
  const tag = locale === "ar" ? "ar-SA-u-ca-gregory-nu-arab" : "en";
  const cached = dateFormatters.get(tag);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(tag, {
    dateStyle: "long",
    timeZone: "UTC",
  });
  if (dateFormatters.size >= MAX_NOTIFICATION_FORMATTERS) {
    const oldest = dateFormatters.keys().next().value;
    if (oldest !== undefined) dateFormatters.delete(oldest);
  }
  dateFormatters.set(tag, formatter);
  return formatter;
}

function notificationNumberFormatter(
  locale: NotificationLocale,
): Intl.NumberFormat {
  const tag = locale === "ar" ? "ar-SA-u-nu-arab" : "en";
  const cached = numberFormatters.get(tag);
  if (cached) return cached;
  const formatter = new Intl.NumberFormat(tag);
  if (numberFormatters.size >= MAX_NOTIFICATION_FORMATTERS) {
    const oldest = numberFormatters.keys().next().value;
    if (oldest !== undefined) numberFormatters.delete(oldest);
  }
  numberFormatters.set(tag, formatter);
  return formatter;
}

export function notificationText(
  kind: NotificationKind,
  locale: NotificationLocale,
  params: NotificationParams,
  occurrences: number,
): NotificationText {
  const values: NotificationParams = { ...params, count: occurrences };
  if (kind === "billing.quota_warning" || kind === "billing.quota_reached")
    values.name =
      params[locale === "ar" ? "labelAr" : "labelEn"] ?? params.name ?? params.limitKey ?? "";
  const fill = (template: string) =>
    template.replace(/\{([a-z_]+)\}/gu, (_match, name: string) => {
      const value = values[name] ?? "";
      // A day such as 2027-01-08, written the way each language writes it.
      if (name === "date" && !Number.isNaN(Date.parse(String(value))))
        return notificationDateFormatter(locale).format(new Date(value));
      return typeof value === "number"
        ? notificationNumberFormatter(locale).format(value)
        : name === "ticket"
          ? `\u2068#${value}\u2069`
          : // Isolation marks keep a name in its own direction inside the sentence.
            `\u2068${value}\u2069`;
    });
  const text: NotificationText = notificationKinds[kind].text[locale];
  return { title: fill(text.title), body: fill(text.body) };
}
