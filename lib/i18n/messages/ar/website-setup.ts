import type { DictionaryFor } from "../../translate";
import type { englishWebsiteSetup } from "../en/website-setup";
import { arabicWebChat } from "./web-chat";

export const arabicWebsiteSetup = {
  title: "إعداد محادثة الموقع",
  resume: "إكمال إعداد هذا الاتصال",
  name: "اسم الاتصال الداخلي",
  brand: "الاسم الذي يراه الزوار",
  welcome: "رسالة الترحيب (اختياري)",
  defaultGreeting: arabicWebChat.welcome,
  origins: "المواقع المسموح بها",
  example: "https://shop.example.test",
  originsHelp:
    "أدخل أصل HTTPS واحدًا في كل سطر مع المنفذ إن لم يكن افتراضيًا. احذف المسارات والنجوم والشرطة المائلة الأخيرة.",
  nameError:
    "أدخل اسمًا للاتصال لا يتجاوز ٢٥٦ حرفًا دون محارف تحكم أو مراجع أسرار.",
  brandError: "أدخل اسمًا للزوار لا يتجاوز ١٢٨ حرفًا دون محارف تحكم.",
  welcomeError: "استخدم ٥١٢ حرفًا على الأكثر دون محارف تحكم.",
  originsError:
    "أدخل حتى ٢٥٦ أصل HTTPS مختلفًا عن عناوين البوابة والأداة وواجهة المحادثة. اختصر القوائم الطويلة.",
  anonymous: "السماح للزوار بالمحادثة دون تسجيل الدخول",
  anonymousError:
    "اسمح بالمحادثة دون تسجيل الدخول للمتابعة. يتطلب التحقق من هوية الزائر خدمة على الخادم.",
  access: "هوية الزائر",
  accessHelp:
    "لا تحتاج المحادثة دون تسجيل الدخول إلى حساب لدى مزوّد. تتاح المحادثة الموثّقة بعد تفعيل التحقق من هوية الزوار على خادمك.",
  enable: "تفعيل المحادثة",
  install: "تثبيت محادثة الموقع",
  files:
    "ضع ملف website.js ومجلد assets والخطوط في ‎/web-chat/‎ على موقعك. أضف هذا الرمز إلى وحدة JavaScript.",
  more: "متطلبات الموقع",
  requirements:
    "اسمح بعنوان الأداة في frame-src وعنوان واجهة المحادثة في connect-src. استدعِ ‎dispose()‎ قبل تغيير الزائر أو إزالة المحادثة.",
  unavailable:
    "محادثة الموقع غير متاحة. اطلب من المسؤول ضبط عنواني أداة المحادثة وواجهتها.",
  unknown: "ربما أُنشئ اتصال بالفعل. راجع المسؤول قبل بدء إعداد اتصال آخر.",
  another: "إعداد موقع آخر",
  storage: "اسمح بالتخزين في علامة التبويب لتجنّب تكرار إنشاء الاتصال.",
} as const satisfies DictionaryFor<typeof englishWebsiteSetup>;
