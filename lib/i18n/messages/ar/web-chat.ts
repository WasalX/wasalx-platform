import type { DictionaryFor } from "../../translate.ts";
import type { englishWebChat } from "../en/web-chat.ts";
import { arabicCommonMessages as common } from "./common.ts";

export const arabicWebChat = {
  close: "إغلاق المحادثة",
  welcome: "كيف نساعدك؟",
  name: "اسمك",
  email: "البريد الإلكتروني (اختياري)",
  missingName: "أدخل اسمك.",
  invalidEmail: "أدخل عنوان بريد إلكتروني صالحًا.",
  start: "بدء المحادثة",
  startFailed: "تعذّر بدء المحادثة. حاول مرة أخرى.",
  connecting: "جارٍ الاتصال…",
  connected: common["common.status.connected"],
  disconnected: common["common.status.disconnected"],
  transcript: "المحادثة",
  you: "أنت",
  write: "اكتب رسالة",
  attach: "إرفاق ملف",
  remove: "إزالة المرفق",
  send: "إرسال الرسالة",
  uploading: "جارٍ الرفع…",
  sending: "جارٍ الإرسال…",
  sent: "تم الإرسال",
  uploadFailed: "تعذّر رفع الملف",
  unconfirmed: "لم يتأكد الإرسال",
  retry: common["common.actions.retry"],
} as const satisfies DictionaryFor<typeof englishWebChat>;
