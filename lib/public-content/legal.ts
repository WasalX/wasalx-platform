import type { LocalizedSections } from "./types.ts";

export type LegalDocument = {
  /** ISO date of the last wording change. */
  updated: string;
  /** Set this only after the owner approves the wording. Until then the page is marked as a draft and kept out of search. */
  effectiveFrom: string | null;
  sections: LocalizedSections;
};

export const termsOfService: LegalDocument = {
  updated: "2026-12-25",
  effectiveFrom: null,
  sections: {
    en: [
      {
        id: "who",
        title: "Who these terms are between",
        body: [
          "These terms are between [legal entity name] (“WasalX”, “we”) and the organization that uses a WasalX workspace (“you”).",
          "The person who accepts these terms confirms that they may do so for the organization.",
        ],
      },
      {
        id: "service",
        title: "What the service does",
        body: [
          "WasalX brings customer conversations from WhatsApp and email into one workspace, where your team can assign, answer and track them.",
          "We create each workspace after agreeing it with you. Asking for access does not by itself create a workspace or a contract.",
        ],
      },
      {
        id: "accounts",
        title: "Accounts and access",
        body: [
          "Your administrators choose who may join your workspace and what each person may do.",
          [
            "Give each person their own account. Don’t share sign-in details.",
            "Remove people who no longer need access.",
            "Tell us promptly if you think someone has used an account without permission.",
          ],
        ],
      },
      {
        id: "acceptable-use",
        title: "Acceptable use",
        body: [
          "You must not use WasalX to:",
          [
            "send spam, or message people who have not agreed to hear from you where consent is required",
            "break the law, or the rights of other people",
            "break the rules of WhatsApp or another service that you connect",
            "reach another organization’s workspace, or test or get around our security without written permission",
            "overload the service or resell it without our agreement",
          ],
        ],
      },
      {
        id: "third-parties",
        title: "WhatsApp and other services",
        body: [
          "WhatsApp, your email provider and any system you connect are run by other companies under their own terms. They may limit, change or suspend their service or your account, and we don’t control that.",
          "WasalX is not affiliated with or endorsed by WhatsApp or Meta.",
        ],
      },
      {
        id: "your-data",
        title: "Your data",
        body: [
          "Your messages, files and customer details remain yours. You allow us to use them only as needed to run the service for you, keep it secure and meet the law.",
          "You are responsible for having a lawful reason to collect and use your customers’ personal data, and for telling them about it. Our privacy policy explains how we handle it.",
        ],
      },
      {
        id: "fees",
        title: "Fees",
        body: [
          "Fees, payment dates and taxes are those in the order or plan that you agree with us. [Confirm billing period, late payment and refund terms.]",
          "Charges from WhatsApp or another provider are separate unless your order says otherwise.",
        ],
      },
      {
        id: "availability",
        title: "Availability and changes",
        body: [
          "We work to keep WasalX available and secure, but we don’t promise that it will never be interrupted. The service status page shows its current state. [Confirm whether a service level applies.]",
          "We may improve or change the service. We will tell you in advance if a change removes something important that you use.",
        ],
      },
      {
        id: "ending",
        title: "Suspension and ending",
        body: [
          "You may stop using WasalX at any time, subject to your order. We may suspend a workspace that puts the service or other people at risk, breaks these terms or is not paid for. We will give notice first when we reasonably can.",
          "You can ask for an export of your data before the workspace closes. [Confirm how long data stays available after closing.]",
        ],
      },
      {
        id: "liability",
        title: "Liability",
        body: [
          "[Legal review needed: warranty, limit of liability and indemnity wording.] Nothing in these terms removes a liability that the law does not allow us to remove.",
        ],
      },
      {
        id: "law",
        title: "Governing law",
        body: [
          "[Legal review needed. Proposed: the laws of the Kingdom of Saudi Arabia, and its competent courts in Riyadh.]",
          "[Confirm which language version prevails if the Arabic and English texts differ.]",
        ],
      },
      {
        id: "updates",
        title: "Changes to these terms",
        body: [
          "We may update these terms. The page will show the new date, and we will tell workspace owners about important changes before they apply.",
        ],
      },
    ],
    ar: [
      {
        id: "who",
        title: "أطراف هذه الشروط",
        body: [
          "هذه الشروط بين [اسم الكيان القانوني] («WasalX» أو «نحن») والمنشأة التي تستخدم مساحة عمل في WasalX («أنت»).",
          "يؤكد الشخص الذي يقبل هذه الشروط أن له صلاحية قبولها نيابةً عن المنشأة.",
        ],
      },
      {
        id: "service",
        title: "ما تقدمه الخدمة",
        body: [
          "يجمع WasalX محادثات العملاء من واتساب والبريد الإلكتروني في مساحة عمل واحدة، ليتمكن فريقك من إسنادها والرد عليها ومتابعتها.",
          "ننشئ كل مساحة عمل بعد الاتفاق معك. وطلب الوصول وحده لا ينشئ مساحة عمل ولا عقدًا.",
        ],
      },
      {
        id: "accounts",
        title: "الحسابات والوصول",
        body: [
          "يحدد مسؤولو مساحة العمل من ينضم إليها وما يُسمح لكل شخص بفعله.",
          [
            "خصّص حسابًا لكل شخص، ولا تشارك بيانات تسجيل الدخول.",
            "أزل من لم يعد يحتاج إلى الوصول.",
            "أبلغنا سريعًا إذا ظننت أن أحدًا استخدم حسابًا دون إذن.",
          ],
        ],
      },
      {
        id: "acceptable-use",
        title: "الاستخدام المقبول",
        body: [
          "لا يجوز استخدام WasalX من أجل:",
          [
            "إرسال رسائل مزعجة، أو مراسلة من لم يوافق على تلقي رسائلك حيث تلزم الموافقة",
            "مخالفة الأنظمة أو التعدي على حقوق الآخرين",
            "مخالفة قواعد واتساب أو أي خدمة أخرى تربطها",
            "الوصول إلى مساحة عمل منشأة أخرى، أو اختبار أنظمة الحماية لدينا أو تجاوزها دون إذن مكتوب",
            "إرهاق الخدمة أو إعادة بيعها دون موافقتنا",
          ],
        ],
      },
      {
        id: "third-parties",
        title: "واتساب والخدمات الأخرى",
        body: [
          "واتساب ومزود بريدك الإلكتروني وأي نظام تربطه تديرها شركات أخرى وفق شروطها. وقد تقيّد خدمتها أو حسابك أو تغيّرهما أو توقفهما، ولا نتحكم في ذلك.",
          "WasalX غير تابع لواتساب أو Meta، ولا يحظى بتأييد منهما.",
        ],
      },
      {
        id: "your-data",
        title: "بياناتك",
        body: [
          "تبقى رسائلك وملفاتك وبيانات عملائك ملكًا لك. وتسمح لنا باستخدامها بالقدر اللازم فقط لتشغيل الخدمة لك وحمايتها والالتزام بالأنظمة.",
          "أنت مسؤول عن وجود أساس نظامي لجمع البيانات الشخصية لعملائك واستخدامها، وعن إبلاغهم بذلك. وتوضح سياسة الخصوصية طريقة تعاملنا معها.",
        ],
      },
      {
        id: "fees",
        title: "الرسوم",
        body: [
          "الرسوم ومواعيد السداد والضرائب هي الواردة في الطلب أو الباقة التي تتفق عليها معنا. [تأكيد فترة الفوترة وشروط التأخر في السداد والاسترداد.]",
          "رسوم واتساب أو أي مزود آخر منفصلة، ما لم ينص طلبك على خلاف ذلك.",
        ],
      },
      {
        id: "availability",
        title: "التوفر والتغييرات",
        body: [
          "نعمل على إبقاء WasalX متاحًا وآمنًا، لكننا لا نعد بعدم انقطاعه أبدًا. وتعرض صفحة حالة الخدمة وضعه الحالي. [تأكيد وجود اتفاقية لمستوى الخدمة.]",
          "قد نحسّن الخدمة أو نغيّرها. وسنبلغك مسبقًا إذا كان التغيير يزيل شيئًا مهمًا تستخدمه.",
        ],
      },
      {
        id: "ending",
        title: "الإيقاف والإنهاء",
        body: [
          "يمكنك التوقف عن استخدام WasalX في أي وقت، مع مراعاة طلبك. ويجوز لنا إيقاف مساحة عمل تعرّض الخدمة أو الآخرين للخطر، أو تخالف هذه الشروط، أو لم تُسدد رسومها. وسنرسل إشعارًا قبل ذلك متى أمكن.",
          "يمكنك طلب تصدير بياناتك قبل إغلاق مساحة العمل. [تأكيد مدة بقاء البيانات متاحة بعد الإغلاق.]",
        ],
      },
      {
        id: "liability",
        title: "المسؤولية",
        body: [
          "[تلزم مراجعة قانونية: صياغة الضمان وحدود المسؤولية والتعويض.] ولا تلغي هذه الشروط أي مسؤولية لا يجيز النظام إلغاءها.",
        ],
      },
      {
        id: "law",
        title: "النظام الواجب التطبيق",
        body: [
          "[تلزم مراجعة قانونية. المقترح: أنظمة المملكة العربية السعودية، ومحاكمها المختصة في الرياض.]",
          "[تأكيد النسخة المعتمدة عند اختلاف النصين العربي والإنجليزي.]",
        ],
      },
      {
        id: "updates",
        title: "تغيير هذه الشروط",
        body: [
          "قد نحدّث هذه الشروط. وستعرض الصفحة التاريخ الجديد، وسنبلغ مالكي مساحات العمل بالتغييرات المهمة قبل سريانها.",
        ],
      },
    ],
  },
};

// Facts about storage, retention and deletion follow docs/personal-data.md. Change both together.
export const privacyPolicy: LegalDocument = {
  updated: "2026-12-25",
  effectiveFrom: null,
  sections: {
    en: [
      {
        id: "who",
        title: "Who is responsible",
        body: [
          "WasalX is run by [legal entity name, registration number and address].",
          "When an organization uses WasalX to talk to its customers, that organization decides why and how the customers’ data is used. We handle it on the organization’s instructions. If you wrote to a business that uses WasalX, contact that business first.",
          "We are responsible for the data of people who visit this site, request access or have a staff account.",
        ],
      },
      {
        id: "collect",
        title: "What we hold",
        body: [
          [
            "Access requests: your name, work email, organization, team size, language and anything you write in the message.",
            "Staff accounts: name, email, role, sign-in sessions and a record of important actions.",
            "Conversations: phone numbers, WhatsApp IDs, names, messages, files and group membership from the channels that an organization connects.",
            "Tickets and email handled through the workspace.",
            "Technical logs that identify records by ID and hide sensitive fields.",
          ],
        ],
      },
      {
        id: "use",
        title: "How we use it",
        body: [
          [
            "to provide the workspace and deliver messages",
            "to answer requests and give support",
            "to keep the service secure, find faults and prevent misuse",
            "to measure usage for billing",
            "to meet legal duties",
          ],
          "We don’t sell personal data. [Confirm the legal basis for each use.]",
        ],
      },
      {
        id: "cookies",
        title: "Cookies",
        body: [
          "We use only the cookies that the site needs: one for your language, one for light or dark theme, and secure cookies that sign you in. We don’t use advertising or analytics cookies.",
        ],
      },
      {
        id: "share",
        title: "Who receives it",
        body: [
          [
            "WhatsApp providers receive recipients and message content, to deliver messages.",
            "Our email provider receives the addresses of people who are invited to a workspace.",
            "Systems that an organization chooses to connect receive what that connection sends.",
            "Our hosting providers store the data for us. [List the providers and the countries where data is stored.]",
            "Authorities receive data when the law requires it.",
          ],
          "Our support staff can see a workspace’s support overview only after the organization approves the request, and that access expires.",
        ],
      },
      {
        id: "keep",
        title: "How long we keep it",
        body: [
          [
            "Access requests: 90 days after the request is closed, or 365 days if it is never closed.",
            "Resolved cases and media: the period each organization sets, from 1 to 3,650 days. The default is 90 days.",
            "Group history: its own setting, with the same range and default.",
            "Privacy exports: up to 7 days.",
            "Backups can hold copies for longer. [Confirm the backup period.]",
          ],
          "Data under a legal hold is kept until the hold ends.",
        ],
      },
      {
        id: "rights",
        title: "Your rights",
        body: [
          "Depending on the law that applies to you, including the Saudi Personal Data Protection Law, you may ask to know what we hold, get a copy, correct it or have it deleted, and you may withdraw consent.",
          "Email us to use these rights. We may need to confirm who you are. You may also complain to the data protection authority. [Confirm the authority and response times.]",
          "If you asked Meta to delete your data, you can check that request with the code you received.",
        ],
      },
      {
        id: "security",
        title: "How we protect it",
        body: [
          "Each organization’s data is kept separate, access depends on a person’s role, and important actions are recorded. No system is perfectly secure. If a breach affects you, we will tell you and the authorities as the law requires.",
        ],
      },
      {
        id: "children",
        title: "Children",
        body: [
          "WasalX is a tool for businesses and is not meant for children. [Confirm the minimum age.]",
        ],
      },
      {
        id: "updates",
        title: "Changes to this policy",
        body: [
          "We will show the new date here when this policy changes, and tell workspace owners about important changes.",
        ],
      },
    ],
    ar: [
      {
        id: "who",
        title: "الجهة المسؤولة",
        body: [
          "يدير WasalX [اسم الكيان القانوني ورقم السجل والعنوان].",
          "عندما تستخدم منشأة WasalX للتواصل مع عملائها، تحدد المنشأة سبب استخدام بيانات العملاء وطريقته، ونتعامل نحن معها وفق تعليماتها. وإذا راسلت منشأة تستخدم WasalX، فتواصل معها أولًا.",
          "نحن مسؤولون عن بيانات زوار هذا الموقع ومن يطلب الوصول ومن لديه حساب موظف.",
        ],
      },
      {
        id: "collect",
        title: "البيانات التي نحتفظ بها",
        body: [
          [
            "طلبات الوصول: الاسم وبريد العمل والمنشأة وعدد الفريق واللغة وما تكتبه في الرسالة.",
            "حسابات الموظفين: الاسم والبريد والدور وجلسات تسجيل الدخول وسجل بالإجراءات المهمة.",
            "المحادثات: أرقام الهواتف ومعرّفات واتساب والأسماء والرسائل والملفات وعضوية المجموعات من القنوات التي تربطها المنشأة.",
            "التذاكر والبريد الإلكتروني الذي يُعالج في مساحة العمل.",
            "سجلات تقنية تشير إلى البيانات بمعرّفات وتخفي الحقول الحساسة.",
          ],
        ],
      },
      {
        id: "use",
        title: "كيف نستخدمها",
        body: [
          [
            "تقديم مساحة العمل وتوصيل الرسائل",
            "الرد على الطلبات وتقديم الدعم",
            "حماية الخدمة واكتشاف الأعطال ومنع إساءة الاستخدام",
            "قياس الاستخدام لأغراض الفوترة",
            "الوفاء بالالتزامات النظامية",
          ],
          "لا نبيع البيانات الشخصية. [تأكيد الأساس النظامي لكل استخدام.]",
        ],
      },
      {
        id: "cookies",
        title: "ملفات تعريف الارتباط",
        body: [
          "نستخدم فقط الملفات التي يحتاجها الموقع: واحد للغة، وواحد للمظهر الفاتح أو الداكن، وملفات آمنة لتسجيل دخولك. ولا نستخدم ملفات للإعلانات أو التحليلات.",
        ],
      },
      {
        id: "share",
        title: "من يتلقاها",
        body: [
          [
            "يتلقى مزودو واتساب بيانات المستلمين ومحتوى الرسائل لتوصيلها.",
            "يتلقى مزود البريد الإلكتروني عناوين المدعوين إلى مساحة العمل.",
            "تتلقى الأنظمة التي تختار المنشأة ربطها ما يرسله ذلك الربط.",
            "يخزن مزودو الاستضافة البيانات لصالحنا. [إدراج المزودين والدول التي تُخزن فيها البيانات.]",
            "تتلقى الجهات الرسمية البيانات عندما يوجب النظام ذلك.",
          ],
          "لا يطّلع موظفو الدعم لدينا على ملخص الدعم لمساحة العمل إلا بعد موافقة المنشأة، وتنتهي صلاحية هذا الوصول بعد مدة.",
        ],
      },
      {
        id: "keep",
        title: "مدة الاحتفاظ",
        body: [
          [
            "طلبات الوصول: 90 يومًا بعد إغلاق الطلب، أو 365 يومًا إذا لم يُغلق.",
            "الحالات المحلولة والوسائط: المدة التي تحددها كل منشأة، من يوم واحد إلى 3,650 يومًا، والافتراضي 90 يومًا.",
            "سجل المجموعات: إعداد مستقل بالنطاق والقيمة الافتراضية نفسيهما.",
            "ملفات تصدير الخصوصية: حتى 7 أيام.",
            "قد تحتوي النسخ الاحتياطية على نسخ لمدة أطول. [تأكيد مدة النسخ الاحتياطية.]",
          ],
          "تُحفظ البيانات الخاضعة لحجز قانوني حتى ينتهي الحجز.",
        ],
      },
      {
        id: "rights",
        title: "حقوقك",
        body: [
          "وفق النظام المنطبق عليك، ومنه نظام حماية البيانات الشخصية السعودي، يمكنك أن تطلب معرفة ما نحتفظ به والحصول على نسخة منه وتصحيحه أو حذفه، وأن تسحب موافقتك.",
          "راسلنا بالبريد الإلكتروني لممارسة هذه الحقوق. وقد نحتاج إلى التحقق من هويتك. ويمكنك أيضًا تقديم شكوى إلى الجهة المختصة بحماية البيانات. [تأكيد الجهة ومدد الرد.]",
          "إذا طلبت من Meta حذف بياناتك، فيمكنك متابعة الطلب بالرمز الذي استلمته.",
        ],
      },
      {
        id: "security",
        title: "كيف نحميها",
        body: [
          "تُحفظ بيانات كل منشأة منفصلة، ويعتمد الوصول على دور الشخص، وتُسجل الإجراءات المهمة. ولا يوجد نظام آمن تمامًا. وإذا وقع اختراق يمسك، فسنبلغك ونبلغ الجهات المختصة وفق ما يوجبه النظام.",
        ],
      },
      {
        id: "children",
        title: "الأطفال",
        body: [
          "WasalX أداة للمنشآت وليس موجهًا للأطفال. [تأكيد الحد الأدنى للعمر.]",
        ],
      },
      {
        id: "updates",
        title: "تغيير هذه السياسة",
        body: [
          "سنعرض التاريخ الجديد هنا عند تغيير السياسة، وسنبلغ مالكي مساحات العمل بالتغييرات المهمة.",
        ],
      },
    ],
  },
};
