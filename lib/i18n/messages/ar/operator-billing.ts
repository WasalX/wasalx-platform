import type { MessageDictionary } from "../../translate.ts";

/** Billing in the operators' console. */
export const arabicOperatorBillingMessages = {
  "operatorBilling.title": "الفوترة",
  "operatorBilling.sections": "أقسام الفوترة",
  "operatorBilling.section.organization": "المؤسسات",
  "operatorBilling.section.plans": "الباقات",

  "operatorBilling.revenue.current": "المستحقات الحالية",
  "operatorBilling.revenue.pastDue": "المتأخرات",
  "operatorBilling.revenue.delinquency": "قائمة المتأخرات",
  "operatorBilling.revenue.clear": "لا توجد فواتير متأخرة",
  "operatorBilling.revenue.title": "لوحة إيرادات الفوترة",
  "operatorBilling.revenue.adjustment": "دائن أو مدين يدوي",
  "operatorBilling.revenue.tenantId": "معرّف مساحة العمل",
  "operatorBilling.revenue.amount": "المبلغ بالوحدات الصغرى",
  "operatorBilling.revenue.kind": "نوع التعديل",
  "operatorBilling.revenue.credit": "دائن",
  "operatorBilling.revenue.debit": "مدين",
  "operatorBilling.revenue.currency": "العملة",
  "operatorBilling.revenue.reason": "السبب",
  "operatorBilling.revenue.saveAdjustment": "تسجيل التعديل",
  "operatorBilling.section.revenue": "الإيرادات",
  "operatorBilling.section.settings": "إعدادات الفوترة",
  "operatorBilling.errors.load": "تعذّر تحميل الفوترة.",
  "operatorBilling.errors.save": "لم يُحفظ التغيير. راجع القيم وحاول مرة أخرى.",
  "operatorBilling.errors.conflict":
    "تغيّر هذا في الأثناء. تم تحميل أحدث القيم؛ حاول مرة أخرى.",
  "operatorBilling.pickOrganization": "اختر مساحة عمل لعرض باقتها وفواتيرها.",
  "operatorBilling.allInvoices": "كل الفواتير",
  "operatorBilling.filter": "حالة الفاتورة",
  "operatorBilling.filter.all": "الكل",
  "operatorBilling.more": "عرض المزيد",
  "operatorBilling.assign": "تحديد الباقة",
  "operatorBilling.assign.plan": "الباقة",
  "operatorBilling.assign.when": "البداية",
  "operatorBilling.assign.now": "الآن",
  "operatorBilling.assign.renewal": "عند التجديد",
  "operatorBilling.assign.trial": "أيام التجربة",
  "operatorBilling.assign.note":
    "البدء الآن يفتح فترة كاملة جديدة. لا يُسترد الوقت غير المستخدم من الباقة السابقة.",
  "operatorBilling.cancel": "إنهاء الباقة",
  "operatorBilling.cancel.note":
    "تبقى الفواتير الصادرة مفتوحة. ألغها منفصلةً إن لم يكن يجب دفعها.",
  "operatorBilling.pay": "تسجيل دفعة",
  "operatorBilling.pay.amount": "المبلغ ({currency})",
  "operatorBilling.pay.method": "الطريقة",
  "operatorBilling.pay.date": "تاريخ الاستلام",
  "operatorBilling.pay.reference": "المرجع",
  "operatorBilling.void": "إلغاء الفاتورة",
  "operatorBilling.void.confirm":
    "سيُلغى {number} بإشعار دائن بكامل المبلغ. لا يمكن التراجع عن ذلك.",
  "operatorBilling.void.reason": "السبب، ويظهر في الإشعار الدائن",
  "operatorBilling.eInvoice": "تنزيل ملف الفاتورة الإلكترونية (XML)",
  "operatorBilling.eInvoice.incomplete":
    "لا يمكن إنشاء ملف الفاتورة الإلكترونية: صدرت هذه الفاتورة دون البيانات الضريبية الكاملة للبائع أو للمؤسسة.",
  "operatorBilling.plan.new": "باقة جديدة",
  "operatorBilling.plan.edit": "تعديل {plan}",
  "operatorBilling.plan.none": "لا توجد باقات بعد. أضف الأولى.",
  "operatorBilling.plan.organizations": "{count} على هذه الباقة",
  "operatorBilling.plan.private": "يحددها المشغّلون فقط",
  "operatorBilling.plan.retired": "متوقفة",
  "operatorBilling.plan.key": "المعرّف",
  "operatorBilling.plan.keyHelp":
    "أحرف إنجليزية صغيرة وأرقام وشرطات. لا يمكن تغييره لاحقًا.",
  "operatorBilling.plan.position": "الترتيب",
  "operatorBilling.plan.nameEn": "الاسم بالإنجليزية",
  "operatorBilling.plan.nameAr": "الاسم بالعربية",
  "operatorBilling.plan.descriptionEn": "الوصف بالإنجليزية",
  "operatorBilling.plan.descriptionAr": "الوصف بالعربية",
  "operatorBilling.plan.price": "السعر قبل الضريبة",
  "operatorBilling.plan.currency": "العملة",
  "operatorBilling.plan.interval": "الفوترة",
  "operatorBilling.plan.MONTH": "شهريًا",
  "operatorBilling.plan.YEAR": "سنويًا",
  "operatorBilling.plan.selfService": "يمكن للمالكين اختيار هذه الباقة",
  "operatorBilling.plan.active": "معروضة",
  "operatorBilling.plan.limits": "الحدود",
  "operatorBilling.plan.limitsHelp": "اترك الحد فارغًا ليكون بلا حد.",
  "operatorBilling.plan.gigabytes": "{name} (غيغابايت)",
  "operatorBilling.plan.enforcement": "عند بلوغ حد {name}",
  "operatorBilling.plan.NOTIFY": "إظهاره فقط",
  "operatorBilling.plan.BLOCK": "منع الإضافة",
  "operatorBilling.plan.features": "الميزات",
  "operatorBilling.plan.featuresHelp":
    "يمكن للباقة تشغيل ميزة لمؤسساتها أو إيقافها. ويبقى إعداد مساحة العمل نفسها في الإعدادات هو الغالب.",
  "operatorBilling.plan.feature.DEFAULT": "حسب إعدادات المنصة",
  "operatorBilling.plan.feature.INCLUDED": "مشمولة",
  "operatorBilling.plan.feature.EXCLUDED": "غير مشمولة",
  "operatorBilling.plan.note":
    "تحتفظ المؤسسات المشتركة في هذه الباقة بسعرها وحدودها حتى تحدد الباقة لها من جديد.",
  "operatorBilling.settings.seller": "اسم البائع",
  "operatorBilling.settings.instructionsEn": "طريقة الدفع بالإنجليزية",
  "operatorBilling.settings.instructionsAr": "طريقة الدفع بالعربية",
  "operatorBilling.settings.tax": "نسبة الضريبة (%)",
  "operatorBilling.settings.abroad": "العملاء خارج البلد",
  "operatorBilling.settings.abroad.STANDARD": "نسبة الضريبة نفسها",
  "operatorBilling.settings.abroad.ZERO_RATED": "نسبة صفرية (تصدير خدمات)",
  "operatorBilling.settings.abroad.OUT_OF_SCOPE": "بدون ضريبة (خارج نطاقها)",
  "operatorBilling.settings.abroadHelp":
    "ينطبق على العملاء الذين عنوان فواتيرهم خارج بلدك. تطبيق النسبة نفسها هو الخيار الآمن حتى يؤكد محاسبك غير ذلك.",
  "operatorBilling.settings.reasonEn": "سبب عدم تطبيق الضريبة بالإنجليزية",
  "operatorBilling.settings.reasonAr": "سبب عدم تطبيق الضريبة بالعربية",
  "operatorBilling.settings.sarPerUsd": "الريالات لكل دولار أمريكي",
  "operatorBilling.settings.dueDays": "أيام السداد",
  "operatorBilling.settings.recordYears":
    "سنوات الاحتفاظ بفواتير مساحة العمل المغلقة",
  "operatorBilling.settings.recordYearsHelp":
    "تبقى فواتير مساحة العمل المغلقة وإشعاراتها الدائنة ومدفوعاتها هذا العدد من السنوات بعد سنة إصدارها، ثم تُحذف نهائيًا. تتطلب الأنظمة السعودية {minimum} سنوات على الأقل لسجلات ضريبة القيمة المضافة و10 سنوات للسجلات التجارية.",
  "operatorBilling.settings.prefix": "بادئة رقم الفاتورة",
  "operatorBilling.settings.provider": "المدفوعات",
  "operatorBilling.settings.provider.MANUAL": "تُسجّل يدويًا",
  "operatorBilling.settings.note":
    "تستخدم الفواتير الجديدة هذه الإعدادات. لتحصيل الضريبة، أدخل الرقم الضريبي للبائع وسجله وعنوانه الكامل.",
  "operatorBilling.zatca.title":
    "الفوترة الإلكترونية مع هيئة الزكاة والضريبة والجمارك",
  "operatorBilling.zatca.state.OFF": "غير مرتبط. لا يُرسل شيء إلى الهيئة.",
  "operatorBilling.zatca.state.SIMULATION":
    "مرتبط بخدمة الهيئة التجريبية. تُرسل إليها الفواتير والإشعارات الدائنة الجديدة للتجربة. لا تُحتسب رسميًا، ويبقى التنزيل كما كان.",
  "operatorBilling.zatca.state.PRODUCTION":
    "مرتبط بالهيئة. تُوقَّع الفواتير والإشعارات الدائنة الجديدة وتُرسل، ويمكن تنزيلها بعد أن تعتمدها الهيئة.",
  "operatorBilling.zatca.help":
    "عند التشغيل، تُوقَّع كل فاتورة وكل إشعار دائن جديد ويُرسل إلى الهيئة. ابدأ بالخدمة التجريبية.",
  "operatorBilling.zatca.connect": "ربط الهيئة",
  "operatorBilling.zatca.reconnect": "إعادة الربط",
  "operatorBilling.zatca.off": "إيقاف",
  "operatorBilling.zatca.off.confirm":
    "لن تُرسل الفواتير والإشعارات الدائنة الجديدة إلى الهيئة. وما اعتُمد منها يبقى كما هو.",
  "operatorBilling.zatca.environment": "الخدمة",
  "operatorBilling.zatca.environment.SIMULATION": "تجريبية (محاكاة)",
  "operatorBilling.zatca.environment.PRODUCTION": "فعلية (إنتاج)",
  "operatorBilling.zatca.code": "رمز لمرة واحدة",
  "operatorBilling.zatca.codeHelp":
    "ستة أرقام من بوابة فاتورة التابعة للهيئة. يعمل الرمز مرة واحدة وينتهي خلال ساعة. للخدمة التجريبية احصل عليه من قسم المحاكاة في البوابة.",
  "operatorBilling.zatca.branch": "اسم الفرع",
  "operatorBilling.zatca.industry": "النشاط",
  "operatorBilling.zatca.connectNote":
    "تُرسل الفواتير الصادرة من الآن فصاعدًا، ولا تُرسل السابقة. قد يستغرق الربط دقيقة.",
  "operatorBilling.zatca.since": "منذ",
  "operatorBilling.zatca.expires": "انتهاء الشهادة",
  "operatorBilling.zatca.cleared": "معتمدة",
  "operatorBilling.zatca.waiting": "قيد الانتظار",
  "operatorBilling.zatca.expiring":
    "تنتهي الشهادة في {date}. أعد الربط برمز جديد قبل ذلك.",
  "operatorBilling.zatca.delayed":
    "لم تقبل الهيئة آخر محاولة ({code}). ستُعاد المحاولة تلقائيًا.",
  "operatorBilling.zatca.rejected": "مرفوضة من الهيئة",
  "operatorBilling.zatca.rejectedHelp":
    "الفاتورة الصادرة لا تتغير. إن كانت بياناتها خاطئة فصحّحها في إعدادات الفوترة أو بيانات الفوترة، ثم ألغِ الفاتورة وأصدر غيرها. أعد الإرسال فقط إن كان الخطأ لدى الهيئة.",
  "operatorBilling.zatca.resend": "إعادة الإرسال",
  "operatorBilling.zatca.resendLabel": "إعادة الإرسال: {number}",
  "operatorBilling.zatca.incomplete":
    "تنقص البيانات الضريبية الكاملة للبائع أو المؤسسة.",
  "operatorBilling.zatca.error.ZATCA_REFUSED":
    "رفضت الهيئة الربط. تحقق من الرمز ومن بيانات البائع.",
  "operatorBilling.zatca.error.ZATCA_UNREACHABLE":
    "تعذّر الوصول إلى الهيئة. حاول مرة أخرى برمز جديد.",
  "operatorBilling.zatca.error.ZATCA_SELLER_INCOMPLETE":
    "احفظ أولًا اسم البائع ورقمه الضريبي ورقم السجل وعنوانه الكامل.",
  "operatorBilling.zatca.error.ZATCA_CONFORMANCE_REQUIRED":
    "شغّل اختبارات المطابقة الاصطناعية لزاتكا قبل التفعيل في الإنتاج.",
} as const satisfies MessageDictionary;
