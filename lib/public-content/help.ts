import type { LocalizedSections } from "./types.ts";

export const helpTopics: LocalizedSections = {
  en: [
    {
      id: "start",
      title: "How do I start using WasalX?",
      body: [
        "Send a request from the Request access page. We set up your workspace with you, then invite its first owner by email.",
        "If your organization already has a workspace, ask an administrator there to invite you. You don’t need to send a request.",
      ],
    },
    {
      id: "invitation",
      title: "My invitation doesn’t work",
      body: [
        "An invitation expires and can be used only once. Ask your administrator to send a new one.",
        "Sign in with the same email address that received the invitation.",
      ],
    },
    {
      id: "sign-in",
      title: "I can’t sign in",
      body: [
        [
          "Check the service status page for a sign-in problem.",
          "Use the email address your administrator invited.",
          "If you see that you have no access, ask your administrator to check that your account is active and has a role.",
        ],
      ],
    },
    {
      id: "connect",
      title: "How do I connect a WhatsApp number?",
      body: [
        "An administrator adds the number inside the workspace. You can link an existing WhatsApp number from your phone, or connect a number through Meta’s official WhatsApp platform if it is enabled for you.",
        "If a linked number stops working, open its details in the workspace. They show what to do next, such as linking the phone again.",
      ],
    },
    {
      id: "groups",
      title: "How do group messages become tickets?",
      body: [
        "Your administrator turns on a group and sets a rule for it, such as a reference number, a prefix or certain words. A message that matches opens a ticket. Other messages stay in the group’s history.",
        "If a message should have opened a ticket but didn’t, check that the group is on and test the message against its rule.",
      ],
    },
    {
      id: "not-delivered",
      title: "A reply wasn’t delivered",
      body: [
        "Check the message’s status in the workspace. It shows whether the message is waiting, sent or failed, and whether you can try again.",
        "If many replies are waiting, check that the number is still connected, then check the service status page.",
      ],
    },
    {
      id: "roles",
      title: "Who can do what in a workspace?",
      body: [
        [
          "Owners control everything, including privacy settings and support access.",
          "Administrators manage people, numbers, groups and automation.",
          "Supervisors follow the team’s work.",
          "Agents answer conversations.",
          "Auditors can look but not change anything.",
        ],
      ],
    },
    {
      id: "personal-data",
      title: "How do I get my data deleted?",
      body: [
        "If you wrote to a business through WhatsApp, ask that business. It controls the conversation and can delete it from its workspace.",
        "If you requested access or have a staff account, email us. The privacy policy explains what we hold.",
      ],
    },
  ],
  ar: [
    {
      id: "start",
      title: "كيف أبدأ باستخدام WasalX؟",
      body: [
        "أرسل طلبًا من صفحة طلب الوصول. نجهّز مساحة العمل معك، ثم ندعو مالكها الأول بالبريد الإلكتروني.",
        "إذا كانت لدى منشأتك مساحة عمل، فاطلب من أحد مسؤوليها أن يدعوك. لا حاجة إلى إرسال طلب.",
      ],
    },
    {
      id: "invitation",
      title: "الدعوة لا تعمل",
      body: [
        "للدعوة مدة صلاحية، ولا تُستخدم إلا مرة واحدة. اطلب من المسؤول إرسال دعوة جديدة.",
        "سجّل الدخول بالبريد الإلكتروني نفسه الذي وصلته الدعوة.",
      ],
    },
    {
      id: "sign-in",
      title: "لا أستطيع تسجيل الدخول",
      body: [
        [
          "تحقق من صفحة حالة الخدمة لمعرفة إن كانت هناك مشكلة في تسجيل الدخول.",
          "استخدم البريد الإلكتروني الذي دعاك به المسؤول.",
          "إذا ظهر أنه ليس لديك وصول، فاطلب من المسؤول التأكد من أن حسابك نشط وله دور.",
        ],
      ],
    },
    {
      id: "connect",
      title: "كيف أربط رقم واتساب؟",
      body: [
        "يضيف المسؤول الرقم من داخل مساحة العمل. يمكنك ربط رقم واتساب حالي من هاتفك، أو ربط رقم عبر منصة واتساب الرسمية من Meta إذا كانت مفعّلة لك.",
        "إذا توقف رقم مرتبط عن العمل، فافتح تفاصيله في مساحة العمل. ستجد الخطوة التالية، مثل إعادة ربط الهاتف.",
      ],
    },
    {
      id: "groups",
      title: "كيف تتحول رسائل المجموعات إلى تذاكر؟",
      body: [
        "يفعّل المسؤول المجموعة ويضع لها قاعدة، مثل رقم مرجعي أو بادئة أو كلمات محددة. والرسالة المطابقة تفتح تذكرة، وتبقى الرسائل الأخرى في سجل المجموعة.",
        "إذا لم تفتح رسالة تذكرة كما توقعت، فتأكد من تفعيل المجموعة واختبر الرسالة على قاعدتها.",
      ],
    },
    {
      id: "not-delivered",
      title: "لم يصل أحد الردود",
      body: [
        "تحقق من حالة الرسالة في مساحة العمل. توضح الحالة هل الرسالة بالانتظار أم أُرسلت أم فشلت، وهل يمكنك المحاولة من جديد.",
        "إذا كانت ردود كثيرة بالانتظار، فتأكد من أن الرقم ما زال متصلًا، ثم راجع صفحة حالة الخدمة.",
      ],
    },
    {
      id: "roles",
      title: "من يستطيع فعل ماذا في مساحة العمل؟",
      body: [
        [
          "المالك يتحكم في كل شيء، ومنه إعدادات الخصوصية ووصول الدعم.",
          "المسؤول يدير الأشخاص والأرقام والمجموعات والأتمتة.",
          "المشرف يتابع عمل الفريق.",
          "الموظف يرد على المحادثات.",
          "المدقق يطّلع دون أن يغيّر شيئًا.",
        ],
      ],
    },
    {
      id: "personal-data",
      title: "كيف أطلب حذف بياناتي؟",
      body: [
        "إذا راسلت منشأة عبر واتساب، فاطلب ذلك منها. فهي المتحكمة في المحادثة ويمكنها حذفها من مساحة عملها.",
        "إذا طلبت الوصول أو كان لديك حساب موظف، فراسلنا بالبريد الإلكتروني. وتوضح سياسة الخصوصية ما نحتفظ به.",
      ],
    },
  ],
};
