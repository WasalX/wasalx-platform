import type { DictionaryFor } from "../../translate.ts";
import type { englishSlackTelegram } from "../en/slack-telegram-setup.ts";

export const arabicSlackTelegram = {
  preview: "معاينة",
  stale: "تغيّرت الإعدادات. افتح القنوات من جديد.",
  denied: "تحتاج إلى صلاحية الإعداد",
  pending: "بانتظار التحقق",
  uncertain: "النتيجة غير مؤكدة. تحقّق من الحالة قبل إعادة المحاولة.",
  check: "تحقّق من الحالة",
  refreshFailed: "تعذّر التحقق من الحالة. حاول مجددًا.",
  authorize: "منح الإذن في سلاك",
  connect: "ربط البوت",
  token: "رمز البوت",
  hint: "ألصق الرمز من BotFather. لن يظهر مرة أخرى.",
  invalidToken: "أدخل رمز بوت صالحًا.",
  slackAccess: "الوصول إلى مساحة العمل",
  telegramAccess: "الوصول إلى البوت",
  slackWebhook: "إشعارات الأحداث",
  telegramWebhook: "إشعارات التحديثات",
  verified: "تم التحقق",
  degraded: "أداء متراجع",
  revoked: "رُفض الوصول",
  unknown: "لم يتم التحقق",
  missing: "غير مسجّل",
  mismatch: "وجهة مختلفة",
  failed: "تعذّر التسليم",
} as const satisfies DictionaryFor<typeof englishSlackTelegram>;
