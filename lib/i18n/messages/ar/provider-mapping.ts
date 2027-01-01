import type { DictionaryFor } from "../../translate.ts";
import type { englishMappingMessages } from "../en/provider-mapping.ts";

export const arabicMappingMessages = {
  title: "ربط حقول الرسالة",
  direction: "اتجاه الرسالة",
  inbound: "الواردة",
  outbound: "الصادرة",
  pointer: "مسار JSON لدى المزوّد",
  field: "حقل WasalX",
  required: "مطلوب",
  add: "إضافة ربط",
  remove: "إزالة الربط {number}",
  row: "الربط {number}",
  sample: "عيّنة افتراضية",
  local: "معاينة محلية",
  incomingResult: "رسالة WasalX",
  outgoingResult: "محتوى الطلب",
  example: "مرحبًا",
  empty: "لم تُربط أي حقول",
  limit: "أزل ربطًا لإضافة آخر.",
  invalidPointer:
    "أدخل مسار JSON يبدأ بشرطة مائلة /. داخل المفتاح، اكتب ‎~0 بدلًا من ~ و‎~1 بدلًا من /.",
  invalidField: "اختر حقلًا من حقول WasalX.",
  collision: "اختر وجهات مختلفة بحيث لا تتضمّن إحداها أخرى.",
  depth: "اختصر المسارات إلى {depth} مستويات كحد أقصى.",
  other: "صحّح ربط حقول الرسائل {direction}.",
  INVALID_DRAFT: "تحقّق من مسارات الحقول وحدود الربط.",
  INVALID_SAMPLE: "أدخل عيّنة بتنسيق JSON صحيح.",
  MISSING_REQUIRED: "أضف الحقول المطلوبة الناقصة إلى العيّنة.",
  LIMIT_EXCEEDED:
    "قلّل حجم العيّنة أو الروابط أو النتيجة أو عدد مستويات التداخل.",
  INVALID_MAPPING: "تحقّق من مسارات الحقول وقالب الطلب وأزل أي مراجع للأسرار.",
} satisfies DictionaryFor<typeof englishMappingMessages>;
