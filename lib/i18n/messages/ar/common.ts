import type { DictionaryFor } from "../../translate.ts";
import type { englishCommonMessages } from "../en/common.ts";

export const arabicCommonMessages = {
  "common.brand.name": "WasalX",
  "common.metadata.defaultTitle": "WasalX | الوارد المشترك للفرق",
  "common.metadata.titleTemplate": "%s · WasalX",
  "common.metadata.description":
    "البريد الإلكتروني ومجموعات واتساب ومحادثات البوت في وارد واحد. وزّع المحادثات، وردّ وتابع، ولكل محادثة مسؤول.",
  "common.metadata.openGraphDescription":
    "البريد الإلكتروني ومجموعات واتساب ومحادثات البوت. وارد واحد لفريقك.",
  "common.actions.cancel": "إلغاء",
  "common.actions.close": "إغلاق",
  "common.actions.retry": "إعادة المحاولة",
  "common.actions.refresh": "تحديث",
  "common.actions.remove": "إزالة",
  "common.actions.clearFilters": "مسح عوامل التصفية",
  "common.shortcut.filter": "/",
  "common.actions.signIn": "تسجيل الدخول",
  "common.actions.goHome": "الذهاب إلى الرئيسية",
  "common.actions.save": "حفظ",
  "common.forms.required": "(مطلوب)",
  "common.forms.controlCharacters":
    "احذف أحرف التحكم غير المرئية من هذا النص.",
  "common.forms.tooLong": "اختصر هذا النص إلى {max} حرف أو أقل.",
  "common.locale.label": "اللغة",
  "common.status.active": "نشط",
  "common.status.inactive": "غير نشط",
  "common.status.connected": "متصل",
  "common.status.disconnected": "غير متصل",
  "common.status.loading": "جارٍ التحميل",
  "common.status.pending": "قيد الانتظار",
  "common.status.failed": "فشل",
  "common.errors.generic": "حدث خطأ. حاول مرة أخرى.",
  "common.errors.unauthenticated": "سجل الدخول للمتابعة.",
  "common.errors.reauthenticationRequired": "سجّل الدخول مرة أخرى للمتابعة.",
  "common.errors.forbidden": "ليست لديك صلاحية لتنفيذ هذا الإجراء.",
  "common.errors.notFound": "تعذر العثور على العنصر المطلوب.",
  "common.errors.conflict": "تم تغيير هذا العنصر. أعد التحميل وحاول مرة أخرى.",
  "common.errors.rateLimited":
    "هناك طلبات كثيرة. انتظر قليلًا ثم حاول مرة أخرى.",
  "common.errors.invalid": "تحقق من المعلومات وحاول مرة أخرى.",
  "common.errors.unavailable": "هذه الخدمة غير متاحة مؤقتًا.",
  "common.errors.network": "تحقق من اتصالك ثم حاول مرة أخرى.",
  "common.errors.timeout": "استغرق الطلب وقتا طويلًا. حاول مرة أخرى.",
  "common.boundary.error.heading": "WasalX غير متاح مؤقتًا",
  "common.boundary.error.description":
    "لم يُسجّل أي إجراء على أنه مكتمل. حاول مجددًا، أو سجّل الدخول إذا استمرت المشكلة.",
  "common.notFound.title": "الصفحة غير موجودة",
} as const satisfies DictionaryFor<typeof englishCommonMessages>;
