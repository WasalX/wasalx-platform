import type { DictionaryFor } from "../../translate.ts";
import type { englishInvitationMessages } from "../en/invitation.ts";

export const arabicInvitationMessages = {
  "invitation.accept.title": "قبول الدعوة",
  "invitation.accept.preparing": "نجهّز دعوتك",
  "invitation.accept.preparingDetail":
    "سجّل الدخول بالبريد الإلكتروني الموثّق الذي استلم الدعوة.",
  "invitation.accept.invalid": "رابط الدعوة غير مكتمل",
  "invitation.accept.invalidDetail":
    "افتح الرابط كاملًا من رسالة الدعوة. وإذا لم يعمل، فاطلب من مسؤول مساحة العمل دعوة جديدة.",
  "invitation.accept.unavailable": "تعذّر فتح الدعوة الآن",
  "invitation.accept.unavailableDetail":
    "لم تُستخدم دعوتك. انتظر قليلًا، ثم افتح الرابط من بريدك الإلكتروني مجددًا.",
  "invitation.accept.verifying": "نتحقّق من الرابط…",
  "invitation.accept.retry": "حاول مرة أخرى",
  "invitation.accept.signInInstead": "تسجيل الدخول بدلًا من ذلك",
  "invitation.accept.securityNote": "رابط الدعوة يُستخدم مرة واحدة.",
  "invitation.result.metadataTitle": "حالة الدعوة",
  "invitation.result.accepted.title": "انضممت إلى مساحة العمل",
  "invitation.result.accepted.detail":
    "تم ربط هويتك الموثقة بمساحة عمل WasalX هذه. لا يمكن استخدام الدعوة مرة أخرى.",
  "invitation.result.accepted.action": "المتابعة إلى مساحة العمل",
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
  "invitation.result.acceptedPending.title": "انضممت إلى مساحة العمل",
  "invitation.result.acceptedPending.detail":
    "أصبح وصولك جاهزًا، لكن تعذر إكمال جلسة المتصفح هذه. سجل الدخول كالمعتاد للمتابعة.",
  "invitation.result.acceptedPending.action": "تسجيل الدخول",
  "invitation.result.failed.title": "تعذّر إكمال الدعوة",
  "invitation.result.failed.detail":
    "افتح رابط الدعوة الأصلي وحاول من جديد. لا يُكمل تسجيل الدخول العادي هذه الدعوة.",
  "invitation.result.failed.action": "الرجوع إلى WasalX",
  "invitation.result.singleUse": "رابط الدعوة يُستخدم مرة واحدة.",
} as const satisfies DictionaryFor<typeof englishInvitationMessages>;
