import type { DictionaryFor } from "../../translate.ts";
import type { englishOperatorToolsMessages } from "../en/operator-tools.ts";

export const arabicOperatorToolsMessages = {
  "operatorTools.prices.add": "إضافة أسعار",
  "operatorTools.prices.empty": "لا توجد أسعار لهذا الحساب بعد.",
  "operatorTools.prices.name": "{market}، {period}",
  "operatorTools.prices.markets": "الأسواق: {count}",
  "operatorTools.state.draft": "مسودة",
  "operatorTools.state.inUse": "مستخدمة",
  "operatorTools.state.replaced": "مستبدلة",
  "operatorTools.statements.add": "إضافة كشف",
  "operatorTools.statements.publish": "نشر",
  "operatorTools.review": "مراجعة",
  "operatorTools.view": "عرض",
  "operatorTools.actionFor": "{action}: {name}",
  "operatorTools.deletion.request": "الطلب {code}",
  "operatorTools.deletion.received": "استُلم في {date}",
  "operatorTools.deletion.reviewFor": "مراجعة: {name}",
  "operatorTools.deletion.find": "البحث برمز التأكيد",
  "operatorTools.deletion.fileRequired": "اختر ملف أدلة.",
  "operatorTools.deletion.state.SCOPE_REVIEW_REQUIRED": "بانتظار المراجعة",
  "operatorTools.deletion.state.NEEDS_INFORMATION": "يحتاج إلى معلومات",
  "operatorTools.deletion.state.HELD": "معلّق",
  "operatorTools.deletion.state.REFUSED": "مرفوض",
} as const satisfies DictionaryFor<typeof englishOperatorToolsMessages>;
