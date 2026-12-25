import type { DictionaryFor } from "../../translate.ts";
import type { englishErrorMessages } from "../en/errors.ts";

export const arabicErrorMessages = {
  "common.errors.generic": "حدث خطأ. حاول مرة أخرى.",
  "common.errors.unauthenticated": "سجل الدخول للمتابعة.",
  "common.errors.reauthenticationRequired": "سجّل الدخول مرة أخرى للمتابعة.",
  "common.errors.forbidden": "ليست لديك صلاحية لتنفيذ هذا الإجراء.",
  "common.errors.notFound": "تعذر العثور على العنصر المطلوب.",
  "common.errors.conflict": "تم تغيير هذا العنصر. أعد التحميل وحاول مرة أخرى.",
  "common.errors.planLimitReached": "وصلت إلى حد خطتك. غيّر الخطة أو أزل شيئًا أولًا.",
  "common.errors.rateLimited":
    "هناك طلبات كثيرة. انتظر قليلًا ثم حاول مرة أخرى.",
  "common.errors.invalid": "تحقق من المعلومات وحاول مرة أخرى.",
  "common.errors.unavailable": "هذه الخدمة غير متاحة مؤقتًا.",
  "common.errors.network": "تحقق من اتصالك ثم حاول مرة أخرى.",
  "common.errors.timeout": "استغرق الطلب وقتًا طويلًا. حاول مرة أخرى.",
} as const satisfies DictionaryFor<typeof englishErrorMessages>;
