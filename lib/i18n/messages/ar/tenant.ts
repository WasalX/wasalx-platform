import type { DictionaryFor } from "../../translate.ts";
import type { englishTenantMessages } from "../en/tenant.ts";

export const arabicTenantMessages = {
  "tenant.metaNumberRelease.title": "تحرير هذا الرقم",
  "tenant.metaNumberRelease.body":
    "أزل حجز الرقم من هذا الاتصال المفصول لتتمكن من ربطه مجددًا في مساحة العمل هذه أو مساحة أخرى.",
  "tenant.metaNumberRelease.loading": "جارٍ التحقق من حجز الرقم…",
  "tenant.metaNumberRelease.review":
    "يُفحص طلب التحرير عند التأكيد. يجب أن تنتهي الأعمال المعلّقة أولًا.",
  "tenant.metaNumberRelease.disconnectPending":
    "انتظر حتى تنتهي عملية فصل الاتصال، ثم تحقّق من الحالة المحفوظة.",
  "tenant.metaNumberRelease.released":
    "تم تحرير الرقم. لربطه مجددًا، أنشئ اتصالًا جديدًا وأدخل بيانات اعتماده.",
  "tenant.metaNumberRelease.audit":
    "يسجّل WasalX هوية من حرّر الرقم في سجل التدقيق. يُحتفظ بهذا الاتصال وسجله.",
  "tenant.metaNumberRelease.action": "تحرير الرقم",
  "tenant.metaNumberRelease.refresh": "التحقق من الحالة المحفوظة",
  "tenant.metaNumberRelease.confirmTitle": "هل تريد تحرير هذا الرقم المفصول؟",
  "tenant.metaNumberRelease.confirmBody":
    "يُزيل هذا الإجراء حجز الرقم من هذا الاتصال. ستحتاج إلى اتصال جديد لاستخدام الرقم مجددًا، حتى في مساحة العمل هذه. أكّد فقط إذا كنت تنوي ربطه باتصال آخر.",
  "tenant.metaNumberRelease.cancel": "الاحتفاظ بالحجز",
  "tenant.metaNumberRelease.close": "الإغلاق والتحقق لاحقًا",
  "tenant.metaNumberRelease.releasing":
    "جارٍ تحرير الرقم. أبقِ هذه النافذة مفتوحة…",
  "tenant.metaNumberRelease.retry": "إعادة إرسال طلب التحرير المحفوظ نفسه",
  "tenant.metaNumberRelease.storage":
    "لا يستطيع هذا المتصفح الاحتفاظ بطلب التحرير بأمان. أُوقفت التغييرات. تحقّق من الحالة المحفوظة، واستعد إمكانية التخزين لهذه الجلسة قبل محاولة تحرير جديدة.",
  "tenant.metaNumberRelease.bindingChanged":
    "لا يطابق الطلب المحفوظ تفاصيل الرقم أو التحرير المستلمة. أُوقفت التغييرات. تحقّق من الحالة المحفوظة واطلب من مسؤول مساحة العمل مراجعة الاتصال.",
  "tenant.metaNumberRelease.error.unavailable":
    "الحالة المحفوظة غير متاحة. تحقّق منها مجددًا قبل تحرير الرقم.",
  "tenant.metaNumberRelease.error.unknown":
    "لم تتأكد نتيجة التحرير. تحقّق من الحالة المحفوظة. تستخدم إعادة المحاولة الطلب المحفوظ نفسه ولا تنشئ طلبًا جديدًا.",
  "tenant.metaNumberRelease.error.reauthenticate":
    "تحقّق من هويتك مجددًا لتحرير الرقم. طلب التحرير محفوظ ولن يُنفّذ تلقائيًا عند عودتك.",
  "tenant.metaNumberRelease.error.forbidden":
    "لا يملك حسابك الحالي صلاحية تحرير هذا الرقم. اطلب من مالك مساحة العمل أو مسؤولها مراجعة الصلاحيات.",
  "tenant.metaNumberRelease.error.invalid":
    "تعذّر قبول تفاصيل التحرير. تحقّق من الحالة المحفوظة وراجع هذا الاتصال قبل التأكيد مجددًا.",
  "tenant.metaNumberRelease.error.notFound":
    "لم يعد هذا الاتصال متاحًا لحسابك. ارجع إلى الاتصالات وراجع مساحة العمل الحالية.",
  "tenant.metaNumberRelease.error.notReady":
    "تغيّر الرقم أو أحد أعماله المعلّقة. تحقّق من الحالة المحفوظة وانتظر انتهاء جميع الأعمال قبل مراجعة محاولة تحرير أخرى.",
  "tenant.audit.action.metaNumberReleased": "حرّر رقمًا مفصولًا",
  "tenant.metaLegacy.title": "نقل رقم قائم",
  "tenant.metaLegacy.description": "راجع نقلاً مجهزاً إلى حساب Meta آخر.",
  "tenant.metaLegacy.open": "مراجعة نقل الرقم",
  "tenant.metaLegacy.hide": "إخفاء مراجعة الرقم",
  "tenant.metaLegacy.boundary":
    "نقل الأرقام الفعلي غير متاح حالياً. تجهيز المراجعة أو تفويضها لا ينقل رقمك.",
  "tenant.metaLegacy.qualificationOnly":
    "تتيح هذه البيئة تجربة الإجراء فقط، ولا تتيح نقل الأرقام الفعلي.",
  "tenant.metaLegacy.readOnly":
    "يمكنك مراجعة النقل. يلزم مالك مساحة العمل أو أحد مسؤوليها لإجراء تغييرات.",
  "tenant.metaLegacy.loading": "جارٍ تحميل المراجعة…",
  "tenant.metaLegacy.refresh": "تحديث المراجعة",
  "tenant.metaLegacy.prepare": "تجهيز مراجعة النقل",
  "tenant.metaLegacy.unavailable":
    "لا تتوفر مراجعة نقل جديدة. أكمل تجهيز القوالب وراجع المتطلبات الحالية.",
  "tenant.metaLegacy.source": "الاتصال الحالي",
  "tenant.metaLegacy.target": "الحساب المستهدف",
  "tenant.metaLegacy.unnamed": "حساب بلا اسم",
  "tenant.metaLegacy.expires": "المراجعة صالحة حتى:",
  "tenant.metaLegacy.pending":
    "تم الاحتفاظ بالطلب الأصلي. راجعه أو تحقّق منه قبل إجراء آخر؛ لا يتكرر التسجيل.",
  "tenant.metaLegacy.resolve": "التحقق من الطلب المعلّق",
  "tenant.metaLegacy.finishCancel": "إكمال الإلغاء الأصلي",
  "tenant.metaLegacy.observe": "قراءة حالة الحساب",
  "tenant.metaLegacy.reviewRegister": "مراجعة التسجيل",
  "tenant.metaLegacy.confirmRegister": "تأكيد التسجيل بعد المراجعة",
  "tenant.metaLegacy.reconcile": "إكمال النقل مع إبقاء الاتصال موقوفاً",
  "tenant.metaLegacy.cancel": "إلغاء مراجعة النقل",
  "tenant.metaLegacy.back": "العودة إلى المراجعة",
  "tenant.metaLegacy.confirmTitle": "هل تريد تسجيل هذا النقل بعد مراجعته؟",
  "tenant.metaLegacy.confirmBody":
    "أكّد المصدر والوجهة المعروضين فقط. لا يمكن إلغاء الطلب بعد محاولة تنفيذه أو إرساله مجددًا إذا كانت نتيجته مجهولة.",
  "tenant.metaLegacy.impact.pause":
    "يوقف التسجيل جميع اتصالات الحساب المصدر وعددها {count}.",
  "tenant.metaLegacy.impact.history":
    "يُحفظ السجل الأصلي، بما فيه {flows} من إصدارات التدفقات و{templates} من القوالب.",
  "tenant.metaLegacy.impact.paused":
    "يبقى الاتصال الناتج موقوفاً. تتطلب المراسلة مراجعة تفعيل منفصلة.",
  "tenant.metaLegacy.activation":
    "سُجّل النقل وبقي الاتصال موقوفاً. استخدم أدوات تفعيل الاتصال الحالية بعد نجاح فحوص التوجيه والوصول والتمويل.",
  "tenant.metaLegacy.payment.CUSTOMER":
    "المسؤولية المحددة: يدير العميل فوترة Meta. لا تتحقق هذه المراجعة من الدفع.",
  "tenant.metaLegacy.payment.WASALX_MANAGED":
    "المسؤولية المحددة: تدير WasalX الفوترة بموجب ترتيب معتمد بصورة منفصلة.",
  "tenant.metaLegacy.authorization.open": "مراجعة الوصول إلى الوجهة",
  "tenant.metaLegacy.authorization.hide": "إخفاء الوصول إلى الوجهة",
  "tenant.metaLegacy.authorization.name": "تفويض نقل الرقم",
  "tenant.metaLegacy.error.permission":
    "تغيّرت صلاحيتك أو مساحة العمل. ارجع بالحساب الأصلي لمراجعة الطلب المحفوظ.",
  "tenant.metaLegacy.error.load":
    "تعذّر تأكيد النتيجة. حدّث المراجعة؛ يبقى الطلب الأصلي محفوظاً.",
  "tenant.metaLegacy.error.storage":
    "لا يستطيع المتصفح حفظ الطلب بأمان. تبقى التغييرات غير متاحة حتى تعمل مساحة تخزين المتصفح. بعد استعادة التخزين، أغلق هذه المراجعة وافتحها مجددًا دون حذف أي طلب معلّق.",
  "tenant.metaLegacy.error.unsupported":
    "مراجعة نقل الرقم غير متاحة في هذه البيئة.",
  "tenant.metaLegacy.error.expired":
    "لم تعد مراجعة التسجيل سارية. حدّث المراجعة قبل المتابعة.",
  "tenant.metaLegacy.notice.noEffect":
    "لم يُقبل الطلب الأصلي؛ ولم يبدأ أي إجراء لدى المزوّد.",
  "tenant.metaLegacy.notice.settled":
    "أصبحت نتيجة الطلب المحلي الأصلي مؤكدة. راجع نتيجة التسجيل المنفصلة أدناه.",
  "tenant.metaLegacy.notice.superseded":
    "تجاوزت مراجعة أحدث طلب الإلغاء. لم يؤكد ذلك الطلب إلغاء النقل.",
  "tenant.metaLegacy.state.REVIEW": "مراجعة النقل متاحة",
  "tenant.metaLegacy.state.PREREQUISITE_REQUIRED": "تحتاج المتطلبات إلى مراجعة",
  "tenant.metaLegacy.state.AUTHORIZATION_REQUIRED": "يلزم الوصول إلى الوجهة",
  "tenant.metaLegacy.state.READY": "جاهز للتسجيل بعد المراجعة",
  "tenant.metaLegacy.state.REGISTERING": "التسجيل قيد التنفيذ",
  "tenant.metaLegacy.state.OUTCOME_UNKNOWN": "نتيجة التسجيل الأصلي مجهولة",
  "tenant.metaLegacy.state.READBACK_REQUIRED": "تلزم قراءة حالة الحساب الحالية",
  "tenant.metaLegacy.state.RECONCILED_PAUSED": "اكتمل النقل؛ الاتصال موقوف",
  "tenant.metaLegacy.state.CANCELLED": "أُلغيت مراجعة النقل",
  "tenant.metaLegacy.state.HELD": "النقل محجوز للمراجعة",
  "tenant.metaLegacy.outcome.ATTEMPTED":
    "جرت محاولة التسجيل الأصلي. لا يمكن تكراره.",
  "tenant.metaLegacy.outcome.UNKNOWN":
    "نتيجة التسجيل الأصلي مجهولة. تطابق حالة الحساب لا يحسمها ولا يتيح تكرارها.",
  "tenant.metaLegacy.outcome.SUCCEEDED":
    "نجح التسجيل الأصلي. يبقى الإكمال المحلي والتفعيل خطوتين منفصلتين.",
  "tenant.metaLegacy.outcome.REJECTED":
    "رُفض التسجيل الأصلي. لا يمكن استخدام محاولته مجددًا.",
  "tenant.metaLegacy.reason.LEGACY_PROVIDER_CONTRACT_UNAVAILABLE":
    "دعم النقل الفعلي لدى المزوّد غير متاح.",
  "tenant.metaLegacy.reason.CUSTOMER_TRANSFER_CONTRACT_UNAVAILABLE":
    "متطلبات النقل بتمويل العميل غير متاحة.",
  "tenant.metaLegacy.reason.PHONE_MAPPING_UNAVAILABLE":
    "لم يُتحقق من مطابقة الرقم المطلوبة.",
  "tenant.metaLegacy.reason.CURRENT_PERMISSION_REQUIRED":
    "يلزم وصول حالي للمالك أو المسؤول.",
  "tenant.metaLegacy.reason.CURRENT_SCOPE_CHANGED":
    "تغيّر نطاق الحساب الذي تمت مراجعته.",
  "tenant.metaLegacy.reason.DESTINATION_AUTHORIZATION_REQUIRED":
    "فوّض الوصول إلى الوجهة التي تمت مراجعتها.",
  "tenant.metaLegacy.reason.DESTINATION_ACCESS_EXPIRED":
    "انتهت صلاحية الوصول إلى الوجهة. جدّده دون تكرار التسجيل.",
  "tenant.metaLegacy.reason.PAYMENT_REVIEW_REQUIRED": "تلزم مراجعة دفع مستقلة.",
  "tenant.metaLegacy.reason.TEMPLATES_UNREADY": "القوالب المطلوبة غير جاهزة.",
  "tenant.metaLegacy.reason.TEMPLATE_COPY_UNRESOLVED":
    "لم تُحسم نتيجة نسخ القوالب الأصلي.",
  "tenant.metaLegacy.reason.SOURCE_TWO_STEP_REVIEW_REQUIRED":
    "يتطلب التحقق بخطوتين في المصدر مراجعة.",
  "tenant.metaLegacy.reason.ACTIVE_EFFECTS_PENDING":
    "يجب حسم إجراءات الحساب النشطة أولاً.",
  "tenant.metaLegacy.reason.PROVIDER_OUTCOME_UNRESOLVED":
    "لم تُحسم نتيجة المزوّد الأصلية.",
  "tenant.metaLegacy.reason.PROVIDER_READ_UNAVAILABLE":
    "تعذّرت قراءة حالة المزوّد الحالية.",
  "tenant.metaLegacy.reason.REGISTRATION_REJECTED": "رُفض التسجيل الأصلي.",
  "tenant.metaLegacy.reason.PRIVACY_HELD":
    "تمنع مراجعة الخصوصية الحالية متابعة النقل.",
  "tenant.metaSignup.legacy.title": "تفويض الوصول إلى الوجهة",
  "tenant.metaSignup.legacy.body":
    "اختر الوجهة المحددة لهذا الرقم. لا تسجّل هذه الخطوة الرقم ولا تنقله.",
  "tenant.metaSignup.legacy.billing":
    "تفويض الوصول لا يغيّر مسؤولية الفوترة ولا يعتمد التمويل.",
  "tenant.metaSignup.legacy.held":
    "إجراءات التفويض الجديدة محجوزة. تبقى مراجعة الحالة والإلغاء متاحين.",
  "tenant.metaSignup.legacy.choose": "اختر الوجهة التي تمت مراجعتها",
  "tenant.metaSignup.legacy.prepare": "تجهيز تفويض الوجهة",
  "tenant.metaSignup.legacy.select": "التحقق من الوصول إلى الوجهة المحددة",
  "tenant.metaSignup.legacy.back": "العودة إلى مراجعة النقل",
  "tenant.metaSignup.legacy.status.SELECTION_REQUIRED":
    "اختر الوجهة المحددة في المراجعة.",
  "tenant.metaSignup.legacy.status.PROVISIONING":
    "جارٍ حفظ الوصول إلى الوجهة بأمان.",
  "tenant.metaSignup.legacy.status.COMPLETED":
    "تم التحقق من الوصول إلى الوجهة. يبقى التسجيل إجراءً منفصلاً.",
  "tenant.metaSignup.legacy.status.UNCONFIRMED":
    "لم تتأكد نتيجة الوصول المطلوبة. راجع حالتها.",
  "tenant.workspaceAccess.title": "حسابات مساحة التذاكر",
  "tenant.workspaceAccess.body":
    "اربط الأعضاء الذين قبلوا الدعوة بحسابات التذاكر في WasalX. تحدد صلاحيات فرق الدعم إمكانية الاطلاع على التذاكر، وتُضبط صلاحيات مجموعات واتساب بشكل مستقل.",
  "tenant.workspaceAccess.onboarding":
    "لا تنشئ الدعوة بيانات تسجيل الدخول. إذا لم يكن للعضو حساب دخول، فعلى مسؤول الهوية إنشاء حساب بالبريد المدعو، وعلى العضو إعداد المصادقة متعددة العوامل قبل القبول. استخدم الدعوة الحالية ولا ترسل دعوة جديدة.",
  "tenant.workspaceAccess.error":
    "تعذر التحقق من الوصول. أعد التحميل للاطلاع على أحدث حالة، ثم عالج متطلب الهوية أو الخدمة قبل طلب المزامنة مجددًا.",
  "tenant.workspaceAccess.disabled":
    "ربط الحسابات غير مفعّل. تبقى حسابات مساحة التذاكر الحالية مُدارة بشكل مستقل.",
  "tenant.workspaceAccess.enable": "تفعيل ربط الحسابات",
  "tenant.workspaceAccess.enableDetail":
    "يفعّل الربط للأعضاء أدناه الذين قبلوا الدعوة وللدعوات المقبولة مستقبلًا. يحصل المالكون والمسؤولون على دورَي المسؤول والوكيل في مساحة تذاكر WasalX، ويحصل المشرفون والوكلاء على دور الوكيل. لا يحصل المدققون على وصول موظفين إلى مساحة التذاكر. تُطبّق تغييرات الأدوار والتعليق والإزالة على الحسابات المرتبطة وتُلغي جلساتها. تُحفظ صلاحيات فرق الدعم، ويجب مراجعتها في إعدادات التذاكر. يتطلب تطابق البريد مع حساب قائم تأكيد ربطه صراحةً.",
  "tenant.workspaceAccess.former": "عضو سابق في الفريق",
  "tenant.workspaceAccess.revoked":
    "العضوية غير نشطة ويُرفض الوصول المرتبط بمساحة العمل. ما زالت تغييرات الحساب والجلسات المعلقة تحتاج إلى تأكيد. تُدار الحسابات غير المرتبطة بشكل مستقل.",
  "tenant.workspaceAccess.review": "مراجعة ربط الحساب",
  "tenant.workspaceAccess.adoptDetail":
    "أكد أن الحساب القائم يخص الشخص نفسه. يربطه الإجراء بهوية الدخول التي قبلت الدعوة ويطبّق دور العضوية، مع حفظ صلاحيات الفرق الحالية. يمنع الربط وجود هوية أخرى مرتبطة أو تطابق بريد غير واضح.",
  "tenant.workspaceAccess.account": "الحساب القائم في مساحة التذاكر",
  "tenant.workspaceAccess.select": "اختر حسابًا",
  "tenant.workspaceAccess.prerequisite":
    "ما متطلب الهوية أو الخدمة الذي تمت معالجته؟",
  "tenant.workspaceAccess.noSecrets":
    "صف التغيير دون كلمات مرور أو رموز أو تفاصيل مصادقة خاصة.",
  "tenant.workspaceAccess.confirm":
    "راجعت الشخص والدور والوصول الحالي وأؤكد هذا الإجراء.",
  "tenant.workspaceAccess.apply": "تطبيق الإجراء بعد المراجعة",
  "tenant.workspaceAccess.state.PENDING": "مزامنة الحساب معلّقة",
  "tenant.workspaceAccess.state.READY":
    "طُبق آخر تغيير للحساب من WasalX — يجري التحقّق من الوصول الحالي للتذاكر بشكل منفصل",
  "tenant.workspaceAccess.state.ADOPTION_REQUIRED":
    "يوجد حساب قائم — تلزم مراجعة المالك",
  "tenant.workspaceAccess.state.CONFLICT":
    "تعارض في الهوية — عالج الربط القائم قبل المزامنة",
  "tenant.workspaceAccess.state.PROTECTED":
    "حساب بصلاحيات خاصة محمي — يُدار بشكل مستقل",
  "tenant.workspaceAccess.state.UNAVAILABLE":
    "المزامنة غير مؤكدة — تحقق من جاهزية الخدمة",
  "tenant.workspaceAccess.enabled":
    "تم تفعيل ربط الحسابات. تتم مزامنة الأعضاء المقبولين تلقائيًا، وتتحدث هذه القائمة عند التحقق من كل حساب.",
  "tenant.workspaceAccess.requested":
    "تم طلب تغيير الحساب. تعمل المزامنة تلقائيًا، وتتحدث الحالة أدناه عند تأكيدها.",
  "tenant.workspaceAccess.unavailable":
    "يتطلب ربط الحسابات خدمة مساحة التذاكر المُدارة، وهي غير متصلة في هذه البيئة.",
  "tenant.workspaceAccess.ownerOnly":
    "يمكن لمالك مساحة العمل فقط تفعيل ربط الحسابات.",
  "tenant.workspaceAccess.empty":
    "لا يوجد أعضاء مقبولون بانتظار حساب في مساحة التذاكر.",
  "tenant.workspaceAccess.noCandidates":
    "لا يوجد حساب حالي في مساحة التذاكر يمكن ربطه بهذا العضو. تحقق من الحساب في مساحة التذاكر ثم أعد التحميل.",
  "tenant.workspaceAccess.loadMore": "تحميل المزيد من الحسابات",
  "tenant.workspaceAccess.loadMoreCandidates":
    "تحميل المزيد من الحسابات المرشّحة",
  "tenant.metaTemplates.notice.superseded":
    "تجاوز تحديث أحدث طلب الإنهاء السابق. راجع التجهيز الحالي؛ لم يُنهه ذلك الطلب.",
  "tenant.metaTemplates.finishCancel": "إكمال طلب الإنهاء الأصلي",
  "tenant.metaTemplates.closeHelp":
    "إنهاء التجهيز المحسوم لا يزيل القوالب التي نُسخت بالفعل. لا يمكن إنهاء النسخ الأصلي غير المحسوم أو تكراره.",
  "tenant.metaTemplates.title": "قوالب الرسائل",
  "tenant.metaTemplates.description":
    "قارن القوالب وجهّزها لحساب Meta آخر متصل.",
  "tenant.metaTemplates.open": "مراجعة القوالب",
  "tenant.metaTemplates.hide": "إخفاء مراجعة القوالب",
  "tenant.metaTemplates.boundary":
    "تجهيز القوالب لا ينقل رقمك ولا يبدأ المراسلة. نقل الرقم يتطلب مراجعة منفصلة.",
  "tenant.metaTemplates.readOnly":
    "يمكنك مراجعة حالة القوالب. إجراء التغييرات يتطلب مالك مساحة العمل أو أحد مسؤوليها.",
  "tenant.metaTemplates.loading": "جارٍ تحميل القوالب…",
  "tenant.metaTemplates.refresh": "تحديث الحالة",
  "tenant.metaTemplates.source": "الاتصال المصدر",
  "tenant.metaTemplates.target": "الاتصال المستهدف",
  "tenant.metaTemplates.chooseTarget": "اختر اتصالاً مستهدفاً",
  "tenant.metaTemplates.unnamed": "اتصال بلا اسم",
  "tenant.metaTemplates.prepare": "تجهيز المقارنة",
  "tenant.metaTemplates.noTargets":
    "لا توجد اتصالات مستهدفة مؤهلة. راجع صلاحية الوصول إلى الحساب قبل تجهيز القوالب.",
  "tenant.metaTemplates.unavailable": "لا يتوفر تجهيز جديد لهذا الاتصال حالياً.",
  "tenant.metaTemplates.pending":
    "تم الاحتفاظ بالطلب الأصلي. راجع حالته قبل المتابعة. لا تُكرر طلبات النسخ.",
  "tenant.metaTemplates.resolve": "التحقق من الطلب المعلّق",
  "tenant.metaTemplates.observed": "آخر فحص للقوالب:",
  "tenant.metaTemplates.templates": "القوالب المراد تجهيزها",
  "tenant.metaTemplates.selectionHelp":
    "اختر ما يصل إلى ٥٠٠ قالب مؤهل. لا يمكن هنا استبدال المحتوى الموجود أو الخيارات غير المتاحة.",
  "tenant.metaTemplates.noTemplates": "لا توجد قوالب متاحة في هذا الفحص.",
  "tenant.metaTemplates.observe": "فحص القوالب",
  "tenant.metaTemplates.reconcile": "فحص الجاهزية",
  "tenant.metaTemplates.reviewCopy": "مراجعة القوالب المحددة",
  "tenant.metaTemplates.confirmCopy": "نسخ القوالب المحددة",
  "tenant.metaTemplates.cancelPlan": "إنهاء التجهيز",
  "tenant.metaTemplates.back": "العودة إلى المراجعة",
  "tenant.metaTemplates.confirmTitle": "هل تريد نسخ هذه القوالب؟",
  "tenant.metaTemplates.confirmBody":
    "سينسخ هذا الإجراء القوالب المحددة فقط إلى الحساب المستهدف. قد تبقى تغييرات الحساب محجوزة إلى أن تُعرف نتيجة الطلب الأصلي.",
  "tenant.metaTemplates.error.permission":
    "تغيّرت صلاحيتك أو مساحة العمل. سجّل الدخول بالحساب الأصلي ثم حدّث الحالة لمراجعة الطلب المحفوظ.",
  "tenant.metaTemplates.error.load":
    "تعذّر تأكيد النتيجة الحالية. حدّث الحالة؛ أي طلب أصلي يبقى محفوظاً.",
  "tenant.metaTemplates.error.storage":
    "تعذّر على المتصفح حفظ الطلب الأصلي بأمان. التغييرات غير متاحة؛ راجع تخزين المتصفح قبل المتابعة.",
  "tenant.metaTemplates.error.unsupported":
    "تجهيز القوالب غير متاح في هذه البيئة.",
  "tenant.metaTemplates.error.expired":
    "انتهت صلاحية هذه المقارنة. حدّث الحالة وافحص القوالب قبل النسخ.",
  "tenant.metaTemplates.notice.noEffect":
    "لم يُقبل الطلب الأصلي للتنفيذ. لم يبدأ ذلك الطلب أي إجراء لدى المزوّد.",
  "tenant.metaTemplates.notice.settled":
    "أصبحت للطلب الأصلي نتيجة مؤكدة. راجع حالة القوالب الحالية أدناه.",
  "tenant.metaTemplates.state.PENDING": "فحص القوالب معلّق",
  "tenant.metaTemplates.state.REVIEW": "مقارنة القوالب متاحة",
  "tenant.metaTemplates.state.COPYING": "نسخ القوالب قيد التنفيذ",
  "tenant.metaTemplates.state.PARTIAL": "نُسخ جزء فقط من الدفعة المحددة",
  "tenant.metaTemplates.state.OUTCOME_UNKNOWN": "نتيجة النسخ الأصلي غير محسومة",
  "tenant.metaTemplates.state.READY": "القوالب جاهزة لمراجعة نقل منفصلة",
  "tenant.metaTemplates.state.HELD": "تجهيز القوالب يحتاج إلى مراجعة",
  "tenant.metaTemplates.state.CANCELLED": "تم إنهاء التجهيز",
  "tenant.metaTemplates.compatibility.EQUIVALENT": "يوجد محتوى مطابق بالفعل",
  "tenant.metaTemplates.compatibility.MISSING": "غير موجود في الحساب المستهدف",
  "tenant.metaTemplates.compatibility.DIFFERENT": "الاسم نفسه بمحتوى مختلف",
  "tenant.metaTemplates.compatibility.UNSUPPORTED": "هذا القالب غير مدعوم",
  "tenant.metaTemplates.compatibility.UNAVAILABLE": "تفاصيل القالب غير متاحة",
  "tenant.metaTemplates.copyOutcome.ATTEMPTED":
    "جرت محاولة النسخ الأصلي. قراءة القوالب لا تؤكد نتيجة تلك المحاولة.",
  "tenant.metaTemplates.copyOutcome.UNKNOWN":
    "نتيجة النسخ الأصلي غير معروفة. لا يمكن تكراره أو حسم نتيجته بمجرد تطابق القوالب.",
  "tenant.metaTemplates.copyOutcome.SUCCEEDED":
    "اكتمل النسخ الأصلي. تُفحص جاهزية القوالب الحالية بشكل منفصل.",
  "tenant.metaTemplates.copyOutcome.REJECTED":
    "رُفض النسخ الأصلي. راجع حالته قبل أي تجهيز منفصل.",
  "tenant.metaTemplates.reason.CURRENT_PERMISSION_REQUIRED":
    "يلزم وصول حالي لمالك مساحة العمل أو أحد مسؤوليها.",
  "tenant.metaTemplates.reason.BINDING_CHANGED":
    "تغيّر الاتصال. راجع صلاحية الوصول الحالية إلى الحساب.",
  "tenant.metaTemplates.reason.ACCOUNT_ACCESS_UNVERIFIED":
    "لم تُتحقق صلاحية الوصول إلى الحساب.",
  "tenant.metaTemplates.reason.SAME_BUSINESS_UNVERIFIED":
    "لم يُتحقق من أهلية الحسابين لهذا التجهيز.",
  "tenant.metaTemplates.reason.INVENTORY_INCOMPLETE":
    "قائمة القوالب غير مكتملة؛ النسخ غير متاح.",
  "tenant.metaTemplates.reason.DEPENDENCIES_CHANGED":
    "تغيّرت تفاصيل مطلوبة للحساب. افحص القوالب مجددًا.",
  "tenant.metaTemplates.reason.UNSUPPORTED_TEMPLATE":
    "لا يمكن تجهيز بعض القوالب هنا.",
  "tenant.metaTemplates.reason.TARGET_CONTENT_CHANGED":
    "تغيّر محتوى قالب في الحساب المستهدف. راجع المقارنة الجديدة.",
  "tenant.metaTemplates.reason.TARGET_NOT_APPROVED":
    "قوالب الحساب المستهدف غير معتمدة للاستخدام.",
  "tenant.metaTemplates.reason.COPY_PARTIAL":
    "اكتملت الدفعة الأصلية جزئياً فقط. لا تكررها كدفعة أصغر.",
  "tenant.metaTemplates.reason.COPY_OUTCOME_UNRESOLVED":
    "لا تزال نتيجة النسخ الأصلي غير محسومة.",
  "tenant.metaTemplates.reason.SIGNED_TEMPLATE_CHANGE":
    "أبلغت Meta عن تغيّر قالب. يلزم فحص جديد ومكتمل للقوالب.",
  "tenant.metaTemplates.reason.RUNTIME_UNQUALIFIED":
    "هذه البيئة غير جاهزة لتجهيز القوالب.",
  "tenant.metaTemplates.reason.PROVIDER_READ_UNAVAILABLE":
    "تعذّر التحقق من تفاصيل القوالب الحالية.",

  "tenant.metaSignup.addAccess.purposeLabel": "كيف تريد ربط هذا الرقم؟",
  "tenant.metaSignup.addAccess.purpose.NEW_NUMBER":
    "إعداد رقم جديد في Cloud API أو رقم مؤهل من تطبيق واتساب للأعمال",
  "tenant.metaSignup.addAccess.purpose.ADD_ACCESS":
    "إضافة وصول إلى رقم مسجل في Cloud API",
  "tenant.metaSignup.addAccess.title": "إضافة وصول إلى رقم موجود",
  "tenant.metaSignup.addAccess.body":
    "اختر رقماً مسجلاً في Cloud API ومصرحاً لك بإدارته. يحفظ WasalX الوصول ويبقي الاتصال متوقفاً مؤقتاً. لا تنقل هذه الخطوة الرقم ولا تبدأ المراسلة.",
  "tenant.metaSignup.addAccess.billing":
    "الفوترة بإدارة العميل هي الخيار المحدد. ما زالت ملكية الحساب الحالية والجهة الدافعة الفعلية وطريقة الدفع بحاجة إلى تحقق منفصل.",
  "tenant.metaSignup.addAccess.prepare": "تجهيز إعداد الوصول",
  "tenant.metaSignup.addAccess.choose": "مراجعة الحساب والرقم المسجلين",
  "tenant.metaSignup.addAccess.select":
    "حفظ الوصول والإبقاء على الإيقاف المؤقت",
  "tenant.metaSignup.addAccess.reviewExisting":
    "مراجعة الاتصال الموجود: {name}",
  "tenant.metaSignup.addAccess.next":
    "راجع الاتصال المحفوظ. يحتاج إعداد التوجيه والدفع إلى مراجعة منفصلة قبل التفعيل. حفظ الوصول لا يفعّل أي سير عمل.",
  "tenant.metaSignup.addAccess.status.SELECTION_REQUIRED":
    "تم التحقق من الوصول. اختر الحساب والرقم المسجلين لحفظهما.",
  "tenant.metaSignup.addAccess.status.PROVISIONING":
    "جارٍ حفظ الوصول. يبقى الاتصال متوقفاً مؤقتاً…",
  "tenant.metaSignup.addAccess.status.COMPLETED":
    "تم حفظ الوصول والاتصال متوقف مؤقتاً. لم يتم التحقق من جاهزية المراسلة أو تحديثات الرسائل أو الدفع.",
  "tenant.metaSignup.addAccess.status.UNCONFIRMED":
    "لا توجد نتيجة مؤكدة لحفظ الوصول مع الإيقاف المؤقت. تحقق من الحالة المحفوظة قبل إجراء تغيير آخر.",
  "tenant.metaSignup.reason.META_SIGNUP_ADD_ACCESS_ACTIVATION_REQUIRED":
    "هذا الاتصال محفوظ ومتوقف مؤقتاً. راجع إعداد التوجيه والدفع بشكل منفصل قبل التفعيل.",
  "tenant.metaSignup.reason.META_SIGNUP_ADD_ACCESS_STAGE_CHANGED":
    "تغيّر هذا الإعداد المحفوظ. راجع الاتصال الحالي. لا يمكن متابعة الإعداد أو إلغاؤه في هذه الحالة.",
  "tenant.connection.accountPreview.title": "مراجعة تغييرات الحساب",
  "tenant.connection.accountPreview.body":
    "راجع الاتصالات وسير العمل التي قد تتأثر بتغيير مسؤولية الدفع أو عملة الفوترة.",
  "tenant.connection.accountPreview.boundary":
    "لا يغيّر إعداد هذه المعاينة أو تحديثها المزوّد الحالي أو الرقم أو إعداد الدفع. تظهر إجراءات تغيير الحساب المتاحة بشكل منفصل أدناه.",
  "tenant.connection.accountPreview.loading": "جارٍ تحميل معاينة الحساب…",
  "tenant.connection.accountPreview.empty": "اختر الإعداد الذي تريد مراجعته.",
  "tenant.connection.accountPreview.enrollFirst":
    "تحقق من هذا الاتصال وحدد مسؤولية الدفع الحالية قبل طلب معاينة الحساب.",
  "tenant.connection.accountPreview.state.PENDING": "جارٍ التحقق من الحساب…",
  "tenant.connection.accountPreview.state.PREVIEW":
    "راجع بيانات الحساب المرصودة قبل طلب تغيير الحساب بشكل منفصل.",
  "tenant.connection.accountPreview.state.BLOCKED":
    "حُفظت المعاينة. المتطلبات أدناه ما زالت بحاجة إلى التحقق.",
  "tenant.connection.accountPreview.state.EXPIRED":
    "انتهت صلاحية المعاينة. تحقق من الحساب مجددًا قبل الاعتماد على بياناتها.",
  "tenant.connection.accountPreview.state.CANCELLED":
    "أُغلقت المعاينة. لم تتغير إعداداتك الحالية.",
  "tenant.connection.accountPreview.current": "الإعداد الحالي المعلن",
  "tenant.connection.accountPreview.requested": "الإعداد المطلوب",
  "tenant.connection.accountPreview.actualPayer": "الجهة الدافعة الفعلية",
  "tenant.connection.accountPreview.unknown": "لم يُتحقق منه",
  "tenant.connection.accountPreview.mode.CUSTOMER": "يتولى العميل فوترة Meta",
  "tenant.connection.accountPreview.mode.WASALX_MANAGED":
    "تتولى WasalX الفوترة",
  "tenant.connection.accountPreview.mode.UNSELECTED": "لم تُحدد مسؤولية الدفع",
  "tenant.connection.accountPreview.affected":
    "الاتصالات المشمولة في هذه المعاينة",
  "tenant.connection.accountPreview.unavailableConnection":
    "اتصال لم يعد متاحاً",
  "tenant.connection.accountPreview.inventory.COMPLETE":
    "قُرئت قائمة أرقام الحساب.",
  "tenant.connection.accountPreview.inventory.INCOMPLETE":
    "تعذر التحقق من قائمة أرقام الحساب كاملة.",
  "tenant.connection.accountPreview.inventory.UNAVAILABLE":
    "قائمة أرقام الحساب غير متاحة.",
  "tenant.connection.accountPreview.externalCount":
    "الأرقام خارج ارتباطات الحساب المتحقق منها في مساحة العمل: {count}.",
  "tenant.connection.accountPreview.sourceTemplates":
    "القوالب المقروءة من هذا الحساب",
  "tenant.connection.accountPreview.affectedFlows":
    "إصدارات سير العمل التي تستخدم قوالب أو نماذج",
  "tenant.connection.accountPreview.compatibilityNotAssessed":
    "ما زال توافق القوالب وسير العمل بحاجة إلى المراجعة.",
  "tenant.connection.accountPreview.prerequisites": "ما يزال بحاجة إلى التحقق",
  "tenant.connection.accountPreview.snapshot":
    "تعرض هذه البيانات الملاحظة المحفوظة. تغيير الحساب يتطلب تحققاً حديثاً وتأكيداً منفصلاً قبل أي إجراء لدى مزوّد الخدمة.",
  "tenant.connection.accountPreview.refresh": "التحقق من الحساب مجددًا",
  "tenant.connection.accountPreview.cancel": "إغلاق المعاينة",
  "tenant.connection.accountPreview.payer": "من سيتولى فوترة Meta؟",
  "tenant.connection.accountPreview.currency": "عملة الفوترة المطلوبة",
  "tenant.connection.accountPreview.currencyHelp":
    "أدخل رمز عملة من ثلاثة أحرف، مثل SAR أو USD. ما زال توفرها لهذا الحساب لدى Meta بحاجة إلى التحقق.",
  "tenant.connection.accountPreview.prepare": "إعداد المعاينة",
  "tenant.connection.accountPreview.recover":
    "تحقق من الحالة المحفوظة قبل إرسال طلب آخر.",
  "tenant.connection.accountPreview.checkStatus": "التحقق من الحالة المحفوظة",
  "tenant.connection.accountPreview.reason.CURRENCY_UNKNOWN":
    "تعذرت قراءة عملة الحساب الحالية.",
  "tenant.connection.accountPreview.reason.SAME_CURRENCY_TRANSITION_UNSUPPORTED":
    "يتطلب مسار تغيير العملة هذا عملة مختلفة. تغيير الجهة الدافعة فقط يحتاج إلى مسار مدعوم منفصل.",
  "tenant.connection.accountPreview.reason.ACCOUNT_VARIANT_UNVERIFIED":
    "لم يُتحقق من أهلية نوع الحساب لهذا التغيير.",
  "tenant.connection.accountPreview.reason.COEXISTENCE_UNSUPPORTED":
    "مسار تغيير العملة هذا لا يدعم الأرقام المتصلة بتطبيق واتساب للأعمال.",
  "tenant.connection.accountPreview.reason.AUTHORIZED_AGENT_UNSUPPORTED":
    "مسار تغيير العملة هذا لا يدعم حسابات الوكلاء المعتمدين.",
  "tenant.connection.accountPreview.reason.ADMIN_AUTHORITY_UNVERIFIED":
    "لم يُتحقق من صلاحية مسؤول حساب Meta المطلوبة.",
  "tenant.connection.accountPreview.reason.PROVIDER_VERSION_UNQUALIFIED":
    "ما زال إصدار واجهة Meta المستخدم بحاجة إلى التأهيل لهذا التغيير.",
  "tenant.connection.accountPreview.reason.PHONE_SCOPE_INCOMPLETE":
    "يجب التحقق من القائمة الكاملة للأرقام المتأثرة.",
  "tenant.connection.accountPreview.reason.EXTERNAL_PHONE_IMPACT":
    "يشمل هذا الحساب أرقاماً خارج اتصالات مساحة العمل المتحقق منها. يلزم مراجعة تأثير التغيير عليها.",
  "tenant.connection.accountPreview.reason.LOCAL_SCOPE_CHANGED":
    "تغير ارتباط اتصال واحد أو أكثر. حدّث التحقق منها ثم أعد المعاينة.",
  "tenant.connection.accountPreview.reason.TEMPLATE_INVENTORY_INCOMPLETE":
    "لم يُتحقق من توفر القوالب وتوافق سير العمل.",
  "tenant.connection.accountPreview.reason.MANAGED_ARRANGEMENT_UNAVAILABLE":
    "الفوترة التي تديرها WasalX غير متاحة لهذا الحساب بعد.",
  "tenant.connection.accountPreview.reason.MANAGED_ARRANGEMENT_STALE":
    "يحتاج ترتيب الفوترة المعتمد لدى WasalX إلى تحقق جديد.",
  "tenant.connection.accountPreview.reason.PROVIDER_READ_UNAVAILABLE":
    "بيانات حساب Meta غير متاحة حالياً.",
  "tenant.connection.accountPreview.reason.CURRENT_BINDING_CHANGED":
    "لم يعد حساب هذا الاتصال أو بيانات اعتماده المتحقق منها حديثاً. تحقق من الاتصال قبل المحاولة مجددًا.",
  "tenant.connection.paymentPolicy.storage":
    "تعذّر حفظ طلب الدفع المعلّق بأمان في علامة التبويب هذه. أعد إتاحة تخزين المتصفح وافتح هذا الاتصال مجددًا قبل المتابعة.",
  "tenant.connection.paymentPolicy.value.marketing": "تسويق",
  "tenant.connection.paymentPolicy.value.utility": "خدمية",
  "tenant.connection.paymentPolicy.value.authentication": "مصادقة",
  "tenant.connection.paymentPolicy.value.service": "خدمة",
  "tenant.connection.paymentPolicy.value.regular": "اعتيادي",
  "tenant.connection.paymentPolicy.value.free_customer_service":
    "خدمة عملاء مجانية",
  "tenant.connection.paymentPolicy.value.free_entry_point": "نقطة دخول مجانية",
  "tenant.connection.paymentPolicy.value.ORDINARY": "قياسي",
  "tenant.connection.paymentPolicy.value.AUTHENTICATION_INTERNATIONAL":
    "مصادقة دولية",
  "tenant.connection.paymentPolicy.rates": "أسعار العميل (اختياري)",
  "tenant.connection.paymentPolicy.noRates": "حفظ الطلب دون الموافقة على أسعار",
  "tenant.connection.paymentPolicy.moreRates": "مزيد من الأسعار المتاحة",
  "tenant.connection.paymentPolicy.firstRates": "أول الأسعار المتاحة",
  "tenant.connection.paymentPolicy.ratePeriod": "فترة السريان",
  "tenant.connection.paymentPolicy.precision": "المنازل العشرية للعملة",
  "tenant.connection.paymentPolicy.periodRounding":
    "التقريب في نهاية شهر الحساب",
  "tenant.connection.paymentPolicy.lineRounding": "التقريب لكل رسالة",
  "tenant.connection.paymentPolicy.deliveredUnit":
    "ينطبق سعر الوحدة على رسالة واحدة مسلّمة عبر Cloud API تطابق جميع الشروط المدرجة.",
  "tenant.connection.paymentPolicy.developmentRates":
    "تنطبق هذه الأسعار على أدلة بيئة التطوير فقط، ولا تثبت وجود تمويل فعلي.",
  "tenant.connection.paymentPolicy.rateTable": "الأسعار والشروط المحددة",
  "tenant.connection.paymentPolicy.acceptRates":
    "راجعت هذه الأسعار وفترة سريانها وشروط الدفع وأوافق عليها.",
  "tenant.connection.paymentPolicy.yes": "نعم",
  "tenant.connection.paymentPolicy.no": "لا",
  "tenant.connection.paymentPolicy.rate.category": "الفئة",
  "tenant.connection.paymentPolicy.rate.pricingType": "نوع التسعير",
  "tenant.connection.paymentPolicy.rate.billable": "قابلة للفوترة",
  "tenant.connection.paymentPolicy.rate.schedule": "جدول التسعير",
  "tenant.connection.paymentPolicy.rate.market": "السوق",
  "tenant.connection.paymentPolicy.rate.tier": "الشريحة",
  "tenant.connection.paymentPolicy.rate.unitPrice": "سعر الوحدة",
  "tenant.connection.paymentPolicy.managedChoice": "خيار دفع مُدار معتمد",
  "tenant.connection.paymentPolicy.chooseManaged": "اختر خيارًا معتمدًا",
  "tenant.connection.paymentPolicy.partnerChoice": "ترتيب مع شريك معتمد",
  "tenant.connection.paymentPolicy.ownChoice": "ترتيب تمويل WasalX",
  "tenant.connection.paymentPolicy.reviewTerms": "مراجعة شروط الدفع",
  "tenant.connection.paymentPolicy.acceptTerms":
    "راجعت شروط الدفع هذه وأوافق عليها.",
  "tenant.connection.paymentPolicy.managedHeld":
    "اختيار هذا الخيار يسجّل طلبك. تبقى المراسلة معلّقة حتى يتم التحقق من التمويل بشكل منفصل.",

  "tenant.connection.paymentPolicy.title": "مسؤولية الدفع",
  "tenant.connection.paymentPolicy.body":
    "حدد من سيتولى ترتيب الدفع لدى Meta. هذا التصريح لا يتحقق من هوية الدافع أو بطاقة الدفع.",
  "tenant.connection.paymentPolicy.customer":
    "ستتولى مؤسستنا ترتيب الدفع مباشرةً لدى Meta.",
  "tenant.connection.paymentPolicy.select": "حفظ مسؤولية الدفع",
  "tenant.connection.paymentPolicy.managed":
    "لا يتوفر خيار دفع مُدار معتمد لهذا الحساب. يلزم ترتيب تمويل منفصل.",
  "tenant.connection.paymentPolicy.ready":
    "تم تسجيل مسؤولية الدفع، ويسمح التحقق الحالي من صلاحية الوصول إلى الحساب والتمويل بالإرسال.",
  "tenant.connection.paymentPolicy.held":
    "تم تسجيل المسؤولية. الإرسال موقوف حتى التحقق من صلاحية الوصول وإعداد الدفع الحاليين.",
  "tenant.connection.paymentPolicy.legacy":
    "لم تُسجل مسؤولية دفع هنا. تستمر الاتصالات الحالية غير المسجلة وفق سلوكها الحالي.",
  "tenant.connection.payment.title": "إعداد الدفع في Meta",
  "tenant.connection.payment.body":
    "تحقّق مما إذا كانت Meta تعرض طريقة دفع لهذا الحساب. هذا التحقّق لا يغيّر الإعدادات.",
  "tenant.connection.payment.check": "التحقّق من إعداد الدفع",
  "tenant.connection.payment.checking": "جارٍ التحقّق من إعداد الدفع…",
  "tenant.connection.payment.loading": "جارٍ تحميل آخر تحقّق…",
  "tenant.connection.payment.present": "تعرض Meta طريقة دفع لهذا الحساب.",
  "tenant.connection.payment.none": "لا تعرض Meta طريقة دفع لهذا الحساب.",
  "tenant.connection.payment.unavailable":
    "تعذّر التحقّق من إعداد الدفع. أعد المحاولة عندما يكون الاتصال متاحًا.",
  "tenant.connection.payment.held":
    "يجب التحقّق من صلاحية الوصول الحالية للاتصال قبل التحقّق من إعداد الدفع.",
  "tenant.connection.payment.empty": "لم يُسجَّل أي تحقّق من إعداد الدفع بعد.",
  "tenant.connection.payment.ownerReported":
    "تعرض Meta ملف أعمال مالكًا للحساب.",
  "tenant.connection.payment.checkedAt": "آخر ملاحظة:",
  "tenant.connection.payment.limits":
    "هذا لا يثبت هوية الدافع أو بطاقة الدفع أو ملكية العميل. يمكنك إدارة إعدادات الدفع في Meta.",
  "tenant.connection.payment.error":
    "تعذّر تحميل التحقّق أو طلبه. أعد المحاولة لقراءة آخر حالة.",
  "tenant.metaRouting.title": "توجيه تطبيقات Meta",
  "tenant.metaRouting.intro":
    "راجع مشاركة هذا الاتصال مع التطبيقات الأخرى على Meta.",
  "tenant.metaRouting.loading": "جارٍ تحميل تفاصيل التوجيه…",
  "tenant.metaRouting.declarationUnknown":
    "نتيجة الحفظ غير مؤكدة. حدّث حالة المشاركة قبل تغييرها.",
  "tenant.metaRouting.readiness.OBSERVED_AWAITING_THREAD":
    "تمت مراجعة إعداد التوجيه؛ ويظل التحكم الحالي بكل محادثة مطلوباً.",
  "tenant.metaRouting.readiness.PRIMARY_DELIVERY":
    "تتوفر الردود بعد التحقق من رسالة واردة. لا يُمنح التحكم الخارجي بالمحادثة.",
  "tenant.metaRouting.readiness.LEGACY_COMPATIBILITY":
    "تم الإبقاء على سلوك الاتصال الحالي. لم يتم التحقق من تحكم التطبيقات الخارجية.",
  "tenant.metaRouting.readiness.REVIEW_REQUIRED":
    "يجب أن يراجع المشغّل إعداد التوجيه قبل إتاحة التحكم الخارجي.",
  "tenant.metaRouting.declared": "تم طلب المشاركة.",
  "tenant.metaRouting.notDeclared": "لم تُطلب المشاركة بعد.",
  "tenant.metaRouting.hold":
    "عندما يكون التحكم الخارجي غير مؤكد، يعلّق WasalX الإجراءات المتأثرة ولا يستحوذ على التحكم تلقائياً.",
  "tenant.metaRouting.review": "مراجعة الإعداد",
  "tenant.metaRouting.revoked": "تم سحب المراجعة",
  "tenant.metaRouting.current": "تطابق إعداد الاتصال الحالي",
  "tenant.metaRouting.superseded": "تغيّر إعداد الاتصال؛ تلزم مراجعته",
  "tenant.metaRouting.observedAt": "وقت الملاحظة",
  "tenant.metaRouting.provenance": "مصدر الدليل",
  "tenant.metaRouting.mode.LIVE": "ملاحظة من مزوّد الخدمة",
  "tenant.metaRouting.mode.SIMULATED":
    "ملاحظة من مزوّد محاكى — ليست دليلاً فعلياً",
  "tenant.metaRouting.roles": "أدوار التطبيق المضبوطة",
  "tenant.metaRouting.none": "غير متاح",
  "tenant.metaRouting.noReview": "لا تتوفر ملاحظة من المشغّل.",
  "tenant.metaRouting.proofBoundary":
    "يسجّل هذا طلب المشاركة وملاحظة المشغّل، ولا يمثّل تحققاً مستمراً من إعداد Meta أو إثباتاً لملكية الحساب أو الدفع.",
  "tenant.metaRouting.declare": "طلب المشاركة في التوجيه",
  "tenant.metaRouting.refresh": "تحديث حالة التوجيه",
  "tenant.metaRouting.inspect": "تحكم تطبيقات Meta",
  "tenant.metaRouting.threadTitle": "التحكم بمحادثة Meta",
  "tenant.metaRouting.close": "إغلاق",
  "tenant.metaRouting.cancel": "إلغاء",
  "tenant.metaRouting.noninterference":
    "تغيّر هذه الإجراءات تحكم التطبيقات الخارجية لدى Meta. ويظل وضع البوت وإسناد الموظف وحالة الإيقاف في WasalX مستقلّة.",
  "tenant.metaRouting.storageUnavailable":
    "لا يستطيع هذا المتصفح حفظ سجل الإجراء. تم حظر الإرسال؛ أبقِ هذه النافذة مفتوحة وحدّث الحالة.",
  "tenant.metaRouting.outcomeHold":
    "لم تُحسم نتيجة إجراء سابق. عُلّقت الإجراءات الجديدة. يتحقق التحديث من النتيجة الأصلية دون إعادة الإرسال.",
  "tenant.metaRouting.snapshot":
    "تعكس الإجراءات المتاحة آخر قراءة. تُراجع الصلاحيات والتحكم وحالة الاتصال مجددًا عند التأكيد.",
  "tenant.metaRouting.noActions": "لا توجد إجراءات تحكم خارجي مسجّلة.",
  "tenant.metaRouting.confirm": "تأكيد: {action}",
  "tenant.metaRouting.effect":
    "يرسل هذا طلب تحكم إلى Meta للمحادثة المعروضة. تحقّق من الإجراء والوجهة قبل الإرسال.",
  "tenant.metaRouting.target": "دور التطبيق المستلم",
  "tenant.metaRouting.defaultTarget": "وجهة Meta الافتراضية",
  "tenant.metaRouting.chooseTarget": "اختر وجهة",
  "tenant.metaRouting.confirmAction": "إرسال طلب التحكم",
  "tenant.metaRouting.claim.OWN": "يتحكم هذا التطبيق حالياً بالمحادثة.",
  "tenant.metaRouting.claim.PRIMARY_DELIVERY":
    "تسمح رسالة واردة موثقة بالرد خلال نافذة خدمة العميل. لا يُمنح التحكم الخارجي بالمحادثة.",
  "tenant.metaRouting.claim.STANDBY": "يتحكم تطبيق آخر بالمحادثة.",
  "tenant.metaRouting.claim.IDLE": "لا يوجد تحكم نشط مسجّل.",
  "tenant.metaRouting.claim.UNKNOWN": "التحكم الخارجي غير معروف.",
  "tenant.metaRouting.claim.HELD": "الإجراءات الخارجية معلّقة.",
  "tenant.metaRouting.claim.LEGACY_COMPATIBILITY":
    "تم الإبقاء على السلوك الحالي دون إثبات تحكم موثّق.",
  "tenant.metaRouting.action.take": "استلام التحكم",
  "tenant.metaRouting.action.pass": "تمرير التحكم",
  "tenant.metaRouting.action.release": "تحرير التحكم",
  "tenant.metaRouting.actionState.RUNNING": "قيد التنفيذ",
  "tenant.metaRouting.actionState.SUCCEEDED": "نجح الطلب",
  "tenant.metaRouting.actionState.FAILED": "فشل الطلب",
  "tenant.metaRouting.actionState.OUTCOME_UNKNOWN": "النتيجة غير مؤكدة",
  "tenant.metaRouting.role.ai_agent": "وكيل الذكاء الاصطناعي",
  "tenant.metaRouting.role.ctwa": "إعلانات النقر إلى واتساب",
  "tenant.metaRouting.role.customer_service": "خدمة العملاء",
  "tenant.metaRouting.role.escalation": "التصعيد",
  "tenant.metaRouting.role.marketing": "التسويق",
  "tenant.metaRouting.role.utility": "الخدمات",
  "cost.statement.title": "كشوف التكاليف المنشورة",
  "cost.statement.description":
    "تحفظ الكشوف أساس المستند المراجع والتعرفة المقبولة. وهي منفصلة عن التقديرات المبدئية ولا تثبت السداد.",
  "cost.statement.export": "تصدير سجل الكشوف",
  "cost.statement.empty": "لا توجد كشوف منشورة في هذه الفترة.",
  "cost.statement.history": "الإصدارات المنشورة، بما فيها الكشوف المستبدلة",
  "cost.statement.period": "فترة الكشف",
  "cost.statement.amount": "مبلغ الكشف",
  "cost.statement.superseded": "إصدار مستبدل",
  "cost.statement.current": "الإصدار الحالي",
  "cost.statement.details": "تفاصيل الكشف",
  "cost.statement.quantity": "عدد الرسائل المثبت: {count}",
  "cost.statement.quantityUnknown": "غير مثبت",
  "cost.statement.difference": "الفرق عن التقدير المبدئي",
  "cost.statement.estimate": "التقدير المبدئي عند النشر",
  "cost.statement.adjustments": "التعديلات المنشورة",
  "cost.statement.adjustmentAmount": "مبلغ دائن أو مدين",
  "cost.statement.adjustmentTreatment": "معالجته في هذا الكشف",
  "cost.statement.treatment.INCLUDED_IN_REPLACEMENT":
    "مشمول في إجمالي المستند البديل",
  "cost.statement.treatment.EXCLUDED_FROM_REPLACEMENT":
    "مطبق بصورة منفصلة على إجمالي المستند",
  "cost.statement.noAdjustments": "لا توجد تعديلات في هذا الإصدار المنشور.",
  "cost.statement.upstreamEvidence":
    "يشير إلى {count} من كشوف مقدم الخدمة كأدلة مساندة؛ ويتبع مبلغ العميل الشروط المقبولة.",
  "cost.statement.published": "نشر في {date}",
  "cost.statement.closeDetails": "إغلاق التفاصيل",
  "cost.statement.purpose.UPSTREAM_CHARGE": "كشف مقدم الخدمة الخارجي",
  "cost.statement.purpose.CUSTOMER_CHARGE": "كشف تعرفة العميل المقبولة",
  "cost.statement.coverage.ACCOUNT_PERIOD_SOURCE_CONFIRMED":
    "مستند فترة الحساب متحقق؛ قد لا يكون توزيع الرسائل معروفا",
  "cost.statement.coverage.SOURCE_CONFIRMED_ALLOCATION_UNKNOWN":
    "المستند متحقق؛ توزيع الرسائل غير محسوم",
  "cost.statement.coverage.MESSAGE_EFFECT_SOURCE_CONFIRMED":
    "المستند مرتبط بنتائج رسائل محددة",
  "cost.statement.coverage.HISTORICAL_MANAGED_TARIFF_CONFIRMED":
    "مشتق من الشروط المقبولة والرسائل التاريخية المحددة",
  "cost.statement.source.REFERENCED_UPSTREAM":
    "يشير إلى كشوف خارجية متحققة؛ دون ملف أصلي منفصل.",
  "cost.statement.source.RETAINED_RESTRICTED":
    "المستند الأصلي محفوظ بصلاحية وصول مقيدة للمشغل.",
  "cost.statement.source.PURGED":
    "أزيل المستند الأصلي من خلال إجراءات الاحتفاظ.",
  "cost.statement.source.UNAVAILABLE":
    "المستند الأصلي غير متاح. يظل السجل المنشور موثقا على نحو مستقل.",
  "cost.statement.manage": "مطابقة الكشوف ونشرها",
  "cost.statement.manageHelp":
    "احجز وصفا منظما، وأرفق مستنده الأصلي المحدد وراجعه، ثم عاين الأساس الكامل قبل النشر. هذه الإجراءات لا تحول أموالا.",
  "cost.statement.failed": "تعذر تحميل أدلة الكشف. أعد تحميل النطاق الحالي.",
  "cost.statement.invalidFile":
    "استخدم ملف JSON صالحًا لا يتجاوز 512 كيلوبايت ويطابق هذا الحساب والفترة المحددة.",
  "cost.statement.transferDone": "اكتمل طلب المستند. يجري تحديث حالته المسجلة.",
  "cost.statement.transferUnknown":
    "تعذر التحقق من المستند الأصلي أو فقدت الاستجابة. أعد تحميل حالته؛ يحتاج الرفع غير المحسوم إلى دليل نهائي مؤكد قبل الحذف أو النشر.",
  "cost.statement.reload": "إعادة تحميل أدلة الكشف",
  "cost.statement.reserve": "حجز وصف الكشف",
  "cost.statement.descriptionFile": "وصف الكشف المنظم (ملف JSON)",
  "cost.statement.sourceSummary":
    "إجمالي المراسلة الفرعي في الأصل: {amount} · {count} بنود منظمة",
  "cost.statement.derivedHelp":
    "يشتق هذا الإصدار رسوم العميل من التعرفة المقبولة المحددة ويشير إلى كشوف خارجية منشورة.",
  "cost.statement.retention": "الاحتفاظ المالي المعتمد",
  "cost.statement.retentionHelp":
    "استورد سياسة معتمدة مرتبطة بإصدار السياسة الحالي وشروط الحساب المقبولة. يجب ألا تتجاوز مدة احتفاظ المستند مدة احتفاظ السجل.",
  "cost.statement.retentionFile": "وصف الاحتفاظ المعتمد (ملف JSON)",
  "cost.statement.retentionDays":
    "الملفات الأصلية: {source} يوم · السجلات المختصرة: {record} يوم",
  "cost.statement.approveRetention": "تسجيل اعتماد الاحتفاظ المراجع",
  "cost.statement.version": "إصدار الكشف",
  "cost.statement.choose": "اختر إصدارا محفوظا",
  "cost.statement.review": "مراجعة المستند المحفوظ",
  "cost.statement.original":
    "الملف الأصلي المحدد كما استُلم (PDF أو CSV أو ملف JSON)",
  "cost.statement.downloadOriginal": "تنزيل المستند الأصلي المتحقق",
  "cost.statement.reviewFile": "نموذج المراجعة المكتمل (ملف JSON)",
  "cost.statement.reviewWorksheet": "تنزيل نموذج المراجعة",
  "cost.statement.reviewBound":
    "يطابق النموذج هذا الإصدار المحفوظ والأساس المنشور الحالي.",
  "cost.statement.reviewStale":
    "النموذج لإصدار مختلف أو متغير. نزل نموذجا جديدا.",
  "cost.statement.confirmReview":
    "راجعت المستند المحدد أو أساس التعرفة المقبولة، ونطاق بيانات الأشخاص، وكل تعديل سابق في النموذج المكتمل.",
  "cost.statement.recordReview": "تسجيل المراجعة المكتملة",
  "cost.statement.preview": "معاينة المطابقة",
  "cost.statement.unresolved": "تقييمات أو مصدر حركة غير محسوم: {count}",
  "cost.statement.publish": "نشر هذا الكشف المراجع",
  "cost.statement.recovery": "مراجعة المستند والخصوصية",
  "cost.statement.recoveryHelp":
    "استخدم دليلا نهائيا متحققا للتخزين أو قرار خصوصية مراجع. لا تكفي المهلة أو معاينة الكائن أو حذفه وحدها لحسم رفع غير محسوم. أكمل النموذج وسجل القرار، ثم أعد محاولة طلب الخصوصية القائم عند انطباق ذلك.",
  "cost.statement.recoveryFile": "نموذج القرار المكتمل (ملف JSON)",
  "cost.statement.recoveryWorksheet": "تنزيل نموذج القرار",
  "cost.statement.recordDisposition": "تسجيل نتيجة التخزين المتحققة",
  "cost.statement.privacyReview": "مراجعة خصوصية معلقة {count}",
  "cost.statement.recordPrivacyReview": "تسجيل قرار الخصوصية المراجع",
  "cost.statement.state.SOURCE_PENDING": "بانتظار المستند الأصلي",
  "cost.statement.state.SOURCE_READY": "جاهز للمراجعة",
  "cost.statement.state.REVIEWED": "تمت المراجعة",
  "cost.statement.state.PUBLISHED": "منشور",
  "cost.statement.state.REJECTED": "مرفوض",
  "cost.statement.state.EXPIRED": "منتهي الصلاحية",
  "cost.statement.sourceState.NONE": "يستخدم أدلة مرجعية",
  "cost.statement.sourceState.RESERVED": "يمكن رفع المستند الأصلي",
  "cost.statement.sourceState.UPLOADING": "رفع مقبول بانتظار نتيجته",
  "cost.statement.sourceState.READY": "المستند الأصلي المتحقق متاح",
  "cost.statement.sourceState.UNKNOWN": "نتيجة التخزين غير محسومة",
  "cost.statement.sourceState.PURGE_PENDING": "بانتظار التنظيف المؤكد",
  "cost.statement.sourceState.PURGED": "أزيل المستند الأصلي",
  "cost.statement.sourceState.REJECTED": "رفض المستند الأصلي",
  "cost.statement.financeSourcesPurged": "ملفات المصادر المالية المحذوفة",
  "cost.statement.financeSourcesRetained": "ملفات المصادر المالية المحتفظ بها",
  "cost.statement.financeRecordsPurged": "السجلات المالية المحذوفة",
  "cost.statement.financeRecordsRetained": "السجلات المالية المحتفظ بها",
  "cost.statement.financePrivacyReview":
    "تحتاج الأدلة المالية إلى مراجعة معتمدة قبل متابعة هذا الطلب. تواصل مع مسؤول الخدمة.",
  "cost.statement.financePrivacyRetained":
    "احتفظ هذا الطلب بالأدلة المالية المدرجة أدناه وفق سياسة الاحتفاظ المعتمدة. ولا يؤكد حذف تلك الملفات أو السجلات.",
  "cost.manage.title": "التعرفات وإعادة التقييم",
  "cost.manage.description":
    "راجع المصدر وأساس السعر الكامل قبل حفظ الإصدار. تفعيل تعرفة العميل يتطلب شروطاً مقبولة مطابقة. تُحدّث هذه الإجراءات أدلة التكلفة التقديرية فقط.",
  "cost.manage.resolveFirst":
    "تحقّق من نتيجة الطلب السابق غير المحسوم قبل بدء إجراء آخر.",
  "cost.manage.saved": "سُجّل التغيير. تُعرض الأدلة الحالية أدناه.",
  "cost.manage.uncertain":
    "فُقد الرد. تحقّق من نتيجة الطلب نفسه قبل إجراء تغيير آخر.",
  "cost.manage.failed":
    "رُفض الإجراء أو تغيّرت الأدلة. أعد التحميل وراجع الإصدار الحالي.",
  "cost.manage.invalidFile":
    "استخدم ملف JSON صالحًا لهذا الحساب، بحجم لا يتجاوز ٦٤ KiB. راجع حقول السعر أو الأدلة المدعومة.",
  "cost.manage.reconcile": "تحقّق من نتيجة الطلب",
  "cost.manage.tariff": "معاينة إصدار تعرفة",
  "cost.manage.rateFile": "اختر ملف JSON للتعرفة المنظمة",
  "cost.manage.noFile": "لم يتم اختيار ملف",
  "cost.manage.selectedFile": "الملف المحدد:",
  "cost.manage.preview": "راجع كل سعر قبل الحفظ",
  "cost.manage.category": "فئة الرسالة",
  "cost.manage.marketTier": "السوق والشريحة",
  "cost.manage.price": "سعر الوحدة الدقيق",
  "cost.manage.replaces": "الإصدار المراد استبداله",
  "cost.manage.newPeriod": "فترة تعرفة جديدة",
  "cost.manage.version": "الإصدار {count}",
  "cost.manage.source": "بصمة دليل المصدر",
  "cost.manage.saveDraft": "حفظ المسودة المراجَعة",
  "cost.manage.versions": "إصدارات التعرفة المحفوظة",
  "cost.manage.acceptance": "شروط العميل المقبولة",
  "cost.manage.acceptanceRequired": "يلزم قبول مطابق",
  "cost.manage.acceptanceVersion": "القبول {count}",
  "cost.manage.activate": "تفعيل الإصدار المراجَع",
  "cost.manage.reassess": "إعادة تقييم الرسائل",
  "cost.manage.reassessPages": "صفحات إعادة التقييم",
  "cost.manage.reassessHelp":
    "اختر حتى ١٠٠ تقييم حالي. دون ملف أدلة جديد، تُحتفظ حقائق التسعير المراجَعة الحالية. لا تُعاد إرسال الرسائل.",
  "cost.manage.selectorFile": "اختر ملف JSON لأدلة التسعير البديلة (اختياري)",
  "cost.manage.message": "الرسالة {count}",
  "cost.manage.narrowSelection":
    "يمكن اختيار أول ١٠٠ رسالة مؤهلة فقط. اختر فترة أقصر لمراجعة مجموعة أخرى.",
  "cost.manage.reassessSelected": "إعادة تقييم {count} محددة",
  "cost.manage.clearSelector": "سحب أدلة التسعير الحالية للرسائل المحددة",
  "cost.tariffState.DRAFT": "مسودة",
  "cost.tariffState.ACTIVE": "مفعّل",
  "cost.category.marketing": "تسويق",
  "cost.category.utility": "منفعة",
  "cost.category.authentication": "مصادقة",
  "cost.category.service": "خدمة",
  "cost.schedule.ORDINARY": "الجدول العادي",
  "cost.schedule.AUTHENTICATION_INTERNATIONAL": "مصادقة دولية",
  "cost.pricingType.regular": "مدفوع",
  "cost.pricingType.free_customer_service": "تسعير مجاني لخدمة العملاء",
  "cost.pricingType.free_entry_point": "تسعير مجاني لنقطة الدخول",
  "cost.manage.reviewVersion": "مراجعة أسعار هذا الإصدار ومصدره",
  "cost.title": "استخدام Meta والتكاليف",
  "cost.description":
    "المبالغ تقديرية وتُعرض منفصلة حسب الحساب والغرض والعملة ومصدر الرسائل. تُستبعد الرسائل غير المحسومة من الإجماليات المسعّرة. تقديرات الدفع المباشر تكاليف خارجية، وليست مبلغاً مستحقاً لـ WasalX.",
  "cost.account": "حساب المراسلة",
  "cost.unattributed": "سجل غير منسوب لحساب",
  "cost.accountFallback": "حساب المراسلة {count}",
  "cost.from": "من (UTC)",
  "cost.to": "حتى (UTC، غير مشمول)",
  "cost.export": "تصدير CSV كامل",
  "cost.exporting": "جارٍ تجهيز التصدير…",
  "cost.invalidPeriod": "اختر فترة مرتبة لا تتجاوز ٣٦٦ يوماً.",
  "cost.failed":
    "تعذّر تحميل أدلة التكلفة أو أن النتائج الكاملة كبيرة جداً. جرّب فترة أقصر.",
  "cost.retry": "حاول مجددًا",
  "cost.loading": "جارٍ تحميل أدلة التكلفة…",
  "cost.coverage":
    "{delivered} تم تسليمها · {estimated} مسعّرة · {unresolved} غير محسومة · {free} أُبلغ بأنها مجانية",
  "cost.partialPeriod": "تُلزم الفترة كاملة",
  "cost.wholePeriod": "عرض فترة التعرفة كاملة",
  "cost.tableCaption":
    "التقييمات الحالية. قد تُعدّل الأدلة اللاحقة هذه التقديرات.",
  "cost.when": "وقت الرسالة (UTC)",
  "cost.basis": "أساس التكلفة",
  "cost.state": "الأدلة",
  "cost.amount": "المبلغ التقديري",
  "cost.pending": "غير مسعّر",
  "cost.empty": "لا توجد أدلة تكلفة رسائل في هذه الفترة.",
  "cost.pages": "صفحات نتائج التكلفة",
  "cost.previous": "السابق",
  "cost.next": "التالي",
  "cost.page": "صفحة {page} من {count}",
  "cost.purpose.UPSTREAM_REFERENCE": "التكلفة الخارجية التقديرية",
  "cost.purpose.CUSTOMER_TARIFF": "تقدير تعرفة العميل",
  "cost.mode.LIVE": "رسائل فعلية",
  "cost.mode.SIMULATED": "رسائل محاكاة",
  "cost.mode.UNKNOWN": "مصدر الرسائل غير معروف",
  "cost.rounding.LINE": "تقريب لكل رسالة",
  "cost.rounding.PERIOD": "تقريب لكل فترة",
  "cost.state.UNATTRIBUTED": "النسبة للحساب غير محسومة",
  "cost.state.UNPRICED": "غير مسعّر",
  "cost.state.ESTIMATED": "تقدير مبدئي",
  "cost.state.CONFLICTED": "أدلة متعارضة",
  "cost.payer.UNVERIFIED": "جهة الدفع غير متحققة",
  "cost.payer.APPROVED_SOLUTION_PARTNER": "ترتيب مُدار معتمد",
  "cost.payer.UNKNOWN": "جهة الدفع غير معروفة",
  "cost.reason.NO_UNIQUE_SUCCESS": "محاولة الإرسال الناجحة المحددة غير محسومة.",
  "cost.reason.MISSING_ADMISSION": "دليل الطلب النهائي غير متوفر.",
  "cost.reason.REDACTED_EVIDENCE": "أُزيلت الأدلة المطلوبة.",
  "cost.reason.CONFLICTING_EVIDENCE": "أدلة محاولات الإرسال السابقة متعارضة.",
  "cost.reason.CONFLICTING_DELIVERY_TIME": "أوقات التسليم متعارضة.",
  "cost.reason.CONFLICTING_PRICING": "ملاحظات تسعير المزوّد متعارضة.",
  "cost.reason.CUSTOMER_TARIFF_RATE": "محسوب وفق تعرفة العميل المقبولة.",
  "cost.reason.EVIDENCE_REDACTED": "أُزيلت الأدلة المطلوبة.",
  "cost.reason.CONFLICTING_SOURCE_CONTEXT":
    "إيصال مزود الخدمة لا يطابق سياق الإرسال المسجل.",
  "cost.reason.MISSING_HISTORICAL_SOURCE_CONTEXT":
    "سياق الإرسال التاريخي غير متاح.",
  "cost.reason.MISSING_RECEIPT_SOURCE_CONTEXT":
    "سياق الإرسال غير متوفر في إيصال مزود الخدمة.",
  "cost.reason.MISSING_UPSTREAM_CURRENCY":
    "لم تُرصد عملة فوترة مزود الخدمة بعد.",
  "cost.reason.UPSTREAM_CURRENCY_MISMATCH":
    "السعر المرجعي يستخدم عملة فوترة مختلفة.",
  "cost.reason.MISSING_ACCEPTED_TERMS": "تُلزم شروط مقبولة مطابقة.",
  "cost.reason.MISSING_DELIVERY_TIME": "يُلزم وقت تسليم موثّق.",
  "cost.reason.MISSING_PRICING": "لا تتوفر ملاحظة تسعير.",
  "cost.reason.MISSING_RATE": "لا يوجد سعر معتمد مطابق.",
  "cost.reason.MISSING_SELECTOR_EVIDENCE":
    "تُلزم أدلة السوق أو جدول السعر أو الشريحة.",
  "cost.reason.MISSING_TARIFF": "تُلزم تعرفة معتمدة.",
  "cost.reason.NO_HISTORICAL_ASSESSMENT": "لم تُثبت النسبة التاريخية للحساب.",
  "cost.reason.NOT_DELIVERED": "لم يثبت التسليم.",
  "cost.reason.PRICING_EVIDENCE_LIMIT":
    "سجل التسعير يتجاوز حجم المراجعة المدعوم.",
  "cost.reason.PROVISIONAL_RATE": "يستخدم سعراً مرجعياً تقديرياً.",
  "cost.reason.REPORTED_FREE": "أبلغت Meta بأن هذه الرسالة المدعومة مجانية.",
  "cost.reason.SUPPORTED_PAID": "بانتظار أدلة السعر الكاملة.",
  "cost.reason.UNAVAILABLE_PRICING": "تعذّر فهم ملاحظة التسعير.",
  "cost.reason.UNKNOWN_EXECUTION_MODE": "لم يُتحقق من مصدر الرسائل.",
  "cost.reason.UNSUPPORTED_PRICING": "نموذج التسعير هذا غير مدعوم.",
  "tenant.team.errors.numberFormat":
    "أرقام واتساب: أدخل كل رقم بالصيغة الدولية، بدءًا بعلامة + ورمز الدولة.",
  "tenant.team.errors.numberDuplicate":
    "أرقام واتساب: احذف الأرقام المكررة، بما فيها الأرقام نفسها بتنسيقات مختلفة.",
  "tenant.deliveries.windowClosedGuidance":
    "أُغلقت نافذة خدمة العميل. أرسل قالبًا معتمدًا من المحادثة الحالية، أو انتظر حتى يرسل العميل رسالة جديدة. لم تُرسل هذه الرسالة.",
  "tenant.deliveries.review.originalDelivery": "عرض عملية الإرسال الأصلية",
  "tenant.deliveries.hold.reason.waiting_for_earlier_delivery":
    "بانتظار تسليم سابق",
  "tenant.deliveries.hold.inspectEarlier": "فحص التسليم السابق",
  "tenant.deliveries.stopRetry.title": "إيقاف إعادة المحاولة",
  "tenant.deliveries.stopRetry.warning":
    "أوقف إعادة محاولة هذا العنصر نهائياً. يبقى فاشلاً ويُحفظ سجله. قد تتابع الرسائل اللاحقة في قائمة الانتظار. لا يؤكد هذا ما إذا كانت الرسالة قد أُرسلت.",
  "tenant.deliveries.stopRetry.pending": "جارٍ التسجيل…",
  "tenant.deliveries.stopRetry.stopped": "أُوقفت إعادة المحاولة",
  "tenant.navigation.overview": "نظرة عامة",
  "tenant.navigation.connections": "الاتصالات",
  "tenant.navigation.connectionsNeedAction.zero": "الاتصالات: {count} منها بحاجة إلى إجراء",
  "tenant.navigation.connectionsNeedAction.one": "الاتصالات: {count} منها يحتاج إلى إجراء",
  "tenant.navigation.connectionsNeedAction.two": "الاتصالات: {count} منها يحتاجان إلى إجراء",
  "tenant.navigation.connectionsNeedAction.few": "الاتصالات: {count} منها تحتاج إلى إجراء",
  "tenant.navigation.connectionsNeedAction.many": "الاتصالات: {count} منها تحتاج إلى إجراء",
  "tenant.navigation.connectionsNeedAction.other": "الاتصالات: {count} منها تحتاج إلى إجراء",
  "tenant.navigation.groups": "المجموعات",
  "tenant.navigation.routing": "توجيه العملاء",
  "tenant.navigation.rules": "القواعد",
  "tenant.navigation.automation": "مسارات العمل",
  "tenant.navigation.plugins": "الإضافات",
  "tenant.navigation.conversations": "المحادثات",
  "tenant.navigation.cases": "الحالات",
  "tenant.navigation.deliveries": "عمليات التسليم",
  "tenant.navigation.reviews": "قائمة المراجعة",
  "tenant.navigation.audit": "سجل التدقيق",
  "tenant.navigation.settings": "الإعدادات",
  "tenant.navigation.team": "الفريق والصلاحيات",
  "tenant.navigation.support": "وصول الدعم",
  "tenant.navigation.privacy": "الخصوصية",
  "tenant.handoff.bot": "البوت نشط",
  "tenant.handoff.human": "تحويل إلى موظف",
  "tenant.empty.title": "لا يوجد ما يمكن عرضه حتى الآن",
  "tenant.navigation.primary": "التنقل الرئيسي",
  "tenant.navigation.sections.operate": "التشغيل",
  "tenant.navigation.sections.channels": "القنوات والأتمتة",
  "tenant.navigation.sections.workspace": "مساحة العمل",
  "tenant.title.overview": "نظرة عامة على العمليات",
  "tenant.description.overview":
    "مؤشرات مباشرة لاتصالات واتساب وحالات الدعم وتسليم الرسائل.",
  "tenant.title.connections": "الاتصالات",
  "tenant.description.connections":
    "إدارة الأرقام والجلسات المرتبطة وحالة الاتصال.",
  "tenant.title.groups": "المجموعات المُدارة",
  "tenant.description.groups":
    "التحكم في المحادثات التي تنشئ حالات الدعم وتحدّثها.",
  "tenant.title.rules": "قواعد المعرّفات",
  "tenant.description.rules": "تحويل المراجع التشغيلية إلى حالات دعم متسقة.",
  "tenant.title.automation": "مسارات العمل",
  "tenant.description.automation":
    "تهيئة مسارات واتساب المباشرة والإجراءات الخارجية والتحويل إلى موظف وحالات تعذر التسليم.",
  "tenant.title.plugins": "الإضافات",
  "tenant.description.plugins":
    "تهيئة تكاملات وإجراءات قابلة لإعادة الاستخدام في جميع مسارات الأتمتة.",
  "tenant.title.routing": "توجيه العملاء",
  "tenant.description.routing":
    "ربط معرّفات العملاء بفرق الدعم والمالكين ومسارات التصعيد.",
  "tenant.title.cases": "الحالات",
  "tenant.description.cases":
    "اعرض الروابط الحالية والسابقة بين مراجع المجموعات وحالات الدعم.",
  "tenant.title.deliveries": "تسليم الرسائل",
  "tenant.description.deliveries": "فحص كل رد عام ومعالجة تعذر الإرسال بأمان.",
  "tenant.title.team": "الفريق والصلاحيات",
  "tenant.description.team": "إدارة أدوار مساحة العمل والدعوات وحالة الوصول.",
  "tenant.title.support": "وصول الدعم",
  "tenant.description.support":
    "السماح بجلسات دعم قصيرة ومدققة دون كشف محتوى الرسائل.",
  "tenant.title.audit": "سجل التدقيق",
  "tenant.description.audit": "سجل دائم لإجراءات المستخدم والنظام المهمة.",
  "tenant.title.settings": "إعدادات مساحة العمل",
  "tenant.description.settings": "الأمان والاحتفاظ والهوية وتفضيلات المستأجر.",
  "tenant.accessibility.skipToContent": "الانتقال إلى المحتوى الرئيسي",
  "tenant.accessibility.scrollTable": "جدول بيانات قابل للتمرير",
  "tenant.accessibility.scrollTableCue": "مرّر أفقيًا لرؤية بقية الأعمدة",
  "tenant.loading.workspace": "جارٍ تحميل مساحة العمل…",
  "tenant.loading.section": "جارٍ تحميل هذا القسم…",
  "tenant.boundary.error.heading": "مساحة العمل غير متاحة مؤقتًا",
  "tenant.accessDenied.heading": "الوصول إلى مساحة العمل غير متاح",
  "tenant.accessDenied.description":
    "لا يمكن لحسابك الوصول إلى مساحة العمل هذه. ربما أُوقفت العضوية أو أُزيلت. تواصل مع مسؤول مساحة العمل، أو سجّل الدخول بحساب لديه صلاحية الوصول.",
  "tenant.boundary.error.description":
    "تعذّر على WasalX تحميل مساحة العمل هذه. لم يُسجّل أي تغيير على أنه ناجح. حاول مجددًا، أو سجّل الدخول من جديد إذا استمرت المشكلة.",
  "tenant.session.expiredTitle": "انتهت جلستك",
  "tenant.session.expiredBody":
    "سجّل الدخول مجددًا للمتابعة. لم تعد بيانات مساحة العمل ظاهرة على هذه الشاشة.",
  "tenant.session.signIn": "تسجيل الدخول مجددًا",
  "tenant.sidebar.pin": "تثبيت الشريط الجانبي مفتوحًا",
  "tenant.sidebar.unpin": "استخدام الشريط الجانبي التلقائي",
  "tenant.sidebar.openNavigation": "القائمة",
  "tenant.sidebar.closeNavigation": "إغلاق القائمة",
  "tenant.workspace.currentIsolated": "مساحة العمل المعزولة الحالية",
  "tenant.workspace.plan": "مساحة عمل {plan}",
  "tenant.workspace.planManaged": "مُدارة",
  "tenant.workspace.planStandard": "قياسية",
  "tenant.workspace.isolated": "معزولة",
  "tenant.workspace.loadFailed": "تبديل مساحة العمل غير متاح مؤقتًا.",
  "tenant.workspace.loadMore": "تحميل المزيد من مساحات العمل",
  "tenant.workspace.moreLoaded": "تم تحميل المزيد من مساحات العمل.",
  "tenant.workspace.noneAdded": "لا توجد مساحات عمل جديدة في هذه الصفحة.",
  "tenant.workspace.moreFailed":
    "تعذّر تحميل المزيد من مساحات العمل. حاول مجددًا.",
  "tenant.workspace.verifyingAccess":
    "جارٍ التحقق من صلاحية الوصول إلى مساحة العمل الحالية…",
  "tenant.workspace.verificationFailed":
    "تعذر التحقق من صلاحية الوصول. تظل بيانات مساحة العمل المحملة سابقًا مخفية.",
  "tenant.workspace.switch": "تبديل مساحة العمل",
  "tenant.profile.signedIn": "ملف المستخدم المسجل دخوله",
  "tenant.profile.signOut": "تسجيل الخروج",
  "tenant.role.tenant_owner": "مالك المستأجر",
  "tenant.role.tenant_admin": "مسؤول المستأجر",
  "tenant.role.supervisor": "مشرف",
  "tenant.role.agent": "موظف دعم",
  "tenant.role.auditor": "مدقق",
  "tenant.theme.switchLight": "التبديل إلى المظهر الفاتح",
  "tenant.theme.switchDark": "التبديل إلى المظهر الداكن",
  "tenant.environment.previewReadOnly": "مساحة عمل نموذجية · للقراءة فقط",
  "tenant.environment.live": "مساحة عمل مباشرة",
  "tenant.environment.liveAttention": "مساحة عمل مباشرة · تتطلب الانتباه",
  "tenant.environment.lastConfirmed": "آخر معلومات مؤكدة",
  "tenant.environment.previewOffline": "مساحة عمل نموذجية · دون عمليات مباشرة",
  "tenant.preview.title": "مساحة عمل نموذجية للقراءة فقط",
  "tenant.preview.body":
    "اتصالات واتساب المباشرة ومعالجة حالات الدعم والتغييرات الإدارية غير متاحة هنا. البيانات النموذجية لا تمثل العمليات المباشرة.",
  "tenant.connections.connect": "ربط رقم",
  "tenant.connections.messagingTitle": "اتصالات المراسلة",
  "tenant.connections.messagingHelp":
    "أدر الأرقام التي ترسل محادثات العملاء وتستقبلها.",
  "tenant.connections.search": "البحث في الأرقام أو طرق الاتصال",
  "tenant.connections.filterMethod": "تصفية الاتصالات حسب الطريقة",
  "tenant.connections.filterState": "تصفية الاتصالات حسب الحالة",
  "tenant.connections.allMethods": "كل الطرق",
  "tenant.connections.allStates": "كل الحالات",
  "tenant.connections.connection": "الاتصال",
  "tenant.connections.method": "الطريقة",
  "tenant.connections.state": "الحالة",
  "tenant.connections.groups": "المجموعات",
  "tenant.connections.lastEvent": "آخر حدث",
  "tenant.connections.officialWhatsApp": "واتساب الرسمي",
  "tenant.connections.linkedDevice": "جهاز مرتبط",
  "tenant.connections.officialConnection": "اتصال رسمي",
  "tenant.connections.linkedAccount": "حساب مرتبط",
  "tenant.connections.actionRequiredBody":
    "يلزم أن يراجع المسؤول هذا الاتصال قبل أن يتمكن من المتابعة.",
  "tenant.connections.viewNamed": "عرض التفاصيل: اتصال {name}",
  "tenant.connections.emptyTitle": "لا توجد اتصالات",
  "tenant.connections.emptyBody": "جرّب بحثًا مختلفًا أو اربط رقم واتساب جديدًا.",
  "tenant.actions.viewAll": "عرض الكل",
  "tenant.actions.viewDetails": "عرض التفاصيل",
  "tenant.actions.manage": "إدارة",
  "tenant.actions.resolve": "معالجة",
  "tenant.actions.openTeamAccess": "فتح الفريق والصلاحيات",
  "tenant.actions.retrySameRequest": "إعادة الطلب نفسه",
  "tenant.data.refreshFailed": "تعذر التحديث. تظل آخر معلومات مؤكدة ظاهرة.",
  "tenant.notifications.title": "إشعارات العمليات",
  "tenant.notifications.count": "إشعارات العمليات: {count}",
  "tenant.notifications.countOne": "إشعار عمليات: {count}",
  "tenant.notifications.needReview": "تحتاج {count} عناصر إلى المراجعة",
  "tenant.notifications.needReview.one": "يحتاج عنصر واحد إلى المراجعة",
  "tenant.notifications.none": "لا يوجد ما يتطلب الانتباه",
  "tenant.notifications.dismiss": "إغلاق الإشعار",
  "tenant.notifications.connectionAttention": "يتطلب {name} الانتباه",
  "tenant.notifications.connectionAttentionBody":
    "راجع هذا الاتصال قبل استئناف العمليات.",
  "tenant.notifications.deliveryReview":
    "يحتاج التسليم \u2068{reference}\u2069 إلى الانتباه",
  "tenant.notifications.deliveryReviewBody":
    "تحقق من نتيجة التسليم قبل إعادة المحاولة.",
  "tenant.notifications.operatorReview": "مراجعة المشغل مطلوبة",
  "tenant.notifications.reviewQueueBody":
    "افتح قائمة المراجعة لفحص الأدلة واختيار الإجراء التالي.",
  "tenant.notifications.reviewQueueUnavailable":
    "حالة قائمة المراجعة غير متاحة",
  "tenant.notifications.reviewQueueUnavailableBody":
    "افتح عمليات التسليم وأعد تحميل قائمة المراجعة قبل اعتبار العمليات سليمة.",
  "tenant.notifications.caseAttentionBody":
    "قد تتأخر عمليات الحالات حتى تستعيد مساحة العمل سلامتها.",
  "tenant.notifications.allClear": "كل شيء سليم",
  "tenant.notifications.allClearBody": "ستظهر مشكلات الاتصال والتسليم هنا.",
  "tenant.overview.workingConnections": "الاتصالات العاملة",
  "tenant.overview.requireAction": "تتطلب الإجراء: {count}",
  "tenant.overview.requireAction.one": "يتطلب الإجراء: {count}",
  "tenant.overview.noNumbersConnected": "لا توجد أرقام متصلة",
  "tenant.overview.openConnections": "فتح الاتصالات",
  "tenant.overview.healthy": "● سليمة",
  "tenant.overview.activeGroups": "المجموعات النشطة",
  "tenant.overview.bindingsConfigured": "الارتباطات المهيأة: {count}",
  "tenant.overview.deliverySuccess": "نجاح التسليم",
  "tenant.overview.successfulCount": "ناجحة: {count}",
  "tenant.overview.retainedCount": "محفوظة: {count}",
  "tenant.overview.needsAttention": "تتطلب الانتباه",
  "tenant.overview.deliveryWindow": "نافذة التسليم الحالية",
  "tenant.overview.deliveryWindowDescription": "آخر نشاط مؤكد لتسليم الرسائل",
  "tenant.overview.inProgressDeliveries": "قيد التنفيذ",
  "tenant.overview.oldestPendingDelivery": "أقدم تسليم قيد الانتظار",
  "tenant.overview.totalRetained": "إجمالي المحفوظ",
  "tenant.overview.currentWindow": "نافذة العمليات الحالية",
  "tenant.overview.attention.title": "عناصر تتطلب الانتباه",
  "tenant.overview.attention.description":
    "افتح الاتصال أو التسليم أو إعداد الوصول المتأثر لمعالجته.",
  "tenant.overview.attention.viewConnection": "فحص الاتصال",
  "tenant.overview.attention.viewDelivery": "فحص التسليم",
  "tenant.overview.attention.openReviews": "فتح قائمة المراجعة",
  "tenant.overview.attention.more": "توجد {count} عناصر إضافية تتطلب الانتباه",
  "tenant.overview.attention.more.one":
    "يوجد {count} عنصر إضافي يتطلب الانتباه",
  "tenant.overview.recentDeliveries": "عمليات التسليم الأخيرة",
  "tenant.overview.recentDeliveriesDescription":
    "آخر الردود العامة المرسلة عبر WasalX",
  "tenant.overview.viewAllDeliveries": "عرض كل عمليات التسليم",
  "tenant.health.title": "سلامة النظام",
  "tenant.health.description": "حالة الخدمات الحالية",
  "tenant.health.coreOperational": "الأنظمة الأساسية تعمل",
  "tenant.health.coreAttention": "مساحة العمل تتطلب الانتباه",
  "tenant.health.allServicesReady": "جميع الخدمات الأساسية جاهزة",
  "tenant.health.reviewSystemHealth": "راجع سلامة الاتصالات وعمليات التسليم",
  "tenant.health.oldestPending": "أقدم انتظار {duration}",
  "tenant.health.caseAttention": "مساحة عمل الحالات تتطلب الانتباه",
  "tenant.health.incomingActivity": "النشاط الوارد",
  "tenant.health.oldestAcceptedMessage": "أقدم رسالة مقبولة",
  "tenant.health.caseWorkspace": "مساحة عمل الحالات",
  "tenant.health.lastHealthy": "آخر حالة سليمة",
  "tenant.health.noRecentUpdate": "لا يوجد تحديث حديث للحالة",
  "tenant.health.pendingDeliveries": "عمليات التسليم قيد الانتظار",
  "tenant.health.whatsAppConnections": "اتصالات واتساب",
  "tenant.health.requireRecovery": "تتطلب الاستعادة: {count}",
  "tenant.health.requireRecovery.one": "يتطلب الاستعادة: {count}",
  "tenant.health.noConnectionIncidents": "لا توجد مشكلات اتصال",
  "tenant.health.noWorkingConnections": "لا يعمل أي اتصال",
  "tenant.inbox.newTicketAccessRequired":
    "إنشاء تذكرة جديدة غير متاح حتى يصبح الوصول إلى المحادثات جاهزًا.",
  "tenant.status.working": "يعمل",
  "tenant.status.needsAttention": "يتطلب الانتباه",
  "tenant.status.actionRequired": "الإجراء مطلوب",
  "tenant.status.successful": "ناجح",
  "tenant.status.needsReview": "يحتاج إلى الانتباه",
  "tenant.status.sentDeliveredRead": "أُرسل أو سُلّم أو قُرئ",
  "tenant.status.supervisorAction": "إجراء المشرف مطلوب",
  "tenant.status.pendingSendingRetrying":
    "قيد الانتظار أو الإرسال أو إعادة المحاولة",
  "tenant.status.delivered": "تم التسليم",
  "tenant.status.read": "مقروء",
  "tenant.status.connecting": "جار الاتصال",
  "tenant.status.degraded": "متدهور",
  "tenant.status.retrying": "جار إعادة المحاولة",
  "tenant.status.unknown": "الحالة غير متاحة",
  "tenant.status.outcomeUnknown": "النتيجة غير مؤكدة",
  "tenant.status.suspended": "معلّق",
  "tenant.status.sent": "تم الإرسال",
  "tenant.status.revoked": "تم الإلغاء",
  "tenant.status.paused": "متوقف مؤقتًا",
  "tenant.status.completed": "مكتمل",
  "tenant.status.approved": "تمت الموافقة",
  "tenant.status.resolved": "تم الحل",
  "tenant.status.accepted": "مقبول",
  "tenant.status.blocked": "محظور",
  "tenant.status.expired": "منتهي الصلاحية",
  "tenant.status.draft": "مسودة",
  "tenant.status.inProgress": "قيد التنفيذ",
  "tenant.status.denied": "مرفوض",
  "tenant.status.discarded": "تم التجاهل",
  "tenant.status.cancelled": "ملغى",
  "tenant.status.released": "تم التحرير",
  "tenant.status.retired": "متقاعد",
  "tenant.status.open": "مفتوح",
  "tenant.status.added": "مضاف",
  "tenant.status.changed": "متغير",
  "tenant.status.removed": "محذوف",
  "tenant.status.unchanged": "دون تغيير",
  "tenant.time.never": "أبدًا",
  "tenant.time.invalid": "طابع زمني غير صالح",
  "tenant.deliveries.retryScheduled": "تمت جدولة محاولة أخرى للتسليم.",
  "tenant.deliveries.automaticRetry":
    "سيعيد WasalX المحاولة تلقائيًا عندما يصبح الإرسال آمنًا.",
  "tenant.groups.activated": "تم تفعيل أتمتة المجموعة.",
  "tenant.groups.paused": "تم إيقاف أتمتة المجموعة مؤقتًا.",
  "tenant.groups.saved": "تم حفظ إعدادات المجموعة.",
  "tenant.group.connectionUnavailable": "اتصال غير متاح",
  "tenant.group.destinationConfigured": "فريق الدعم مهيأ",
  "tenant.group.destinationNotConfigured": "غير مهيأ",
  "tenant.rules.updated": "تم تحديث حوكمة القواعد.",
  "tenant.errors.connectionReview":
    "يحتاج هذا الاتصال إلى مراجعة المسؤول قبل أن يتمكن من المتابعة.",
  "tenant.errors.operationUnavailable":
    "تعذر إكمال العملية. راجع الحالة الحالية ثم حاول مرة أخرى.",
  "tenant.errors.deliveryReview":
    "تحقق من نتيجة تسليم هذه الرسالة قبل جدولة محاولة أخرى.",
  "tenant.errors.routingCatalogUnavailable":
    "خيارات توجيه الدعم غير متاحة مؤقتًا. لم يتغير الاختيار المحفوظ.",
  "tenant.errors.privacyReview":
    "يحتاج طلب الخصوصية هذا إلى المراجعة قبل أن يتمكن من المتابعة.",
  "tenant.settings.loading": "جارٍ تحميل إعدادات مساحة العمل",
  "tenant.settings.sections.label": "أقسام الإعدادات",
  "tenant.settings.sections.general": "عام",
  "tenant.settings.sections.groupHistory": "سجل المجموعات",
  "tenant.settings.sections.identity": "الهوية وتسجيل الدخول الموحّد",
  "tenant.settings.sections.security": "الأمان",
  "tenant.settings.sections.privacy": "الخصوصية والاحتفاظ",
  "tenant.settings.sections.mailboxes": "البريد الإلكتروني للعملاء",
  "tenant.settings.groupHistory.body":
    "حدّد الإعدادات الآمنة التي تُطبّق عند تفعيل سجل مجموعة واتساب.",
  "tenant.settings.groupHistory.enableBody":
    "اسمح للمجموعات بتفعيل سجل مساحة الوكلاء. لا تُلتقط أي مجموعة تلقائيًا.",
  "tenant.settings.groupHistory.enableTitle": "السماح بسجل المجموعات",
  "tenant.settings.groupHistory.enableToggle": "السماح بسجل المجموعات",
  "tenant.settings.groupHistory.errors.load":
    "تعذّر تحميل إعدادات سجل المجموعات.",
  "tenant.settings.groupHistory.errors.save": "تعذّر حفظ إعدادات سجل المجموعات.",
  "tenant.settings.groupHistory.loading": "جارٍ تحميل إعدادات سجل المجموعات…",
  "tenant.settings.groupHistory.noBackfillBody":
    "لا تُستورد الرسائل التي وصلت قبل تفعيل الالتقاط ولا تظهر كسجل سابق.",
  "tenant.settings.groupHistory.noBackfillTitle": "يبدأ السجل عند التفعيل",
  "tenant.settings.groupHistory.ownerOnly":
    "يمكن لمالك مساحة العمل فقط تغيير هذه الإعدادات.",
  "tenant.settings.groupHistory.retention": "مدة الاحتفاظ الافتراضية بالأيام",
  "tenant.settings.groupHistory.retentionHelp":
    "يمكن لكل مجموعة اختيار مدة احتفاظ مختلفة ضمن الحدود المسموحة.",
  "tenant.settings.groupHistory.saved": "حُفظت إعدادات سجل المجموعات.",
  "tenant.settings.groupHistory.title": "إعدادات سجل المجموعات",
  "tenant.settings.groupHistory.unavailable": "إعدادات سجل المجموعات غير متاحة",
  "tenant.settings.groupHistory.visibility": "الرؤية الافتراضية",
  "tenant.settings.groupHistory.visibilityHelp":
    "الوصول المقيّد هو الأكثر أمانًا، ويمكن منح الوصول لفرق أو أعضاء محددين.",
  "tenant.settings.heading.general": "ملف مساحة العمل",
  "tenant.settings.heading.identity": "سياسة الهوية",
  "tenant.settings.heading.security": "أمان الجلسة",
  "tenant.settings.description.general":
    "هوية مساحة العمل المشتركة وإعدادات الإفصاح الافتراضية للمجموعات.",
  "tenant.settings.description.identity":
    "بيانات غير سرية تُستخدم للتحقق من سياسة تسجيل الدخول الموحّد لمساحة العمل.",
  "tenant.settings.description.security": "ضوابط الوصول المميّز وجلسات الأعضاء.",
  "tenant.settings.readOnly.title": "عرض السياسة للقراءة فقط",
  "tenant.settings.readOnly.body":
    "يمكن لمالك المستأجر فقط تغيير سياسة مساحة العمل أو تسجيل الدخول الموحّد أو الأمان.",
  "tenant.settings.general.name": "اسم مساحة العمل",
  "tenant.settings.general.slug": "المعرّف المختصر لمساحة العمل",
  "tenant.settings.general.slugPrefix": "wasalx.app/",
  "tenant.settings.general.accent": "لون التمييز",
  "tenant.settings.general.theme": "المظهر الافتراضي",
  "tenant.settings.general.themeSystem": "اتباع النظام",
  "tenant.settings.general.themeDark": "داكن",
  "tenant.settings.general.themeLight": "فاتح",
  "tenant.settings.general.disclosureTitle": "إفصاح المجموعة",
  "tenant.settings.general.disclosureBody":
    "أبلغ المشاركين عندما قد تصبح الرسائل المطابقة حالات دعم. يضيف WasalX الرسالة الحالية مرة واحدة لكل مجموعة مُدارة بعد نجاح تأكيد الحالة.",
  "tenant.settings.general.disclosureToggle": "تبديل إفصاح المجموعة",
  "tenant.settings.general.disclosureMessage": "رسالة الإفصاح",
  "tenant.settings.general.disclosureHelp":
    "{count} / {max} · يؤدي حفظ نص مختلف إلى إنشاء إصدار إفصاح جديد يُضاف مرة واحدة لكل مجموعة مع تأكيد حالتها الناجح التالي. تفعيل المجموعة وحده لا يرسل الرسالة.",
  "tenant.settings.identity.enforceTitle":
    "طلب فرض تسجيل الدخول الموحّد لمساحة العمل",
  "tenant.settings.identity.enforceActive": "نشط بعد التحقق من نشر الهوية.",
  "tenant.settings.identity.enforcePending":
    "يبقى معلّقًا حتى يطبّق موفّر الهوية إعداد الوسيط ويتحقق منه.",
  "tenant.settings.identity.enforceToggle": "طلب فرض تسجيل الدخول الموحّد",
  "tenant.settings.identity.provider": "اسم الموفّر",
  "tenant.settings.identity.providerPlaceholder": "مثال: Microsoft Entra ID",
  "tenant.settings.identity.issuer": "عنوان جهة الإصدار الآمن",
  "tenant.settings.identity.issuerPlaceholder": "https://identity.example.com",
  "tenant.settings.identity.domains": "نطاقات البريد الإلكتروني المتحقق منها",
  "tenant.settings.identity.domainsPlaceholder":
    "example.com, operations.example.com",
  "tenant.settings.identity.domainsHelp":
    "نطاقات دقيقة مفصولة بفواصل. لا تُخزّن أسرار العميل أو رموز الوصول هنا.",
  "tenant.settings.identity.metadataTitle": "بيانات وصفية فقط",
  "tenant.settings.identity.metadataBody":
    "يخزّن WasalX سياسة جهة الإصدار والنطاق هنا. تبقى أسرار عميل موفّر الهوية في مخزن الأسرار المُدار.",
  "tenant.settings.security.activeTitle": "سياسة الأمان نشطة",
  "tenant.settings.security.pendingTitle": "السياسة المطلوبة بانتظار التحقق",
  "tenant.settings.security.verified": "تم التحقق",
  "tenant.settings.security.enforced":
    "تفرض طبقة الهوية والجلسات المنشورة هذه القيم.",
  "tenant.settings.security.pendingBody":
    "القيم أدناه بيانات مطلوبة ولا تُعرض كمفروضة حتى تسجيل دليل التجهيز.",
  "tenant.settings.security.mfaRoles":
    "الأدوار المطلوب منها المصادقة متعددة العوامل",
  "tenant.settings.security.sessionTimeout": "مهلة الجلسة المطلوبة · بالدقائق",
  "tenant.settings.security.reauthTimeout":
    "مهلة إعادة المصادقة المميّزة المطلوبة · بالدقائق",
  "tenant.settings.security.supportApprovalTitle":
    "موافقة المستأجر على وصول الدعم",
  "tenant.settings.security.supportApprovalBody":
    "يجب أن يتلقى مشغلو المنصة موافقة محدودة المدة من المستأجر قبل وصول الدعم.",
  "tenant.settings.security.supportApprovalToggle":
    "تبديل اشتراط موافقة وصول الدعم",
  "tenant.settings.validation.name":
    "يجب أن يحتوي اسم مساحة العمل على حرفين على الأقل.",
  "tenant.settings.validation.slug":
    "يجب أن يستخدم المعرّف المختصر أحرفًا لاتينية صغيرة وأرقامًا وشرطات مفردة.",
  "tenant.settings.validation.accent":
    "يجب أن يكون لون التمييز رمزًا سداسيًا من ست خانات.",
  "tenant.settings.validation.disclosure":
    "لا يمكن أن تكون رسالة الإفصاح فارغة.",
  "tenant.settings.validation.sso":
    "يتطلب طلب فرض تسجيل الدخول الموحّد بيانات الموفّر وجهة الإصدار والنطاق.",
  "tenant.settings.validation.ownerMfa":
    "يجب أن تبقى المصادقة متعددة العوامل مطلوبة لمالكي المستأجر.",
  "tenant.settings.validation.session":
    "يجب أن تكون مهلة الجلسة بين 15 و1,440 دقيقة.",
  "tenant.settings.validation.reauth":
    "يجب أن تكون مهلة إعادة المصادقة المميّزة بين 5 و120 دقيقة.",
  "tenant.settings.validation.title": "عالج المشكلات قبل الحفظ",
  "tenant.settings.notice.saved":
    "تم حفظ سياسة مساحة العمل وتسجيلها في سجل التدقيق.",
  "tenant.settings.state.unsaved": "تغييرات غير محفوظة",
  "tenant.settings.state.saved": "تم الحفظ",
  "tenant.settings.state.ownerRequired": "يلزم وصول المالك للتعديل",
  "tenant.settings.confirmLeave":
    "لديك تغييرات غير محفوظة. هل تريد مغادرة هذه الصفحة وتجاهلها؟",
  "tenant.settings.errors.load": "تعذر تحميل إعدادات مساحة العمل.",
  "tenant.settings.errors.save": "تعذر حفظ إعدادات مساحة العمل.",
  "tenant.settings.errors.unavailable": "إعدادات مساحة العمل غير متاحة",
  "tenant.settings.errors.empty": "لم يُرجع WasalX إعدادات مساحة العمل.",
  "tenant.settings.actions.tryAgain": "حاول مرة أخرى",
  "tenant.settings.actions.reload": "إعادة تحميل السياسة الحالية",
  "tenant.settings.actions.discard": "تجاهل",
  "tenant.settings.actions.saving": "جارٍ الحفظ…",
  "tenant.settings.actions.save": "حفظ التغييرات",
  "tenant.team.loading": "جارٍ تحميل وصول الفريق",
  "tenant.team.readOnly": "للقراءة فقط",
  "tenant.team.ownerOnly": "للمالك فقط",
  "tenant.team.protected": "محمي",
  "tenant.team.you": "أنت",
  "tenant.team.optional": "(اختياري)",
  "tenant.team.summary.label": "ملخص وصول الفريق",
  "tenant.team.summary.active": "الأعضاء النشطون",
  "tenant.team.summary.identities.zero": "لا توجد هويات",
  "tenant.team.summary.identities.one": "هوية واحدة إجمالًا",
  "tenant.team.summary.identities.two": "هويتان إجمالًا",
  "tenant.team.summary.identities.few": "{count} هويات إجمالًا",
  "tenant.team.summary.identities.many": "{count} هوية إجمالًا",
  "tenant.team.summary.identities.other": "{count} هوية إجمالًا",
  "tenant.team.summary.pending": "الدعوات المعلّقة",
  "tenant.team.summary.awaiting": "بانتظار القبول",
  "tenant.team.summary.none": "لا توجد دعوات بانتظار القبول",
  "tenant.team.summary.yourRole": "دورك",
  "tenant.team.summary.management": "إدارة الوصول مفعّلة",
  "tenant.team.summary.readOnly": "وصول للقراءة فقط",
  "tenant.team.tabs.label": "أقسام الفريق والصلاحيات",
  "tenant.team.tabs.members": "الأعضاء والدعوات",
  "tenant.team.tabs.teams": "فرق الدعم",
  "tenant.team.tabs.accounts": "حسابات التذاكر",
  "tenant.team.tabs.pendingBadge": "{count} معلّقة",
  "tenant.team.tabs.attentionLabel": "تحتاج إلى متابعة",
  "tenant.team.tabs.moreCountLabel": "{count} أو أكثر محمّلة",
  "tenant.team.search.placeholder":
    "ابحث عن الأعضاء أو الدعوات بالاسم أو البريد الإلكتروني أو الدور",
  "tenant.team.search.count": "{visible} من {total}",
  "tenant.team.search.clear": "مسح البحث",
  "tenant.team.search.noMembersTitle": "لا يوجد أعضاء مطابقون",
  "tenant.team.search.noMembersBody":
    "جرّب اسمًا أو بريدًا إلكترونيًا أو دورًا آخر.",
  "tenant.team.search.noInvitationsTitle": "لا توجد دعوات مطابقة",
  "tenant.team.search.noInvitationsBody": "لا تطابق أي دعوة البحث الحالي.",
  "tenant.team.members.title": "أعضاء مساحة العمل",
  "tenant.team.members.body": "الأعضاء المسجلون والأدوار وحالة الوصول الحالية.",
  "tenant.team.columns.member": "العضو",
  "tenant.team.columns.role": "الدور",
  "tenant.team.columns.access": "الوصول",
  "tenant.team.columns.changed": "آخر تغيير",
  "tenant.team.columns.actions": "الإجراءات",
  "tenant.team.invitations.title": "الدعوات",
  "tenant.team.invitations.body":
    "روابط الدعوة أحادية الاستخدام؛ ويبقى التسليم معلّقًا حتى تؤكده خدمة البريد الإلكتروني.",
  "tenant.team.invitations.emailState": "البريد الإلكتروني:",
  "tenant.team.invitations.deliveryInProgress":
    "جارٍ تسليم الدعوة. انتظر اكتمالها قبل تغيير الدعوة.",
  "tenant.team.invitations.expires": "تنتهي",
  "tenant.team.invitations.emptyTitle": "لا توجد دعوات",
  "tenant.team.invitations.emptyBody":
    "ادعُ عضوًا عندما تحتاج مساحة العمل إلى مشغّل آخر.",
  "tenant.team.invitations.restrictedTitle": "تفاصيل الدعوات مقيّدة",
  "tenant.team.invitations.restrictedBody":
    "يمكن للمالكين ومسؤولي المستأجر عرض الدعوات المعلّقة وإدارتها.",
  "tenant.team.notice.resent": "تمت جدولة دعوة جديدة للبريد {email} للتسليم.",
  "tenant.team.notice.revoked": "تم إلغاء دعوة البريد {email}.",
  "tenant.team.notice.scheduled":
    "تمت جدولة الدعوة. لن يعرض WasalX أنها أُرسلت إلا بعد تأكيد التسليم.",
  "tenant.team.notice.updated": "تم تحديث وصول {name} إلى مساحة العمل.",
  "tenant.team.notice.removed": "تمت إزالة {name} من مساحة العمل.",
  "tenant.team.errors.load": "تعذر تحميل وصول الفريق.",
  "tenant.team.errors.unavailable": "وصول الفريق غير متاح",
  "tenant.team.errors.empty": "لم يُرجع WasalX بيانات وصول الفريق.",
  "tenant.team.errors.resend": "فشلت إعادة إرسال الدعوة.",
  "tenant.team.errors.revoke": "فشل إلغاء الدعوة.",
  "tenant.team.errors.delivery": "يحتاج تسليم الدعوة إلى مراجعة المسؤول.",
  "tenant.team.errors.deliveryUnknown":
    "قد يكون التسليم نجح. تحقق من صندوق البريد المستهدف قبل طلب إرسال آخر.",
  "tenant.team.errors.schedule": "تعذرت جدولة الدعوة.",
  "tenant.team.errors.email":
    "تعذرت جدولة الدعوة. تحقّق من «عنوان البريد الإلكتروني» ثم حاول مرة أخرى.",
  "tenant.team.errors.displayName":
    "تعذرت جدولة الدعوة. تحقّق من «اسم العرض» ثم حاول مرة أخرى.",
  "tenant.team.errors.role":
    "تعذرت جدولة الدعوة. تحقّق من «دور مساحة العمل» ثم حاول مرة أخرى.",
  "tenant.team.errors.update": "تعذر تحديث العضوية.",
  "tenant.team.errors.remove": "تعذرت إزالة العضوية.",
  "tenant.team.actions.tryAgain": "حاول مرة أخرى",
  "tenant.team.actions.reload": "إعادة التحميل",
  "tenant.team.actions.invite": "دعوة عضو",
  "tenant.team.actions.manage": "إدارة",
  "tenant.team.actions.scheduling": "جارٍ الجدولة…",
  "tenant.team.actions.resend": "إعادة الإرسال",
  "tenant.team.actions.reviewResend": "مراجعة إعادة الإرسال…",
  "tenant.team.actions.sending": "جارٍ الإرسال…",
  "tenant.team.actions.verifiedResend": "تحققت — أعد الإرسال",
  "tenant.team.actions.revoking": "جارٍ الإلغاء…",
  "tenant.team.actions.revoke": "إلغاء",
  "tenant.team.resendConfirmation.title": "تحقق قبل إعادة الإرسال",
  "tenant.team.resendConfirmation.body":
    "قد يكون البريد السابق وصل بالفعل. تحقق أولاً؛ فقد تؤدي إعادة الإرسال إلى دعوة مكررة.",
  "tenant.team.resendConfirmation.type": "بعد التحقق، اكتب",
  "tenant.team.resendConfirmation.token": "RESEND",
  "tenant.team.actions.cancel": "إلغاء",
  "tenant.team.actions.saving": "جارٍ الحفظ…",
  "tenant.team.invite.eyebrow": "وصول مساحة العمل",
  "tenant.team.invite.title": "دعوة عضو إلى الفريق",
  "tenant.team.invite.body":
    "يمكن استخدام كل رابط دعوة مرة واحدة وتنتهي صلاحيته بعد المدة المحددة.",
  "tenant.team.invite.close": "إغلاق الدعوة",
  "tenant.team.invite.email": "عنوان البريد الإلكتروني",
  "tenant.team.invite.emailPlaceholder": "operator@example.com",
  "tenant.team.invite.name": "اسم العرض",
  "tenant.team.invite.role": "دور مساحة العمل",
  "tenant.team.invite.expiry": "تنتهي خلال أيام",
  "tenant.team.invite.fieldErrors.emailRequired": "أدخل عنوان بريد إلكتروني.",
  "tenant.team.invite.fieldErrors.emailFormat":
    "أدخل عنوان بريد إلكتروني كاملًا، مثل name@example.com.",
  "tenant.team.invite.fieldErrors.nameControl":
    "احذف علامات الجدولة وأحرف التحكم الأخرى من اسم العرض.",
  "tenant.team.invite.fieldErrors.expiryRange":
    "أدخل عددًا صحيحًا من الأيام من {min} إلى {max}.",
  "tenant.team.invite.send": "إرسال الدعوة",
  "tenant.team.member.eyebrow": "الدور والوصول",
  "tenant.team.member.title": "إدارة",
  "tenant.team.member.close": "إغلاق إدارة وصول العضو",
  "tenant.team.member.removeTitle": "إزالة الوصول إلى مساحة العمل؟",
  "tenant.team.member.removeBody":
    "يؤدي ذلك إلى إزالة العضوية فورًا، مع بقاء الهوية العامة وسجل التدقيق دون تغيير.",
  "tenant.team.member.keep": "إبقاء العضو",
  "tenant.team.member.removing": "جارٍ الإزالة…",
  "tenant.team.member.removeAccess": "إزالة الوصول",
  "tenant.team.member.state": "حالة الوصول",
  "tenant.rules.teamPolicy": "رسائل فريقك",
  "tenant.group.configuration.blockers.designatedBot":
    "يوجد بوت آخر مخصص لهذه المجموعة. أوقف ربطه قبل تفعيل هذا الاتصال.",
  "tenant.rules.tester.sender": "المرسل في المحاكاة",
  "tenant.rules.tester.sender.customer": "عميل",
  "tenant.rules.tester.sender.team": "عضو فريق مسجل",
  "tenant.rules.tester.sender.unknown": "هوية غير محددة",
  "tenant.rules.teamPolicy.include": "تضمين رسائل الفريق",
  "tenant.rules.teamPolicy.exclude": "استبعاد رسائل الفريق",
  "tenant.rules.teamPolicy.help":
    "أدر أرقام واتساب للفريق من إعدادات الفريق. تحاكي معاينة الإنشاء هذه رسالة من عميل.",
  "tenant.team.member.whatsapp": "أرقام واتساب (اختيارية)",
  "tenant.team.member.whatsappHelp":
    "أدخل كل رقم دولي في سطر مستقل، مثل \u2066+12025550102\u2069. تتعرف قواعد المجموعات على جميع الأرقام المدرجة كأرقام للفريق. احذف الرقم لإزالة ارتباطه؛ إيقاف الوصول لا يزيل الأرقام.",
  "tenant.team.member.stateActive": "نشط",
  "tenant.team.member.stateSuspended": "موقوف",
  "tenant.team.member.protection":
    "يفرض WasalX أيضًا حماية المالك ومنع المستخدم من قفل نفسه تلقائيًا.",
  "tenant.team.member.remove": "إزالة العضو",
  "tenant.team.member.save": "حفظ الوصول",
  "tenant.setup.defaultName": "خط العمليات",
  "tenant.setup.ariaLabel": "ربط رقم WhatsApp",
  "tenant.setup.eyebrow": "إعداد الاتصال · {step}/{total}",
  "tenant.setup.steps.chooseTitle": "ربط رقم WhatsApp",
  "tenant.setup.steps.reviewTitle": "مراجعة طريقة الاتصال",
  "tenant.setup.steps.readyTitle": "راجع الإعداد وابدأه",
  "tenant.setup.steps.startedTitle": "بدأ إعداد الاتصال",
  "tenant.setup.steps.chooseBody": "اختر المسار المناسب لمجموعاتك التشغيلية.",
  "tenant.setup.steps.reviewBody": "أكّد حدود التشغيل ومخاطر الحساب.",
  "tenant.setup.steps.readyBody":
    "سيسجل WasalX هذا الاتصال ويبدأ تجهيز الموفّر.",
  "tenant.setup.steps.startedBody": "تم تسجيل طلب الاتصال وهو بانتظار التجهيز.",
  "tenant.setup.providers.linkedTitle": "مجموعات WhatsApp الحالية",
  "tenant.setup.providers.linkedBody": "اربط حساب WhatsApp حاليًا كجهاز مرتبط.",
  "tenant.setup.providers.linkedMeta": "متاح الآن · الأنسب للعمليات الحالية",
  "tenant.setup.providers.metaTitle": "واجهة WhatsApp الرسمية",
  "tenant.setup.providers.metaBody":
    "اربط رقمًا على منصة WhatsApp Business لأتمتة المحادثات الفردية.",
  "tenant.setup.providers.metaMeta": "محادثات فردية رسمية",
  "tenant.setup.mode.legend": "وضع الاتصال",
  "tenant.setup.mode.recommendedSelect": "اختيار وضع الاتصال الموصى به",
  "tenant.setup.mode.recommended": "موصى به",
  "tenant.setup.mode.default": "افتراضي",
  "tenant.setup.mode.recommendedBody":
    "الأنسب لاتصالات الأجهزة المرتبطة الجديدة. اختره ما لم يوصِ دعم WasalX بوضع التوافق.",
  "tenant.setup.mode.compatibilitySelect": "اختيار وضع التوافق",
  "tenant.setup.mode.compatibility": "التوافق",
  "tenant.setup.mode.compatibilityMeta": "خيار توافق احتياطي",
  "tenant.setup.mode.compatibilityBody":
    "استخدمه فقط عندما لا يدعم الوضع الموصى به هذا الرقم. لن يبدّل WasalX الأوضاع تلقائيًا.",
  "tenant.setup.mode.fixed":
    "الوضع المحدد ثابت لهذا الاتصال. يحجز WasalX سعة متوافقة ولا يغيّر اتصالًا نشطًا تلقائيًا. يتطلب تغيير الوضع اتصالًا جديدًا.",
  "tenant.setup.name.label": "اسم الاتصال",
  "tenant.setup.name.placeholder": "مثال: خط عمليات الرياض",
  "tenant.setup.name.help": "استخدم اسمًا سيتعرف عليه المسؤولون لاحقًا.",
  "tenant.setup.review.linkedTitle": "اتصال جهاز مرتبط",
  "tenant.setup.review.metaTitle": "اتصال منصة الأعمال الرسمية",
  "tenant.setup.review.linkedBody":
    "هذه الطريقة ليست Meta Cloud API. استخدم رقمًا تشغيليًا مخصصًا، وتجنب الرسائل الجماعية، وأبقِ الهاتف متاحًا أثناء الإعداد.",
  "tenant.setup.review.metaBody":
    "سيتحقق WasalX من الرقم وخطاف الويب قبل تفعيل المحادثات الفردية الرسمية. تظل المجموعات الرسمية غير متاحة ما لم يجتز هذا الرقم لاحقًا تحقق أهلية مباشرًا منفصلًا.",
  "tenant.setup.review.accept": "أفهم هذه القيود وأوافق على سياسة مساحة العمل.",
  "tenant.setup.review.metaGroupsAccept":
    "اختياري: تفعيل المجموعات الرسمية. أوافق على متطلبات الأهلية لدى Meta، والانضمام بالدعوة فقط، والحد الأقصى البالغ 8 مشاركين.",
  "tenant.connection.officialGroups.consentRequired":
    "المجموعات الرسمية غير مفعّلة. لطلب تفعيلها، وافق على قيود المجموعات الاختيارية أدناه ثم اختر مزامنة المجموعات. المحادثات الفردية لا تتطلب ذلك.",
  "tenant.setup.meta.phoneId": "معرّف رقم الهاتف",
  "tenant.setup.meta.phoneIdPlaceholder": "معرّف رقم الهاتف لدى Meta",
  "tenant.setup.meta.wabaId": "معرّف حساب WhatsApp Business",
  "tenant.setup.meta.wabaIdPlaceholder": "معرّف WABA",
  "tenant.setup.meta.token": "رمز وصول مستخدم النظام",
  "tenant.setup.meta.tokenPlaceholder":
    "يُخزّن الرمز مباشرة في مخزن الأسرار الخاص",
  "tenant.setup.meta.tokenHelp":
    "يمسح WasalX هذا الحقل بعد كل محاولة ولا يكتب الرمز في قاعدة بيانات التطبيق أو تخزين المتصفح.",
  "tenant.setup.ready.requestedTitle": "تم طلب التجهيز",
  "tenant.setup.ready.planTitle": "مراجعة الإعداد",
  "tenant.setup.ready.metaAccepted":
    "قبل WasalX طلب المحادثات الفردية الرسمية. جارٍ التحقق من الرقم وخطاف الويب. تظل المجموعات الرسمية غير متاحة حتى يجتاز هذا الرقم تحقق أهلية مباشرًا منفصلًا.",
  "tenant.setup.ready.linkedAccepted":
    "قبل WasalX طلب الجهاز المرتبط. يستمر الإعداد بأمان، وتتوفر أحدث حالة في تفاصيل الاتصال.",
  "tenant.setup.ready.next":
    "لم يتم إرسال أي شيء بعد. ابدأ الإعداد عندما تتأكد من صحة هذه التفاصيل.",
  "tenant.setup.ready.mode": "وضع الاتصال",
  "tenant.setup.ready.official": "WhatsApp الرسمي",
  "tenant.setup.ready.capacity": "سعة الاتصال",
  "tenant.setup.ready.capacityValue":
    "سعة متوافقة محجوزة · دون انتقال احتياطي تلقائي",
  "tenant.setup.ready.protection": "حماية الطلب",
  "tenant.setup.ready.protectionValue": "موقّع ومحمي من إعادة الإرسال",
  "tenant.setup.ready.status": "حالة الإعداد",
  "tenant.setup.errors.request": "تعذر تأكيد طلب الاتصال.",
  "tenant.setup.errors.title": "لم يتم تأكيد طلب الإعداد",
  "tenant.setup.errors.retry":
    "إعادة المحاولة آمنة: لن ينشئ WasalX الاتصال نفسه مرتين.",
  "tenant.setup.errors.reenterToken":
    "ارجع وأدخل الرمز مجددًا؛ فقد مسحه WasalX بعد المحاولة.",
  "tenant.setup.fieldErrors.nameRequired": "أدخل اسم الاتصال.",
  "tenant.setup.fieldErrors.nameTooLong":
    "اختصر الاسم إلى {max} حرف أو أقل.",
  "tenant.setup.fieldErrors.nameControl":
    "احذف علامات الجدولة وفواصل الأسطر وأحرف التحكم الأخرى من الاسم.",
  "tenant.setup.fieldErrors.acceptRequired":
    "وافق على هذه القيود للمتابعة.",
  "tenant.setup.fieldErrors.phoneIdRequired":
    "أدخل معرّف رقم الهاتف من Meta.",
  "tenant.setup.fieldErrors.wabaIdRequired":
    "أدخل معرّف حساب WhatsApp Business من Meta.",
  "tenant.setup.fieldErrors.idDigits":
    "استخدم من {min} إلى {max} رقمًا، دون حروف أو مسافات.",
  "tenant.setup.fieldErrors.tokenRequired":
    "الصق رمز وصول مستخدم النظام.",
  "tenant.setup.fieldErrors.tokenShort":
    "هذا الرمز قصير جدًا. الصق الرمز كاملًا.",
  "tenant.setup.actions.close": "إغلاق إعداد الاتصال",
  "tenant.setup.actions.cancel": "إلغاء",
  "tenant.setup.actions.back": "رجوع",
  "tenant.setup.actions.continue": "متابعة",
  "tenant.setup.actions.creating": "جارٍ الإنشاء…",
  "tenant.setup.actions.start": "بدء الإعداد",
  "tenant.setup.actions.view": "عرض الاتصال",
  "tenant.privacy.action.cancel": "إلغاء",
  "tenant.privacy.action.close": "إغلاق",
  "tenant.privacy.action.createHold": "إنشاء حجز",
  "tenant.privacy.action.creating": "جارٍ الإنشاء…",
  "tenant.privacy.action.discard": "تجاهل",
  "tenant.privacy.action.download": "تنزيل",
  "tenant.privacy.action.inspect": "فحص",
  "tenant.privacy.action.keepHold": "الإبقاء على الحجز",
  "tenant.privacy.action.openExport": "فتح التصدير",
  "tenant.privacy.action.permanentDelete": "الحذف نهائيًا",
  "tenant.privacy.action.preparing": "جارٍ التجهيز…",
  "tenant.privacy.action.reauthenticate": "إعادة المصادقة",
  "tenant.privacy.action.release": "رفع",
  "tenant.privacy.action.releaseHold": "رفع الحجز",
  "tenant.privacy.action.releasing": "جارٍ رفع الحجز…",
  "tenant.privacy.action.reload": "إعادة تحميل بيانات الخصوصية",
  "tenant.privacy.action.requestDeletion": "طلب الحذف",
  "tenant.privacy.action.requestExport": "طلب التصدير",
  "tenant.privacy.action.retry": "إعادة المحاولة",
  "tenant.privacy.action.retryRequest": "إعادة محاولة الطلب",
  "tenant.privacy.action.savePolicy": "حفظ السياسة",
  "tenant.privacy.action.saving": "جارٍ الحفظ…",
  "tenant.privacy.action.scheduling": "جارٍ الجدولة…",
  "tenant.privacy.action.submitting": "جارٍ الإرسال…",
  "tenant.privacy.common.characterCount": "{count} / {max}",
  "tenant.privacy.common.exactScope": "قيمة النطاق الدقيقة",
  "tenant.privacy.common.readOnly": "للقراءة فقط",
  "tenant.privacy.common.restricted": "مقيّد",
  "tenant.privacy.common.tryAgain": "المحاولة مرة أخرى",
  "tenant.privacy.common.unavailable": "غير متاح",
  "tenant.privacy.demo.body":
    "معالجة الخصوصية المباشرة غير متاحة في مساحة العمل النموذجية المخصصة للقراءة فقط.",
  "tenant.privacy.demo.content": "المحتوى",
  "tenant.privacy.demo.destructive": "الإجراءات الإتلافية",
  "tenant.privacy.demo.destructiveBody":
    "يلزم تسجيل دخول حديث وتأكيد صريح في بيئة الإنتاج.",
  "tenant.privacy.demo.hidden": "مخفي افتراضيًا",
  "tenant.privacy.demo.hiddenBody": "لا يظهر هنا أي نص رسالة أو مفتاح كائن.",
  "tenant.privacy.demo.liveOnly": "مساحة العمل المباشرة فقط",
  "tenant.privacy.demo.liveOnlyBody": "تُهيأ لكل مساحة عمل مستأجر معزولة.",
  "tenant.privacy.demo.noOperations": "لا توجد عمليات خصوصية مباشرة",
  "tenant.privacy.demo.noOperationsBody":
    "الاحتفاظ والحجوزات القانونية والتصدير والحذف والتنزيلات الموقعة غير متصلة. لا تُحمّل سجلات خصوصية مباشرة في مساحة العمل النموذجية.",
  "tenant.privacy.demo.readOnly": "مساحة عمل نموذجية · للقراءة فقط",
  "tenant.privacy.demo.title": "الخصوصية والاحتفاظ",
  "tenant.privacy.detail.attempts": "المحاولات",
  "tenant.privacy.detail.body":
    "تُستبعد عمدًا نصوص الرسائل ومسارات التخزين وبيانات الاعتماد والروابط الموقعة.",
  "tenant.privacy.detail.closeAria": "إغلاق تفاصيل طلب الخصوصية",
  "tenant.privacy.detail.created": "تاريخ الإنشاء",
  "tenant.privacy.detail.eyebrow": "تفاصيل الطلب",
  "tenant.privacy.detail.loading": "جارٍ تحميل تفاصيل الطلب",
  "tenant.privacy.detail.noSummary": "لم يُكتب ملخص المعالجة بعد.",
  "tenant.privacy.detail.scopeValue": "قيمة النطاق",
  "tenant.privacy.detail.stage": "مرحلة المعالجة",
  "tenant.privacy.detail.state": "الحالة",
  "tenant.privacy.detail.summary": "ملخص المعالجة المحدود",
  "tenant.privacy.detail.title": "تفاصيل طلب الخصوصية",
  "tenant.privacy.detail.type": "النوع",
  "tenant.privacy.detail.unavailable": "تفاصيل الطلب غير متاحة",
  "tenant.privacy.download.body":
    "مدة الرابط: {seconds} ثانية. تنتهي صلاحية الملف المخزن بصورة مستقلة وفق سياسة المستأجر.",
  "tenant.privacy.download.previewVerified": "تم التحقق من الرابط النموذجي",
  "tenant.privacy.download.title": "التنزيل الموقع لمدة خمس دقائق جاهز",
  "tenant.privacy.error.createHold": "تعذر إنشاء الحجز القانوني.",
  "tenant.privacy.error.holdBlocksDeletion":
    "يمنع حجز قانوني نشط هذا الحذف. ارفع الحجز من «الحجوزات القانونية»، ثم اطلب الحذف مجددًا.",
  "tenant.privacy.error.invalidDownload":
    "لم تستوفِ استجابة التنزيل الموقع عقد الأمان المحدد بخمس دقائق.",
  "tenant.privacy.error.load": "تعذر تحميل عناصر التحكم في الخصوصية.",
  "tenant.privacy.error.loadDetail": "تعذر تحميل تفاصيل الطلب.",
  "tenant.privacy.error.missingPolicy": "لم يُرجع WasalX سياسة احتفاظ.",
  "tenant.privacy.error.prepareDownload": "تعذر تجهيز رابط التصدير.",
  "tenant.privacy.error.releaseHold": "تعذر رفع الحجز القانوني.",
  "tenant.privacy.error.retryRequest": "تعذرت إعادة محاولة طلب الخصوصية.",
  "tenant.privacy.error.savePolicy": "تعذر حفظ سياسة الاحتفاظ.",
  "tenant.privacy.error.submitRequest": "تعذر إرسال طلب الخصوصية.",
  "tenant.privacy.error.unavailable": "عناصر التحكم في الخصوصية غير متاحة",
  "tenant.privacy.holdDialog.body":
    "يمنع الحجز بدء عملية الحذف المطابقة أو إكمالها.",
  "tenant.privacy.holdDialog.closeAria": "إغلاق نافذة الحجز القانوني",
  "tenant.privacy.holdDialog.expiryHelp": "اتركه فارغًا لرفع الحجز يدويًا.",
  "tenant.privacy.holdDialog.eyebrow": "حفظ الأدلة",
  "tenant.privacy.holdDialog.optionalExpiry": "انتهاء صلاحية اختياري",
  "tenant.privacy.holdDialog.protectedScope": "النطاق المحمي",
  "tenant.privacy.holdDialog.scopeHelp":
    "تُخزن داخل هذا المستأجر؛ لا يرى المدققون سوى وجود قيمة محمية.",
  "tenant.privacy.holdDialog.title": "إنشاء حجز قانوني",
  "tenant.privacy.holds.body":
    "يُحظر الحذف لنطاقات المستأجر أو حالة الدعم أو المرجع أو المشارك أو المجموعة أو مستخدم الدعم المحمية.",
  "tenant.privacy.holds.emptyBody":
    "أنشئ حجزًا قبل بدء الحذف عندما يلزم حفظ الأدلة.",
  "tenant.privacy.holds.emptyTitle": "لا توجد حجوزات قانونية",
  "tenant.privacy.holds.noExpiry": "دون انتهاء صلاحية",
  "tenant.privacy.holds.title": "الحجوزات القانونية",
  "tenant.privacy.loading": "جارٍ تحميل عناصر التحكم في الخصوصية والاحتفاظ",
  "tenant.rules.sample.default":
    "يرجى التحقق من الشحنة ١٢٣٤٥٦٧٨٩٠ وABC7654321 — العميل ينتظر.",
  "tenant.rules.sample.investigate": "يرجى التحقق من {example}",
  "tenant.rules.activeSet": "مجموعة القواعد النشطة",
  "tenant.rules.noActiveSet": "لا توجد مجموعة قواعد نشطة",
  "tenant.rules.governedVersion": "الإصدار النشط",
  "tenant.rules.noActiveSetBody":
    "أنشئ إصدارًا محكومًا وفعّله قبل إسناد المجموعات.",
  "tenant.rules.new": "قاعدة جديدة",
  "tenant.rules.versionShort": "إ",
  "tenant.rules.matches": "تطابقات",
  "tenant.rules.matches.one": "تطابق",
  "tenant.rules.inspectNamed": "فحص {name}",
  "tenant.rules.priorityHelp":
    "تعمل القواعد حسب الأولوية. قد تطابق الرسالة عدة مراجع فريدة.",
  "tenant.rules.compareVersions": "مقارنة الإصدارات",
  "tenant.rules.tester.title": "الاختبار المباشر",
  "tenant.rules.tester.body": "اختبر توحيد الصيغة والمطابقة قبل التفعيل.",
  "tenant.rules.tester.sampleLabel": "نموذج رسالة واتساب",
  "tenant.rules.tester.groupLabel": "الاختبار حسب المجموعة",
  "tenant.rules.tester.defaultGroup": "المجموعة الافتراضية",
  "tenant.rules.tester.groupOptionWithMembers": "{name} · {members} عضوًا",
  "tenant.rules.tester.groupOptionDetailed":
    "{name} · {connection} · {members} عضوًا",
  "tenant.rules.tester.groupOptionDetailedUnknown":
    "{name} · {connection} · الأعضاء: —",
  "tenant.rules.tester.unknownConnection": "الاتصال غير متاح",
  "tenant.rules.tester.loadMoreGroups": "تحميل المزيد من المجموعات",
  "tenant.rules.tester.loadingGroups": "جارٍ تحميل المجموعات…",
  "tenant.rules.tester.groupLoadFailed": "تعذر تحميل المزيد من المجموعات.",
  "tenant.rules.tester.groupLimit":
    "تقبل هذه المجموعة حتى {limit} مرجعًا فريدًا في الرسالة.",
  "tenant.rules.tester.limitExceeded":
    "ستُحجز للمراجعة لأنها تتجاوز حد المجموعة البالغ {limit}.",
  "tenant.rules.tester.warning.OVERLAPPING_RULES":
    "تتداخل عدة قواعد على المرجع نفسه.",
  "tenant.rules.tester.warning.BROAD_MATCH":
    "القاعدة واسعة لهذا النموذج. اختبر مزيدًا من الأمثلة السلبية قبل التفعيل.",
  "tenant.rules.tester.warning.TEAM_SENDER_EXCLUDED":
    "تستبعد سياسة القاعدة المحددة رسائل الفريق والمرسلين غير محددي الهوية.",
  "tenant.rules.tester.warning.MATCH_LIMIT_REACHED":
    "توقف الاختبار المحدود مبكرًا. ضيّق القاعدة قبل التفعيل.",
  "tenant.rules.tester.digitHelp": "تُوحّد الأرقام العربية الهندية تلقائيًا.",
  "tenant.rules.tester.noRules": "أنشئ قاعدة وفعّلها قبل اختبار الرسالة.",
  "tenant.rules.tester.placeholder":
    "شغّل النموذج لمعاينة روابط الحالات الدقيقة.",
  "tenant.rules.tester.references.zero": "لم تتطابق أي مراجع",
  "tenant.rules.tester.references.one": "تطابق مرجع واحد",
  "tenant.rules.tester.references.many": "تطابق {count} من المراجع",
  "tenant.rules.tester.supportCases.zero": "لن تُنشأ أو تُحدّث أي حالة دعم",
  "tenant.rules.tester.supportCases.one": "ستُنشأ أو تُحدّث حالة دعم واحدة",
  "tenant.rules.tester.supportCases.many":
    "سيُنشأ أو يُحدّث {count} من حالات الدعم",
  "tenant.rules.referencesMatched": "مراجع متطابقة",
  "tenant.rules.wouldCreateOrUpdate": "سيُنشئ أو يحدّث",
  "tenant.rules.supportCases": "حالات دعم",
  "tenant.rules.normalizedInput": "الإدخال الموحّد",
  "tenant.rules.inspector.eyebrow": "إصدار القاعدة",
  "tenant.rules.inspector.body":
    "افحص أداة المطابقة الدقيقة المعروضة في الإصدار النشط.",
  "tenant.rules.inspector.close": "إغلاق إصدار القاعدة",
  "tenant.rules.matcher": "أداة المطابقة",
  "tenant.rules.matcher.exact_length": "طول الرقم الدقيق",
  "tenant.rules.matcher.prefix_length": "البادئة وطول الرقم",
  "tenant.rules.matcher.starts_with": "يبدأ بـ",
  "tenant.rules.matcher.contains": "يحتوي على",
  "tenant.rules.matcher.advanced": "تعبير متقدم",
  "tenant.rules.priority": "الأولوية",
  "tenant.rules.version": "الإصدار",
  "tenant.rules.state": "الحالة",
  "tenant.rules.state.draft": "مسودة",
  "tenant.rules.state.active": "نشط",
  "tenant.rules.state.retired": "متقاعد",
  "tenant.rules.expression": "التعبير",
  "tenant.rules.condition": "الشرط",
  "tenant.rules.inspector.notConfigured": "غير محدد",
  "tenant.rules.advancedDetails": "عرض التعبير المتقدم",
  "tenant.rules.governance.eyebrow": "حوكمة القواعد",
  "tenant.rules.governance.title": "المقارنة أو التفعيل أو الاستعادة",
  "tenant.rules.governance.body":
    "ينشئ كل تغيير إصدارًا جديدًا، وتبقى الإصدارات السابقة كما هي. إذا غيّر شخص آخر هذه القواعد قبلك، يتوقف تغييرك لتراجعه. ويُسجَّل كل إجراء في سجل التدقيق.",
  "tenant.rules.governance.close": "إغلاق حوكمة القواعد",
  "tenant.rules.governance.loading": "جارٍ تحميل الإصدارات…",
  "tenant.rules.governance.history": "سجل الإصدارات",
  "tenant.rules.governance.historyBody":
    "يمكن تفعيل المسودات واستعادة الإصدارات المتقاعدة كإصدار جديد.",
  "tenant.rules.governance.loadOlder": "تحميل الإصدارات الأقدم",
  "tenant.rules.governance.loadingOlder": "جارٍ تحميل الإصدارات الأقدم…",
  "tenant.rules.rulesCountLabel": "قواعد",
  "tenant.rules.revision": "تحديث",
  "tenant.rules.comparison.title": "مقارنة الإصدارات",
  "tenant.rules.comparison.body":
    "لا يمكن مقارنة إلا الإصدارات من عائلة القواعد نفسها.",
  "tenant.rules.comparison.from": "من",
  "tenant.rules.comparison.to": "إلى",
  "tenant.rules.comparison.added": "مضاف",
  "tenant.rules.comparison.removed": "محذوف",
  "tenant.rules.comparison.changed": "متغير",
  "tenant.rules.comparison.unchanged": "دون تغيير",
  "tenant.rules.comparison.changedFields": "الحقول المتغيرة في {name}",
  "tenant.rules.comparison.noMaterialChanges":
    "لا توجد تغييرات جوهرية في الحقول",
  "tenant.rules.comparison.selectTwo": "اختر إصدارين",
  "tenant.rules.comparison.readOnly":
    "المقارنة للقراءة فقط ولا تغيّر التوجيه النشط.",
  "tenant.rules.change.added": "مضاف",
  "tenant.rules.change.removed": "محذوف",
  "tenant.rules.change.changed": "متغير",
  "tenant.rules.change.unchanged": "دون تغيير",
  "tenant.rules.operation.activation": "التفعيل",
  "tenant.rules.operation.rollback": "الاستعادة",
  "tenant.rules.operation.activateTitle": "تفعيل الإصدار {version}؟",
  "tenant.rules.operation.restoreTitle": "استعادة الإصدار {version}؟",
  "tenant.rules.operation.activateBody":
    "يُحال الإصدار النشط الحالي إلى التقاعد وتنتقل كل المجموعات المسندة معًا.",
  "tenant.rules.operation.restoreBody":
    "يُنسخ المحتوى التاريخي إلى إصدار نشط جديد ويبقى المصدر دون تغيير.",
  "tenant.rules.operation.typeRollback": "اكتب",
  "tenant.rules.operation.rollbackConfirmation": "ROLLBACK",
  "tenant.rules.operation.typeRollbackSuffix": "لاستعادة هذا الإصدار التاريخي.",
  "tenant.rules.readiness.passed": "اجتاز فحص الجاهزية",
  "tenant.rules.readiness.blocked": "التفعيل محظور",
  "tenant.rules.readiness.enabledRules": "قواعد مفعلة",
  "tenant.rules.readiness.examplesChecked": "أمثلة محفوظة تم فحصها",
  "tenant.rules.readiness.checking": "جارٍ فحص الجاهزية…",
  "tenant.rules.readiness.issue.noEnabledRules":
    "فعّل قاعدة واحدة على الأقل قبل التفعيل.",
  "tenant.rules.readiness.issue.duplicateMatcher":
    "تستخدم قاعدتان مفعّلتان المطابقة نفسها. اجعل إحداهما مختلفة أو عطّلها.",
  "tenant.rules.readiness.issue.noSavedExamples":
    "أضف أمثلة محفوظة إلى هذه القاعدة قبل التفعيل.",
  "tenant.rules.readiness.issue.invalidSavedExample":
    "تعذر فحص مثال محفوظ. راجعه واحفظه مرة أخرى.",
  "tenant.rules.readiness.issue.savedExampleMismatch":
    "لم يعد مثال محفوظ ينتج المراجع المتوقعة. حدّث القاعدة أو المثال.",
  "tenant.rules.readiness.issue.overlappingRules":
    "يطابق مثال محفوظ عدة قواعد. اجعل القواعد مميزة.",
  "tenant.rules.readiness.issue.broadMatch":
    "قد تطابق قاعدة رسائل أكثر من المقصود. راجعها قبل التفعيل.",
  "tenant.rules.readiness.issue.matchLimitReached":
    "يتجاوز مثال محفوظ حد المطابقات. ضيّق قواعد المطابقة.",
  "tenant.rules.readiness.issue.unknown":
    "تحتاج الجاهزية إلى مراجعة. حدّث الحالة أو عدّل القواعد قبل التفعيل.",
  "tenant.rules.empty.title": "لا توجد إصدارات قواعد محكومة",
  "tenant.rules.empty.body": "أنشئ مجموعة قواعد لبدء سجل إصداراتها.",
  "tenant.rules.notice.activated": "تم تفعيل الإصدار {version}.",
  "tenant.rules.notice.cloned": "تم إنشاء إصدار مسودة. راجعه قبل التفعيل.",
  "tenant.rules.actions.clone": "إصدار مسودة جديد",
  "tenant.rules.notice.restored":
    "تمت استعادة الإصدار {version} كإصدار نشط جديد.",
  "tenant.rules.errors.test": "تعذر إكمال اختبار القاعدة.",
  "tenant.rules.errors.versionsLoad": "تعذر تحميل إصدارات مجموعة القواعد.",
  "tenant.rules.errors.compare": "تعذرت مقارنة الإصدارين.",
  "tenant.rules.errors.readiness": "تعذر التحقق من الجاهزية.",
  "tenant.rules.errors.operation": "تعذر تأكيد عملية مجموعة القواعد.",
  "tenant.rules.errors.noReference":
    "لم ينتج النموذج مرجعًا. عدّل التعبير أو النموذج قبل الحفظ.",
  "tenant.rules.errors.safeTest": "تعذر إكمال اختبار القاعدة الآمن.",
  "tenant.rules.errors.testBeforeSave":
    "شغّل اختبارًا آمنًا ناجحًا بالقاعدة والنموذج الحاليين قبل الحفظ.",
  "tenant.rules.errors.save": "تعذر حفظ القاعدة.",
  "tenant.rules.errors.actions": "تعذر تحميل الإجراءات المتاحة.",
  "tenant.rules.command.title": "أمر المجموعة",
  "tenant.rules.command.enable": "تشغيل إجراء مهيأ",
  "tenant.rules.command.enableBody":
    "تفتح الرسائل التي تبدأ بهذا الأمر حالة دعم أو تحدّثها، ثم تنفذ إجراء الإضافة المحدد وترد في المجموعة.",
  "tenant.rules.command.action": "إجراء الإضافة",
  "tenant.rules.command.selectAction": "اختر إجراءً نشطًا",
  "tenant.rules.command.getOnly":
    "تظهر الإجراءات النشطة التي تدعم أوامر المجموعات.",
  "tenant.rules.command.noActions": "أنشئ إجراء إضافة متوافقًا وفعّله أولًا.",
  "tenant.rules.command.input": "مدخلات الإجراء",
  "tenant.rules.command.inputBody":
    "اربط حقول الإجراء بمتغيرات الرسالة أو المطابقة أو الحالة.",
  "tenant.rules.command.inputKey": "مفتاح الحقل",
  "tenant.rules.command.inputValue": "قيمة أو متغير",
  "tenant.rules.command.inputValueExample": "{{message.argument}}",
  "tenant.rules.command.remove": "إزالة",
  "tenant.rules.command.addInput": "+ إضافة مدخل",
  "tenant.rules.command.successReply": "رد النجاح",
  "tenant.rules.command.successDefault":
    "اكتمل بنجاح. الحالة {{ticket.number}}.",
  "tenant.rules.command.failureReply": "رد الفشل",
  "tenant.rules.command.failureDefault":
    "تعذر إكمال هذا الأمر. {{action.error}}",
  "tenant.rules.command.variables":
    "المتغيرات المتاحة: {{message.text}} و{{message.argument}} و{{match.value}} و{{ticket.id}} و{{ticket.number}} وحقول الاستجابة و{{action.error}} عند الفشل.",
  "tenant.rules.modal.sampleDefault": "الشحنة ١٢٣٤٥٦٧٨٩٠ تحتاج إلى متابعة",
  "tenant.rules.modal.candidateName": "قاعدة مرشحة",
  "tenant.rules.modal.creationValidation": "التحقق عند الإنشاء",
  "tenant.rules.modal.eyebrow": "قاعدة جديدة",
  "tenant.rules.modal.title": "إنشاء قاعدة معرّف",
  "tenant.rules.modal.body":
    "يجب أن يجتاز كل مرشح الاختبار الآمن نفسه المستخدم قبل التفعيل.",
  "tenant.rules.modal.close": "إغلاق إنشاء القاعدة",
  "tenant.rules.modal.name": "اسم القاعدة",
  "tenant.rules.modal.namePlaceholder": "مثال: تصريح الإرجاع",
  "tenant.rules.modal.matcherType": "نوع المطابقة",
  "tenant.rules.modal.prefix": "البادئة",
  "tenant.rules.modal.prefixPlaceholder": "ABC",
  "tenant.rules.modal.digitLength": "عدد الأرقام",
  "tenant.rules.modal.safeExpression": "تعبير آمن",
  "tenant.rules.modal.literalPattern": "نمط حرفي",
  "tenant.rules.modal.advancedPlaceholder": "[A-Z]{3}[0-9]{7}",
  "tenant.rules.modal.literalPlaceholder": "VIP-",
  "tenant.rules.modal.advancedHelp":
    "تُرفض تعبيرات النظر للخلف والمراجع الخلفية والتعبيرات التي تطابق نصًا فارغًا.",
  "tenant.rules.modal.literalHelp":
    "المطابقة غير حساسة لحالة الأحرف وتُقيّم بصورة متسقة.",
  "tenant.rules.modal.representativeMessage": "رسالة تمثيلية",
  "tenant.rules.modal.generatedExpression": "التعبير المُنشأ",
  "tenant.rules.modal.addPattern": "أضف نمطًا",
  "tenant.rules.modal.testPassed": "نجح الاختبار الآمن. تمت مطابقة",
  "tenant.rules.modal.testRequired": "الاختبار الآمن مطلوب",
  "tenant.rules.modal.testRequiredBody":
    "يبقى الحفظ مقفلاً كلما تغيرت القاعدة أو النموذج.",
  "tenant.rules.actions.testing": "جارٍ الاختبار…",
  "tenant.rules.actions.runTest": "تشغيل الاختبار",
  "tenant.rules.actions.close": "إغلاق",
  "tenant.rules.actions.useInTester": "استخدامه في الاختبار المباشر",
  "tenant.rules.actions.dismiss": "تجاهل",
  "tenant.rules.actions.refresh": "تحديث",
  "tenant.rules.actions.refreshing": "جارٍ التحديث…",
  "tenant.rules.actions.compare": "مقارنة",
  "tenant.rules.actions.comparing": "جارٍ المقارنة…",
  "tenant.rules.actions.activateEllipsis": "تفعيل…",
  "tenant.rules.actions.rollbackEllipsis": "استعادة…",
  "tenant.rules.actions.cancel": "إلغاء",
  "tenant.rules.actions.recording": "جارٍ التسجيل…",
  "tenant.rules.actions.activateVersion": "تفعيل الإصدار",
  "tenant.rules.actions.createRollback": "إنشاء إصدار مستعاد",
  "tenant.rules.actions.testingSafely": "جارٍ الاختبار بأمان…",
  "tenant.rules.actions.runSafeTest": "تشغيل الاختبار الآمن",
  "tenant.rules.actions.saving": "جارٍ الحفظ…",
  "tenant.rules.actions.saveRule": "حفظ القاعدة",
  "tenant.deliveries.table.case": "الحالة",
  "tenant.deliveries.table.group": "الوجهة",
  "tenant.deliveries.table.message": "الرسالة",
  "tenant.deliveries.table.status": "الحالة",
  "tenant.deliveries.table.updated": "آخر تحديث",
  "tenant.deliveries.table.openCase": "فتح الحالة \u2068{reference}\u2069",
  "tenant.deliveries.table.noCase": "لا توجد حالة دعم",
  "tenant.deliveries.contentRedacted": "محتوى الرسالة محجوب",
  "tenant.deliveries.terminalFailureHelp":
    "لا تُعاد تلقائيًا الرسائل ذات أخطاء التحقق أو الاتصال الدائمة.",
  "tenant.deliveries.correctedReply": "إنشاء رد دعم مصحح",
  "tenant.deliveries.resolveEarlierPart": "معالجة جزء الرسالة السابق",
  "tenant.deliveries.hold.reasonLabel": "سبب الانتظار",
  "tenant.deliveries.hold.reason.waiting_for_inbound":
    "بانتظار أن يرسل العميل رسالة أولا",
  "tenant.deliveries.hold.reason.rate_limited":
    "بانتظار أن يقبل الاتصال المزيد من الرسائل",
  "tenant.deliveries.hold.reason.policy_paused":
    "الإرسال متوقف مؤقتا حسب سياسة مساحة العمل",
  "tenant.deliveries.hold.reason.connection_not_ready":
    "بانتظار أن يصبح الاتصال جاهزا",
  "tenant.deliveries.hold.reason.destination_unavailable":
    "بانتظار أن تصبح الوجهة متاحة",
  "tenant.deliveries.hold.reason.waiting": "بانتظار إعادة محاولة آمنة",
  "tenant.deliveries.hold.nextAttempt": "الفحص التلقائي التالي:",
  "tenant.deliveries.hold.expires": "ينتهي الانتظار الحالي:",
  "tenant.deliveries.workspaceLabel": "مساحة عمل التسليم",
  "tenant.deliveries.filterLabel": "تصفية عمليات التسليم",
  "tenant.deliveries.messageDelivery": "تسليم الرسائل",
  "tenant.deliveries.empty.title": "لا توجد عمليات تسليم رسائل بعد",
  "tenant.deliveries.empty.body":
    "ستظهر هنا الرسائل المرسلة عبر WasalX مع أحدث حالة تسليم لها.",
  "tenant.deliveries.empty.filteredTitle":
    "لا توجد عمليات تسليم تطابق هذا المرشح",
  "tenant.deliveries.empty.filteredBody":
    "اختر مرشحًا آخر لمراجعة قائمة انتظار التسليم.",
  "tenant.deliveries.operatorReview": "مراجعة المشغل",
  "tenant.deliveries.filters.all": "الكل",
  "tenant.deliveries.filters.needsAttention": "تحتاج إلى متابعة",
  "tenant.deliveries.filters.delivered": "تم التسليم",
  "tenant.deliveries.filters.queued": "في قائمة الانتظار",
  "tenant.deliveries.preview.title": "عناصر التحكم المباشرة غير متاحة",
  "tenant.deliveries.preview.body":
    "تتوفر التأكيدات التفصيلية وعناصر إعادة الإرسال في مساحة العمل المباشرة فقط.",
  "tenant.deliveries.errors.reveal": "تعذر إظهار محتوى الرسالة.",
  "tenant.deliveries.errors.reviewQueue": "تعذر تحميل قائمة مراجعة المشغل.",
  "tenant.deliveries.errors.details": "تعذر تحميل تفاصيل التسليم.",
  "tenant.deliveries.errors.reviewDetails": "تعذر تحميل تفاصيل المراجعة.",
  "tenant.deliveries.errors.reviewAction": "تعذر تأكيد إجراء المراجعة.",
  "tenant.deliveries.errors.loadOlder": "تعذر تحميل عمليات التسليم الأقدم.",
  "tenant.deliveries.loadOlder": "تحميل عمليات التسليم الأقدم",
  "tenant.deliveries.loadingOlder": "جارٍ تحميل عمليات التسليم الأقدم…",
  "tenant.deliveries.reveal.eyebrow": "محتوى حساس",
  "tenant.deliveries.reveal.title": "إظهار هذه الرسالة الصادرة؟",
  "tenant.deliveries.reveal.body":
    "المحتوى مخفي افتراضيًا. يقتصر إظهاره على هذه الشاشة ويُنشئ حدث تدقيق.",
  "tenant.deliveries.reveal.cancelLabel": "إلغاء إظهار الرسالة",
  "tenant.deliveries.reveal.investigationOnly": "استخدمه للتحقيق التشغيلي فقط",
  "tenant.deliveries.reveal.hideSoon": "أخفِ المحتوى فور فهم مشكلة التسليم.",
  "tenant.deliveries.retryUnknown.label": "تأكيد إعادة محاولة تسليم غير محسوم",
  "tenant.deliveries.retryUnknown.eyebrow": "الحماية من الإرسال المكرر",
  "tenant.deliveries.retryUnknown.title": "تحقق قبل الإرسال مجددًا",
  "tenant.deliveries.retryUnknown.body":
    "ربما قُبل هذا الرد بالفعل. تحقق من الوجهة وأعد المحاولة فقط إذا كانت الرسالة غير موجودة بالتأكيد.",
  "tenant.deliveries.retryUnknown.cancelLabel": "إلغاء إعادة المحاولة",
  "tenant.deliveries.retryUnknown.warning":
    "قد يؤدي تكرار المحاولة دون تحقق إلى نشر رد الموظف نفسه مرتين.",
  "tenant.deliveries.retryUnknown.type": "اكتب",
  "tenant.deliveries.retryUnknown.confirmation": "RETRY",
  "tenant.deliveries.retryUnknown.typeSuffix": "بعد التحقق من الوجهة.",
  "tenant.deliveries.retryUnknown.confirm": "تحققت — أعد المحاولة",
  "tenant.deliveries.actions.hide": "إخفاء",
  "tenant.deliveries.actions.revealEllipsis": "إظهار…",
  "tenant.deliveries.actions.verifyRetry": "تحقق وأعد المحاولة…",
  "tenant.deliveries.actions.retry": "إعادة المحاولة",
  "tenant.deliveries.actions.retrying": "جارٍ جدولة إعادة المحاولة…",
  "tenant.deliveries.actions.reviewOutcome": "مراجعة النتيجة",
  "tenant.deliveries.actions.inspect": "فحص",
  "tenant.deliveries.actions.cancel": "إلغاء",
  "tenant.deliveries.actions.revealing": "جارٍ الإظهار…",
  "tenant.deliveries.actions.revealAndAudit": "إظهار وتسجيل",
  "tenant.deliveries.actions.refresh": "تحديث",
  "tenant.deliveries.actions.refreshing": "جارٍ التحديث…",
  "tenant.deliveries.actions.reauthenticate": "إعادة المصادقة",
  "tenant.deliveries.review.loading": "جارٍ تحميل تفاصيل المراجعة…",
  "tenant.deliveries.review.unavailable": "قائمة المراجعة غير متاحة",
  "tenant.deliveries.review.title": "قائمة المراجعة اليدوية",
  "tenant.deliveries.review.body":
    "لا يُحتفظ بالمحتوى المرفوض هنا. تُعرض فقط بيانات السبب والتوجيه المحدودة.",
  "tenant.deliveries.review.reason": "السبب",
  "tenant.deliveries.review.context": "السياق",
  "tenant.deliveries.review.source": "المصدر",
  "tenant.deliveries.review.created": "تاريخ الإنشاء",
  "tenant.deliveries.review.action": "الإجراء",
  "tenant.deliveries.review.workspace": "مساحة العمل",
  "tenant.deliveries.review.methodUnavailable": "طريقة الاتصال غير مسجلة",
  "tenant.deliveries.review.review": "مراجعة",
  "tenant.deliveries.review.emptyTitle": "قائمة المراجعة خالية",
  "tenant.deliveries.review.emptyBody":
    "ستظهر هنا الرسائل والوسائط التي تتطلب إجراءً محددًا من المشغل.",
  "tenant.deliveries.review.reason.identifier_limit_exceeded":
    "تم تجاوز حد المعرّفات",
  "tenant.deliveries.review.reason.media_malware_detected": "اكتُشف ملف غير آمن",
  "tenant.deliveries.review.reason.media_too_large":
    "المرفق أكبر من الحد المسموح",
  "tenant.deliveries.review.reason.media_type_unsafe": "نوع المرفق غير مسموح",
  "tenant.deliveries.review.reason.media_download_rejected": "تعذر قبول المرفق",
  "tenant.deliveries.review.reason.outbound_media_rejected":
    "رُفضت الوسائط الصادرة",
  "tenant.deliveries.review.reason.provider_delivery_failed":
    "يحتاج التسليم إلى المراجعة",
  "tenant.deliveries.review.reason.provider_outcome_unknown":
    "نتيجة التسليم غير محسومة",
  "tenant.deliveries.review.reason.non_retryable_review":
    "تحتاج الرسالة إلى المراجعة",
  "tenant.deliveries.review.reason.group_action_outcome_unknown":
    "نتيجة الإجراء الخارجي غير محسومة",
  "tenant.deliveries.review.reason.unknown": "يحتاج إلى مراجعة المشغل",
  "tenant.deliveries.review.summary.identifier_limit_exceeded":
    "تضمنت الرسالة معرّفات أكثر مما تسمح به مساحة العمل.",
  "tenant.deliveries.review.summary.media_malware_detected":
    "حُظر المرفق بواسطة فحوصات الأمان الخاصة بمساحة العمل.",
  "tenant.deliveries.review.summary.media_too_large":
    "يتجاوز المرفق الحد الأقصى للحجم المهيأ.",
  "tenant.deliveries.review.summary.media_type_unsafe":
    "نوع هذا المرفق غير مسموح في مساحة العمل.",
  "tenant.deliveries.review.summary.media_download_rejected":
    "تعذر استرداد المرفق وقبوله بأمان.",
  "tenant.deliveries.review.summary.outbound_media_rejected":
    "لم يجتز المرفق فحوصات الأمان الخاصة بمساحة العمل.",
  "tenant.deliveries.review.summary.provider_delivery_failed":
    "تعذر إكمال التسليم ويحتاج إلى مراجعة المشغل.",
  "tenant.deliveries.review.summary.provider_outcome_unknown":
    "تعذر تأكيد نتيجة التسليم. تحقق منها قبل إعادة المحاولة.",
  "tenant.deliveries.review.summary.non_retryable_review":
    "تعذر استمرار معالجة الرسالة تلقائيا وتحتاج إلى مراجعة المشغل.",
  "tenant.deliveries.review.summary.group_action_outcome_unknown":
    "تعذر تأكيد نتيجة الإجراء الخارجي. تحقق منها قبل إعادة المحاولة.",
  "tenant.deliveries.review.summary.unknown":
    "يحتاج هذا العنصر إلى مراجعة المشغل. التفاصيل التقنية مخفية.",
  "tenant.deliveries.review.source.inbound": "وارد",
  "tenant.deliveries.review.source.outbound": "صادر",
  "tenant.deliveries.review.source.unknown": "المصدر غير متاح",
  "tenant.deliveries.review.detailEyebrow": "مراجعة المشغل",
  "tenant.deliveries.review.item": "عنصر مراجعة",
  "tenant.deliveries.review.detailBody":
    "لا تتوفر في هذه القائمة إلا أدلة محدودة وغير حساسة.",
  "tenant.deliveries.review.closeItem": "إغلاق عنصر المراجعة",
  "tenant.deliveries.review.loadingEvidence": "جارٍ تحميل أدلة المراجعة…",
  "tenant.deliveries.review.itemUnavailable": "عنصر المراجعة غير متاح",
  "tenant.deliveries.review.readOnly": "مراجعة للقراءة فقط",
  "tenant.deliveries.review.readOnlyBody":
    "يمكن لدورك فحص الأدلة، لكنه لا يستطيع المعالجة أو إعادة التشغيل.",
  "tenant.deliveries.review.actionUnconfirmed": "لم يتم تأكيد الإجراء",
  "tenant.deliveries.review.safeEvidence": "الأدلة",
  "tenant.deliveries.review.metadata.reference_count": "عدد المراجع",
  "tenant.deliveries.review.metadata.configured_limit": "الحد المهيأ",
  "tenant.deliveries.review.metadata.media_type": "نوع الوسائط",
  "tenant.deliveries.review.metadata.media_size": "حجم الوسائط",
  "tenant.deliveries.review.metadata.error_code": "رمز المشكلة",
  "tenant.deliveries.review.metadata.attempt_count": "عدد المحاولات",
  "tenant.deliveries.review.metadata.retry_requires_confirmation":
    "إعادة المحاولة تتطلب تأكيدًا",
  "tenant.deliveries.review.metadata.action_key": "الإجراء",
  "tenant.deliveries.review.metadata.yes": "نعم",
  "tenant.deliveries.review.metadata.no": "لا",
  "tenant.deliveries.review.metadata.unavailable": "غير متاح",
  "tenant.deliveries.review.groupAction.title": "حسم الإجراء الخارجي",
  "tenant.deliveries.review.groupAction.body":
    "ربما اكتمل الطلب بالفعل. لن يرسله WasalX مجددًا إلا بعد التحقق من النظام الخارجي وتأكيد إعادة المحاولة صراحة.",
  "tenant.deliveries.review.groupAction.alreadyCompleted":
    "تحققت — سجّله كمكتمل",
  "tenant.deliveries.review.groupAction.confirmTitle":
    "هل تريد تسجيل هذا الإجراء كمكتمل؟",
  "tenant.deliveries.review.groupAction.confirmBody":
    "أكد أنك تحققت من النظام الخارجي وأن الإجراء اكتمل. سيُغلق طلب المراجعة دون تكرار الإجراء.",
  "tenant.deliveries.review.groupAction.recording": "جارٍ التسجيل…",
  "tenant.deliveries.review.groupAction.retryEllipsis": "إعادة محاولة الإجراء…",
  "tenant.deliveries.review.groupAction.retryLabel":
    "تأكيد إعادة محاولة الإجراء الخارجي",
  "tenant.deliveries.review.groupAction.retryWarning":
    "أعد المحاولة فقط بعد التحقق من أن الإجراء لم يكتمل.",
  "tenant.deliveries.review.groupAction.type": "اكتب",
  "tenant.deliveries.review.groupAction.confirmRetry":
    "تحققت — أعد محاولة الإجراء",
  "tenant.deliveries.review.deliveryOutcome.title": "حسم نتيجة التسليم",
  "tenant.deliveries.review.noFurther.title": "إيقاف المحاولات…",
  "tenant.deliveries.review.noFurther.body":
    "قد تكون الرسالة وصلت بالفعل. يبقي هذا القرار النتيجة غير معروفة ويمنع محاولة أخرى، ويسمح للرسائل اللاحقة وإغلاق المحادثة بالمتابعة. لا يسحب الرسالة.",
  "tenant.deliveries.review.noFurther.confirm": "تأكيد إيقاف المحاولات",
  "tenant.deliveries.review.deliveryOutcome.body":
    "قد تكون الرسالة أُرسلت بالفعل. تحقق من وجهة المزوّد، ثم سجّلها كمرسلة أو اطلب إعادة محاولة واحدة بوضوح.",
  "tenant.deliveries.review.deliveryOutcome.sent": "تحققت — سجّلها كمرسلة",
  "tenant.deliveries.review.deliveryOutcome.confirmTitle":
    "هل تريد تسجيل هذه الرسالة كمرسلة؟",
  "tenant.deliveries.review.deliveryOutcome.confirmBody":
    "أكد أنك تحققت من الوجهة ووجدت هذه الرسالة. سيُغلق طلب المراجعة دون إرسالها مجددًا.",
  "tenant.deliveries.review.deliveryOutcome.recording": "جارٍ التسجيل…",
  "tenant.deliveries.review.deliveryOutcome.retryEllipsis":
    "إعادة محاولة التسليم…",
  "tenant.deliveries.review.deliveryOutcome.retryLabel":
    "تأكيد إعادة محاولة التسليم",
  "tenant.deliveries.review.deliveryOutcome.retryWarning":
    "أعد المحاولة فقط بعد التحقق من أن الرسالة لم تُرسل.",
  "tenant.deliveries.review.deliveryOutcome.confirmRetry":
    "تحققت — أعد محاولة التسليم",
  "tenant.deliveries.review.reprocessTitle": "إعادة معالجة محددة",
  "tenant.deliveries.review.reprocessBody":
    "أدخل مرجعًا مصححًا واحدًا يطابق قاعدة نشطة بدقة. المحتوى المرفوض الأصلي غير متاح.",
  "tenant.deliveries.review.activeRule": "القاعدة النشطة",
  "tenant.deliveries.review.selectRule": "اختر قاعدة",
  "tenant.deliveries.review.correctedReference": "المرجع المصحح",
  "tenant.deliveries.review.referencePlaceholder": "مثال: ABC1234567",
  "tenant.deliveries.review.queuing": "جارٍ الإدراج…",
  "tenant.deliveries.review.validateReprocess": "تحقق وأعد المعالجة",
  "tenant.deliveries.review.closeTitle": "إغلاق المراجعة",
  "tenant.deliveries.review.closeBody":
    "عالج بنتيجة منظمة أو تجاهل بعد تأكيد صريح.",
  "tenant.deliveries.review.resolution": "النتيجة",
  "tenant.deliveries.review.closed.resolved": "تم حسم المراجعة",
  "tenant.deliveries.review.closed.discarded": "تم إغلاق المراجعة دون إجراء",
  "tenant.deliveries.review.closed.summary":
    "هذه المراجعة مغلقة. السبب الأصلي: {reason}.",
  "tenant.deliveries.review.resolutionNoAction": "تمت المراجعة · دون إجراء",
  "tenant.deliveries.review.resolutionCorrected": "تم تصحيح الإعدادات",
  "tenant.deliveries.review.resolutionExternal": "تمت المعالجة خارجيًا",
  "tenant.deliveries.review.resolve": "معالجة",
  "tenant.deliveries.review.discardEllipsis": "تجاهل…",
  "tenant.deliveries.review.confirmDiscardLabel": "تأكيد التجاهل",
  "tenant.deliveries.review.confirmDiscardBody":
    "يُغلق التجاهل هذا العنصر دون إعادة معالجة، ولا يمكنه استعادة المحتوى المرفوض.",
  "tenant.deliveries.review.confirmDiscard": "تأكيد التجاهل",
  "tenant.deliveries.detail.eyebrow": "أدلة التسليم",
  "tenant.deliveries.detail.title": "الخط الزمني للتسليم",
  "tenant.deliveries.detail.body":
    "تُسجل تأكيدات التسليم بالترتيب ولا يمكنها إرجاع رسالة مقروءة إلى حالة سابقة.",
  "tenant.deliveries.detail.close": "إغلاق تفاصيل التسليم",
  "tenant.deliveries.detail.loading": "جارٍ تحميل أدلة التسليم…",
  "tenant.deliveries.detail.unavailable": "أدلة التسليم غير متاحة",
  "tenant.deliveries.detail.currentState": "حالة التسليم الحالية",
  "tenant.deliveries.detail.currentStateBody":
    "الحالة المؤكدة المستخدمة لردود الدعم وتسليم الرسائل.",
  "tenant.deliveries.detail.channel": "القناة",
  "tenant.deliveries.detail.attempts": "المحاولات",
  "tenant.deliveries.detail.receiptTimeline": "الخط الزمني للتأكيدات",
  "tenant.deliveries.detail.receiptTimelineBody":
    "حالة التأكيد ووقته وما إذا كان قد غيّر حالة التسليم.",
  "tenant.deliveries.detail.receipts": "تأكيدات",
  "tenant.deliveries.detail.receipts.one": "تأكيد",
  "tenant.deliveries.detail.participantObserved": "رصد لدى مشارك",
  "tenant.deliveries.detail.observedBody":
    "رُصد لدى مشارك واحد في المجموعة ولم تتغير حالة التسليم الإجمالية.",
  "tenant.deliveries.detail.ignoredBody":
    "سُجل دون إرجاع الحالة الحالية إلى الوراء.",
  "tenant.deliveries.detail.appliedAs": "طُبق كحالة {state}",
  "tenant.deliveries.detail.applied.sent": "مُرسل",
  "tenant.deliveries.detail.applied.delivered": "مُسلّم",
  "tenant.deliveries.detail.applied.read": "مقروء",
  "tenant.deliveries.detail.applied.failed_terminal": "متعذر",
  "tenant.deliveries.detail.applied.observed": "مرصود",
  "tenant.deliveries.detail.applied.ignored": "متجاهل",
  "tenant.deliveries.detail.noReceipts": "لا توجد تأكيدات تسليم بعد",
  "tenant.deliveries.detail.noReceiptsBody":
    "لم يتم تسجيل أي تأكيدات تسليم بعد.",
  "tenant.deliveries.detail.sendAttempts": "محاولات الإرسال",
  "tenant.deliveries.detail.sendAttemptsBody":
    "تُسجل كل محاولة إرسال بصورة مستقلة.",
  "tenant.deliveries.detail.attempt": "المحاولة",
  "tenant.support.summaryLabel": "ملخص وصول الدعم",
  "tenant.support.pendingDecision": "بانتظار قرار المالك",
  "tenant.support.accessBlocked": "لا يزال الوصول محظورًا",
  "tenant.support.noneWaiting": "لا يوجد طلب بانتظار القرار",
  "tenant.support.activeSessions": "جلسات البيانات الوصفية النشطة",
  "tenant.support.maxOneHour": "ساعة واحدة كحد أقصى لكل موافقة",
  "tenant.support.authorizedScope": "النطاق المصرح به",
  "tenant.support.operationalMetadata": "البيانات الوصفية التشغيلية",
  "tenant.support.noMessageContent": "لا يُضمّن محتوى الرسائل مطلقًا",
  "tenant.support.boundaryTitle": "حدود الدعم المحمية",
  "tenant.support.boundaryBody":
    "لا يمكن لمشغل المنصة طلب الوصول إلا بعد مصادقة متعددة العوامل حديثة. يجب أن يوافق مالك المستأجر على كل جلسة قصيرة.",
  "tenant.support.metadataOnly": "بيانات وصفية فقط",
  "tenant.support.visibleTitle": "مرئي بعد الموافقة",
  "tenant.support.visibleConnections": "سلامة الاتصال",
  "tenant.support.visibleDeliveries": "توقيت التسليم وحالاته",
  "tenant.support.visibleRouting": "إعدادات التوجيه وسجل التدقيق",
  "tenant.support.neverVisibleTitle": "غير مرئي هنا مطلقًا",
  "tenant.support.neverMessages": "نصوص رسائل واتساب أو حالات الدعم",
  "tenant.support.neverDetails": "الوسائط أو تفاصيل الخدمة أو المشاركين",
  "tenant.support.neverCredentials": "الرموز أو بيانات الاعتماد المخزنة",
  "tenant.support.originNote":
    "تنشأ طلبات الدعم في لوحة مشغل WasalX المنفصلة والمصادق عليها. لا تستطيع جلسات المستأجر إنشاء موافقة دعم لنفسها.",
  "tenant.support.requestsTitle": "طلبات الوصول",
  "tenant.support.requestsBody": "يُدقق كل طلب وفحص وقرار وانتهاء وإلغاء.",
  "tenant.support.loading": "جارٍ تحميل طلبات الدعم…",
  "tenant.support.unavailable": "طلبات الدعم غير متاحة",
  "tenant.support.operator": "المشغل",
  "tenant.support.reason": "السبب",
  "tenant.support.requested": "المدة المطلوبة",
  "tenant.support.status": "الحالة",
  "tenant.support.requestedAt": "وقت الطلب",
  "tenant.support.action": "الإجراء",
  "tenant.support.emptyTitle": "لا توجد طلبات دعم",
  "tenant.support.emptyBody":
    "ستظهر هنا طلبات مشغلي المنصة المتحقق منهم ليقرر المالك بشأنها.",
  "tenant.support.errors.load": "تعذر تحميل وصول الدعم.",
  "tenant.support.errors.decision": "تعذر تأكيد قرار الدعم.",
  "tenant.support.actions.refresh": "تحديث",
  "tenant.support.actions.refreshing": "جارٍ التحديث…",
  "tenant.support.actions.retry": "إعادة المحاولة",
  "tenant.support.actions.review": "مراجعة",
  "tenant.support.actions.reauthenticate": "إعادة المصادقة",
  "tenant.support.actions.denyEllipsis": "رفض…",
  "tenant.support.actions.approveEllipsis":
    "الموافقة على وصول البيانات الوصفية…",
  "tenant.support.actions.revokeEllipsis": "إلغاء الوصول…",
  "tenant.support.actions.cancel": "إلغاء",
  "tenant.support.actions.recording": "جارٍ التسجيل…",
  "tenant.support.actions.approve": "الموافقة على الوصول",
  "tenant.support.actions.deny": "رفض الطلب",
  "tenant.support.actions.revoke": "الإلغاء الآن",
  "tenant.support.drawer.eyebrow": "دعم المنصة",
  "tenant.support.drawer.close": "إغلاق وصول الدعم",
  "tenant.support.drawer.readOnly": "وصول للقراءة فقط",
  "tenant.support.drawer.readOnlyBody":
    "لا يمكن إلا لمالك مستأجر نشط الموافقة على دعم المنصة أو رفضه أو إلغاؤه.",
  "tenant.support.drawer.decisionUnconfirmed": "لم يتم تأكيد القرار",
  "tenant.support.drawer.investigation": "التحقيق المطلوب",
  "tenant.support.drawer.scope": "النطاق",
  "tenant.support.scope.operational_metadata": "البيانات الوصفية التشغيلية",
  "tenant.support.drawer.requestedDuration": "المدة المطلوبة",
  "tenant.support.drawer.requestExpires": "انتهاء صلاحية الطلب",
  "tenant.support.drawer.accessExpires": "انتهاء صلاحية الوصول",
  "tenant.support.drawer.evidenceTitle": "أدلة البيانات الوصفية فقط",
  "tenant.support.drawer.evidenceBody":
    "يكشف هذا التصريح أدلة السلامة والتوجيه، وليس نصوص الرسائل أو بيانات الاعتماد المخزنة.",
  "tenant.support.drawer.connectionHealth": "سلامة الاتصال",
  "tenant.support.drawer.connectionHealthBody": "الحالة وآخر تحديثات السلامة",
  "tenant.support.drawer.deliveryHealth": "سلامة التسليم",
  "tenant.support.drawer.deliveryHealthBody":
    "الحالة والمحاولات وملخص الأخطاء وتوقيت التسليم",
  "tenant.support.drawer.auditMetadata": "بيانات التدقيق الوصفية",
  "tenant.support.drawer.auditMetadataBody": "الفاعل والإجراء والهدف والوقت",
  "tenant.support.drawer.decisionReason": "سبب القرار",
  "tenant.support.drawer.approveTitle":
    "الموافقة على وصول قصير للبيانات الوصفية؟",
  "tenant.support.drawer.denyTitle": "رفض هذا الطلب؟",
  "tenant.support.drawer.revokeTitle": "إلغاء الوصول الآن؟",
  "tenant.support.drawer.approveBody":
    "ينتهي الوصول تلقائيًا ولا يمكن أن يتجاوز طلب المشغل.",
  "tenant.support.drawer.reasonBody":
    "اكتب سببًا موجزًا. يُحفظ في سجل التدقيق ولا يمكن تغييره لاحقًا.",
  "tenant.support.drawer.grantedMinutes": "الدقائق الممنوحة",
  "tenant.support.drawer.reasonPlaceholder":
    "سبب عدم الحاجة إلى الوصول أو ضرورة إنهائه",
  "tenant.audit.appendOnly": "سجل التدقيق للإضافة فقط",
  "tenant.audit.retentionBody": "تُحتفظ الأحداث وفق سياسة مساحة العمل.",
  "tenant.audit.actor.automation": "أتمتة WasalX",
  "tenant.audit.actor.member": "عضو WasalX",
  "tenant.audit.actor.agent": "موظف WasalX",
  "tenant.audit.actor.support": "دعم WasalX",
  "tenant.audit.action.groupTicketLinked": "ربط مجموعة بتذكرة دعم",
  "tenant.audit.action.groupRead": "راجع نشاط المجموعة",
  "tenant.audit.action.groupMessageQueued":
    "أدرج رسالة مجموعة في قائمة الإرسال",
  "tenant.audit.action.groupReactionQueued": "أدرج تفاعلًا في قائمة الإرسال",
  "tenant.audit.action.groupReactionRemovalQueued":
    "طلب إزالة تفاعل من المجموعة",
  "tenant.audit.action.mailRoutePinned": "ثبّت مسار بريد إلكتروني",
  "tenant.audit.action.mailRouteApplied": "طبّق مسار بريد إلكتروني",
  "tenant.audit.action.mailRouteOverridden": "عدّل مسار بريد إلكتروني يدويًا",
  "tenant.audit.action.workspaceDeliveryRetry":
    "طلب إعادة محاولة التسليم من مساحة العمل",
  "tenant.audit.search": "البحث في نشاط التدقيق المحمّل",
  "tenant.audit.scope.label": "نطاق نشاط التدقيق",
  "tenant.audit.scope.relevant": "النشاط المهم",
  "tenant.audit.scope.all": "كل النشاط، بما فيه الفحوصات الدورية",
  "tenant.audit.filteredCount": "الأحداث المعروضة: {count}",
  "tenant.audit.filteredCount.one": "الأحداث المعروضة: {count}",
  "tenant.audit.noMatchesTitle": "لا يوجد نشاط مطابق",
  "tenant.audit.noMatchesBody": "جرّب شخصًا أو إجراءً أو مرجعًا ظاهرًا آخر.",
  "tenant.audit.emptyTitle": "لم يُسجَّل أي نشاط بعد",
  "tenant.audit.emptyBody":
    "تظهر هنا تغييرات الإعدادات وقرارات الوصول وعمليات التصدير عند حدوثها.",
  "tenant.audit.loadOlder": "تحميل النشاط الأقدم",
  "tenant.audit.loadingOlder": "جارٍ تحميل النشاط الأقدم…",
  "tenant.audit.allLoaded": "تم تحميل كل النشاط المحتفظ به.",
  "tenant.audit.errors.loadOlder": "تعذر تحميل نشاط التدقيق الأقدم.",
  "tenant.audit.errors.refresh": "تعذر تحديث نشاط التدقيق.",
  "tenant.audit.action.connectionReauthentication": "طلب إعادة مصادقة الاتصال",
  "tenant.audit.action.deliveryRetryScheduled": "جدول إعادة محاولة التسليم",
  "tenant.audit.action.pluginActionTested": "اختبر إجراء إضافة",
  "tenant.audit.action.pluginActionCreated": "أنشأ إجراء إضافة",
  "tenant.audit.action.pluginActionUpdated": "حدّث إجراء إضافة",
  "tenant.audit.action.pluginActionRestored": "استعاد إصدار إجراء إضافة",
  "tenant.audit.action.pluginCredentialPrepared": "جهّز بيانات اعتماد إضافة",
  "tenant.audit.category.plugin": "حدّث إجراء إضافة",
  "tenant.audit.category.connection": "حدّث اتصال واتساب",
  "tenant.audit.category.routing": "حدّث توجيه العملاء",
  "tenant.audit.category.case": "حدّث ربط حالة دعم",
  "tenant.audit.category.review": "حدّث مراجعة المشغّل",
  "tenant.audit.category.workspaceIntegration": "حدّث تكامل مساحة عمل الدعم",
  "tenant.audit.category.audit": "صدّر أو راجع نشاط التدقيق",
  "tenant.audit.category.delivery": "حدّث تسليم الرسائل",
  "tenant.audit.category.group": "حدّث أتمتة المجموعات",
  "tenant.audit.category.rule": "حدّث قواعد المعرّفات",
  "tenant.audit.category.bot": "حدّث أتمتة المحادثات الفردية",
  "tenant.audit.category.privacy": "حدّث معالجة الخصوصية",
  "tenant.audit.category.team": "حدّث صلاحيات الفريق",
  "tenant.audit.category.invitation": "حدّث دعوة",
  "tenant.audit.category.support": "حدّث وصول الدعم",
  "tenant.audit.category.settings": "حدّث إعدادات مساحة العمل",
  "tenant.audit.category.workspace": "سجّل نشاط مساحة العمل",
  "tenant.audit.errors.export": "تعذر إنشاء تصدير سجل التدقيق.",
  "tenant.audit.export.open": "تصدير CSV…",
  "tenant.audit.export.notice":
    "تم تنزيل ملف تدقيق CSV للفترة من {from} إلى {to}.",
  "tenant.audit.export.dismissLabel": "تجاهل تأكيد التصدير",
  "tenant.audit.export.eyebrow": "تصدير التدقيق",
  "tenant.audit.export.title": "تنزيل ملف CSV منقح",
  "tenant.audit.export.body":
    "تُزال الحقول الشبيهة بالأسرار ومحتوى الرسائل، وتُعطّل صيغ جداول البيانات قبل التنزيل.",
  "tenant.audit.export.close": "إغلاق تصدير التدقيق",
  "tenant.audit.export.from": "من (UTC)",
  "tenant.audit.export.through": "حتى (UTC)",
  "tenant.audit.export.maximumRows": "الحد الأقصى للصفوف",
  "tenant.audit.export.audited": "يُدقق التصدير نفسه",
  "tenant.audit.export.auditedBody":
    "يُضاف نطاق التاريخ وعدد الصفوف والفاعل وسياسة التنقيح المحددة إلى سجل التدقيق.",
  "tenant.audit.export.preparing": "جارٍ تجهيز CSV…",
  "tenant.audit.export.download": "تنزيل CSV",
  "tenant.audit.actions.dismiss": "تجاهل",
  "tenant.audit.actions.cancel": "إلغاء",
  "tenant.privacy.notice.deleteSubmitted":
    "تم إرسال طلب الحذف للمعالجة المحمية.",
  "tenant.privacy.notice.downloadReady":
    "ملف التصدير جاهز للفتح من هذه الجلسة الآمنة.",
  "tenant.privacy.notice.exportSubmitted":
    "تم إرسال طلب التصدير للمعالجة المحمية.",
  "tenant.privacy.notice.holdCreated":
    "تم إنشاء الحجز القانوني وتسجيله في سجل التدقيق.",
  "tenant.privacy.notice.holdReleased":
    "تم رفع الحجز القانوني وتسجيله في سجل التدقيق.",
  "tenant.privacy.notice.policySaved":
    "تم حفظ سياسة الاحتفاظ وتسجيلها في سجل التدقيق.",
  "tenant.privacy.notice.requestRetried":
    "تمت جدولة محاولة محمية أخرى لطلب الخصوصية.",
  "tenant.privacy.placeholder.caseUser": "مرجع حالة أو مستخدم دعم",
  "tenant.privacy.placeholder.holdReason":
    "سجّل أساس حفظ الأدلة والمالك المسؤول.",
  "tenant.privacy.placeholder.identifier": "المعرّف الدقيق",
  "tenant.privacy.policy.accessHelp":
    "تظل إجراءات الخصوصية محظورة ما لم يؤكد نظام الدعم المتصل ضوابط الحذف المطلوبة.",
  "tenant.privacy.policy.accessMissing":
    "تحتاج ضوابط الخصوصية في نظام الدعم إلى المراجعة",
  "tenant.privacy.policy.accessReady":
    "تم التحقق من ضوابط الخصوصية في نظام الدعم",
  "tenant.privacy.policy.auditorBody":
    "يمكن للمدققين مراجعة هذه السياسة وأدلتها دون تغييرها.",
  "tenant.privacy.policy.body":
    "تحكّم في الاحتفاظ وجاهزية الحذف وأعمار ملفات التصدير المحمية.",
  "tenant.privacy.policy.diagnosticHelp":
    "تُحذف بيانات التشخيص غير المطابقة قصيرة العمر بعد هذه المدة.",
  "tenant.privacy.policy.diagnosticHours":
    "الاحتفاظ ببيانات التشخيص غير المطابقة · بالساعات",
  "tenant.privacy.policy.exportHelp":
    "تنتهي صلاحية ملفات التصدير المكتملة تلقائيًا بعد هذه المدة.",
  "tenant.privacy.policy.exportHours": "عمر ملف التصدير · بالساعات",
  "tenant.privacy.policy.exportLifetime": "عمر ملف التصدير",
  "tenant.privacy.policy.includeOpen": "تضمين حالات الدعم المفتوحة",
  "tenant.privacy.policy.includeOpenAria":
    "تبديل معالجة الاحتفاظ لحالات الدعم المفتوحة",
  "tenant.privacy.policy.includeOpenHelp":
    "طبّق معالجة الاحتفاظ على الحالات المفتوحة والمحلولة.",
  "tenant.privacy.policy.label": "سياسة الاحتفاظ",
  "tenant.privacy.policy.lifecycle": "حالة السياسة",
  "tenant.privacy.policy.lifecycleHelp":
    "يوقف التعليق التنظيف المجدول دون إضعاف الحجوزات القانونية.",
  "tenant.privacy.policy.mediaDays": "الاحتفاظ بالوسائط · بالأيام",
  "tenant.privacy.policy.mediaHelp":
    "تُحذف المرفقات المتحقق منها بعد هذه المدة عندما لا ينطبق حجز.",
  "tenant.privacy.policy.mediaRetention": "الاحتفاظ بالوسائط",
  "tenant.privacy.policy.ownerOnly":
    "يمكن لمالك المستأجر فقط تغيير سياسة الاحتفاظ والحذف.",
  "tenant.privacy.policy.ownerRequired": " · يلزم وصول المالك للتعديل",
  "tenant.privacy.policy.pausedCleanup": "معلّقة · توقف التنظيف المجدول",
  "tenant.privacy.policy.readOnly": "عرض السياسة للقراءة فقط",
  "tenant.privacy.policy.resolvedDays": "الاحتفاظ بالحالات المحلولة · بالأيام",
  "tenant.privacy.policy.resolvedHelp":
    "تصبح حالات الدعم المحلولة مؤهلة للتنظيف بعد هذه المدة عندما لا ينطبق حجز.",
  "tenant.privacy.policy.resolvedRetention": "الاحتفاظ بالحالات المحلولة",
  "tenant.privacy.policy.saved": "تم الحفظ",
  "tenant.privacy.policy.title": "سياسة الاحتفاظ والحذف",
  "tenant.privacy.policy.unmatchedDiagnostics":
    "الاحتفاظ ببيانات التشخيص غير المطابقة",
  "tenant.privacy.policy.unsaved": "تغييرات سياسة غير محفوظة",
  "tenant.privacy.release.body":
    "يسمح رفع الحجز بمتابعة أعمال الحذف المطابقة وفق السياسة النشطة.",
  "tenant.privacy.release.cancelAria": "إلغاء رفع الحجز القانوني",
  "tenant.privacy.release.confirmOwner": "أكّد موافقة مالك الأدلة على الرفع",
  "tenant.privacy.release.confirmOwnerBody":
    "يُنفذ الرفع فورًا ويُسجل للتدقيق، ولا يستعيد بيانات حُذفت قبل بدء الحجز.",
  "tenant.privacy.release.eyebrow": "رفع حجز الأدلة",
  "tenant.privacy.release.title": "هل تريد رفع هذا الحجز القانوني؟",
  "tenant.privacy.release.value": "القيمة المحمية",
  "tenant.privacy.request.delete": "حذف",
  "tenant.privacy.request.export": "تصدير",
  "tenant.privacy.requestDialog.closeAria": "إغلاق طلب الخصوصية",
  "tenant.privacy.requestDialog.confirmationAria": "اكتب {phrase} للتأكيد",
  "tenant.privacy.requestDialog.deleteBody":
    "احذف نهائيًا بيانات مساحة العمل المطابقة وبيانات حالات الدعم الموثقة.",
  "tenant.privacy.requestDialog.deleteEyebrow": "حذف نهائي",
  "tenant.privacy.requestDialog.deleteTitle": "طلب حذف",
  "tenant.privacy.requestDialog.exportBody":
    "جهّز ملف تصدير مشفرًا خاصًا بالمستأجر بحدود واضحة للحالات والرسائل والحجم.",
  "tenant.privacy.requestDialog.exportEyebrow": "تصدير بيانات محدود",
  "tenant.privacy.requestDialog.exportLimits": "حدود التصدير",
  "tenant.privacy.requestDialog.exportLimitsBody":
    "الحد الأقصى 250 حالة دعم و5,000 رسالة و50 ميغابايت. يتبع ملف التصدير العمر المحدد، ولا يدوم كل رابط موقّع أكثر من خمس دقائق.",
  "tenant.privacy.requestDialog.exportTitle": "طلب تصدير",
  "tenant.privacy.requestDialog.irreversible": "لا يمكن التراجع عن هذا الإجراء",
  "tenant.privacy.requestDialog.irreversibleBody":
    "يلزم تسجيل دخول حديث خلال خمس دقائق. تمنع الحجوزات القانونية ونتائج التسليم غير المحسومة عملية الحذف.",
  "tenant.privacy.requestDialog.scopeHelp":
    "تُخفى القيمة الدقيقة من عرض التدقيق المعتاد.",
  "tenant.privacy.requestDialog.typeToConfirm": "اكتب",
  "tenant.privacy.requests.body":
    "تابع ملفات التصدير المحمية وطلبات الحذف دون كشف المحتوى الخاص.",
  "tenant.privacy.requests.emptyBody":
    "ستظهر طلبات التصدير والحذف المرسلة هنا.",
  "tenant.privacy.requests.emptyTitle": "لا توجد طلبات خصوصية",
  "tenant.privacy.requests.expires": "تنتهي",
  "tenant.privacy.requests.title": "طلبات الخصوصية",
  "tenant.privacy.retry.authRequired": "تلزم مصادقة حديثة مرة أخرى",
  "tenant.privacy.retry.authRequiredBody":
    "تُفحص الحجوزات القانونية وعمر المصادقة البالغ خمس دقائق مجددًا قبل جدولة الحذف.",
  "tenant.privacy.retry.body":
    "يُعاد استخدام الطلب الدائم نفسه ونقاط التحقق من الأهداف؛ ولا يُخمن أي هدف للخصوصية.",
  "tenant.privacy.retry.cancelAria": "إلغاء إعادة محاولة طلب الخصوصية",
  "tenant.privacy.retry.deleteTitle": "إعادة محاولة طلب الحذف؟",
  "tenant.privacy.retry.exportTitle": "إعادة محاولة طلب التصدير؟",
  "tenant.privacy.retry.eyebrow": "استعادة",
  "tenant.privacy.retry.safeExport": "إعادة محاولة التصدير المحمي",
  "tenant.privacy.retry.safeExportBody":
    "لا يُعاد استخدام ملف تصدير سابق إلا بعد تأكيد اكتماله.",
  "tenant.privacy.scope.case": "حالة دعم",
  "tenant.privacy.scope.group": "مجموعة مُدارة",
  "tenant.privacy.scope.groupHistory": "سجل مجموعة واتساب",
  "tenant.privacy.scope.participant": "مشارك",
  "tenant.privacy.scope.reference": "معرّف مرجعي",
  "tenant.privacy.recovery.unknown":
    "لم يتأكد هذا الإرسال بعد. تحقّق منه قبل بدء طلب أو حجز آخر.",
  "tenant.privacy.recovery.help":
    "يستخدم التحقّق مرجع الإرسال المحفوظ فقط. لا ينجح الإلغاء إلا إذا أكد الخادم عدم قبول أي إجراء.",
  "tenant.privacy.recovery.check": "تحقّق من الإرسال",
  "tenant.privacy.recovery.cancel": "إلغاء الإجراء غير المرسل",
  "tenant.privacy.recovery.cancelled":
    "أكد الخادم عدم إرسال أي إجراء. يمكنك البدء مجددًا.",
  "tenant.privacy.recovery.storage":
    "تعذّرت قراءة مرجع الإرسال المحفوظ بأمان. احتفظ بهذه الجلسة وأعد التحميل قبل المتابعة.",
  "tenant.privacy.recovery.confirmed":
    "تم تأكيد إرسال سابق متعلق بالخصوصية. راجع القائمة المحدّثة لمعرفة حالته الحالية.",
  "tenant.privacy.target.caseNumber": "رقم الحالة",
  "tenant.privacy.target.customerEmail": "البريد الإلكتروني للعميل",
  "tenant.privacy.target.caseHelp":
    "أدخل رقم الحالة الظاهر في صندوق الوارد، ثم تحقّق منها قبل المتابعة.",
  "tenant.privacy.target.customerHelp":
    "أدخل البريد الإلكتروني الدقيق للعميل، ثم تحقّق منه قبل المتابعة.",
  "tenant.privacy.target.checkCase": "تحقّق من الحالة",
  "tenant.privacy.target.checkCustomer": "تحقّق من العميل",
  "tenant.privacy.target.loading": "جارٍ التحقّق من النطاق…",
  "tenant.privacy.target.selectedCase": "الحالة المحددة",
  "tenant.privacy.target.selectedCustomer": "العميل المحدد",
  "tenant.privacy.target.review": "راجع هذه الهوية قبل المتابعة.",
  "tenant.privacy.target.failed":
    "تعذّر التحقّق من النطاق. راجع البيانات وحاول مرة أخرى.",
  "tenant.privacy.target.notFound":
    "لا توجد نتيجة متاحة لك تطابق هذه البيانات.",
  "tenant.privacy.target.stale":
    "تغيّر النطاق المحدد. تحقّق منه مجددًا قبل المتابعة.",
  "tenant.privacy.scope.tenant": "المستأجر بالكامل",
  "tenant.privacy.scope.user": "العميل",
  "tenant.privacy.stage.completed": "مكتمل",
  "tenant.privacy.stage.discovery": "جارٍ اكتشاف البيانات المطابقة",
  "tenant.privacy.stage.pending": "معلّق",
  "tenant.privacy.stage.writeArtifact": "جارٍ إعداد ملف التصدير المحمي",
  "tenant.privacy.summary.activeHolds": "الحجوزات القانونية النشطة",
  "tenant.list.loadedRecords": "ضمن السجلات المعروضة",
  "tenant.privacy.summary.aria": "ملخص الخصوصية والاحتفاظ",
  "tenant.privacy.summary.byteSize": "حجم ملف التصدير",
  "tenant.privacy.summary.messageCount": "الرسائل",
  "tenant.privacy.summary.needRecovery": "تحتاج {count} إلى الاستعادة",
  "tenant.privacy.summary.noActiveHold": "لا يوجد حجز نشط",
  "tenant.privacy.summary.noFailed": "لا توجد طلبات فاشلة",
  "tenant.privacy.summary.requestsProgress": "الطلبات قيد التنفيذ",
  "tenant.privacy.summary.scopesProtected":
    "تظل النطاقات المحمية محظورة من الحذف",
  "tenant.privacy.summary.targetsDiscovered": "الأهداف المكتشفة",
  "tenant.privacy.summary.ticketCount": "حالات الدعم",
  "tenant.privacy.summary.versionReview":
    "الإصدار {version} · المراجعة التالية",
  "tenant.privacy.table.actions": "الإجراءات",
  "tenant.privacy.table.expiry": "انتهاء الصلاحية",
  "tenant.privacy.table.exportFile": "ملف التصدير",
  "tenant.privacy.table.reason": "السبب",
  "tenant.privacy.table.request": "الطلب",
  "tenant.privacy.table.scope": "النطاق",
  "tenant.privacy.table.status": "الحالة",
  "tenant.privacy.table.updated": "آخر تحديث",
  "tenant.privacy.validation.range":
    "يجب أن تكون قيمة {name} بين {min} و{max}.",
  "tenant.privacy.validation.resolve": "عالج المشكلات قبل الحفظ",
  "tenant.privacy.value.active": "نشطة",
  "tenant.privacy.value.paused": "معلّقة",
  "tenant.connection.actionReason": "يتطلب الانتباه",
  "tenant.connection.authorization.body":
    "أكمل خطوة تفويض واتساب الحالية لهذا الاتصال.",
  "tenant.connection.authorization.completing": "جارٍ إكمال طلب التفويض الآمن…",
  "tenant.connection.authorization.failedTitle": "تعذر إكمال التفويض",
  "tenant.connection.authorization.ownerRequired":
    "يجب على مالك مساحة العمل إكمال خطوة التفويض هذه.",
  "tenant.connection.authorization.pairing.codeBody":
    "أدخل هذا الرمز في واتساب ما دام صالحًا. لا يحتفظ به WasalX.",
  "tenant.connection.authorization.pairing.codeLabel": "رمز الاقتران",
  "tenant.connection.authorization.pairing.invalidNumber":
    "أدخل رقمًا دوليًا صالحًا، مثل +9665XXXXXXXX.",
  "tenant.connection.authorization.pairing.issued": "صدر رمز الاقتران.",
  "tenant.connection.authorization.pairing.number": "رقم واتساب",
  "tenant.connection.authorization.pairing.numberExample": "+9665XXXXXXXX",
  "tenant.connection.authorization.pairing.request": "طلب رمز اقتران",
  "tenant.connection.authorization.pairing.useInstead":
    "استخدام رمز اقتران بدلًا من ذلك",
  "tenant.connection.authorization.passkey.accepted":
    "قُبل مفتاح المرور. في انتظار انتقال واتساب إلى الخطوة التالية.",
  "tenant.connection.authorization.passkey.advancedBody":
    "استخدم هذا فقط إذا تعذر على امتداد المتصفح إكمال الخطوة. تحقق من أنك على واتساب ويب قبل التوقيع، ولا تلصق نصوصًا برمجية في أي موقع آخر.",
  "tenant.connection.authorization.passkey.advancedTitle": "خطوة تفويض متقدمة",
  "tenant.connection.authorization.passkey.assertionLabel":
    "الاستجابة الموقعة لمفتاح المرور",
  "tenant.connection.authorization.passkey.assertionPlaceholder":
    '{"id":"…","rawId":"…","type":"public-key","response":{…}}',
  "tenant.connection.authorization.passkey.challengeCopied":
    "نُسخ التحدي. يظل صالحًا فقط ما دامت خطوة التفويض هذه نشطة.",
  "tenant.connection.authorization.passkey.challengeLabel":
    "تحدي مفتاح مرور واتساب الحالي",
  "tenant.connection.authorization.passkey.confirmCode": "أكدت هذا الرمز",
  "tenant.connection.authorization.passkey.confirmationAccepted":
    "قُبل تأكيد مفتاح المرور. في انتظار اتصال واتساب.",
  "tenant.connection.authorization.passkey.confirmationBody":
    "تحقق من هذا الرمز في واتساب قبل التأكيد أدناه.",
  "tenant.connection.authorization.passkey.confirmationCode": "رمز التأكيد",
  "tenant.connection.authorization.passkey.continueExtension":
    "المتابعة باستخدام امتداد المتصفح",
  "tenant.connection.authorization.passkey.copyChallenge": "نسخ التحدي الحالي",
  "tenant.connection.authorization.passkey.extensionBoundary":
    "يستقبل الامتداد التحدي الحالي فقط، ويفتح واتساب ويب للتأكيد، ثم يعيد الاستجابة الموقعة.",
  "tenant.connection.authorization.passkey.hideAdvanced":
    "إخفاء الخيار اليدوي المتقدم",
  "tenant.connection.authorization.passkey.installChromium":
    "التثبيت لمتصفحي Chrome أو Edge",
  "tenant.connection.authorization.passkey.installFirefox":
    "التثبيت لمتصفح Firefox",
  "tenant.connection.authorization.passkey.intro":
    "يتطلب واتساب استجابة موقعة لمفتاح المرور. استخدم امتداد المتصفح الرسمي لإكمالها بأمان على واتساب ويب.",
  "tenant.connection.authorization.passkey.openGuide": "فتح دليل الامتداد",
  "tenant.connection.authorization.passkey.refreshCode": "تحديث الرمز",
  "tenant.connection.authorization.passkey.showAdvanced":
    "إظهار الخيار اليدوي المتقدم",
  "tenant.connection.authorization.passkey.showCode": "إظهار رمز التأكيد",
  "tenant.connection.authorization.passkey.stepFetch":
    "تابع مرة واحدة لجلب التحدي الحالي.",
  "tenant.connection.authorization.passkey.stepPaste":
    "ألصق الاستجابة الموقعة الناتجة فقط أدناه.",
  "tenant.connection.authorization.passkey.stepSign":
    "اتبع الدليل الرسمي ووقّع التحدي على واتساب ويب.",
  "tenant.connection.authorization.passkey.submitAssertion":
    "إرسال الاستجابة الموقعة",
  "tenant.connection.authorization.qr.alt": "رمز QR لتفويض اتصال واتساب هذا",
  "tenant.connection.authorization.qr.checkNew": "التحقق من رمز QR جديد",
  "tenant.connection.authorization.qr.currentLabel":
    "رمز QR الحالي لتفويض واتساب",
  "tenant.connection.authorization.qr.expiredAt":
    "انتهت صلاحية رمز QR في {time}. يتحقق WasalX من رمز جديد.",
  "tenant.connection.authorization.qr.expiredTitle": "انتهت صلاحية رمز QR",
  "tenant.connection.authorization.qr.expiredUnknown":
    "انتهت صلاحية رمز QR. يتحقق WasalX من رمز جديد.",
  "tenant.connection.authorization.qr.expand": "تكبير رمز QR",
  "tenant.connection.authorization.qr.issued": "صدر في {time}",
  "tenant.connection.authorization.qr.lastValidPreserved":
    "{message} يظل آخر رمز QR صالح ظاهرًا حتى {expiresAt}.",
  "tenant.connection.authorization.qr.notReady":
    "لم يجهز رمز QR جديد بعد. سيواصل WasalX التحقق تلقائيًا.",
  "tenant.connection.authorization.qr.refresh": "تحديث رمز QR",
  "tenant.connection.authorization.qr.refreshed":
    "تم تحديث رمز QR. تنتهي صلاحيته في {expiresAt}.",
  "tenant.connection.authorization.qr.refreshing": "جارٍ تحديث رمز QR…",
  "tenant.connection.authorization.qr.reduce": "تصغير رمز QR",
  "tenant.connection.authorization.qr.restart": "إعادة بدء تفويض QR",
  "tenant.connection.authorization.qr.scanBody":
    "افتح واتساب على هاتفك، وانتقل إلى الأجهزة المرتبطة، ثم امسح هذا الرمز.",
  "tenant.connection.authorization.qr.scanTitle": "المسح باستخدام واتساب",
  "tenant.connection.authorization.qr.sequence": "الرمز {current} من {total}",
  "tenant.connection.authorization.qr.show": "إظهار رمز QR",
  "tenant.connection.authorization.qr.until": "صالح حتى {time}",
  "tenant.connection.authorization.qr.validFor": "صالح لمدة {duration}",
  "tenant.connection.authorization.refreshForAction":
    "في انتظار واتساب للإبلاغ عن خطوة التفويض التالية. تُحدَّث هذه الصفحة تلقائيًا.",
  "tenant.connection.authorization.scan.acknowledged": "تم تأكيد المسح",
  "tenant.connection.authorization.scan.connected":
    "تم تأكيد المسح واتصل واتساب.",
  "tenant.connection.authorization.scan.connectedBody":
    "اتصل واتساب. أكّد اكتمال المسح لإنهاء خطوة الإعداد هذه.",
  "tenant.connection.authorization.scan.connectedTitle": "اكتمل المسح",
  "tenant.connection.authorization.scan.finished": "أنهيت المسح",
  "tenant.connection.authorization.scan.recorded": "تم تسجيل اكتمال المسح.",
  "tenant.connection.authorization.scan.waiting":
    "تم تأكيد المسح. في انتظار إكمال واتساب للاتصال.",
  "tenant.connection.authorization.signInRequired":
    "سجّل الدخول قبل طلب رمز تفويض جديد.",
  "tenant.connection.authorization.title": "تفويض واتساب",
  "tenant.connection.authorization.unavailableForState":
    "التفويض غير متاح عندما تكون حالة الاتصال {state}.",
  "tenant.connection.authorization.waitForLifecycle":
    "انتظر انتهاء تحديث الاتصال الحالي قبل التفويض.",
  "tenant.connection.closeDetails": "إغلاق تفاصيل الاتصال",
  "tenant.connection.control": "التحكم في الاتصال",
  "tenant.connection.detailsLabel": "تفاصيل الاتصال",
  "tenant.dialog.discard.title": "هل تريد تجاهل التغييرات غير المحفوظة؟",
  "tenant.dialog.discard.body": "لم تُحفظ تغييراتك بعد.",
  "tenant.dialog.discard.keepEditing": "متابعة التعديل",
  "tenant.dialog.discard.confirm": "تجاهل التغييرات",
  "tenant.connection.disconnect.body":
    "يؤدي قطع الاتصال إلى إيقاف معالجة الرسائل لهذا الرقم وإزالة تفويضه النشط.",
  "tenant.connection.disconnect.confirm": "قطع اتصال واتساب",
  "tenant.connection.disconnect.open": "قطع الاتصال",
  "tenant.connection.disconnect.phrase": "DISCONNECT",
  "tenant.connection.disconnect.title": "قطع الاتصال",
  "tenant.connection.disconnect.typePrefix": "اكتب",
  "tenant.connection.disconnect.typeSuffix": "للتأكيد.",
  "tenant.connection.dismiss": "تجاهل",
  "tenant.connection.duplicateDetails": "تفاصيل الاتصال المكرر",
  "tenant.connection.errors.assertionInvalid": "الاستجابة الملصقة غير صالحة.",
  "tenant.connection.errors.challengeCopy":
    "تعذر على المتصفح نسخ التحدي. حدده من الحقل المتقدم بدلًا من ذلك.",
  "tenant.connection.errors.confirmationLoad": "تعذر تحميل رمز التأكيد.",
  "tenant.connection.errors.confirmationSubmit": "تعذر إرسال التأكيد.",
  "tenant.connection.errors.lifecycle": "تعذر تأكيد طلب الاتصال.",
  "tenant.connection.errors.load": "تعذر تحميل تفاصيل الاتصال.",
  "tenant.connection.errors.pairingRequest": "تعذر طلب رمز الاقتران.",
  "tenant.connection.errors.passkeyOrigin":
    "أعاد واتساب وجهة غير مدعومة لمفتاح المرور.",
  "tenant.connection.errors.passkeyStep": "تعذر إكمال خطوة مفتاح المرور.",
  "tenant.connection.errors.passkeyExtensionUnavailable":
    "إضافة المتصفح الآمنة غير متاحة في هذا المتصفح.",
  "tenant.connection.errors.passkeyExtensionNoResponse":
    "إضافة المتصفح الآمنة غير مثبتة أو لم تستجب. تحقق من الإضافة وحاول مجددًا.",
  "tenant.connection.errors.passkeySubmit": "تعذر إرسال استجابة مفتاح المرور.",
  "tenant.connection.errors.qrLoad": "تعذر تحميل رمز QR.",
  "tenant.connection.errors.scanAcknowledge": "تعذر تسجيل اكتمال المسح.",
  "tenant.connection.guidance.actionRequired.body":
    "افتح قسم التفويض أدناه وأكمل الخطوة التي يطلبها واتساب.",
  "tenant.connection.guidance.actionRequired.title": "يلزم اتخاذ إجراء",
  "tenant.connection.guidance.metaActionRequired.body":
    "افتح وصول Meta أدناه لمراجعة رمز وصول مستخدم النظام أو استبداله، ثم أعد تشغيل الاتصال.",
  "tenant.connection.guidance.awaitingInbound.body":
    "واتساب متصل، لكن الرسائل الواردة لم تُتحقق لهذا الاتصال بعد. أرسل رسالة اختبار إلى هذا الرقم؛ وستُحدّث هذه الصفحة تلقائيًا بعد أن يعالجها WasalX بنجاح.",
  "tenant.connection.guidance.awaitingInbound.title": "تحقق من الرسائل الواردة",
  "tenant.connection.guidance.metaRoutingRequired.title":
    "يلزم إعداد توجيه Meta",
  "tenant.connection.guidance.metaRoutingRequired.body":
    "أكمل إعداد توجيه تطبيق Meta أدناه. يجب أن يتحقق مشغّل منصة WasalX من إعدادات Meta الفعلية قبل معالجة الرسائل الجديدة. استلام إشعار ويب وحده لا يُكمل الإعداد.",
  "tenant.connection.guidance.metaRoutingHeld.title": "توجيه Meta معلّق",
  "tenant.connection.guidance.metaRoutingHeld.body":
    "راجع توجيه تطبيق Meta أدناه مع مشغّل منصة WasalX. عالج سبب تعليق التوجيه قبل إرسال رسالة اختبار أخرى.",
  "tenant.connection.guidance.awaitingAuthorization.body":
    "فوّض هذا الرقم في واتساب لإكمال اتصاله.",
  "tenant.connection.guidance.awaitingAuthorization.title": "التفويض مطلوب",
  "tenant.connection.guidance.connecting.body":
    "يجهّز واتساب هذا الاتصال. سيحدّث WasalX هذه الصفحة تلقائيًا.",
  "tenant.connection.guidance.connecting.title": "جارٍ الاتصال بواتساب",
  "tenant.connection.guidance.degraded.body":
    "قد تتأخر معالجة الرسائل. راجع أحدث عملية وأعد محاولة إجراء الاستعادة المتاح.",
  "tenant.connection.guidance.degraded.title": "يتطلب الاتصال الانتباه",
  "tenant.connection.guidance.duplicateDetected.body":
    "يزيل WasalX الاتصال المرتبط الإضافي فقط. يظل اتصالك الحالي نشطًا.",
  "tenant.connection.guidance.duplicateDetected.title": "اكتُشف اتصال مكرر",
  "tenant.connection.guidance.duplicateRemoved.body":
    "تمت إزالة الاتصال المرتبط الإضافي. واصل استخدام الاتصال الحالي العامل لحساب واتساب هذا.",
  "tenant.connection.guidance.duplicateRemoved.title":
    "تمت إزالة الاتصال المكرر",
  "tenant.connection.guidance.failed.body":
    "راجع أحدث عملية، ثم ابدأ الاتصال أو أعد تشغيله عندما تكون جاهزًا.",
  "tenant.connection.guidance.failed.title": "فشل الاتصال",
  "tenant.connection.guidance.paused.body":
    "معالجة الرسائل متوقفة مؤقتًا. ابدأ الاتصال عندما تكون جاهزًا للاستئناف.",
  "tenant.connection.guidance.paused.title": "الاتصال متوقف مؤقتًا",
  "tenant.connection.guidance.provisioning.body":
    "يجهز WasalX اتصال واتساب الآمن. يستغرق ذلك عادةً لحظات.",
  "tenant.connection.guidance.provisioning.title": "جارٍ تجهيز الاتصال",
  "tenant.connection.guidance.revoked.body":
    "أُزيل تفويض هذا الاتصال. اربط الرقم مجددًا لاستئناف الخدمة.",
  "tenant.connection.guidance.revoked.title": "تم قطع الاتصال",
  "tenant.connection.guidance.working.body":
    "واتساب متصل وجاهز لمعالجة الرسائل.",
  "tenant.connection.guidance.working.title": "متصل",
  "tenant.connection.guidance.verifying.body":
    "ينتظر WasalX دليلًا حاليًا على التفويض وسلامة الاتصال ومسار الرسائل قبل اعتباره جاهزًا.",
  "tenant.connection.guidance.verifying.title": "جارٍ التحقق من الاتصال",
  "tenant.connections.inboundNotVerified": "لم يتم التحقق من الرسائل الواردة",
  "tenant.connection.health.authorization": "التفويض",
  "tenant.connection.health.lastVerification": "آخر تحقق من المزوّد",
  "tenant.connection.health.lastVerificationPassed":
    "نجح آخر تحقق؛ لم يتم التحقق من الوصول الحالي",
  "tenant.connection.health.body":
    "حالة الاتصال الحالية والنشاط الأخير في مساحة العمل هذه.",
  "tenant.connection.health.connectionTime": "مدة الاتصال",
  "tenant.connection.health.lastConnection": "آخر تحديث من واتساب",
  "tenant.connection.health.lastHealth": "آخر فحص للحالة",
  "tenant.connection.health.managedGroups": "المجموعات المُدارة",
  "tenant.connection.health.mode": "وضع الاتصال",
  "tenant.connection.health.secureRoute": "التسليم الآمن",
  "tenant.connection.health.title": "حالة الاتصال",
  "tenant.connection.latestOperation.attempts": "المحاولات",
  "tenant.connection.latestOperation.body": "آخر تحديث اتصال مقبول ومدى تقدمه.",
  "tenant.connection.latestOperation.emptyBody":
    "سيظهر تحديث الإعداد أو الاستعادة هنا بعد قبوله.",
  "tenant.connection.latestOperation.emptyTitle": "لم يُسجل تحديث اتصال",
  "tenant.connection.latestOperation.operation": "العملية",
  "tenant.connection.latestOperation.requested": "وقت الطلب",
  "tenant.connection.latestOperation.title": "أحدث عملية",
  "tenant.connection.lifecycle.accepted": "تم قبول طلب {action}.",
  "tenant.connection.lifecycle.action.disconnect": "قطع الاتصال",
  "tenant.connection.lifecycle.action.operation": "تحديث الاتصال",
  "tenant.connection.lifecycle.action.pause": "إيقاف مؤقت",
  "tenant.connection.lifecycle.action.restart": "إعادة تشغيل",
  "tenant.connection.lifecycle.action.start": "بدء",
  "tenant.connection.lifecycle.action.sync": "مزامنة المجموعات",
  "tenant.connection.lifecycle.alreadyAccepted": "سبق قبول طلب {action}.",
  "tenant.connection.lifecycle.automaticGroups":
    "تتحدث المجموعات تلقائيًا في الخلفية. يظهر التحديث اليدوي فقط بعد فشل التحديث التلقائي.",
  "tenant.connection.lifecycle.body":
    "ابدأ هذا الاتصال أو أوقفه مؤقتًا أو أعد تشغيله.",
  "tenant.connection.lifecycle.duplicateDisabled":
    "عُطلت عناصر الاستعادة لهذا الاتصال المكرر المرفوض. استخدم الاتصال الحالي العامل.",
  "tenant.connection.lifecycle.pending": "إجراء {action} {state}.",
  "tenant.connection.lifecycle.readOnly":
    "يستطيع دورك في مساحة العمل عرض حالة الاتصال، لكنه لا يستطيع تغييرها.",
  "tenant.connection.sendPolicy.title": "مراسلة المجموعات",
  "tenant.connection.sendPolicy.body":
    "حدد ما إذا كان بإمكان الوكلاء بدء رسالة في المجموعة عند عدم وجود رسالة حديثة من العميل.",
  "tenant.connection.sendPolicy.initiationTitle":
    "السماح للوكلاء ببدء رسائل المجموعات",
  "tenant.connection.sendPolicy.initiationBody":
    "تظل الرسائل خاضعة لتوفر مساحة العمل وحدود السرعة والمعدل وقواعد الوصول وسجل التدقيق.",
  "tenant.connection.sendPolicy.initiationToggle":
    "السماح للوكلاء ببدء رسائل المجموعات",
  "tenant.connection.sendPolicy.reason": "سبب هذا التغيير",
  "tenant.connection.sendPolicy.reasonHelp":
    "يُحفظ في سجل التدقيق لمساحة العمل.",
  "tenant.connection.sendPolicy.loading":
    "جار تحميل سياسة مراسلة المجموعات الحالية…",
  "tenant.connection.sendPolicy.saved": "تم حفظ سياسة مراسلة المجموعات.",
  "tenant.connection.sendPolicy.readOnly":
    "يمكن لدورك عرض هذه السياسة، لكنه لا يتيح تغييرها.",
  "tenant.connection.sendPolicy.unavailable":
    "سياسة مراسلة المجموعات غير متاحة لهذا الاتصال.",
  "tenant.connection.sendPolicy.unavailableTitle":
    "سياسة مراسلة المجموعات غير متاحة",
  "tenant.connection.sendPolicy.errors.load":
    "تعذر تحميل سياسة مراسلة المجموعات.",
  "tenant.connection.sendPolicy.errors.save":
    "تعذر حفظ سياسة مراسلة المجموعات.",
  "tenant.connection.lifecycle.state.action_required": "بانتظار إجراء",
  "tenant.connection.lifecycle.state.awaiting_auth": "بانتظار التفويض",
  "tenant.connection.lifecycle.state.connecting": "جارٍ الاتصال",
  "tenant.connection.lifecycle.state.degraded": "متدهور",
  "tenant.connection.lifecycle.state.failed": "فاشل",
  "tenant.connection.lifecycle.state.failed_retryable":
    "بانتظار إعادة المحاولة",
  "tenant.connection.lifecycle.state.paused": "متوقف مؤقتًا",
  "tenant.connection.lifecycle.state.provisioning": "قيد التجهيز",
  "tenant.connection.lifecycle.state.queued": "بانتظار التنفيذ",
  "tenant.connection.lifecycle.state.revoked": "مقطوع",
  "tenant.connection.lifecycle.state.running": "قيد التنفيذ",
  "tenant.connection.lifecycle.state.working": "متصل",
  "tenant.connection.lifecycle.syncUnavailable":
    "تتوفر إعادة المحاولة بعد فشل التحديث التلقائي للمجموعات.",
  "tenant.connection.next.connect": "الربط مجددًا",
  "tenant.connection.next.start": "بدء الاتصال",
  "tenant.connection.next.restart": "إعادة تشغيل الاتصال",
  "tenant.connection.next.check": "التحقق من الحالة الآن",
  "tenant.connection.next.authorize": "تفويض هذا الرقم",
  "tenant.connection.next.metaAccess": "مراجعة الوصول إلى Meta",
  "tenant.connection.lifecycle.unavailableReason":
    "بعض الإجراءات غير متاحة عندما تكون حالة الاتصال {state}.",
  "tenant.connection.lifecycle.title": "عناصر التحكم في دورة الاتصال",
  "tenant.connection.loadingLatestState": "جارٍ تحميل أحدث حالة…",
  "tenant.connection.loadingState": "جارٍ تحميل حالة الاتصال",
  "tenant.connection.loadingStateBody":
    "جارٍ فحص التفويض والحالة والنشاط الأخير.",
  "tenant.connection.method.linkedDevice": "جهاز مرتبط",
  "tenant.connection.method.official": "واتساب الرسمي",
  "tenant.connection.mode.compatibility": "التوافق",
  "tenant.connection.mode.recommended": "قياسي",
  "tenant.connection.notReported": "غير مُبلغ عنه",
  "tenant.connection.numberPending": "الرقم قيد الانتظار",
  "tenant.connection.metaCredential.body":
    "استبدل رمز مستخدم النظام المنتهي من دون إعادة إنشاء هذا الاتصال. تستخدم الطلبات الجديدة الرمز البديل فورًا.",
  "tenant.connection.metaCredential.error": "تعذر استبدال رمز الوصول.",
  "tenant.connection.metaCredential.errorTitle": "لم يُستبدل رمز الوصول",
  "tenant.connection.metaCredential.help":
    "الصق رمزًا صالحًا من Meta. يرسله WasalX مباشرة إلى مدير الأسرار الخاص ولا يخزنه في قاعدة بيانات التطبيق أو مساحة تخزين المتصفح.",
  "tenant.connection.metaCredential.label": "رمز وصول مستخدم النظام",
  "tenant.connection.metaCredential.readOnly":
    "يمكن للمالك أو المسؤول فقط استبدال هذا الرمز.",
  "tenant.connection.metaCredential.replace": "استبدال رمز الوصول",
  "tenant.connection.metaCredential.replacing": "جارٍ استبدال رمز الوصول…",
  "tenant.connection.metaCredential.success":
    "تم استبدال رمز الوصول. تستخدمه طلبات الرسائل والوسائط الجديدة فورًا.",
  "tenant.connection.metaCredential.title": "الوصول إلى Meta",
  "tenant.connection.officialGroups.approvalRequired": "الموافقة على كل طلب",
  "tenant.connection.officialGroups.autoApprove": "الموافقة تلقائيًا",
  "tenant.connection.officialGroups.body":
    "أنشئ مجموعة واتساب رسمية من هذا الاتصال بعد التحقق من الأهلية.",
  "tenant.connection.officialGroups.businessAccountRequired":
    "يتطلب حساب أعمال مؤهلًا على واتساب",
  "tenant.connection.officialGroups.checkAgain": "التحقق مرة أخرى",
  "tenant.connection.officialGroups.constraintsLabel":
    "متطلبات المجموعة الرسمية",
  "tenant.connection.officialGroups.create": "إنشاء المجموعة",
  "tenant.connection.officialGroups.description": "الوصف",
  "tenant.connection.officialGroups.descriptionPlaceholder":
    "سياق اختياري للمشاركين",
  "tenant.connection.officialGroups.errors.create":
    "تعذر إرسال طلب المجموعة الرسمية.",
  "tenant.connection.officialGroups.errors.eligibility":
    "تعذر التحقق من الأهلية.",
  "tenant.connection.officialGroups.existingAccepted":
    "سبق قبول طلب هذه المجموعة.",
  "tenant.connection.officialGroups.inviteOnly":
    "ينضم المشاركون عن طريق الدعوة",
  "tenant.connection.officialGroups.joinApproval": "طلبات الانضمام",
  "tenant.connection.officialGroups.maxParticipants": "حتى {count} مشارك",
  "tenant.connection.officialGroups.newAccepted": "تم قبول طلب إنشاء المجموعة.",
  "tenant.connection.officialGroups.readOnly":
    "يستطيع دورك في مساحة العمل مراجعة أهلية المجموعات الرسمية، لكنه لا يستطيع إنشاء مجموعات.",
  "tenant.connection.officialGroups.recheck": "إعادة التحقق من الأهلية",
  "tenant.connection.officialGroups.requestFailedTitle":
    "تعذر إرسال طلب المجموعة",
  "tenant.connection.officialGroups.requesting": "جارٍ إرسال الطلب…",
  "tenant.connection.officialGroups.requirements":
    "تحقق من موضوع المجموعة وإعداد طلبات الانضمام قبل إنشائها.",
  "tenant.connection.officialGroups.subject": "موضوع المجموعة",
  "tenant.connection.officialGroups.subjectRequired": "أدخل موضوع المجموعة.",
  "tenant.connection.officialGroups.subjectPlaceholder": "مجموعة دعم العملاء",
  "tenant.connection.officialGroups.title": "مجموعات واتساب الرسمية",
  "tenant.connection.officialGroups.unavailableBody":
    "هذا الاتصال غير مؤهل حاليًا لإنشاء مجموعات رسمية.",
  "tenant.connection.officialGroups.unavailableTitle":
    "المجموعات الرسمية غير متاحة",
  "tenant.connection.officialGroups.unsupportedNumbers":
    "قد لا تكون بعض أنواع الأرقام مدعومة",
  "tenant.connection.officialGroups.unverifiedBody":
    "{message} لا يمكن إرسال طلب مجموعة حتى تأكيد الأهلية.",
  "tenant.connection.officialGroups.unverifiedTitle": "لم يُتحقق من الأهلية",
  "tenant.connection.officialGroups.verifying":
    "جارٍ التحقق من أهلية المجموعة الرسمية…",
  "tenant.connection.officialGroups.waitForConnection":
    "صِل هذا الرقم قبل التحقق من أهلية المجموعة الرسمية.",
  "tenant.connection.optional": "(اختياري)",
  "tenant.connection.protected": "محمي",
  "tenant.connection.reauthenticate": "التحقق من الهوية",
  "tenant.connection.refreshFailedStatePreserved":
    "{message} تظل آخر حالة اتصال مؤكدة ظاهرة.",
  "tenant.connection.refreshState": "تحديث الحالة",
  "tenant.connection.requestFailedTitle": "تعذر تأكيد الطلب",
  "tenant.connection.retryRefresh": "إعادة محاولة التحديث",
  "tenant.connection.seconds": "{count} ثانية",
  "tenant.connection.sessionExpiredStatePreserved":
    "انتهت جلستك. تظل آخر حالة اتصال مؤكدة ظاهرة.",
  "tenant.connection.backToConnections": "العودة إلى الاتصالات",
  "tenant.connection.notFoundTitle": "تعذّر العثور على هذا الاتصال",
  "tenant.connection.notFoundBody": "ربما حُذف، أو ربما يتبع مساحة عمل أخرى.",
  "tenant.connection.signInAgain": "تسجيل الدخول مجددًا",
  "tenant.connection.unavailable": "تفاصيل الاتصال غير متاحة",
  "tenant.group.allConnections": "كل الاتصالات",
  "tenant.group.automationNamed": "أتمتة {name}",
  "tenant.group.bulk.actionsLabel": "إجراءات المجموعات المحددة",
  "tenant.group.bulk.activateBody":
    "يمكن للمجموعات النشطة توجيه رسائل واتساب الجديدة إلى سير عمل الدعم.",
  "tenant.group.bulk.activateSelected": "تفعيل المحدد",
  "tenant.group.bulk.activateSelectedOpen": "تفعيل",
  "tenant.group.bulk.activateTitle": "تفعيل {count} مجموعة؟",
  "tenant.group.bulk.activateTitle.one": "تفعيل {count} مجموعة؟",
  "tenant.group.bulk.activated": "تم تفعيل {count} مجموعة.",
  "tenant.group.bulk.activated.one": "تم تفعيل {count} مجموعة.",
  "tenant.group.bulk.cancelLabel": "إغلاق تأكيد المجموعات",
  "tenant.group.bulk.clear": "مسح التحديد",
  "tenant.group.bulk.dismissLabel": "تجاهل تحديث المجموعات",
  "tenant.group.bulk.error": "تعذر تحديث المجموعات المحددة.",
  "tenant.group.bulk.eyebrow": "تحديث جماعي للمجموعات",
  "tenant.group.bulk.more": "{count} أخرى",
  "tenant.group.bulk.notReady": "مجموعة محددة واحدة أو أكثر غير جاهزة للتفعيل.",
  "tenant.group.bulk.limit":
    "يمكن تحديد {count} مجموعة كحد أقصى لكل تحديث. ألغِ تحديد بعض المجموعات للمتابعة.",
  "tenant.group.bulk.partial": "تم تحديث {succeeded}؛ وفشل {failed}.",
  "tenant.group.bulk.pauseBody":
    "تتوقف المجموعات المعلّقة عن توجيه الرسائل الجديدة حتى تفعيلها مجددًا.",
  "tenant.group.bulk.pauseSelected": "إيقاف المحدد مؤقتًا",
  "tenant.group.bulk.pauseSelectedOpen": "إيقاف مؤقت",
  "tenant.group.bulk.pauseTitle": "إيقاف {count} مجموعة مؤقتًا؟",
  "tenant.group.bulk.pauseTitle.one": "إيقاف {count} مجموعة مؤقتًا؟",
  "tenant.group.bulk.paused": "تم إيقاف {count} مجموعة مؤقتًا.",
  "tenant.group.bulk.paused.one": "تم إيقاف {count} مجموعة مؤقتًا.",
  "tenant.group.bulk.selected": "تم تحديد {count}",
  "tenant.group.bulk.selectionSummary": "{active} نشطة · {paused} متوقفة مؤقتًا",
  "tenant.group.bulk.updating": "جارٍ التحديث…",
  "tenant.group.columns.actions": "الإجراءات",
  "tenant.group.columns.active": "نشطة",
  "tenant.group.columns.destination": "وجهة الدعم",
  "tenant.group.columns.group": "مجموعة واتساب",
  "tenant.group.columns.lastMessage": "آخر مزامنة",
  "tenant.group.columns.members": "الأعضاء",
  "tenant.group.membersUnavailable": "عدد الأعضاء غير متاح من واتساب",
  "tenant.group.columns.rule": "مجموعة القواعد",
  "tenant.group.configuration.blockers.acknowledgement":
    "أضف رسالة تأكيد الاستلام.",
  "tenant.group.configuration.blockers.agentPrefix":
    "أضف التسمية الظاهرة قبل ردود الموظفين.",
  "tenant.group.configuration.blockers.afterHoursDestinationUnavailable":
    "وجهة الدعم المحددة خارج ساعات العمل غير متاحة.",
  "tenant.group.configuration.blockers.calendar": "حدد تقويم ساعات العمل.",
  "tenant.group.configuration.blockers.calendarUnavailable":
    "تقويم ساعات العمل المحدد غير متاح.",
  "tenant.group.configuration.blockers.caseWorkspace":
    "مساحة عمل الدعم غير جاهزة.",
  "tenant.group.configuration.blockers.connection": "اتصال واتساب غير متصل.",
  "tenant.group.configuration.blockers.configuration": "أكمل إعداد المجموعة.",
  "tenant.group.configuration.blockers.destination": "حدد وجهة دعم.",
  "tenant.group.configuration.blockers.destinationDenied":
    "لا تستطيع وجهة الدعم المحددة استقبال حالات دعم جديدة.",
  "tenant.group.configuration.blockers.destinationUnavailable":
    "وجهة الدعم المحددة غير متاحة.",
  "tenant.group.configuration.blockers.fixedOwner": "حدد مالكًا ثابتًا.",
  "tenant.group.configuration.blockers.identifierLimit":
    "يجب أن يكون الحد الأقصى للمعرّفات بين {min} و{max}.",
  "tenant.group.configuration.blockers.name": "أضف اسم عرض للمجموعة.",
  "tenant.group.configuration.blockers.noTriggers":
    "لا تحتوي مجموعة القواعد المحددة على مشغلات نشطة.",
  "tenant.group.configuration.blockers.ownerUnavailable":
    "المالك المحدد غير متاح لهذه الوجهة.",
  "tenant.group.configuration.blockers.pendingOperation":
    "انتظر حتى تكتمل عملية الاتصال.",
  "tenant.group.configuration.blockers.readinessUnavailable":
    "تعذر التحقق من الجاهزية المباشرة.",
  "tenant.group.configuration.blockers.retention":
    "يجب أن تكون مدة الاحتفاظ بين {min} و{max} يومًا.",
  "tenant.group.configuration.blockers.routingLoading":
    "ما زالت خيارات التوجيه قيد التحميل.",
  "tenant.group.configuration.blockers.routingUnverified":
    "تعذر التحقق من خيارات التوجيه.",
  "tenant.group.configuration.blockers.ruleInactive":
    "مجموعة القواعد المحددة غير نشطة.",
  "tenant.group.configuration.blockers.ruleReadiness":
    "تعذر التحقق من جاهزية مجموعة القواعد.",
  "tenant.group.configuration.blockers.ruleSet": "حدد مجموعة قواعد.",
  "tenant.group.configuration.blockers.ruleUnavailable":
    "مجموعة القواعد المحددة غير متاحة.",
  "tenant.group.configuration.blockers.servicePolicyUnavailable":
    "سياسة الخدمة المحددة غير متاحة.",
  "tenant.group.configuration.blockers.session": "لا يملك الاتصال جلسة نشطة.",
  "tenant.group.configuration.blockers.syncStale":
    "حدّث قائمة مجموعات المزوّد قبل التفعيل.",
  "tenant.group.configuration.blockers.webhook": "مسار واتساب الوارد غير نشط.",
  "tenant.group.configuration.blockers.worker": "عامل الجهاز المرتبط غير جاهز.",
  "tenant.group.configuration.closeLabel": "إغلاق إعدادات المجموعة",
  "tenant.group.configuration.context.body":
    "سمِّ هذه المجموعة في WasalX واختر القواعد التي تحكم رسائلها.",
  "tenant.group.configuration.context.name": "اسم المجموعة في WasalX",
  "tenant.group.configuration.context.ruleOption":
    "{name} · الإصدار {version} · {state}",
  "tenant.group.configuration.context.ruleSet": "مجموعة القواعد",
  "tenant.group.configuration.context.selectRuleSet": "حدد مجموعة قواعد",
  "tenant.group.configuration.context.sourceName": "اسم واتساب: {name}",
  "tenant.group.configuration.context.state": "حالة المجموعة",
  "tenant.group.configuration.context.title": "سياق المجموعة",
  "tenant.group.configuration.defaultAcknowledgement":
    "شكرًا — استلمنا رسالتك، وسيرد فريقنا قريبًا.",
  "tenant.group.configuration.defaultAgentPrefix": "الموظف",
  "tenant.group.configuration.discard.body":
    "لم تُحفظ تغييراتك على هذه المجموعة.",
  "tenant.group.configuration.discard.confirm": "تجاهل التغييرات",
  "tenant.group.configuration.discard.keepEditing": "متابعة التعديل",
  "tenant.group.configuration.discard.title": "تجاهل التغييرات غير المحفوظة؟",
  "tenant.group.configuration.errors.load": "تعذر تحميل إعدادات المجموعة.",
  "tenant.group.configuration.errors.routingLoad": "تعذر تحميل خيارات التوجيه.",
  "tenant.group.configuration.errors.save": "تعذر حفظ إعدادات المجموعة.",
  "tenant.group.configuration.eyebrow": "إعدادات المجموعة",
  "tenant.group.configuration.footer.clean": "لا توجد تغييرات غير محفوظة",
  "tenant.group.configuration.footer.save": "حفظ المسودة",
  "tenant.group.configuration.footer.saveActivate": "الحفظ والتفعيل",
  "tenant.group.configuration.footer.saved": "تم الحفظ",
  "tenant.group.configuration.footer.saving": "جارٍ الحفظ…",
  "tenant.group.configuration.footer.unsaved": "تغييرات غير محفوظة",
  "tenant.group.configuration.loading": "جارٍ تحميل إعدادات المجموعة…",
  "tenant.group.configuration.loadingDescription":
    "جارٍ تحميل تفاصيل مجموعة واتساب…",
  "tenant.group.configuration.messages.acknowledgement": "رسالة تأكيد الاستلام",
  "tenant.group.configuration.messages.acknowledgementHelp":
    "تُرسل بعد قبول WasalX محادثة جديدة من هذه المجموعة.",
  "tenant.group.configuration.messages.agentIdentityFooter": "أسفل الرسالة",
  "tenant.group.configuration.messages.agentIdentityHeader": "أعلى الرسالة",
  "tenant.group.configuration.messages.agentIdentityHelp":
    "اختر موضع اسم الموظف في واتساب أو أخفِه.",
  "tenant.group.configuration.messages.agentIdentityOff":
    "عدم إضافة تسمية للموظف",
  "tenant.group.configuration.messages.agentIdentityPlacement":
    "موضع اسم الموظف",
  "tenant.group.configuration.messages.agentPrefix": "تسمية رد الموظف",
  "tenant.group.configuration.messages.preview": "معاينة واتساب",
  "tenant.group.configuration.messages.previewAgent": "ليلى",
  "tenant.group.configuration.messages.previewMessage": "شحنتك جاهزة للتسليم.",
  "tenant.group.configuration.messages.body":
    "حدد رسالة تأكيد الاستلام وتسمية الرد وحدود الخصوصية لرسائل المجموعة.",
  "tenant.group.configuration.messages.maxIdentifiers":
    "الحد الأقصى للمعرّفات المحفوظة",
  "tenant.group.configuration.messages.mediaBody":
    "اسمح للمرفقات المدعومة من هذه المجموعة بالدخول إلى سير عمل الدعم.",
  "tenant.group.configuration.messages.mediaLabel": "السماح بمرفقات الوسائط",
  "tenant.group.configuration.messages.mediaTitle": "مرفقات الوسائط",
  "tenant.group.configuration.messages.retentionDays":
    "مدة الاحتفاظ بالرسائل بالأيام",
  "tenant.group.configuration.messages.title": "الرسائل والخصوصية",
  "tenant.group.configuration.noRuleSets":
    "لا تتوفر مجموعات قواعد. أنشئ مجموعة قواعد وفعّلها قبل تفعيل هذه المجموعة.",
  "tenant.group.configuration.notFoundBody":
    "ربما أزيلت المجموعة أو لا تنتمي إلى مساحة العمل الحالية.",
  "tenant.group.configuration.notFoundTitle": "المجموعة غير موجودة",
  "tenant.group.configuration.readOnlyBody":
    " يمكنك مراجعة هذه الإعدادات، لكن دورك في مساحة العمل لا يسمح بتغييرها.",
  "tenant.group.configuration.readOnlyTitle": "للقراءة فقط.",
  "tenant.group.configuration.readiness.blockedBody":
    "عالج العناصر أدناه قبل تفعيل هذه المجموعة.",
  "tenant.group.configuration.readiness.blockedTitle": "غير جاهزة للتفعيل",
  "tenant.group.configuration.readiness.activeRefreshTitle":
    "يجب اجتياز الفحوصات المباشرة قبل الحفظ",
  "tenant.group.configuration.readiness.activeRefreshBody":
    "تبقى هذه المجموعة نشطة. عالج الفحوصات أدناه، أو حدّث قائمة مجموعات المزود إذا كان أحد الفحوصات قديمًا، قبل حفظ إعداداتها أو إعادة تفعيلها.",
  "tenant.group.configuration.readiness.readyBody":
    "الإعدادات المطلوبة والاعتماديات المباشرة جاهزة. تفعيل هذه المجموعة لا يرسل رسالة؛ ويُضاف إشعار مساحة العمل إلى رسالة تأكيد حالة الدعم الناجحة التالية.",
  "tenant.group.configuration.readiness.readyTitle": "جاهزة للتفعيل",
  "tenant.group.configuration.routing.alwaysActive": "نشطة دائمًا",
  "tenant.group.configuration.routing.assignment": "الإسناد",
  "tenant.group.configuration.routing.assignmentAutomatic": "الإسناد تلقائيًا",
  "tenant.group.configuration.routing.assignmentFixed": "الإسناد إلى مالك ثابت",
  "tenant.group.configuration.routing.assignmentUnassigned": "تركها بلا إسناد",
  "tenant.group.configuration.routing.availableForCases":
    "يمكنها استقبال حالات الدعم",
  "tenant.group.configuration.routing.body":
    "اختر وجهة المحادثات الجديدة وكيفية إسناد مسؤولية الدعم.",
  "tenant.group.configuration.routing.afterHoursAcknowledgement":
    "رسالة تأكيد الاستلام خارج ساعات العمل",
  "tenant.group.configuration.routing.afterHoursDestination":
    "وجهة الدعم خارج ساعات العمل",
  "tenant.group.configuration.routing.afterHoursHelp":
    "كلاهما اختياري ويُطبَّقان خارج ساعات العمل في التقويم فقط: تنتقل المحادثة الجديدة إلى وجهة الدعم خارج ساعات العمل وتتلقى رسالة تأكيد الاستلام خارج ساعات العمل. إذا تُرك كلاهما فارغًا، لا يتغير التوجيه.",
  "tenant.group.configuration.routing.businessHours": "ساعات العمل",
  "tenant.group.configuration.routing.calendar": "تقويم ساعات العمل",
  "tenant.group.configuration.routing.cannotCreateCases":
    "لا يمكنها استقبال حالات دعم جديدة",
  "tenant.group.configuration.routing.destination": "وجهة الدعم",
  "tenant.group.configuration.routing.fixedOwner": "المالك الثابت",
  "tenant.group.configuration.routing.followCalendar": "اتباع تقويم",
  "tenant.group.configuration.routing.loading": "جارٍ تحميل خيارات التوجيه",
  "tenant.group.configuration.routing.ownerAvailable": "متاح لهذه الوجهة",
  "tenant.group.configuration.routing.priority": "الأولوية الافتراضية",
  "tenant.group.configuration.routing.priorityHigh": "عالية",
  "tenant.group.configuration.routing.priorityLow": "منخفضة",
  "tenant.group.configuration.routing.priorityNormal": "عادية",
  "tenant.group.configuration.routing.refreshed":
    "تم التحقق من الخيارات {time}",
  "tenant.group.configuration.routing.searchCalendars": "البحث في التقويمات",
  "tenant.group.configuration.routing.searchMembers": "البحث عن أعضاء الفريق",
  "tenant.group.configuration.routing.searchPolicies": "البحث في سياسات الخدمة",
  "tenant.group.configuration.routing.searchTeams": "البحث في وجهات الدعم",
  "tenant.group.configuration.routing.selectionPreserved":
    "تظل الاختيارات المحفوظة ظاهرة أثناء التحقق من الخيارات.",
  "tenant.group.configuration.routing.servicePolicy": "سياسة الخدمة",
  "tenant.group.configuration.routing.servicePolicyDescription":
    "أهداف الاستجابة والحل",
  "tenant.group.configuration.routing.title": "التوجيه والملكية",
  "tenant.group.configuration.routing.unavailable": "خيارات التوجيه غير متاحة",
  "tenant.group.configuration.routing.verified": "تم التحقق من خيارات التوجيه",
  "tenant.group.configuration.routing.workspaceTimezone":
    "المنطقة الزمنية لمساحة العمل",
  "tenant.group.configuration.ruleOptionsUnavailable":
    "تعذر تحميل خيارات مجموعات القواعد. تظل الاختيارات الحالية ظاهرة.",
  "tenant.group.configuration.saveFailedTitle": "تعذر حفظ الإعدادات",
  "tenant.group.configuration.saved": "تم حفظ إعدادات المجموعة.",
  "tenant.group.configuration.state.draft": "مسودة",
  "tenant.group.invite.title": "دعوة إلى المجموعة",
  "tenant.group.invite.get": "الحصول على رابط الدعوة",
  "tenant.group.invite.copy": "نسخ رابط الدعوة",
  "tenant.group.invite.show": "إظهار الرابط",
  "tenant.group.invite.hide": "إخفاء الرابط",
  "tenant.group.invite.reset": "إعادة تعيين الرابط",
  "tenant.group.invite.value": "رابط الدعوة",
  "tenant.group.invite.confirmTitle": "هل تريد استبدال رابط الدعوة؟",
  "tenant.group.invite.confirmBody": "سيتوقف الرابط الحالي عن العمل.",
  "tenant.group.invite.keep": "الاحتفاظ بالرابط الحالي",
  "tenant.group.invite.replace": "استبدال الرابط",
  "tenant.group.invite.replaced":
    "الرابط الجديد جاهز. لم يعد الرابط السابق صالحًا.",
  "tenant.group.invite.ready": "رابط الدعوة جاهز.",
  "tenant.group.invite.copied": "تم نسخ رابط الدعوة.",
  "tenant.group.invite.copyFailed":
    "تعذّر نسخ الرابط. يمكنك إظهاره ونسخه يدويًا.",
  "tenant.group.invite.getFailed": "تعذّر الحصول على رابط الدعوة الحالي.",
  "tenant.group.invite.unconfirmed": "تعذّر تأكيد استبدال الرابط.",
  "tenant.group.invite.checkReset": "تكرار محاولة إعادة التعيين",
  "tenant.group.invite.reconcileTitle":
    "هل تريد تكرار محاولة إعادة التعيين السابقة؟",
  "tenant.group.invite.reconcileBody":
    "إذا لم يصل الطلب السابق إلى الخدمة، فسيُستبدل الرابط. وإذا نجح الطلب بالفعل، فستحصل على الرابط الحالي.",
  "tenant.group.invite.getting": "جارٍ الحصول على رابط الدعوة الحالي…",
  "tenant.group.invite.replacing": "في انتظار تأكيد إعادة تعيين الرابط…",
  "tenant.group.invite.copying": "جارٍ نسخ رابط الدعوة…",
  "tenant.group.configuration.title": "إعداد المجموعة",
  "tenant.group.configuration.unavailable": "إعدادات المجموعة غير متاحة",
  "tenant.group.configuration.whatsAppGroup": "مجموعة واتساب",
  "tenant.group.history.access.add": "إضافة وصول",
  "tenant.group.history.access.body":
    "اختر فرق الدعم أو الأعضاء الذين يمكنهم قراءة هذه المجموعة في مساحة الوكلاء.",
  "tenant.group.history.access.empty": "لم يُمنح الوصول لأي فريق أو عضو بعد.",
  "tenant.group.history.access.granted": "أُضيف الوصول إلى سجل المجموعة.",
  "tenant.group.history.access.help":
    "الوصول إلى التذكرة لا يمنح تلقائيًا الوصول إلى سجل المجموعة.",
  "tenant.group.history.access.member": "عضو الفريق",
  "tenant.group.history.access.remove": "إزالة",
  "tenant.group.history.access.revoked": "أُزيل الوصول إلى سجل المجموعة.",
  "tenant.group.history.access.saveFirst":
    "احفظ إعدادات السجل قبل تغيير الوصول.",
  "tenant.group.history.access.searchMembers": "ابحث عن أعضاء الفريق",
  "tenant.group.history.access.searchTeams": "ابحث عن فرق الدعم",
  "tenant.group.history.access.team": "فريق الدعم",
  "tenant.group.history.access.title": "وصول الوكلاء",
  "tenant.group.history.access.type": "منح الوصول إلى",
  "tenant.group.history.access.unknownMember": "عضو فريق غير متاح",
  "tenant.group.history.access.unknownTeam": "فريق دعم غير متاح",
  "tenant.group.history.access.updating": "جارٍ التحديث…",
  "tenant.group.history.body":
    "حدّد ظهور المجموعة في مساحة الوكلاء ومن يمكنه قراءة رسائلها المحفوظة.",
  "tenant.group.history.captureBody":
    "يبدأ الالتقاط بعد حفظ هذا الإعداد فقط، ولا تُستورد الرسائل الأقدم.",
  "tenant.group.history.captureTitle": "التقاط رسائل المجموعة الجديدة",
  "tenant.group.history.errors.access": "تعذّر تحديث الوصول إلى سجل المجموعة.",
  "tenant.group.history.errors.load": "تعذّر تحميل إعدادات سجل المجموعة.",
  "tenant.group.history.errors.save": "تعذّر حفظ إعدادات سجل المجموعة.",
  "tenant.group.history.loading": "جارٍ تحميل إعدادات سجل المجموعة…",
  "tenant.group.history.notStarted": "لم يبدأ السجل بعد.",
  "tenant.group.history.retention": "مدة الاحتفاظ بالسجل بالأيام",
  "tenant.group.history.retentionHelp":
    "تُحذف السجلات المحفوظة وفق قواعد الخصوصية والحجز القانوني.",
  "tenant.group.history.save": "حفظ إعدادات السجل",
  "tenant.group.history.saved": "حُفظت إعدادات سجل المجموعة.",
  "tenant.group.history.saving": "جارٍ الحفظ…",
  "tenant.group.history.started": "بدأ السجل {time}",
  "tenant.group.history.title": "سجل المجموعة للوكلاء",
  "tenant.group.history.visibility": "من يمكنه عرض هذه المجموعة",
  "tenant.group.history.visibilityAll": "جميع وكلاء الدعم",
  "tenant.group.history.visibilityAllHelp":
    "يمكن لجميع الوكلاء في مساحة الدعم قراءة السجل المحفوظ.",
  "tenant.group.history.visibilityRestricted": "فرق وأعضاء محددون",
  "tenant.group.history.visibilityRestrictedHelp":
    "يمكن للجهات الممنوحة صراحةً فقط قراءة السجل المحفوظ.",
  "tenant.group.history.workspaceDisabled":
    "فعّل إعدادات سجل المجموعات من الإعدادات قبل التقاط الرسائل.",
  "tenant.group.configure": "إعداد",
  "tenant.group.configureNamed": "إعداد {name}",
  "tenant.group.empty.noMatchBody": "جرّب بحثًا أو عامل تصفية اتصال مختلفًا.",
  "tenant.group.empty.noMatchTitle": "لا توجد مجموعات مطابقة",
  "tenant.group.empty.noneBody":
    "ستظهر المجموعات هنا بعد مزامنتها من حساب واتساب متصل.",
  "tenant.group.empty.noneTitle": "لا توجد مجموعات بعد",
  "tenant.group.filterByConnection": "تصفية المجموعات حسب الاتصال",
  "tenant.group.routing.available": "متاح",
  "tenant.group.routing.clear": "مسح {field}",
  "tenant.group.routing.noMatches": "لا توجد خيارات مطابقة",
  "tenant.group.routing.optional": "(اختياري)",
  "tenant.group.routing.options": "خيارات {field}",
  "tenant.group.routing.unavailableSelection":
    "وجهة الدعم المحددة سابقا غير متاحة",
  "tenant.group.search": "البحث في المجموعات",
  "tenant.group.loadOlder": "تحميل مجموعات إضافية",
  "tenant.group.loadingOlder": "جارٍ تحميل مجموعات إضافية…",
  "tenant.group.selection.clearVisible": "مسح تحديد كل المجموعات الظاهرة",
  "tenant.group.selection.selectNamed": "تحديد {name}",
  "tenant.group.selection.selectVisible": "تحديد كل المجموعات الظاهرة",
  "tenant.group.state.active": "نشطة",
  "tenant.group.state.paused": "متوقفة مؤقتًا",
  "tenant.group.view": "عرض",
  "tenant.group.viewNamed": "عرض {name}",
  "tenant.group.configuration.messages.workflowManaged":
    "تُدار بواسطة سير عمل التذاكر في الأتمتة.",
  "tenant.metaSignup.scopeChanged":
    "لم يعد هذا الإعداد يطابق الاتصال المحدد. أغلقه ثم افتح الاتصال مجددًا قبل المتابعة.",
  "tenant.metaSignup.reconnect.unavailable":
    "تجديد الوصول الموجّه غير متاح لمساحة العمل هذه. أغلق هذا النموذج واطلب من المسؤول مراجعة الاتصال الحالي.",
  "tenant.metaSignup.reconnect.sdkUnavailable":
    "تعذّر تحميل تفويض Meta. تحقّق من الشبكة وقيود المتصفح، ثم افتح هذا الاتصال مجددًا.",
  "tenant.metaSignup.reconnect.title": "تجديد الوصول إلى Meta",
  "tenant.metaSignup.reconnect.waiting":
    "انتظر اكتمال عملية الاتصال الحالية قبل تحضير تفويض آخر. يمكنك مراجعة تجديد موجود.",
  "tenant.metaSignup.reconnect.finishChanges":
    "أكمل تغييرات الاتصال الحالية أو تجاهلها قبل فتح تجديد الوصول.",
  "tenant.metaSignup.reconnect.target": "الاتصال:",
  "tenant.metaSignup.reconnect.body":
    "جدّد الوصول إلى حساب Meta والرقم نفسيهما أثناء توقف الاتصال مؤقتًا. لا يبدأ التجديد المراسلة ولا يغيّر مسارات العمل.",
  "tenant.metaSignup.reconnect.billing":
    "تبقى ترتيبات الحساب والفوترة الحالية دون تغيير. لا يثبت هذا التجديد هوية الدافع أو طريقة الدفع أو ملكية العميل.",
  "tenant.metaSignup.reconnect.open": "تجديد الوصول عبر Meta",
  "tenant.metaSignup.reconnect.prepare": "تحضير تجديد الوصول",
  "tenant.metaSignup.reconnect.choose": "تأكيد الحساب والرقم الحاليين",
  "tenant.metaSignup.reconnect.select": "تجديد الوصول مع إبقاء الاتصال متوقفًا",
  "tenant.metaSignup.reconnect.back": "العودة إلى الاتصال",
  "tenant.metaSignup.reconnect.status.SELECTION_REQUIRED":
    "تم التحقق من الوصول. راجع الحساب والرقم الحاليين وحددهما للتجديد.",
  "tenant.metaSignup.reconnect.status.PROVISIONING":
    "جارٍ حفظ الوصول المجدد. يبقى الاتصال متوقفًا مؤقتًا…",
  "tenant.metaSignup.reconnect.status.COMPLETED":
    "تم تجديد الوصول مع إبقاء هذا الاتصال متوقفًا مؤقتًا. لم يتم التحقق من جاهزية المراسلة أو تحديثات الرسائل أو الدفع.",
  "tenant.metaSignup.reconnect.status.UNCONFIRMED":
    "لم تُؤكّد نتيجة تجديد الوصول مع إبقاء الاتصال متوقفًا. تحقّق من الحالة المحفوظة قبل إجراء تغيير آخر.",
  "tenant.metaSignup.reason.META_SIGNUP_RECONNECT_TARGET_CHANGED":
    "تغيّر الاتصال أثناء التجديد. تحقّق من حالته الحالية وعالج التغيير قبل تحضير تفويض جديد.",
  "tenant.metaSignup.reason.META_SIGNUP_RECONNECT_PAUSE_REQUIRED":
    "أوقف اتصال Meta هذا مؤقتًا وانتظر اكتمال العمليات المعلّقة قبل تجديد الوصول.",
  "tenant.metaSignup.title": "الربط مع Meta",
  "tenant.metaSignup.ownership":
    "اختر حساب Meta ورقم نشاط تجاري لديك صلاحية إدارتهما.",
  "tenant.metaSignup.billing":
    "خيار الفوترة المحدد: يديره العميل. أكمل إعداد الدفع لدى Meta؛ لم يتم التحقق من وسيلة الدفع أو الجهة الدافعة فعليًا.",
  "tenant.metaSignup.loading": "جارٍ التحقق من خيارات الإعداد…",
  "tenant.metaSignup.sdkUnavailable":
    "تعذّر تحميل إعداد Meta. تحقّق من الشبكة وقيود المتصفح، ثم أعد تحميل هذه الصفحة. الإعداد اليدوي المتقدم متاح أيضًا.",
  "tenant.metaSignup.unavailable":
    "الإعداد الموجّه عبر Meta غير متاح لهذه المساحة بعد. يمكنك استخدام الإعداد اليدوي المتقدم.",
  "tenant.metaSignup.guidedUnavailable.title":
    "الإعداد الموجّه عبر Meta غير متاح لهذه المساحة بعد",
  "tenant.metaSignup.guidedUnavailable.body":
    "اربط هذا الرقم بالإعداد اليدوي بدلًا من ذلك. ستُدخل معرّف رقم الهاتف ومعرّف حساب WhatsApp Business ورمز وصول مستخدم النظام من Meta.",
  "tenant.metaSignup.guidedUnavailable.manual": "استخدام الإعداد اليدوي",
  "tenant.metaSignup.configurationChanged":
    "تغيّر الإعداد أثناء التحضير. ألغِ هذا الإعداد، ثم أعد تحميل الصفحة قبل البدء مجددًا.",
  "tenant.metaSignup.expired":
    "انتهت صلاحية هذا التفويض. ألغِه وحضّر إعدادًا جديدًا.",
  "tenant.metaSignup.checking":
    "جارٍ التحقق من النتيجة المحفوظة. لا تكرر التفويض أو تسجيل الرقم.",
  "tenant.metaSignup.resumeAuthorization":
    "لا توجد نافذة تفويض سارية لهذا الإعداد. ألغِه، ثم حضّر إعدادًا جديدًا للمتابعة.",
  "tenant.metaSignup.popupIncomplete":
    "لم يكتمل التفويض لدى Meta. ألغِ هذا الإعداد قبل البدء مجددًا؛ واسمح بالنوافذ المنبثقة إذا لم تظهر نافذة.",
  "tenant.metaSignup.waiting":
    "أكمل الخطوات في نافذة Meta. إذا لم تظهر، فاسمح بالنوافذ المنبثقة أو ألغِ هذا الإعداد. إغلاق النافذة وحده لا يؤكد اكتمال العملية.",
  "tenant.metaSignup.choose": "اختر رقم نشاط تجاري تم التحقق منه",
  "tenant.metaSignup.pin": "رمز تسجيل من ستة أرقام",
  "tenant.metaSignup.pinHelp":
    "اختر رمزًا من ستة أرقام لتسجيل هذا الرقم لدى Meta. يُرسل بأمان ولا يُعرض مرة أخرى.",
  "tenant.metaSignup.pinResumeHelp":
    "تابع باستخدام بيانات التسجيل المحفوظة. إذا تعذّر الوصول إلى رمز PIN المحفوظ، فأدخل رمز PIN نفسه المكوّن من ستة أرقام الذي اخترته سابقًا؛ لا تختَر رمزًا جديدًا.",
  "tenant.metaSignup.resumeSelect": "متابعة الإعداد",
  "tenant.metaSignup.workflow":
    "افتح الاتصال لمراجعة حالته. ثم اربط سير العمل الحالي من الأتمتة؛ ربط الرقم لا يفعّل سير العمل.",
  "tenant.metaSignup.prepare": "تحضير إعداد Meta",
  "tenant.metaSignup.nameHelp":
    "استخدم اسمًا واضحًا للمسؤولين من حرف واحد إلى 100 حرف، دون أحرف تحكم.",
  "tenant.metaSignup.preparing": "جارٍ التحضير…",
  "tenant.metaSignup.connect": "المتابعة في Meta",
  "tenant.metaSignup.select": "ربط الرقم المحدد",
  "tenant.metaSignup.view": "عرض الاتصال",
  "tenant.metaSignup.discover": "التحقق من الأرقام المتاحة",
  "tenant.metaSignup.cancel": "إلغاء هذا الإعداد",
  "tenant.metaSignup.refresh": "التحقق من الحالة المحفوظة",
  "tenant.metaSignup.manual": "استخدام الإعداد اليدوي المتقدم",
  "tenant.metaSignup.readiness.authorization": "التفويض",
  "tenant.metaSignup.readiness.number": "تسجيل الرقم",
  "tenant.metaSignup.readiness.subscription": "تحديثات الرسائل",
  "tenant.metaSignup.readiness.messaging": "إتاحة المراسلة",
  "tenant.metaSignup.readiness.payment": "فوترة Meta",
  "tenant.metaSignup.value.PENDING": "قيد الانتظار",
  "tenant.metaSignup.value.VERIFIED": "تم التحقق",
  "tenant.metaSignup.value.FAILED": "يتطلب الانتباه",
  "tenant.metaSignup.value.UNKNOWN": "لم يتم التحقق",
  "tenant.metaSignup.value.REGISTRATION_REQUIRED": "يتطلب التسجيل",
  "tenant.metaSignup.value.REGISTERED": "مسجّل",
  "tenant.metaSignup.value.CONFIRMED": "مؤكّد",
  "tenant.metaSignup.value.AVAILABLE": "متاحة",
  "tenant.metaSignup.value.LIMITED": "محدودة",
  "tenant.metaSignup.value.BLOCKED": "غير متاحة",
  "tenant.metaSignup.value.MANAGED_IN_META": "إدارة الدفع لدى Meta",
  "tenant.metaSignup.value.ACTION_REQUIRED": "يلزم إجراء لدى Meta",
  "tenant.metaSignup.status.AWAITING_AUTHORIZATION":
    "تم التحضير. تابع في Meta لتفويض الوصول.",
  "tenant.metaSignup.status.EXCHANGING": "جارٍ التحقق من التفويض لدى Meta…",
  "tenant.metaSignup.status.OUTCOME_UNKNOWN":
    "تحتاج النتيجة إلى مراجعة. لن تتكرر هذه العملية تلقائيًا.",
  "tenant.metaSignup.status.SELECTION_REQUIRED":
    "تم التحقق من الوصول. اختر الرقم الذي تريد ربطه.",
  "tenant.metaSignup.status.NUMBER_REQUIRED":
    "تم حفظ التفويض. لا يزال يلزم رقم نشاط تجاري تم التحقق منه.",
  "tenant.metaSignup.status.ACTION_REQUIRED":
    "أكمل الخطوة المطلوبة قبل المتابعة.",
  "tenant.metaSignup.status.PROVISIONING": "جارٍ إعداد الرقم المحدد…",
  "tenant.metaSignup.status.COMPLETED":
    "اكتمل إعداد الاتصال. راجع تفاصيل الجاهزية المتبقية أدناه.",
  "tenant.metaSignup.status.FAILED":
    "تعذّر إكمال الإعداد. راجع الإرشادات قبل البدء مجددًا.",
  "tenant.metaSignup.status.CANCELLED":
    "أُلغي هذا الإعداد. لم تُحذف الأصول الحالية لدى Meta.",
  "tenant.metaSignup.status.EXPIRED":
    "انتهت صلاحية هذا الإعداد. حضّر تفويضًا جديدًا للمتابعة.",
  "tenant.metaSignup.reason.META_SIGNUP_NOT_CONFIGURED":
    "يتطلب الإعداد الموجّه تهيئة مساحة العمل. تواصل مع المسؤول أو استخدم الإعداد اليدوي.",
  "tenant.metaSignup.reason.META_SIGNUP_EXPIRED": "حضّر تفويضًا جديدًا للمتابعة.",
  "tenant.metaSignup.reason.META_SIGNUP_CONSUMED":
    "تم التعامل مع هذا التفويض بالفعل. تحقّق من حالته المحفوظة.",
  "tenant.metaSignup.reason.META_SIGNUP_STATE_INVALID":
    "تغيّر الإعداد المحفوظ. تحقّق من حالته الحالية قبل المتابعة.",
  "tenant.metaSignup.reason.META_SIGNUP_REVISION_CONFLICT":
    "غيّر تحديث آخر هذا الإعداد. تحقّق من حالته الحالية.",
  "tenant.metaSignup.reason.META_SIGNUP_EXCHANGE_REJECTED":
    "لم تقبل Meta التفويض. ابدأ إعدادًا جديدًا بعد حل المشكلة لدى Meta.",
  "tenant.metaSignup.reason.META_SIGNUP_EXCHANGE_UNKNOWN":
    "تعذّر تأكيد التفويض. تواصل مع المسؤول قبل البدء مجددًا.",
  "tenant.metaSignup.reason.META_SIGNUP_CREDENTIAL_UNAVAILABLE":
    "الوصول الآمن غير متاح. تواصل مع المسؤول.",
  "tenant.metaSignup.recovery.checkNumbers":
    "الوصول الآمن غير متاح. تحقّق من الأرقام المتاحة أولًا. إذا انقطع التحقق، فتحقّق من الحالة المحفوظة قبل المحاولة مجددًا. إذا ظل الوصول غير متاح بعد التحقق من الأرقام، فتواصل مع المسؤول. إذا ظهر خيار إلغاء هذا الإعداد وأردت التوقف، فاستخدمه.",
  "tenant.metaSignup.recovery.checkStatus":
    "الوصول الآمن غير متاح. تحقّق من الحالة المحفوظة لمعرفة النتيجة الحالية. إذا ظل الوصول الآمن غير متاح، فتواصل مع المسؤول. إذا ظهر خيار إلغاء هذا الإعداد وأردت التوقف، فاستخدمه.",
  "tenant.metaSignup.reason.META_SIGNUP_PERMISSION_REQUIRED":
    "امنح صلاحيات النشاط التجاري المطلوبة لدى Meta قبل التحقق من الأرقام مجددًا.",
  "tenant.metaSignup.reason.META_SIGNUP_DISCOVERY_UNAVAILABLE":
    "تعذّر التحقق من الأرقام المتاحة. أكمل الإعداد لدى Meta، ثم تحقّق مجددًا.",
  "tenant.metaSignup.reason.META_SIGNUP_NO_PHONE":
    "أضف رقم النشاط التجاري أو تحقّق منه لدى Meta، ثم تحقّق من الأرقام المتاحة.",
  "tenant.metaSignup.reason.META_SIGNUP_OWNER_UNVERIFIED":
    "تعذّر التحقق من تفاصيل حساب Meta لهذا الخيار. راجع صلاحيات الوصول لدى Meta.",
  "tenant.metaSignup.reason.META_SIGNUP_PHONE_UNVERIFIED":
    "تعذّر التحقق من ارتباط هذا الرقم بالنشاط التجاري. أكمل التحقق لدى Meta.",
  "tenant.metaSignup.reason.META_SIGNUP_MODE_UNKNOWN":
    "يتطلب نوع إعداد هذا الرقم المراجعة قبل ربطه.",
  "tenant.metaSignup.reason.META_SIGNUP_COEXISTENCE_REQUIRED":
    "يستخدم هذا الرقم تطبيق واتساب للأعمال ويتطلب إعدادًا منفصلًا للاستخدام المشترك.",
  "tenant.metaSignup.reason.META_SIGNUP_EXISTING_NUMBER_REVIEW":
    "لهذا الرقم إعداد حالي بالفعل. راجع الوصول أو النقل قبل إجراء تغييرات.",
  "tenant.metaSignup.reason.META_SIGNUP_ASSET_CONFLICT":
    "لا يمكن ربط هذا الرقم هنا. اطلب من المسؤول مراجعة اتصاله الحالي.",
  "tenant.metaSignup.reason.META_SIGNUP_REGISTRATION_REJECTED":
    "لم تقبل Meta تسجيل الرقم. راجع متطلبات الرقم لدى Meta.",
  "tenant.metaSignup.reason.META_SIGNUP_REGISTRATION_UNKNOWN":
    "قد يكون طلب التسجيل قد وصل إلى Meta. تواصل مع المسؤول ولا تسجّل الرقم مجددًا.",
  "tenant.metaSignup.reason.META_SIGNUP_PROVIDER_UNAVAILABLE":
    "Meta غير متاحة. تحقّق من الحالة المحفوظة قبل إجراء تغيير آخر.",
  "tenant.metaSignup.reason.META_SIGNUP_PAYMENT_ACTION_REQUIRED":
    "راجع متطلبات الدفع في حساب نشاطك التجاري لدى Meta.",
  "tenant.metaSignup.reason.META_SIGNUP_CANCELLED":
    "يمكنك تحضير إعداد جديد عندما تكون مستعدًا.",
  "tenant.metaCoexistence.signup.variant": "كيف ستستخدم هذا الرقم؟",
  "tenant.metaCoexistence.signup.STANDARD": "ربط رقم جديد بواجهة Cloud API",
  "tenant.metaCoexistence.signup.BUSINESS_APP":
    "متابعة استخدام تطبيق واتساب للأعمال",
  "tenant.metaCoexistence.signup.eligibility":
    "تتحقق Meta من الأهلية أثناء الإعداد. استخدم تطبيق واتساب للأعمال بالإصدار 2.24.17 أو أحدث. يربط هذا الخيار رقم التطبيق الحالي المدعوم دون رمز تسجيل.",
  "tenant.metaCoexistence.signup.devices":
    "قد تحتاج بعض الأجهزة المرتبطة إلى إلغاء الربط وإعادته، وبعضها غير مدعوم. اتبع تعليمات Meta واستخدم الهاتف الأساسي إذا تعذر الإرسال من جهاز مرتبط. يقتصر إرسال الواجهة في هذا الوضع على 20 رسالة في الثانية.",
  "tenant.metaCoexistence.signup.oneShot":
    "يمكن طلب جهات الاتصال والسجل مرة واحدة لكل منهما خلال مهلة الإعداد لدى Meta. لا يثبت الإذن هنا قبول Meta للاستيراد أو اكتماله. يمكنك إيقاف الالتقاط لاحقاً، دون حذف البيانات التي وصلت مسبقاً.",
  "tenant.metaCoexistence.signup.consent": "اختر ما يمكن أن يستقبله WasalX",
  "tenant.metaCoexistence.signup.history":
    "السماح باستيراد سجل المحادثات المباشرة المؤهل (اختياري)",
  "tenant.metaCoexistence.signup.contacts":
    "السماح باستيراد جهات اتصال تطبيق الأعمال (اختياري)",
  "tenant.metaCoexistence.signup.echoes":
    "أوافق على ظهور الرسائل المرسلة من تطبيق الأعمال في WasalX (مطلوب)",
  "tenant.metaCoexistence.signup.allowed": "مسموح لهذا الإعداد",
  "tenant.metaCoexistence.signup.notAllowed": "غير مسموح لهذا الإعداد",
  "tenant.metaCoexistence.title": "البيانات المستوردة من تطبيق الأعمال",
  "tenant.metaCoexistence.intro":
    "راجع جهات الاتصال والرسائل الواردة من تطبيق الأعمال. لا يشغّل المحتوى المستورد مسارات العمل ولا يثبت هوية العميل.",
  "tenant.metaCoexistence.unknown": "غير معروف",
  "tenant.metaCoexistence.notObserved": "لم تصل بيانات بعد",
  "tenant.metaCoexistence.checkSaved":
    "لم تتأكد نتيجة طلب الإيقاف. حدّث الحالة المحفوظة قبل إجراء تغيير آخر.",
  "tenant.metaCoexistence.contactsRequest": "طلب جهات الاتصال",
  "tenant.metaCoexistence.historyRequest": "طلب السجل",
  "tenant.metaCoexistence.observation": "السجل المستلم",
  "tenant.metaCoexistence.capture": "الالتقاط المستقبلي",
  "tenant.metaCoexistence.captureOn": "مفعّل للبيانات الموافق عليها",
  "tenant.metaCoexistence.captureOff": "متوقف",
  "tenant.metaCoexistence.contactsCount": "جهات الاتصال المستوردة الحالية",
  "tenant.metaCoexistence.messagesCount": "الرسائل المستوردة المحتفظ بها",
  "tenant.metaCoexistence.chunksCount": "الدُفعات المعالجة",
  "tenant.metaCoexistence.lastActivity": "آخر نشاط مستلم",
  "tenant.metaCoexistence.countsHelp":
    "هذه أعداد مرصودة محلياً، وليست إجمالياً من Meta. لا توجد علامة اكتمال لجهات الاتصال، وغياب التحديثات لا يعني اكتمال الاستيراد أو خلوّه.",
  "tenant.metaCoexistence.providerProgress":
    "التقدم المبلّغ عنه من Meta: {value}٪. حتى 100٪ لا يثبت وصول كل الدُفعات إلى WasalX.",
  "tenant.metaCoexistence.windowObserved":
    "رُصد وقت للإعداد. لا يعيد هذا الوقت ضبط طلب سابق ولا يثبت السماح باستيراد جديد.",
  "tenant.metaCoexistence.windowUnknown":
    "لم يتم التحقق من وقت بدء مهلة الإعداد لدى Meta. لا يُفترض السماح باستيراد جديد.",
  "tenant.metaCoexistence.hold.STOPPED":
    "توقف الالتقاط المستقبلي. تخضع البيانات المحتفظ بها لسياسة الخصوصية في مساحة العمل.",
  "tenant.metaCoexistence.hold.REVIEW_REQUIRED":
    "تحتاج بعض البيانات المرصودة إلى مراجعة. لن يُعاد الاستيراد تلقائياً.",
  "tenant.metaCoexistence.hold.MEDIA_UNAVAILABLE":
    "بعض الوسائط غير متاحة. يعرض سجل الرسائل عناصر نائبة فقط.",
  "tenant.metaCoexistence.stopConfirm":
    "إيقاف استقبال جميع بيانات السجل وجهات الاتصال ورسائل التطبيق المستقبلية لهذا الاتصال",
  "tenant.metaCoexistence.stopHelp":
    "يوقف هذا الإجراء الالتقاط فقط، دون إيقاف المراسلة أو حذف البيانات المحتفظ بها. لا يمكن إعادة تشغيل الالتقاط من هذه الشاشة.",
  "tenant.metaCoexistence.stop": "إيقاف الالتقاط المستقبلي",
  "tenant.metaCoexistence.stopping": "جارٍ إيقاف الالتقاط…",
  "tenant.metaCoexistence.refresh": "تحديث حالة الاستيراد",
  "tenant.metaCoexistence.view": "عرض المحادثات المستلمة",
  "tenant.metaCoexistence.loading": "جارٍ تحميل البيانات المستلمة…",
  "tenant.metaCoexistence.conversations": "المحادثات المستلمة",
  "tenant.metaCoexistence.removed": "أُزيل من جهات الاتصال المستوردة",
  "tenant.metaCoexistence.emptyContacts":
    "لا توجد جهات اتصال أو محادثات متاحة بعد. لا يؤكد ذلك خلوّ الاستيراد أو اكتماله.",
  "tenant.metaCoexistence.more": "تحميل المزيد",
  "tenant.metaCoexistence.readOnly":
    "بيانات للقراءة فقط. لا ترسل الرسائل هنا ردوداً، ولا تشغّل مسارات عمل، ولا تغلق تذاكر، ولا تمنح إذناً للتواصل مع أي شخص.",
  "tenant.metaCoexistence.back": "العودة إلى المحادثات المستلمة",
  "tenant.metaCoexistence.emptyMessages":
    "لا توجد رسائل محتفظ بها متاحة لهذه المحادثة.",
  "tenant.metaCoexistence.mediaPlaceholder":
    "أُشير إلى وسائط. التنزيل والمعاينة غير متاحين هنا.",
  "tenant.metaCoexistence.noText": "رسالة دون نص قابل للعرض",
  "tenant.metaCoexistence.direction.INBOUND": "رسالة العميل",
  "tenant.metaCoexistence.direction.OUTBOUND": "رسالة النشاط التجاري",
  "tenant.metaCoexistence.source.LIVE": "المحادثة الحية الحالية",
  "tenant.metaCoexistence.source.HISTORY": "سجل مستورد",
  "tenant.metaCoexistence.source.ECHO": "مرسلة من تطبيق الأعمال",
  "tenant.metaCoexistence.request.NOT_REQUESTED": "لم يُطلب",
  "tenant.metaCoexistence.request.QUEUED": "في الانتظار؛ لم تقبله Meta بعد",
  "tenant.metaCoexistence.request.CLAIMED": "بدأ الطلب؛ النتيجة غير مؤكدة",
  "tenant.metaCoexistence.request.ACCEPTED":
    "قبلت Meta الطلب؛ اكتمال الاستيراد يُتابع بشكل مستقل",
  "tenant.metaCoexistence.request.REJECTED": "رفضت Meta الطلب؛ لن يُكرر",
  "tenant.metaCoexistence.request.UNKNOWN": "النتيجة غير معروفة؛ لن يُكرر الطلب",
  "tenant.metaCoexistence.request.EXPIRED": "انتهت مهلة الطلب",
  "tenant.metaCoexistence.request.STOPPED": "متوقف",
  "tenant.metaCoexistence.request.HELD_CONTACTS_UNKNOWN":
    "معلّق لأن نتيجة طلب جهات الاتصال غير معروفة",
  "tenant.metaCoexistence.observation.WAITING": "في انتظار البيانات",
  "tenant.metaCoexistence.observation.RECEIVING": "جارٍ استقبال السجل",
  "tenant.metaCoexistence.observation.PROVIDER_FINISHED":
    "أبلغت Meta بانتهاء المزامنة",
  "tenant.metaCoexistence.observation.DECLINED": "رُفضت مشاركة السجل",
  "tenant.metaCoexistence.observation.PARTIAL":
    "سجل جزئي أو متعارض يحتاج إلى مراجعة",
  "tenant.connection.accountPreview.execution.terms.title":
    "شروط فوترة WasalX للحساب المستهدف",
  "tenant.connection.accountPreview.execution.terms.version": "إصدار الشروط",
  "tenant.connection.accountPreview.execution.terms.accept":
    "أوافق على هذه الشروط لتغيير الحساب المستهدف الذي راجعته.",
  "tenant.connection.accountPreview.execution.terms.unavailable":
    "شروط الحساب المستهدف غير متاحة. لا يمكن بدء تغيير الفوترة المُدارة حتى تتاح مراجعة الشروط المعتمدة.",
  "tenant.connection.accountPreview.execution.title":
    "تطبيق تغيير الحساب الذي تمت مراجعته",
  "tenant.connection.accountPreview.execution.resolve": "حسم الطلب المعلّق",
  "tenant.connection.accountPreview.execution.resolveHelp":
    "استرجع النتيجة الأصلية لهذا الطلب، أو ألغِه إذا لم يُقبل للتنفيذ. هذا الإجراء لا يكرر أي إجراء لدى ميتا ولا يلغي إجراءً قيد التنفيذ.",
  "tenant.connection.accountPreview.execution.boundary":
    "تحتاج كل خطوة إلى طلب مستقل. مسؤولية الدفع إعداد مطلوب وليست إثباتاً لهوية الدافع أو حامل البطاقة. يُحفظ السجل السابق وتبقى الاتصالات موقوفة مؤقتاً بعد التغيير المحلي.",
  "tenant.connection.accountPreview.execution.impact":
    "اتصالات واتساب المرتبطة التي يشملها التغيير: {count}.",
  "tenant.connection.accountPreview.execution.providerStatus":
    "آخر حالة مرصودة لدى Meta",
  "tenant.connection.accountPreview.execution.observedAt":
    "وقت التحقق من الحالة",
  "tenant.connection.accountPreview.execution.history":
    "سجل الطلبات لدى مزوّد الخدمة",
  "tenant.connection.accountPreview.execution.heldRequest":
    "قد يكون الطلب ما زال قيد التنفيذ. تحقق من نتيجته المحفوظة قبل اتخاذ خطوة أخرى. لن يُرسل مجددًا تلقائياً.",
  "tenant.connection.accountPreview.execution.storageUnavailable":
    "لا يستطيع هذا المتصفح الاحتفاظ بالطلب المعلّق بأمان، لذلك لا يمكن إرسال طلب جديد. اسمح بتخزين بيانات الجلسة ثم تحقق من الحالة المحفوظة.",
  "tenant.connection.accountPreview.execution.action.initiate":
    "بدء تغيير الحساب",
  "tenant.connection.accountPreview.execution.action.complete":
    "إكمال التغيير لدى Meta",
  "tenant.connection.accountPreview.execution.action.observe":
    "التحقق من حالة Meta",
  "tenant.connection.accountPreview.execution.action.reconcile":
    "إتمام التغيير محلياً مع إبقاء الإيقاف المؤقت",
  "tenant.connection.accountPreview.execution.confirm.initiate":
    "هل تريد بدء التغيير الذي تمت مراجعته من {from} إلى {to} ليشمل {count} من اتصالات واتساب المرتبطة؟ المسؤولية المطلوبة: {mode}. قد تنشئ Meta نسخة من الحساب وتنفذ خطوة التمويل المعتمدة بشكل منفصل. يجب إيقاف حركة الرسائل عبر المزوّد السابق مؤقتاً. سيُحفظ السجل السابق.",
  "tenant.connection.accountPreview.execution.confirm.complete":
    "هل تريد إكمال التغيير الذي تمت مراجعته إلى {to} لدى Meta ليشمل {count} من اتصالات واتساب المرتبطة؟ ستُفحص جاهزية الحساب المستهدف مجددًا. هذا إجراء لدى مزوّد الخدمة؛ ويظل إتمام التغيير محلياً خطوة منفصلة تُبقي الاتصالات موقوفة مؤقتاً.",
  "tenant.connection.accountPreview.execution.state.UNPREPARED":
    "لم يبدأ تغيير لدى مزوّد الخدمة هنا. راجع المتطلبات قبل المتابعة.",
  "tenant.connection.accountPreview.execution.state.RESERVED":
    "حُجز نطاق الحساب الذي تمت مراجعته أثناء التحقق من الطلب.",
  "tenant.connection.accountPreview.execution.state.INITIATED":
    "بدأ تغيير الحساب. تحقق من Meta لمعرفة الخطوة التالية بعد التحقق منها.",
  "tenant.connection.accountPreview.execution.state.READY_TO_COMPLETE":
    "تسمح نتائج التحقق المحفوظة بطلب منفصل لإكمال التغيير لدى Meta.",
  "tenant.connection.accountPreview.execution.state.PROVIDER_COMPLETED":
    "تفيد Meta باكتمال التغيير لديها. ما زال إتمام التغيير محلياً مطلوباً.",
  "tenant.connection.accountPreview.execution.state.RECONCILED_PAUSED":
    "اكتمل تغيير الحساب محلياً. تبقى الاتصالات موقوفة مؤقتاً؛ راجعها قبل أي تفعيل لاحق.",
  "tenant.connection.accountPreview.execution.state.HELD":
    "الخطوات التالية موقوفة حتى معالجة المتطلبات أدناه.",
  "tenant.connection.accountPreview.execution.outcome.ATTEMPTED":
    "جرت محاولة إرسال الطلب ولم تتأكد النتيجة بعد",
  "tenant.connection.accountPreview.execution.outcome.SUCCEEDED":
    "قُبل الطلب بنجاح",
  "tenant.connection.accountPreview.execution.outcome.REJECTED": "رُفض الطلب",
  "tenant.connection.accountPreview.execution.outcome.UNKNOWN":
    "النتيجة غير معروفة؛ لا تكرر الطلب",
  "tenant.connection.accountPreview.execution.provider.INITIATED": "بدأ",
  "tenant.connection.accountPreview.execution.provider.ACCEPTED": "مقبول",
  "tenant.connection.accountPreview.execution.provider.IN_PROGRESS":
    "قيد التنفيذ",
  "tenant.connection.accountPreview.execution.provider.READY_TO_COMPLETE":
    "جاهز للإكمال",
  "tenant.connection.accountPreview.execution.provider.COMPLETED": "مكتمل",
  "tenant.connection.accountPreview.execution.provider.FAILED":
    "تعذّر التنفيذ؛ راجع النتيجة الأصلية",
  "tenant.connection.accountPreview.execution.provider.FAILED_TO_COMPLETE":
    "تعذّر الإكمال؛ راجع النتيجة الأصلية",
  "tenant.connection.accountPreview.execution.provider.REJECTED": "مرفوض",
  "tenant.connection.accountPreview.execution.reason.PREREQUISITES_UNVERIFIED":
    "لم يُتحقق من متطلبات الحساب بعد.",
  "tenant.connection.accountPreview.execution.reason.AUTHORIZATION_EXPIRED":
    "انتهت صلاحية التفويض. جدّد التحقق المطلوب قبل المتابعة.",
  "tenant.connection.accountPreview.execution.reason.SCOPE_CHANGED":
    "تغير الحساب أو الاتصالات المشمولة. راجع النطاق الحالي.",
  "tenant.connection.accountPreview.execution.reason.IN_FLIGHT_EFFECTS":
    "لم تُحسم إجراءات سابقة. انتظر نتائجها المحفوظة قبل تغيير الحساب.",
  "tenant.connection.accountPreview.execution.reason.PROVIDER_OUTCOME_UNRESOLVED":
    "لا توجد نتيجة مؤكدة لطلب Meta الأصلي. تحقق من حالته ولا ترسله مجددًا.",
  "tenant.connection.accountPreview.execution.reason.TARGET_PROOF_REQUIRED":
    "ما زالت جاهزية الحساب المستهدف بحاجة إلى التحقق.",
  "tenant.connection.accountPreview.execution.reason.PAYMENT_ACTION_REQUIRED":
    "إعداد الدفع المطلوب أو موافقة التمويل غير مكتملين.",
  "tenant.connection.accountPreview.execution.reason.TEMPLATE_ACTION_REQUIRED":
    "يلزم مراجعة توفر قوالب الرسائل وتوافقها.",
  "tenant.connection.accountPreview.execution.reason.IDENTITY_ACTION_REQUIRED":
    "تحتاج هوية الحساب أو الرقم إلى تحقق جديد.",
  "tenant.connection.accountPreview.execution.reason.RUNTIME_UNQUALIFIED":
    "لم تجتز الخدمة المتصلة الفحوص المطلوبة لهذا الإجراء.",
  "tenant.connection.accountPreview.execution.reason.PRIVACY_HOLD":
    "يمنع طلب خصوصية أو تعليق احتفاظ هذا التغيير.",
  "tenant.connection.accountPreview.execution.reason.CURRENT_PERMISSION_REQUIRED":
    "يلزم توفر صلاحية مسؤول حالية وتحقق حديث.",
  "tenant.connection.accountPreview.execution.reason.STAGE_ALREADY_ATTEMPTED":
    "جرت محاولة هذه الخطوة لدى مزوّد الخدمة سابقاً. راجع نتيجتها الأصلية ولا تكررها.",
  "tenant.connection.accountPreview.execution.reason.UNKNOWN":
    "هناك متطلب آخر يحتاج إلى التحقق. تحقق من الحالة المحفوظة أو تواصل مع المسؤول.",
  "tenant.metaActivation.title": "تفعيل الوصول المحفوظ إلى الحساب",
  "tenant.metaActivation.body":
    "تحقّق من إعداد Meta الحالي قبل أن يبدأ هذا الاتصال باستقبال الرسائل.",
  "tenant.metaActivation.scope":
    "لا يسجّل هذا الإجراء الرقم، ولا يغيّر المزوّد أو إعدادات الدفع، ولا يشترك بتطبيق. تبقى الردود مرتبطة بصلاحية كل محادثة.",
  "tenant.metaActivation.loading": "جارٍ تحميل فحوصات الاتصال…",
  "tenant.metaActivation.checking": "جارٍ التحقّق من الإعداد المحفوظ…",
  "tenant.metaActivation.completed":
    "اكتمل آخر فحص للتفعيل. تبقى صلاحيات المحادثات الحالية مطلوبة.",
  "tenant.metaActivation.activate": "التحقّق وتفعيل الاستقبال",
  "tenant.metaActivation.refresh": "تحديث الحالة المحفوظة",
  "tenant.metaActivation.reason.NOT_APPLICABLE":
    "يستخدم هذا الاتصال إعدادًا مختلفًا.",
  "tenant.metaActivation.reason.PAUSE_REQUIRED":
    "أوقف هذا الاتصال مؤقتًا قبل طلب فحص تفعيل جديد.",
  "tenant.metaActivation.reason.SETUP_INCOMPLETE":
    "راجع إعداد الرقم والحساب المحفوظ أولًا.",
  "tenant.metaActivation.reason.CONNECTION_BUSY":
    "يجب إكمال إجراء الاتصال السابق أولًا.",
  "tenant.metaActivation.reason.PRIVACY_HOLD":
    "يجب إكمال معالجة الخصوصية قبل التفعيل.",
  "tenant.metaActivation.reason.LIFECYCLE_HOLD":
    "عالج متطلبات الوصول إلى حساب Meta قبل التفعيل.",
  "tenant.metaActivation.reason.ROUTING_REVIEW_REQUIRED":
    "اطلب من المسؤول مراجعة إعداد توجيه الرسائل الحالي.",
  "tenant.metaActivation.reason.CONTROL_UNRESOLVED":
    "يحتاج إجراء التحكّم بالمحادثة إلى مراجعة نتيجته قبل التفعيل.",
  "tenant.metaActivation.reason.FUNDING_REQUIRED":
    "اختر إعدادات الدفع الحالية وتحقّق منها قبل التفعيل.",
  "tenant.metaActivation.reason.CREDENTIAL_REQUIRED":
    "جدّد الوصول إلى هذا الرقم والحساب قبل التفعيل.",
  "tenant.metaActivation.reason.READY_TO_CHECK":
    "الفحوصات المحلية سارية. سيجري التحقّق من Meta قبل تفعيل الاستقبال.",
  "tenant.metaSignup.readback.title": "تجديد صلاحية القراءة",
  "tenant.metaSignup.readback.body":
    "جدّد الإذن للتحقق من تغيير الحساب واستكمال الاستعادة المحلية. يبقى الاتصال المحفوظ متوقفًا مؤقتًا، ولا تُستبدل بيانات اعتماده الحالية.",
  "tenant.metaSignup.readback.billing":
    "لا يوافق هذا على إكمال النقل، ولا يغيّر مسؤولية الدفع أو يتيح المراسلة. يتطلب الإكمال موافقة حالية منفصلة.",
  "tenant.metaSignup.readback.choose":
    "اختر حساب المصدر المطابق لتجديد صلاحية القراءة",
  "tenant.metaSignup.readback.prepare": "تحضير تجديد صلاحية القراءة",
  "tenant.metaSignup.readback.select": "حفظ صلاحية القراءة",
  "tenant.metaSignup.readback.back": "العودة إلى تغيير الحساب",
  "tenant.metaSignup.readback.held":
    "هذا المصدر غير متاح للتجديد حاليًا. ما زال بإمكانك التحقق من طلب قائم أو إلغاؤه عند السماح بذلك.",
  "tenant.metaSignup.readback.status.SELECTION_REQUIRED":
    "اختر حساب المصدر المتحقق منه. لا تتطلب صلاحية القراءة تسجيل المراسلة.",
  "tenant.metaSignup.readback.status.PROVISIONING":
    "جارٍ حفظ صلاحية القراءة. تحقّق من هذا الطلب قبل بدء طلب آخر.",
  "tenant.metaSignup.readback.status.COMPLETED":
    "حُفظت صلاحية القراءة. ارجع إلى تغيير الحساب للتحقق من حالته الحالية.",
  "tenant.metaSignup.readback.status.UNCONFIRMED":
    "نتيجة صلاحية القراءة غير مؤكدة. تحقّق من الطلب نفسه قبل المتابعة.",
  "tenant.connection.accountPreview.execution.renewal.title":
    "صلاحية قراءة المصدر",
  "tenant.connection.accountPreview.execution.renewal.body":
    "استخدم حساب المصدر الأصلي للتحقق من تغيير حساب معلّق. حفظ التجديد لا يثبت أن الصلاحية ما زالت سارية.",
  "tenant.connection.accountPreview.execution.renewal.approval":
    "تجديد صلاحية القراءة لا يوافق على الإكمال. يلزم الحصول على موافقة حالية منفصلة للإكمال.",
  "tenant.connection.accountPreview.execution.renewal.access.ORIGINAL":
    "الصلاحية الأصلية",
  "tenant.connection.accountPreview.execution.renewal.access.RENEWED":
    "حُفظ التجديد",
  "tenant.connection.accountPreview.execution.renewal.open":
    "مراجعة صلاحية القراءة",
  "tenant.workspaceAccess.observation.VERIFIED":
    "تم التحقّق من وصول حساب التذاكر ومطابقته لعضوية WasalX",
  "tenant.workspaceAccess.observation.DRIFT":
    "يختلف وصول حساب التذاكر عن عضوية WasalX. راجع نشاط الحساب وأدواره المُدارة؛ لم يُجرَ أي تغيير تلقائي.",
  "tenant.workspaceAccess.observation.UNAVAILABLE":
    "تعذّر التحقّق من وصول حساب التذاكر. أعد التحميل للتحقّق؛ لم تتغير حالة العضوية في WasalX.",
  "tenant.workspaceAccess.observation.UNVERIFIED":
    "لم يُتحقّق من الوصول الحالي لحساب التذاكر.",
  "tenant.workspaceAccess.observation.checked": "آخر تحقق: {time}",
  "tenant.quickJump.trigger": "انتقال سريع",
  "tenant.quickJump.title": "الانتقال السريع",
  "tenant.quickJump.placeholder":
    "انتقل إلى صفحة أو قائمة مراجعة أو مساحة عمل…",
  "tenant.quickJump.searchLabel": "تصفية وجهات الانتقال السريع",
  "tenant.quickJump.listLabel": "وجهات الانتقال السريع",
  "tenant.quickJump.group.views": "الصفحات",
  "tenant.quickJump.group.sections": "أقسام الإعدادات",
  "tenant.quickJump.group.triage": "الفرز والمتابعة",
  "tenant.quickJump.group.workspaces": "مساحات العمل",
  "tenant.quickJump.current": "الحالية",
  "tenant.quickJump.triage.attentionDeliveries":
    "عمليات التسليم التي تحتاج إلى متابعة",
  "tenant.quickJump.triage.attentionDeliveriesDescription":
    "راجع عمليات التسليم المتعثرة أو غير المؤكدة.",
  "tenant.quickJump.triage.reviewQueue": "قائمة مراجعة المشغّل",
  "tenant.quickJump.triage.reviewQueueDescription":
    "اعرض عناصر التسليم المفتوحة بانتظار المراجعة.",
  "tenant.quickJump.switchWorkspaceDescription": "التبديل إلى مساحة العمل هذه",
  "tenant.quickJump.emptyTitle": "لا توجد وجهات مطابقة",
  "tenant.quickJump.emptyBody":
    "جرّب اسم صفحة أخرى أو قائمة مراجعة أو مساحة عمل.",
  "tenant.quickJump.resultsCount": "{count} وجهات متاحة",
  "tenant.quickJump.resultsCountOne": "وجهة واحدة متاحة",
  "tenant.quickJump.hint.navigate": "تنقّل",
  "tenant.quickJump.hint.select": "فتح",
  "tenant.quickJump.hint.close": "إغلاق",
  "tenant.quickJump.closeLabel": "إغلاق الانتقال السريع",
} as const satisfies DictionaryFor<typeof englishTenantMessages>;
