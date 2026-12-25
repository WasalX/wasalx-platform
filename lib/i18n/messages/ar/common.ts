import type { DictionaryFor } from "../../translate.ts";
import type { englishCommonMessages } from "../en/common.ts";
import { arabicErrorMessages } from "./errors.ts";

export const arabicCommonMessages = {
  "common.brand.name": "WasalX",
  "common.metadata.defaultTitle": "WasalX — عمليات دعم مترابطة",
  "common.metadata.titleTemplate": "%s · WasalX",
  "common.metadata.description":
    "البريد الإلكتروني ومجموعات واتساب وتحويلات البوت في صندوق وارد واحد. وزّع المحادثات، وردّ وتابع، ولكل محادثة مسؤول.",
  "common.metadata.openGraphDescription":
    "البريد الإلكتروني ومجموعات واتساب وتحويلات البوت. صندوق وارد واحد لفريقك.",
  "common.metadata.openGraphAlt": "صندوق وارد WasalX للبريد الإلكتروني وواتساب",
  "common.actions.cancel": "إلغاء",
  "common.actions.close": "إغلاق",
  "common.actions.continue": "متابعة",
  "common.actions.retry": "إعادة المحاولة",
  "common.actions.refresh": "تحديث",
  "common.actions.remove": "إزالة",
  "common.actions.clearFilters": "مسح عوامل التصفية",
  "common.filters.categoryLabel": "التصفية حسب الفئة",
  "common.filters.allCategories": "جميع الفئات",
  "common.filters.supportWorkspace": "مساحة عمل الدعم",
  "common.shortcut.search": "Ctrl K",
  "common.shortcut.filter": "/",
  "common.actions.signIn": "تسجيل الدخول",
  "common.actions.goHome": "الذهاب إلى الرئيسية",
  "common.actions.save": "حفظ",
  "common.forms.required": "(مطلوب)",
  "common.forms.controlCharacters":
    "احذف أحرف التحكم غير المرئية من هذا النص.",
  "common.forms.tooLong": "اختصر هذا النص إلى {max} حرف أو أقل.",
  "common.locale.label": "اللغة",
  "common.locale.en": "English",
  "common.locale.ar": "العربية",
  "common.status.active": "نشط",
  "common.status.inactive": "غير نشط",
  "common.status.connected": "متصل",
  "common.status.disconnected": "غير متصل",
  "common.status.loading": "جار التحميل",
  "common.status.pending": "قيد الانتظار",
  "common.status.failed": "فشل",
  ...arabicErrorMessages,
  "common.boundary.error.heading": "WasalX غير متاح مؤقتًا",
  "common.boundary.error.description":
    "لم يُسجّل أي إجراء على أنه مكتمل. حاول مجددًا، أو سجّل الدخول إذا استمرت المشكلة.",
  "common.notFound.title": "الصفحة غير موجودة",
} as const satisfies DictionaryFor<typeof englishCommonMessages>;
