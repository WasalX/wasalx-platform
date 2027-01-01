import type { DictionaryFor } from "../../translate.ts";
import type { englishSocialSetup } from "../en/meta-social-setup.ts";

export const arabicSocialSetup = {
  instagram: "إعداد إنستغرام",
  messenger: "إعداد ماسنجر",
  method: "طريقة تسجيل الدخول",
  INSTAGRAM_LOGIN: "تسجيل الدخول عبر إنستغرام",
  PAGE_OAUTH: "صفحة فيسبوك المرتبطة",
  name: "اسم الاتصال",
  account: "معرّف حساب إنستغرام الاحترافي",
  page: "معرّف صفحة فيسبوك",
  invalidName: "أدخل اسمًا بلا أحرف مخفية أو مراجع لبيانات سرّية.",
  invalidId: "أدخل المعرّف كاملًا بالأرقام من 0 إلى 9 من دون صفر في البداية.",
  submit: "متابعة الإعداد",
  accepted: "تم قبول طلب الإعداد",
  failed: "تعذّر تأكيد الإعداد. راجع البيانات وحاول مجددًا.",
} satisfies DictionaryFor<typeof englishSocialSetup>;
