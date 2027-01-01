import type { DictionaryFor } from "../../translate.ts";
import type { englishPrivacyDeadline } from "../en/privacy-deadline.ts";

export const arabicPrivacyDeadline = {
  "tenant.privacy.extension.action": "تمديد المهلة",
  "tenant.privacy.extension.deadline": "الموعد النهائي",
  "tenant.privacy.extension.current":
    "تنتهي المهلة في {date}. أضف من {min} إلى {max} يومًا.",
  "tenant.privacy.extension.days": "عدد الأيام الإضافية",
  "tenant.privacy.extension.help":
    "يظهر السبب للمالكين والمسؤولين. تجنّب إدخال بيانات شخصية.",
  "tenant.privacy.extension.invalid":
    "أدخل سببًا من {min} إلى {max} حرفًا من دون محارف تحكّم.",
  "tenant.privacy.extension.previous": "الموعد السابق",
  "tenant.privacy.extension.next": "الموعد الجديد",
  "tenant.privacy.extension.recorded": "تاريخ التمديد",
  "tenant.privacy.extension.history": "سجلّ التمديدات",
  "tenant.privacy.extension.saved": "مُدّدت المهلة.",
  "tenant.privacy.extension.changed":
    "تحقّق من الموعد الحالي وحالة الطلب قبل إعادة المحاولة.",
  "tenant.privacy.extension.unknown":
    "تعذّر تأكيد التمديد. أعد المحاولة بالتفاصيل نفسها أو افتح الطلب مجددًا للتحقّق من الموعد.",
} as const satisfies DictionaryFor<typeof englishPrivacyDeadline>;
