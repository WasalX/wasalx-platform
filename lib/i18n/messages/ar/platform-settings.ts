import type { DictionaryFor } from "../../translate.ts";
import type { englishPlatformSettingsMessages } from "../en/platform-settings.ts";

export const arabicPlatformSettingsMessages = {
  "platformSettings.features.title": "الميزات",
  "platformSettings.features.help":
    "اختر مساحات العمل التي تتوفر فيها كل ميزة. تسري التغييرات فورًا.",
  "platformSettings.loading": "جارٍ تحميل الإعدادات…",
  "platformSettings.loadFailed": "تعذّر تحميل الإعدادات.",
  "platformSettings.retry": "إعادة المحاولة",
  "platformSettings.change": "تغيير",
  "platformSettings.close": "إغلاق",
  "platformSettings.actionFor": "{action}: {name}",
  "platformSettings.save": "حفظ",
  "platformSettings.saved": "تم الحفظ.",
  "platformSettings.saveFailed": "لم يُحفظ التغيير. حاول مرة أخرى.",
  "platformSettings.changed": "غيّر شخص آخر هذا الإعداد. يظهر الآن أحدث إعداد.",
  "platformSettings.more": "عرض المزيد",
  "platformSettings.registry.title": "إعدادات المنصة",
  "platformSettings.registry.help":
    "أدر الإعدادات الافتراضية المقيّدة بنوعها مع سجل تدقيق مُرقّم.",
  "platformSettings.registry.maintenance_mode.title": "وضع الصيانة",
  "platformSettings.registry.maintenance_mode.help":
    "اعرض حالة صيانة مضبوطة لمساحات العمل المتأثرة.",
  "platformSettings.registry.retention.title": "الاحتفاظ",
  "platformSettings.registry.retention.help":
    "اضبط افتراضيات المنصة للمدة التي تحتفظ فيها بسجلات مساحات العمل.",
  "platformSettings.registry.provider_defaults.title": "افتراضيات المزوّدين",
  "platformSettings.registry.provider_defaults.help":
    "اختر المزوّدين الافتراضيين للنقل الوارد والصادر.",
  "platformSettings.registry.notification_defaults.title":
    "افتراضيات الإشعارات",
  "platformSettings.registry.notification_defaults.help":
    "اضبط القنوات الافتراضية لأعضاء مساحات العمل الجدد.",
  "platformSettings.registry.guardrails.title": "الضوابط الوقائية",
  "platformSettings.registry.guardrails.help":
    "حدّد نشاط الرسائل الصادرة والأتمتة قبل وصوله إلى مسارات الإنتاج.",
  "platformSettings.registry.field.enabled": "مفعّل",
  "platformSettings.registry.field.messageEn": "الرسالة بالإنجليزية",
  "platformSettings.registry.field.messageAr": "الرسالة بالعربية",
  "platformSettings.registry.field.resolvedCaseDays": "أيام الحالات المحلولة",
  "platformSettings.registry.field.mediaDays": "أيام الوسائط",
  "platformSettings.registry.field.groupHistoryDays": "أيام سجل المجموعة",
  "platformSettings.registry.field.inbound": "المزوّد الوارد",
  "platformSettings.registry.field.outbound": "المزوّد الصادر",
  "platformSettings.registry.field.inApp": "إشعارات داخل التطبيق",
  "platformSettings.registry.field.email": "إشعارات البريد الإلكتروني",
  "platformSettings.registry.field.maxOutboundPerMinute":
    "الحد الأقصى للرسائل الصادرة في الدقيقة",
  "platformSettings.registry.field.maxAutomationDepth":
    "الحد الأقصى لعمق الأتمتة",
  "platformSettings.registry.field.requireApproval": "يتطلب موافقة",
  "platformSettings.feature.meta.guided-signup.help":
    "ربط رقم عن طريق تسجيل الدخول إلى Meta.",
  "platformSettings.feature.meta.coexistence.help":
    "الاستمرار في استخدام التطبيق على رقم مربوط. يتطلب الربط الموجّه.",
  "platformSettings.feature.routing.external-connectors.help":
    "قراءة بيانات توجيه العملاء من Notion أو Zoho أو عنوان ويب.",
  "platformSettings.feature.routing.customer.help":
    "تعديل توجيه العملاء ونشره. يستمر التوجيه الحالي في العمل عند إيقافها.",
  "platformSettings.feature.automation.plugin-actions.help":
    "إضافة إجراءات الإضافات وتعديلها. تستمر الإجراءات الحالية في العمل عند إيقافها.",
  "platformSettings.feature.reports.help": "فتح شاشة التقارير.",
  "platformSettings.state.defaultOn": "مفعّلة افتراضيًا",
  "platformSettings.state.defaultOff": "متوقفة افتراضيًا",
  "platformSettings.state.EVERYONE": "مفعّلة للجميع",
  "platformSettings.state.SELECTED": "مساحات عمل مختارة",
  "platformSettings.state.NOBODY": "متوقفة للجميع",
  "platformSettings.state.notReady": "يلزم إعداد الخادم",
  "platformSettings.notReady.help":
    "تنقص الخادم إعدادات Meta التي تحتاجها هذه الميزة، لذلك تبقى غير متاحة حتى تُضاف.",
  "platformSettings.exceptions": "{on} مفعّلة و{off} متوقفة بإعداد خاص",
  "platformSettings.mode.label": "من لديه هذه الميزة",
  "platformSettings.mode.default": "لم يُحدد بعد ({state})",
  "platformSettings.mode.EVERYONE":
    "الجميع، ما عدا مساحات العمل الموقوفة أدناه",
  "platformSettings.mode.SELECTED": "مساحات العمل المفعّلة أدناه فقط",
  "platformSettings.mode.NOBODY": "لا أحد، ولا مساحات العمل المفعّلة أدناه",
  "platformSettings.workspaces.title": "مساحات عمل بإعداد خاص",
  "platformSettings.workspaces.search": "البحث عن مساحة عمل",
  "platformSettings.workspaces.none": "لا توجد مساحة عمل بإعداد خاص.",
  "platformSettings.workspaces.noMatch": "لا توجد مساحة عمل مطابقة.",
  "platformSettings.workspaces.setting": "إعداد {name}",
  "platformSettings.workspaces.follow": "مثل الجميع",
  "platformSettings.workspaces.on": "مفعّلة",
  "platformSettings.workspaces.off": "متوقفة",
  "platformSettings.history.title": "السجل",
  "platformSettings.history.none": "لا توجد تغييرات بعد.",
  "platformSettings.history.everyone": "الجميع: من {from} إلى {to}",
  "platformSettings.history.workspace": "{name}: من {from} إلى {to}",
  "platformSettings.history.deleted": "مساحة عمل محذوفة",
  "platformSettings.history.default": "الافتراضي",
  "platformSettings.apps.title": "تطبيقات Meta",
  "platformSettings.apps.help": "استقبال إشعارات واتساب من أكثر من تطبيق Meta.",
  "platformSettings.apps.add": "إضافة تطبيق",
  "platformSettings.apps.name": "التطبيق {id}",
  "platformSettings.apps.main": "التطبيق الرئيسي، يُضبط على الخادم",
  "platformSettings.apps.fromServer": "من ملف الخادم",
  "platformSettings.apps.fromConsole": "محفوظ هنا",
  "platformSettings.apps.none": "لم يُعدّ أي تطبيق Meta.",
  "platformSettings.apps.on": "مفعّل",
  "platformSettings.apps.off": "متوقف",
  "platformSettings.apps.id": "معرّف تطبيق Meta",
  "platformSettings.apps.idHelp": "من 5 إلى 32 رقمًا.",
  "platformSettings.apps.secret": "مرجع سر التطبيق",
  "platformSettings.apps.verify": "مرجع رمز التحقق",
  "platformSettings.apps.referenceHelp":
    "أدخل موضعه في مخزن الأسرار، وليس السر نفسه.",
  "platformSettings.apps.enabled": "استقبال الإشعارات من هذا التطبيق",
  "platformSettings.apps.secretMissing":
    "لا يوجد سر صالح في مخزن الأسرار عند أحد هذين المرجعين.",
  "platformSettings.apps.inUse": "يستخدم تطبيق Meta آخر أحد هذين المرجعين.",
  "platformSettings.apps.isMain": "هذا هو التطبيق الرئيسي. غيّره على الخادم.",
  "platformSettings.apps.invalid":
    "تحقق من معرّف التطبيق والمرجعين. يجب أن يختلف المرجعان.",
} as const satisfies DictionaryFor<typeof englishPlatformSettingsMessages>;
