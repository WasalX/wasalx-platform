import type { DictionaryFor } from "../../translate.ts";
import type { englishMailboxOAuth } from "../en/mailbox-oauth.ts";

export const arabicMailboxOAuth = {
  method: "طريقة تسجيل الدخول",
  password: "كلمة المرور (IMAP وSMTP)",
  google_workspace: "Google Workspace",
  microsoft_365: "Microsoft 365",
  inactive: "غير مفعّل",
  authorize: "السماح بالوصول",
  reauthorize: "تجديد إذن الوصول",
  unavailable: "لا يمكن منح إذن الوصول لهذا العنوان حاليًا.",
  startFailed: "تعذّر بدء طلب الإذن. حاول مجددًا.",
  authorized: "تم منح الإذن. لا يؤدي ذلك إلى تشغيل البريد الإلكتروني.",
  denied: "رُفض طلب الوصول. افتح العنوان للمحاولة مجددًا.",
  failed: "تعذّر الحصول على الإذن. افتح العنوان للمحاولة مجددًا.",
  emailInvalid: "أدخل عنوان بريد إلكتروني صالحًا.",
} satisfies DictionaryFor<typeof englishMailboxOAuth>;
