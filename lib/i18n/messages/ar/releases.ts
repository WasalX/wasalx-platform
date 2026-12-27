import type { DictionaryFor } from "../../translate.ts";
import type { englishReleasesMessages } from "../en/releases.ts";

export const arabicReleasesMessages = {
  "releases.description": "ما تغيّر في كل إصدار من WasalX",
  "releases.open": "فتح",
  "releases.loading": "جارٍ تحميل ملاحظات الإصدار",
  "releases.loadFailed": "لم يتم تحميل ملاحظات الإصدار.",
  "releases.empty": "لا توجد ملاحظات إصدار بعد",
  "releases.version": "الإصدار {number}",
  "releases.kind.ACTION": "مطلوب إجراء منك",
  "releases.kind.NEW": "جديد",
  "releases.kind.IMPROVED": "تحسين",
  "releases.kind.FIXED": "إصلاح",
  "releases.kind.SECURITY": "أمان",
} as const satisfies DictionaryFor<typeof englishReleasesMessages>;
