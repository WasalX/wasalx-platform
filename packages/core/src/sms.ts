// Shared with the validated presets so the Inbox needs no transport definitions.
export const SMS_PROVIDER_IDS = Object.freeze({
  twilio: "twilio-sms",
  vonage: "vonage-sms",
  unifonic: "unifonic-sms",
});

/**
 * Require an explicit international prefix and the platform's 6–15 digits.
 * This checks syntax only. Never guess a country or strip a trunk prefix.
 */
export function normalizeSmsE164(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 80) return undefined;
  const phone = value.replace(/^ +| +$/gu, "");
  if (!/^\+[1-9]\d*(?:[ -]?\([1-9]\d*\)[ -]?\d+)?(?:[ -]\d+)*$/u.test(phone))
    return undefined;
  const canonical = phone.replace(/[ ()-]/gu, "");
  return /^\+[1-9]\d{5,14}$/u.test(canonical) ? canonical : undefined;
}

// 3GPP TS 23.038 default alphabet. ESC introduces an extension character
// and cannot be sent as a standalone character.
const gsmBasic = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ" +
    " !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§" +
    "¿abcdefghijklmnopqrstuvwxyzäöñüà",
);
const gsmExtension = new Set("\f^{}\\[~]|€");

export type SmsMeasurement = {
  encoding: "GSM-7" | "UCS-2";
  /** Septets for GSM-7 or UTF-16 code units for Unicode messages. */
  units: number;
  segments: number;
  /** Free units in the last segment, or the first segment for empty input. */
  remaining: number;
};

/** Standard SMS with a six-byte concatenation header, without transliteration. */
export function measureSms(text: string): SmsMeasurement {
  let encoding: SmsMeasurement["encoding"] = "GSM-7";
  let units = 0;
  for (const character of text) {
    if (gsmBasic.has(character)) units++;
    else if (gsmExtension.has(character)) units += 2;
    else {
      if (/\p{Surrogate}/u.test(text))
        throw new TypeError("Invalid UTF-16 in SMS text");
      encoding = "UCS-2";
      units = text.length;
      break;
    }
  }

  const gsm = encoding === "GSM-7";
  const single = gsm ? 160 : 70;
  if (units <= single)
    return {
      encoding,
      units,
      segments: units ? 1 : 0,
      remaining: single - units,
    };

  // Repack from the start. An escape sequence or surrogate pair can leave
  // one unused unit at the end of a part, so ceil(total / capacity) can undercount.
  const capacity = gsm ? 153 : 67;
  let remaining = capacity;
  let segments = 1;
  for (const character of text) {
    const width = gsm
      ? gsmExtension.has(character)
        ? 2
        : 1
      : character.length;
    if (remaining < width) {
      segments++;
      remaining = capacity;
    }
    remaining -= width;
  }
  return { encoding, units, segments, remaining };
}

const defaultOptOutKeywords = [
  "STOP",
  "STOPALL",
  "STOP ALL",
  "UNSUBSCRIBE",
  "END",
  "QUIT",
  "REVOKE",
  "OPTOUT",
  "OPT OUT",
  "CANCEL",
  "توقف",
  "إيقاف",
  "ايقاف",
  "إلغاء",
  "الغاء",
  "إلغاء الاشتراك",
  "الغاء الاشتراك",
];

function normalizeKeyword(text: string): string {
  return (
    text
      .normalize("NFKC")
      // Ignore Arabic elongation, vowel marks and direction marks from RTL input.
      .replace(/[\u064b-\u0652\u061c\u0640\u200e\u200f]/gu, "")
      .trim()
      .replace(/\s+/gu, " ")
      .toUpperCase()
  );
}

/**
 * Compile once per resolved tenant configuration. Extra keywords are literal
 * whole messages and cannot turn off built-in stops. OTHER never grants consent.
 */
export function createSmsOptOutClassifier(
  additionalKeywords: readonly string[] = [],
): (text: string) => "OPT_OUT" | "OTHER" {
  if (!Array.isArray(additionalKeywords) || additionalKeywords.length > 64)
    throw new TypeError("Expected at most 64 SMS opt-out keywords");
  const keywords = new Set(defaultOptOutKeywords.map(normalizeKeyword));
  for (const [index, value] of additionalKeywords.entries()) {
    const keyword =
      typeof value === "string" && value.length <= 64
        ? normalizeKeyword(value)
        : "";
    if (!keyword || /\p{C}/u.test(keyword))
      throw new TypeError("Invalid SMS opt-out keyword at index " + index);
    keywords.add(keyword);
  }
  return (text) => (keywords.has(normalizeKeyword(text)) ? "OPT_OUT" : "OTHER");
}

/** Only a successful tenant/recipient lookup returning false passes this gate.
 * Other authorization, consent and provider checks remain the sender's responsibility.
 */
export function smsOptOutDecision(
  optedOut: unknown,
): "ALLOW" | "BLOCK_OPTED_OUT" | "BLOCK_UNKNOWN" {
  if (optedOut === true) return "BLOCK_OPTED_OUT";
  return optedOut === false ? "ALLOW" : "BLOCK_UNKNOWN";
}
