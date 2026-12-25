import type { DictionaryFor } from "../../translate.ts";
import type { englishInvitationMessages } from "../en/invitation.ts";

export const arabicInvitationMessages = {
  "invitation.accept.title": "قبول الدعوة",
  "invitation.accept.preparing": "نفتح دعوتك",
  "invitation.accept.preparingDetail":
    "سجّل الدخول بالبريد الإلكتروني الذي استلمها.",
  "invitation.accept.invalid": "رابط الدعوة غير مكتمل",
  "invitation.accept.invalidDetail":
    "افتح الرابط كاملًا من رسالة الدعوة. وإذا لم يعمل، فاطلب من مسؤول مساحة العمل دعوة جديدة.",
  "invitation.accept.unavailable": "تعذّر فتح الدعوة الآن",
  "invitation.accept.unavailableDetail":
    "لم تُستخدم دعوتك. انتظر قليلًا، ثم افتح الرابط من بريدك الإلكتروني مجددًا.",
  "invitation.accept.retry": "حاول مرة أخرى",
  "invitation.accept.signInInstead": "تسجيل الدخول بدلًا من ذلك",
  "invitation.account.title": "انضم إلى {workspace}",
  "invitation.account.detail": "أنشئ حساب الدخول إلى WasalX لقبول الدعوة.",
  "invitation.account.email": "البريد الإلكتروني",
  "invitation.account.firstName": "الاسم الأول",
  "invitation.account.lastName": "اسم العائلة",
  "invitation.account.nameError": "أدخل اسمًا لا يزيد على 60 حرفًا ومن دون رموز.",
  "invitation.account.password": "كلمة المرور",
  "invitation.account.passwordHelp":
    "12 حرفًا على الأقل، تشمل حروفًا إنجليزية كبيرة وصغيرة ورقمًا ورمزًا.",
  "invitation.account.passwordError":
    "استخدم 12 حرفًا على الأقل، تشمل حروفًا إنجليزية كبيرة وصغيرة ورقمًا ورمزًا. لا يمكن أن تكون بريدك الإلكتروني.",
  "invitation.account.showPassword": "إظهار كلمة المرور",
  "invitation.account.next":
    "بعد ذلك، سجّل الدخول بكلمة المرور هذه وفعّل التحقق بخطوتين. جهّز تطبيق المصادقة.",
  "invitation.account.submit": "إنشاء الحساب",
  "invitation.account.submitting": "جارٍ إنشاء الحساب…",
  "invitation.account.failed":
    "تعذّر إنشاء حسابك. ما زالت دعوتك صالحة. حاول مرة أخرى بعد قليل.",
  "invitation.result.metadataTitle": "حالة الدعوة",
  "invitation.result.expired.title": "انتهت صلاحية الدعوة أو سبق استخدامها",
  "invitation.result.expired.detail":
    "إذا كنت قد انضممت من قبل، فسجّل الدخول. وإلا فاطلب من مسؤول مساحة العمل دعوة جديدة.",
  "invitation.result.expired.action": "تسجيل الدخول",
  "invitation.result.mismatch.title": "سجّل الدخول بالحساب الذي تلقّى الدعوة",
  "invitation.result.mismatch.detail":
    "افتح الدعوة من جديد، وسجّل الدخول بالبريد الإلكتروني الموثّق الذي استلمها.",
  "invitation.result.mismatch.action": "الرجوع إلى WasalX",
  "invitation.result.unverified.title": "وثّق بريدك الإلكتروني أولًا",
  "invitation.result.unverified.detail":
    "وثّق بريدك الإلكتروني لدى مزوّد تسجيل الدخول، ثم افتح رابط الدعوة من جديد.",
  "invitation.result.unverified.action": "الرجوع إلى WasalX",
  "invitation.result.conflict.title": "وصولك يحتاج مراجعة",
  "invitation.result.conflict.detail":
    "لم تتغيّر عضويتك. اطلب من مسؤول مساحة العمل مراجعة صلاحياتك الحالية.",
  "invitation.result.conflict.action": "تسجيل الدخول",
  "invitation.result.failed.title": "تعذّر إكمال الدعوة",
  "invitation.result.failed.detail":
    "افتح رابط الدعوة الأصلي وحاول من جديد. لا يُكمل تسجيل الدخول العادي هذه الدعوة.",
  "invitation.result.failed.action": "الرجوع إلى WasalX",
} as const satisfies DictionaryFor<typeof englishInvitationMessages>;
