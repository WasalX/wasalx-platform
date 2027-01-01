import type { DictionaryFor } from "../../translate.ts";
import type { englishSocialHealth } from "../en/meta-social-health.ts";

export const arabicSocialHealth = {
  instagram: "اتصال إنستغرام",
  messenger: "اتصال ماسنجر",
  check: "فحص الاتصال",
  checking: "جارٍ فحص الاتصال…",
  UNAVAILABLE: "تفاصيل الاتصال غير متاحة.",
  PROBE_FAILED: "تعذّر إكمال فحص الاتصال.",
  verification: "آخر فحص لصلاحية الوصول",
  verified: "تم التحقق",
  subscription: "الاشتراك في الرسائل",
  route: "مسار استقبال الإشعارات",
  expiry: "انتهاء صلاحية الوصول",
  expired: "انتهت صلاحية الوصول",
} satisfies DictionaryFor<typeof englishSocialHealth>;
