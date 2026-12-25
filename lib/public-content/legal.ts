import type {
  LegalKind,
  LegalText,
} from "../../packages/core/src/public-site.ts";

/** The day the owner approved the default text. */
export const DEFAULT_LEGAL_EFFECTIVE_FROM = "2026-12-25";

/**
 * What visitors read until an operator saves another version in the console. A line starting with "## " is a heading and
 * one starting with "- " is a list item. {detail} is a company detail: until it is filled in, its line is left out, or
 * uses the words after "|".
 *
 * Facts about storage, retention and deletion follow docs/personal-data.md. Change both together.
 */
export const DEFAULT_LEGAL_TEXT: Record<LegalKind, LegalText> = {
  terms: {
    en: `## Who these terms are between
These terms are between {legalName|the company that runs WasalX} (“WasalX”, “we”) and the organization that uses a WasalX workspace (“you”).
The person who accepts these terms confirms that they may do so for the organization.

## What the service does
WasalX brings customer conversations from WhatsApp and email into one workspace, where your team can assign, answer and track them.
We create each workspace after agreeing it with you. Asking for access does not by itself create a workspace or a contract.

## Accounts and access
Your administrators choose who may join your workspace and what each person may do.
- Give each person their own account. Don’t share sign-in details.
- Remove people who no longer need access.
- Tell us promptly if you think someone has used an account without permission.

## Acceptable use
You must not use WasalX to:
- send spam, or message people who have not agreed to hear from you where consent is required
- break the law, or the rights of other people
- break the rules of WhatsApp or another service that you connect
- reach another organization’s workspace, or test or get around our security without written permission
- overload the service or resell it without our agreement

## WhatsApp and other services
WhatsApp, your email provider and any system you connect are run by other companies under their own terms. They may limit, change or suspend their service or your account, and we don’t control that.
WasalX is not affiliated with or endorsed by WhatsApp or Meta.

## Your data
Your messages, files and customer details remain yours. You allow us to use them only as needed to run the service for you, keep it secure and meet the law.
You are responsible for having a lawful reason to collect and use your customers’ personal data, and for telling them about it. Our privacy policy explains how we handle it.

## Fees
Fees, payment dates and taxes are those in the order or plan that you agree with us.
Charges from WhatsApp or another provider are separate unless your order says otherwise.

## Availability and changes
We work to keep WasalX available and secure, but we don’t promise that it will never be interrupted. The service status page shows its current state.
We may improve or change the service. We will tell you in advance if a change removes something important that you use.

## Suspension and ending
You may stop using WasalX at any time, subject to your order. We may suspend a workspace that puts the service or other people at risk, breaks these terms or is not paid for. We will give notice first when we reasonably can.
You can ask for an export of your data before the workspace closes.
After the workspace closes, you can still ask for an export for {exportDays} days.

## Liability
Nothing in these terms removes a liability that the law does not allow us to remove.

## Governing law
These terms are governed by {governingLaw}.
If the Arabic and English texts differ, the {prevailingLanguage} text applies.

## Changes to these terms
We may update these terms. The page will show the new date, and we will tell workspace owners about important changes before they apply.`,
    ar: `## أطراف هذه الشروط
هذه الشروط بين {legalName|الشركة المشغّلة لخدمة WasalX} («WasalX» أو «نحن») والمنشأة التي تستخدم مساحة عمل في WasalX («أنت»).
يؤكد الشخص الذي يقبل هذه الشروط أن له صلاحية قبولها نيابةً عن المنشأة.

## ما تقدمه الخدمة
يجمع WasalX محادثات العملاء من واتساب والبريد الإلكتروني في مساحة عمل واحدة، ليتمكن فريقك من إسنادها والرد عليها ومتابعتها.
ننشئ كل مساحة عمل بعد الاتفاق معك. وطلب الوصول وحده لا ينشئ مساحة عمل ولا عقدًا.

## الحسابات والوصول
يحدد مسؤولو مساحة العمل من ينضم إليها وما يُسمح لكل شخص بفعله.
- خصّص حسابًا لكل شخص، ولا تشارك بيانات تسجيل الدخول.
- أزل من لم يعد يحتاج إلى الوصول.
- أبلغنا سريعًا إذا ظننت أن أحدًا استخدم حسابًا دون إذن.

## الاستخدام المقبول
لا يجوز استخدام WasalX من أجل:
- إرسال رسائل مزعجة، أو مراسلة من لم يوافق على تلقي رسائلك حيث تلزم الموافقة
- مخالفة الأنظمة أو التعدي على حقوق الآخرين
- مخالفة قواعد واتساب أو أي خدمة أخرى تربطها
- الوصول إلى مساحة عمل منشأة أخرى، أو اختبار أنظمة الحماية لدينا أو تجاوزها دون إذن مكتوب
- إرهاق الخدمة أو إعادة بيعها دون موافقتنا

## واتساب والخدمات الأخرى
واتساب ومزود بريدك الإلكتروني وأي نظام تربطه تديرها شركات أخرى وفق شروطها. وقد تقيّد خدمتها أو حسابك أو تغيّرهما أو توقفهما، ولا نتحكم في ذلك.
WasalX غير تابع لواتساب أو Meta، ولا يحظى بتأييد منهما.

## بياناتك
تبقى رسائلك وملفاتك وبيانات عملائك ملكًا لك. وتسمح لنا باستخدامها بالقدر اللازم فقط لتشغيل الخدمة لك وحمايتها والالتزام بالأنظمة.
أنت مسؤول عن وجود أساس نظامي لجمع البيانات الشخصية لعملائك واستخدامها، وعن إبلاغهم بذلك. وتوضح سياسة الخصوصية طريقة تعاملنا معها.

## الرسوم
الرسوم ومواعيد السداد والضرائب هي الواردة في الطلب أو الباقة التي تتفق عليها معنا.
رسوم واتساب أو أي مزود آخر منفصلة، ما لم ينص طلبك على خلاف ذلك.

## التوفر والتغييرات
نعمل على إبقاء WasalX متاحًا وآمنًا، لكننا لا نعد بعدم انقطاعه أبدًا. وتعرض صفحة حالة الخدمة وضعه الحالي.
قد نحسّن الخدمة أو نغيّرها. وسنبلغك مسبقًا إذا كان التغيير يزيل شيئًا مهمًا تستخدمه.

## الإيقاف والإنهاء
يمكنك التوقف عن استخدام WasalX في أي وقت، مع مراعاة طلبك. ويجوز لنا إيقاف مساحة عمل تعرّض الخدمة أو الآخرين للخطر، أو تخالف هذه الشروط، أو لم تُسدد رسومها. وسنرسل إشعارًا قبل ذلك متى أمكن.
يمكنك طلب تصدير بياناتك قبل إغلاق مساحة العمل.
بعد إغلاق مساحة العمل، يمكنك طلب التصدير خلال مدة أقصاها بالأيام: {exportDays}.

## المسؤولية
لا تلغي هذه الشروط أي مسؤولية لا يجيز النظام إلغاءها.

## النظام الواجب التطبيق
النظام الواجب التطبيق على هذه الشروط: {governingLaw}.
إذا اختلف النصان العربي والإنجليزي، فالنص المعتمد هو {prevailingLanguage}.

## تغيير هذه الشروط
قد نحدّث هذه الشروط. وستعرض الصفحة التاريخ الجديد، وسنبلغ مالكي مساحات العمل بالتغييرات المهمة قبل سريانها.`,
  },
  privacy: {
    en: `## Who is responsible
WasalX is run by {legalName}.
Registration number: {registrationNumber}
Address: {address}
When an organization uses WasalX to talk to its customers, that organization decides why and how the customers’ data is used. We handle it on the organization’s instructions. If you wrote to a business that uses WasalX, contact that business first.
We are responsible for the data of people who visit this site, request access or have a staff account.

## What we hold
- Access requests: your name, work email, organization, team size, language and anything you write in the message.
- Staff accounts: name, email, role, sign-in sessions and a record of important actions.
- Conversations: phone numbers, WhatsApp IDs, names, messages, files and group membership from the channels that an organization connects.
- Tickets and email handled through the workspace.
- Technical logs that identify records by ID and hide sensitive fields.

## How we use it
- to provide the workspace and deliver messages
- to answer requests and give support
- to keep the service secure, find faults and prevent misuse
- to measure usage for billing
- to meet legal duties
We don’t sell personal data.

## Cookies
We use only the cookies that the site needs: one for your language, one for light or dark theme, and secure cookies that sign you in. We don’t use advertising or analytics cookies.

## Who receives it
- WhatsApp providers receive recipients and message content, to deliver messages.
- Our email provider receives the addresses of people who are invited to a workspace.
- Systems that an organization chooses to connect receive what that connection sends.
- Our hosting providers store the data for us.
- Hosting providers and the countries where data is stored: {hosting}
- Authorities receive data when the law requires it.
Our support staff can see a workspace’s support overview only after the organization approves the request, and that access expires.

## How long we keep it
- Access requests: 90 days after the request is closed, or 365 days if it is never closed.
- Resolved cases and media: the period each organization sets, from 1 to 3,650 days. The default is 90 days.
- Group history: its own setting, with the same range and default.
- Privacy exports: up to 7 days.
- Backups can hold copies for longer.
- We delete backups after {backupDays} days.
Data under a legal hold is kept until the hold ends.

## Your rights
Depending on the law that applies to you, including the Saudi Personal Data Protection Law, you may ask to know what we hold, get a copy, correct it or have it deleted, and you may withdraw consent.
Email us to use these rights. We may need to confirm who you are. You may also complain to the data protection authority.
If you asked Meta to delete your data, you can check that request with the code you received.

## How we protect it
Each organization’s data is kept separate, access depends on a person’s role, and important actions are recorded. No system is perfectly secure. If a breach affects you, we will tell you and the authorities as the law requires.

## Children
WasalX is a tool for businesses and is not meant for children.

## Changes to this policy
We will show the new date here when this policy changes, and tell workspace owners about important changes.`,
    ar: `## الجهة المسؤولة
الجهة المشغّلة لخدمة WasalX: {legalName}
رقم السجل: {registrationNumber}
العنوان: {address}
عندما تستخدم منشأة WasalX للتواصل مع عملائها، تحدد المنشأة سبب استخدام بيانات العملاء وطريقته، ونتعامل نحن معها وفق تعليماتها. وإذا راسلت منشأة تستخدم WasalX، فتواصل معها أولًا.
نحن مسؤولون عن بيانات زوار هذا الموقع ومن يطلب الوصول ومن لديه حساب موظف.

## البيانات التي نحتفظ بها
- طلبات الوصول: الاسم وبريد العمل والمنشأة وعدد الفريق واللغة وما تكتبه في الرسالة.
- حسابات الموظفين: الاسم والبريد والدور وجلسات تسجيل الدخول وسجل بالإجراءات المهمة.
- المحادثات: أرقام الهواتف ومعرّفات واتساب والأسماء والرسائل والملفات وعضوية المجموعات من القنوات التي تربطها المنشأة.
- التذاكر والبريد الإلكتروني الذي يُعالج في مساحة العمل.
- سجلات تقنية تشير إلى البيانات بمعرّفات وتخفي الحقول الحساسة.

## كيف نستخدمها
- تقديم مساحة العمل وتوصيل الرسائل
- الرد على الطلبات وتقديم الدعم
- حماية الخدمة واكتشاف الأعطال ومنع إساءة الاستخدام
- قياس الاستخدام لأغراض الفوترة
- الوفاء بالالتزامات النظامية
لا نبيع البيانات الشخصية.

## ملفات تعريف الارتباط
نستخدم فقط الملفات التي يحتاجها الموقع: واحد للغة، وواحد للمظهر الفاتح أو الداكن، وملفات آمنة لتسجيل دخولك. ولا نستخدم ملفات للإعلانات أو التحليلات.

## من يتلقاها
- يتلقى مزودو واتساب بيانات المستلمين ومحتوى الرسائل لتوصيلها.
- يتلقى مزود البريد الإلكتروني عناوين المدعوين إلى مساحة العمل.
- تتلقى الأنظمة التي تختار المنشأة ربطها ما يرسله ذلك الربط.
- يخزن مزودو الاستضافة البيانات لصالحنا.
- مزودو الاستضافة والدول التي تُخزن فيها البيانات: {hosting}
- تتلقى الجهات الرسمية البيانات عندما يوجب النظام ذلك.
لا يطّلع موظفو الدعم لدينا على ملخص الدعم لمساحة العمل إلا بعد موافقة المنشأة، وتنتهي صلاحية هذا الوصول بعد مدة.

## مدة الاحتفاظ
- طلبات الوصول: 90 يومًا بعد إغلاق الطلب، أو 365 يومًا إذا لم يُغلق.
- الحالات المحلولة والوسائط: المدة التي تحددها كل منشأة، من يوم واحد إلى 3,650 يومًا، والافتراضي 90 يومًا.
- سجل المجموعات: إعداد مستقل بالنطاق والقيمة الافتراضية نفسيهما.
- ملفات تصدير الخصوصية: حتى 7 أيام.
- قد تحتوي النسخ الاحتياطية على نسخ لمدة أطول.
- مدة حذف النسخ الاحتياطية بالأيام: {backupDays}
تُحفظ البيانات الخاضعة لحجز قانوني حتى ينتهي الحجز.

## حقوقك
وفق النظام المنطبق عليك، ومنه نظام حماية البيانات الشخصية السعودي، يمكنك أن تطلب معرفة ما نحتفظ به والحصول على نسخة منه وتصحيحه أو حذفه، وأن تسحب موافقتك.
راسلنا بالبريد الإلكتروني لممارسة هذه الحقوق. وقد نحتاج إلى التحقق من هويتك. ويمكنك أيضًا تقديم شكوى إلى الجهة المختصة بحماية البيانات.
إذا طلبت من Meta حذف بياناتك، فيمكنك متابعة الطلب بالرمز الذي استلمته.

## كيف نحميها
تُحفظ بيانات كل منشأة منفصلة، ويعتمد الوصول على دور الشخص، وتُسجل الإجراءات المهمة. ولا يوجد نظام آمن تمامًا. وإذا وقع اختراق يمسك، فسنبلغك ونبلغ الجهات المختصة وفق ما يوجبه النظام.

## الأطفال
WasalX أداة للمنشآت وليس موجهًا للأطفال.

## تغيير هذه السياسة
سنعرض التاريخ الجديد هنا عند تغيير السياسة، وسنبلغ مالكي مساحات العمل بالتغييرات المهمة.`,
  },
};
