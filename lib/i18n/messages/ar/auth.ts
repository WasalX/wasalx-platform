import type { DictionaryFor } from "../../translate.ts";
import type { englishAuthMessages } from "../en/auth.ts";

export const arabicAuthMessages = {
  "auth.error.metadataTitle": "خطأ في تسجيل الدخول",
  "auth.error.title": "تعذر إكمال تسجيل الدخول",
  "auth.error.expiredTitle": "انتهت صلاحية تسجيل دخولك",
  "auth.error.invalidState":
    "تعذّر التحقق من تسجيل دخولك. ابدأ من جديد في المتصفح نفسه.",
  "auth.error.default":
    "ربما انتهت صلاحية الطلب، أو لا يملك هذا الحساب عضوية نشطة في مساحة عمل.",
  "auth.error.action": "إعادة المحاولة",
  "auth.error.expired": "ابدأ من جديد للدخول إلى مساحة عملك.",
  "auth.error.identity": "تعذّر ربط هذه الهوية بمساحة العمل.",
  "auth.error.membership":
    "لا يملك هذا الحساب عضوية نشطة في مساحة عمل. اطلب الوصول من مالك مساحة العمل.",
  "auth.error.unavailable": "تسجيل الدخول غير متاح مؤقتًا.",
  "auth.error.ownAccount":
    "لا تقبل مساحة العمل هذه تسجيل دخول شركتك. سجّل الخروج، ثم استخدم حسابك في WasalX.",
  "auth.error.signOut": "تسجيل الخروج",
  "auth.company.title": "تسجيل الدخول عبر شركتك",
  "auth.company.detail":
    "أدخل بريد عملك وسننقلك إلى صفحة تسجيل الدخول الخاصة بشركتك.",
  "auth.company.email": "بريد العمل",
  "auth.company.emailError": "أدخل عنوان بريد إلكتروني صالحًا.",
  "auth.company.notFound":
    "لا يوجد تسجيل دخول عبر الشركة لهذا العنوان. استخدم حسابك في WasalX.",
  "auth.company.submit": "متابعة",
  "auth.company.submitting": "جارٍ الفتح…",
  "auth.company.own": "استخدام حسابي في WasalX",
} as const satisfies DictionaryFor<typeof englishAuthMessages>;
