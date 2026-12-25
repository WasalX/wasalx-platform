/** The WhatsApp templates people write in WasalX: what may be written, what Meta
 * receives, and what the portal shows. The editor and the API use the same rules.
 * Only shapes that WasalX can also send are offered (see metaTemplateSendShape).
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/components */
export const messageTemplateCategories = ["UTILITY", "MARKETING"] as const;
export type MessageTemplateCategory =
  (typeof messageTemplateCategories)[number];

/** Meta's supported template languages, without a listing order. */
export const messageTemplateLanguages = (
  "af sq ar ar_EG ar_AE ar_LB ar_MA ar_QA az be_BY bn bn_IN bg ca zh_CN zh_HK zh_TW hr cs da prs_AF nl nl_BE " +
  "en en_GB en_US en_AE en_AU en_CA en_GH en_IE en_IN en_JM en_MY en_NZ en_QA en_SG en_UG en_ZA et fil fi fr fr_BE fr_CA fr_CH fr_CI fr_MA " +
  "ka de de_AT de_CH el gu ha he hi hu id ga it ja kn kk rw_RW ko ky_KG lo lv lt mk ms ml mr nb ps_AF fa pl pt_BR pt_PT pa ro ru sr si_LK sk sl " +
  "es es_AR es_CL es_CO es_CR es_DO es_EC es_HN es_MX es_PA es_PE es_ES es_UY sw sv ta te th tr uk ur uz vi zu"
).split(" ");

export const messageTemplateLimits = {
  name: 512,
  header: 60,
  body: 1_024,
  footer: 60,
  buttonText: 25,
  url: 2_000,
  phone: 20,
  parameters: 20,
  example: 200,
  buttons: 10,
  urlButtons: 2,
  phoneButtons: 1,
} as const;

export type MessageTemplateButton =
  | { type: "QUICK_REPLY"; text: string }
  | { type: "URL"; text: string; url: string }
  | { type: "PHONE_NUMBER"; text: string; phone: string };
export type MessageTemplateContent = {
  header: string | null;
  body: string;
  /** One sample for each blank, in order. Meta reviews the message with them filled in. */
  examples: string[];
  footer: string | null;
  buttons: MessageTemplateButton[];
};
export type MessageTemplateDraft = {
  name: string;
  language: string;
  category: MessageTemplateCategory;
  content: MessageTemplateContent;
};

export type MessageTemplateProblemCode =
  | "REQUIRED"
  | "TOO_LONG"
  | "INVALID"
  | "ONE_LINE"
  | "NO_BLANKS"
  | "BLANK_ORDER"
  | "BLANK_AT_EDGE"
  | "TOO_MANY";
/** Fields are name, language, category, header, body, footer, buttons, examples.N,
 * buttons.N.text, buttons.N.url and buttons.N.phone. */
export type MessageTemplateProblems = Record<
  string,
  { code: MessageTemplateProblemCode; limit?: number }
>;

/** What happened to the last request to Meta. Meta's own answer is `status`. */
export type MessageTemplateSubmissionState =
  "RUNNING" | "SUBMITTED" | "FAILED" | "OUTCOME_UNKNOWN";
export const messageTemplateErrors = [
  "ACCESS_INVALID",
  "PERMISSION_REQUIRED",
  "TRY_LATER",
  "REFUSED",
  "NOT_RECEIVED",
  "NAME_TAKEN",
  "ACCOUNT_FULL",
  "TOO_LONG",
  "BLANK_AT_EDGE",
  "TOO_MANY_BLANKS",
  "FORMAT",
  "STATUS_LOCKED",
  "OUTCOME_UNKNOWN",
] as const;
export type MessageTemplateError = (typeof messageTemplateErrors)[number];
export type MessageTemplateSubmission = {
  connectionId: string;
  state: MessageTemplateSubmissionState;
  /** False when the text was changed after it was sent to Meta. */
  current: boolean;
  status: string | null;
  category: string | null;
  reason: string | null;
  quality: string | null;
  error: MessageTemplateError | null;
  checkedAt: string | null;
};
export type MessageTemplateView = MessageTemplateDraft & {
  id: string;
  revision: number;
  updatedAt: string;
  submissions: MessageTemplateSubmission[];
};
export type MessageTemplatePage = {
  numbers: Array<{
    id: string;
    name: string;
    phone: string | null;
    ready: boolean;
  }>;
  items: MessageTemplateView[];
  next_cursor: string | null;
};

/** Meta accepts an edit only in these states. */
export const messageTemplateEditable = (status: string | null) =>
  status === "APPROVED" || status === "REJECTED" || status === "PAUSED";

const length = (value: string) => [...value].length;
const control = /[^\P{Cc}\n]/u;
const blank = /\{\{([1-9][0-9]?)\}\}/gu;

/** The number of blanks, or null when they do not run {{1}}, {{2}}, … or a brace stands alone. */
export function messageTemplateBlanks(text: string): number | null {
  const used = new Set(
    [...text.matchAll(blank)].map((match) => Number(match[1])),
  );
  if (/[{}]/u.test(text.replace(blank, ""))) return null;
  return Math.max(0, ...used) === used.size ? used.size : null;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

function parseButton(value: unknown): MessageTemplateButton | null {
  if (!record(value) || typeof value.text !== "string") return null;
  const text = value.text.trim();
  if (value.type === "QUICK_REPLY" && only(value, ["type", "text"]))
    return { type: "QUICK_REPLY", text };
  if (
    value.type === "URL" &&
    only(value, ["type", "text", "url"]) &&
    typeof value.url === "string"
  )
    return { type: "URL", text, url: value.url.trim() };
  if (
    value.type === "PHONE_NUMBER" &&
    only(value, ["type", "text", "phone"]) &&
    typeof value.phone === "string"
  )
    return {
      type: "PHONE_NUMBER",
      text,
      phone: value.phone.replace(/[\s()-]/gu, ""),
    };
  return null;
}

/** Reads the exact shape and trims it. Null means the request is malformed, not that a person made a mistake. */
export function parseMessageTemplateDraft(
  value: unknown,
): MessageTemplateDraft | null {
  if (
    !record(value) ||
    !only(value, ["name", "language", "category", "content"]) ||
    !record(value.content)
  )
    return null;
  const { content } = value;
  if (
    !only(content, ["header", "body", "examples", "footer", "buttons"]) ||
    typeof value.name !== "string" ||
    typeof value.language !== "string" ||
    typeof content.body !== "string" ||
    !Array.isArray(content.examples) ||
    !Array.isArray(content.buttons) ||
    content.examples.length > 99 ||
    content.buttons.length > 50 ||
    !content.examples.every((item) => typeof item === "string") ||
    ![content.header, content.footer].every(
      (item) => item === null || typeof item === "string",
    ) ||
    !messageTemplateCategories.some((item) => item === value.category)
  )
    return null;
  const buttons = content.buttons.map(parseButton);
  if (buttons.some((item) => item === null)) return null;
  const optional = (item: unknown) => (item as string | null)?.trim() || null;
  return {
    name: value.name.trim(),
    language: value.language,
    category: value.category as MessageTemplateCategory,
    content: {
      header: optional(content.header),
      body: content.body.replace(/\r\n?/gu, "\n").trim(),
      examples: (content.examples as string[]).map((item) => item.trim()),
      footer: optional(content.footer),
      // Meta requires each kind of button to stand together.
      buttons: (["QUICK_REPLY", "URL", "PHONE_NUMBER"] as const).flatMap(
        (type) =>
          (buttons as MessageTemplateButton[]).filter(
            (item) => item.type === type,
          ),
      ),
    },
  };
}

export function messageTemplateProblems(
  draft: MessageTemplateDraft,
): MessageTemplateProblems {
  const problems: MessageTemplateProblems = {},
    limits = messageTemplateLimits,
    { content } = draft;
  const add = (
    field: string,
    code: MessageTemplateProblemCode,
    limit?: number,
  ) => {
    problems[field] ??= { code, ...(limit === undefined ? {} : { limit }) };
  };
  const line = (field: string, text: string, limit: number) => {
    if (!text) add(field, "REQUIRED");
    else if (length(text) > limit) add(field, "TOO_LONG", limit);
    else if (control.test(text) || text.includes("\n")) add(field, "ONE_LINE");
    else if (/[{}]/u.test(text)) add(field, "NO_BLANKS");
  };
  if (!draft.name) add("name", "REQUIRED");
  else if (draft.name.length > limits.name)
    add("name", "TOO_LONG", limits.name);
  else if (!/^[a-z0-9_]+$/u.test(draft.name)) add("name", "INVALID");
  if (!messageTemplateLanguages.includes(draft.language))
    add("language", "REQUIRED");
  if (content.header !== null) line("header", content.header, limits.header);
  if (content.footer !== null) line("footer", content.footer, limits.footer);

  const blanks = messageTemplateBlanks(content.body);
  if (!content.body) add("body", "REQUIRED");
  else if (length(content.body) > limits.body)
    add("body", "TOO_LONG", limits.body);
  else if (control.test(content.body)) add("body", "INVALID");
  else if (blanks === null) add("body", "BLANK_ORDER");
  else if (blanks > limits.parameters)
    add("body", "TOO_MANY", limits.parameters);
  else if (/^\{\{\d+\}\}|\{\{\d+\}\}$/u.test(content.body))
    add("body", "BLANK_AT_EDGE");
  for (let index = 0; index < (blanks ?? 0); index++)
    line(`examples.${index}`, content.examples[index] ?? "", limits.example);

  const count = (type: MessageTemplateButton["type"]) =>
    content.buttons.filter((item) => item.type === type).length;
  if (content.buttons.length > limits.buttons)
    add("buttons", "TOO_MANY", limits.buttons);
  else if (count("URL") > limits.urlButtons)
    add("buttons", "TOO_MANY", limits.urlButtons);
  else if (count("PHONE_NUMBER") > limits.phoneButtons)
    add("buttons", "TOO_MANY", limits.phoneButtons);
  content.buttons.forEach((button, index) => {
    line(`buttons.${index}.text`, button.text, limits.buttonText);
    if (button.type === "URL") {
      if (!button.url) add(`buttons.${index}.url`, "REQUIRED");
      else if (button.url.length > limits.url)
        add(`buttons.${index}.url`, "TOO_LONG", limits.url);
      else if (!webAddress(button.url)) add(`buttons.${index}.url`, "INVALID");
    }
    if (button.type === "PHONE_NUMBER") {
      if (!button.phone) add(`buttons.${index}.phone`, "REQUIRED");
      else if (!/^\+[1-9][0-9]{6,18}$/u.test(button.phone))
        add(`buttons.${index}.phone`, "INVALID");
    }
  });
  return problems;
}

function webAddress(value: string) {
  if (/[\s{}]/u.test(value) || control.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

/** The components of Meta's create and edit requests. */
export function messageTemplateComponents(content: MessageTemplateContent) {
  const blanks = messageTemplateBlanks(content.body) ?? 0;
  return [
    ...(content.header
      ? [{ type: "HEADER", format: "TEXT", text: content.header }]
      : []),
    {
      type: "BODY",
      text: content.body,
      ...(blanks
        ? { example: { body_text: [content.examples.slice(0, blanks)] } }
        : {}),
    },
    ...(content.footer ? [{ type: "FOOTER", text: content.footer }] : []),
    ...(content.buttons.length
      ? [
          {
            type: "BUTTONS",
            buttons: content.buttons.map((button) =>
              button.type === "PHONE_NUMBER"
                ? {
                    type: button.type,
                    text: button.text,
                    phone_number: button.phone,
                  }
                : { ...button },
            ),
          },
        ]
      : []),
  ];
}

/** Whether Meta holds this text. Samples are not compared; Meta may return them differently. */
export function sameMessageTemplate(
  components: unknown,
  content: MessageTemplateContent,
) {
  const shape = (value: unknown) => {
    if (!Array.isArray(value)) return null;
    const part = (type: string) =>
      value.find((item) => record(item) && item.type === type) as
        Record<string, unknown> | undefined;
    const buttons = part("BUTTONS")?.buttons;
    return JSON.stringify([
      value.length,
      part("HEADER")?.text ?? null,
      part("BODY")?.text ?? null,
      part("FOOTER")?.text ?? null,
      (Array.isArray(buttons) ? buttons : []).map((item) =>
        record(item)
          ? [
              item.type,
              item.text,
              item.url ?? null,
              typeof item.phone_number === "string"
                ? item.phone_number.replace(/\D/gu, "")
                : null,
            ]
          : null,
      ),
    ]);
  };
  return shape(components) === shape(messageTemplateComponents(content));
}
