import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

import {
  localeFromLanguageTag,
  parseAcceptLanguage,
  resolveLocale,
  textDirection,
} from "../lib/i18n/locales.ts";
import { parseLocaleRequest } from "../lib/i18n/locale-request.ts";
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatInitials,
  formatNumber,
  formatPastRelativeTime,
  formatRelativeTime,
  setDisplayTimeZone,
} from "../lib/i18n/format.ts";
import { arabicMessages, englishMessages } from "../lib/i18n/messages/index.ts";
import { arabicMarketingMessages } from "../lib/i18n/messages/ar/marketing.ts";
import {
  createTranslator,
  pluralCategory,
  translatePlural,
} from "../lib/i18n/translate.ts";
import { localizedUiError } from "../lib/ui-error.ts";
import { operatorFailureMessage, operatorLocalFailure, operatorResponseFailure } from "../lib/operator-ui.ts";

test("locale resolution validates the cookie and honors weighted language preferences", () => {
  assert.equal(resolveLocale({ cookie: "ar", acceptLanguage: "en" }), "ar");
  assert.equal(resolveLocale({ cookie: "en", workspace: "ar", acceptLanguage: "ar" }), "en");
  assert.equal(resolveLocale({ workspace: "ar", acceptLanguage: "en" }), "ar");
  assert.equal(resolveLocale({ workspace: "fr", acceptLanguage: "ar" }), "ar");
  assert.equal(resolveLocale({ cookie: "AR", acceptLanguage: "ar-SA" }), "ar");
  assert.equal(resolveLocale({ cookie: "fr", acceptLanguage: "en;q=0.7, ar-SA;q=0.9" }), "ar");
  assert.equal(resolveLocale({ cookie: undefined, acceptLanguage: "fr, ar;q=0.5" }), "ar");
  assert.equal(resolveLocale({ cookie: undefined, acceptLanguage: "ar;q=0, en;q=0.5" }), "en");
  assert.equal(resolveLocale({ cookie: undefined, acceptLanguage: "ar;q=invalid, en;q=0.5" }), "en");
  assert.equal(resolveLocale({ cookie: undefined, acceptLanguage: "*" }), "en");
  assert.equal(parseAcceptLanguage(null), null);
  assert.equal(localeFromLanguageTag("AR-sa"), "ar");
  assert.equal(localeFromLanguageTag("not-a-locale"), null);
  assert.equal(textDirection("en"), "ltr");
  assert.equal(textDirection("ar"), "rtl");
});

test("locale mutation accepts only bounded same-origin JSON with a supported locale", async () => {
  const request = (body, headers = {}) =>
    new Request("https://portal.wasalx.test/api/locale", {
      method: "POST",
      headers: {
        origin: "https://portal.wasalx.test",
        "content-type": "application/json",
        ...headers,
      },
      body,
    });

  assert.deepEqual(
    await parseLocaleRequest(request(JSON.stringify({ locale: "ar" })), "https://portal.wasalx.test"),
    { ok: true, locale: "ar" },
  );
  assert.deepEqual(
    await parseLocaleRequest(
      request(JSON.stringify({ locale: "ar" }), { origin: "https://attacker.test" }),
      "https://portal.wasalx.test",
    ),
    { ok: false, status: 403, code: "LOCALE_ORIGIN_INVALID" },
  );
  assert.equal(
    (await parseLocaleRequest(request("locale=ar", { "content-type": "text/plain" }))).status,
    415,
  );
  assert.equal(
    (await parseLocaleRequest(request('{"locale":"ar"}', { "content-type": "application/json-invalid" }))).status,
    415,
  );
  assert.equal((await parseLocaleRequest(request(JSON.stringify({ locale: "fr" })))).status, 400);
  assert.equal((await parseLocaleRequest(request("{"))).status, 400);
  assert.equal(
    (await parseLocaleRequest(request(JSON.stringify({ locale: "ar", pad: "x".repeat(1_100) })))).status,
    413,
  );
});

test("locale request admission cancels a chunked oversized body before reading the remainder", async () => {
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(600));
      if (pulls > 10) throw new Error("Locale admission read beyond its byte budget");
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const request = new Request("https://portal.wasalx.test/api/locale", {
    method: "POST",
    headers: { origin: "https://portal.wasalx.test", "content-type": "application/json" },
    body: stream,
    duplex: "half",
  });
  assert.deepEqual(await parseLocaleRequest(request), { ok: false, status: 413, code: "LOCALE_REQUEST_TOO_LARGE" });
  assert.equal(pulls, 2);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

test("avatar initials use only name parts that start with a letter or digit", () => {
  assert.equal(formatInitials("Sam · WasalX Support", "en"), "SW");
  assert.equal(formatInitials("سارة · دعم واصل", "ar"), "س");
  assert.equal(formatInitials("· الدمام · الشركاء", "en"), "د");
  assert.equal(formatInitials("هدى ناصر", "ar"), "هـ");
  assert.equal(formatInitials("— 2nd line team", "en"), "2L");
  assert.equal(formatInitials("· ·", "en"), "");
});

test("English and Arabic dictionaries have exact key parity", () => {
  const englishKeys = Object.keys(englishMessages).sort();
  const arabicKeys = Object.keys(arabicMessages).sort();
  assert.deepEqual(arabicKeys, englishKeys);
  assert.ok(englishKeys.length >= 60);
  for (const key of englishKeys) {
    assert.ok(englishMessages[key].trim(), `English message ${key} must not be empty`);
    assert.ok(arabicMessages[key].trim(), `Arabic message ${key} must not be empty`);
  }
});

test("product Arabic messages use Modern Standard Arabic, not colloquial words", () => {
  // Only marketing keeps the Saudi conversational voice (DESIGN.md, #750).
  const colloquial = ["مو", "وش", "شوف", "يشتغل", "ما ضبط", "اللي", "الحين", "شوي", "عشان", "قدرنا", "كذا", "هالدعوة", "انضمّيت", "قروبات", "إيميل", "الإيميل", "بالإيميل", "للإيميل", "إيميلك"];
  const pattern = new RegExp(`(?<![\\p{L}\\p{M}])(?:${colloquial.join("|")})(?![\\p{L}\\p{M}])`, "u");
  assert.ok(pattern.test("رابط الدعوة مو كامل،") && !pattern.test("موعد"));
  const offenders = Object.entries(arabicMessages)
    .filter(([key, text]) => !Object.hasOwn(arabicMarketingMessages, key) && pattern.test(text))
    .map(([key]) => key);
  assert.deepEqual(offenders, []);
});

test("typed translation interpolates values and Arabic exposes every plural category", () => {
  const translate = createTranslator({ greeting: "Hello, {name}." });
  assert.equal(translate("greeting", { name: "Maya" }), "Hello, Maya.");
  assert.deepEqual(
    [0, 1, 2, 3, 11, 100].map((count) => pluralCategory("ar", count)),
    ["zero", "one", "two", "few", "many", "other"],
  );
  assert.equal(
    translatePlural(
      "ar",
      2,
      {
        zero: "لا عناصر",
        one: "عنصر واحد",
        two: "عنصران",
        few: "{count} عناصر",
        many: "{count} عنصرا",
        other: "{count} عنصر",
      },
    ),
    "عنصران",
  );
});

test("native formatters use the Gregorian calendar and explicit localized digits", () => {
  const instant = "2026-01-15T12:00:00.000Z";
  const timeOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" };
  assert.equal(formatDateTime(instant, "en", timeOptions), "12:00");
  assert.equal(formatDateTime(instant, "ar", timeOptions), "١٢:٠٠");
  assert.equal(formatNumber(123_456, "en"), "123,456");
  assert.equal(formatNumber(123_456, "ar"), "١٢٣٬٤٥٦");
  assert.match(formatDuration(7_200, "en"), /2 hours/u);
  assert.match(formatDuration(7_200, "ar"), /ساعتان/u);
  assert.match(formatBytes(1_048_576, "en"), /1 MB/u);
  assert.equal(formatRelativeTime("2026-01-15T12:00:20.000Z", "en", instant), "now");
  assert.match(formatRelativeTime("2026-01-15T12:00:45.000Z", "en", instant), /in 45 seconds/u);
  assert.equal(formatPastRelativeTime("2026-01-15T12:00:45.000Z", "en", instant), "now");
  assert.equal(formatPastRelativeTime("2026-01-15T12:02:00.000Z", "en", instant), "now");
  assert.match(formatRelativeTime("2026-01-15T11:55:00.000Z", "ar", instant), /دقائق/u);
  assert.throws(() => formatDuration(-1, "en"), RangeError);
});

test("default timestamps use the user's time zone and explicit zones are honored", () => {
  const instant = "2026-01-15T12:00:00.000Z";
  const timeOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  const runtimeZone = process.env.TZ;
  // Node re-detects the default Intl zone when TZ changes, like a browser in that zone.
  process.env.TZ = "America/New_York";
  try {
    for (const [locale, newYork, utc, tokyo] of [["en", "07:00", "12:00", "21:00"], ["ar", "٠٧:٠٠", "١٢:٠٠", "٢١:٠٠"]]) {
      assert.equal(formatDateTime(instant, locale, timeOptions), newYork);
      assert.equal(formatDateTime(instant, locale, { ...timeOptions, timeZone: "UTC" }), utc);
      assert.equal(formatDateTime(instant, locale, { ...timeOptions, timeZone: "Asia/Tokyo" }), tokyo);
    }
  } finally {
    if (runtimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = runtimeZone;
  }
  assert.throws(() => formatDateTime(instant, "en", { timeZone: "not-a-time-zone" }), RangeError);
});

test("timestamps stay blank until the user's time zone is known", () => {
  const instant = "2026-01-15T12:00:00.000Z";
  const timeOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  setDisplayTimeZone(null);
  try {
    assert.equal(formatDateTime(instant, "en", timeOptions), "");
    assert.equal(formatDateTime(instant, "en", { ...timeOptions, timeZone: "UTC" }), "12:00");
    assert.throws(() => formatDateTime("not-a-date", "en"), RangeError);
    setDisplayTimeZone("America/New_York");
    assert.equal(formatDateTime(instant, "ar", timeOptions), "٠٧:٠٠");
  } finally {
    setDisplayTimeZone(undefined);
  }
});

test("app code formats dates and numbers through the shared formatter", async () => {
  const offenders = [];
  for (const file of await readdir(new URL("../app/", import.meta.url), { recursive: true })) {
    if (!/\.tsx?$/u.test(file)) continue;
    const source = await readFile(new URL(`../app/${file.replaceAll("\\", "/")}`, import.meta.url), "utf8");
    if (/\bnew\s+Intl\s*\.\s*(?:DateTime|Number)Format\s*\(/u.test(source)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], "use formatDateTime or formatNumber from lib/i18n/format so digits and the time zone follow the locale");
});

test("localized UI errors never expose raw provider messages", () => {
  const forbidden = localizedUiError("ar", {
    status: 403,
    message: "private provider credential zammad-secret",
  });
  assert.equal(forbidden.code, "FORBIDDEN");
  assert.match(forbidden.message, /صلاحية/u);
  assert.doesNotMatch(forbidden.message, /provider|zammad|secret/iu);

  const reauthentication = localizedUiError("en", {
    status: 403,
    code: "REAUTHENTICATION_REQUIRED",
  });
  assert.deepEqual(reauthentication, {
    code: "REAUTHENTICATION_REQUIRED",
    message: "Sign in again to continue.",
  });

  const unknown = localizedUiError("en", new Error("database host leaked"));
  assert.deepEqual(unknown, { code: "UNKNOWN", message: "Something went wrong. Try again." });
});

test("client UI error localization does not import the full product catalog", async () => {
  const source = await readFile(new URL("../lib/ui-error.ts", import.meta.url), "utf8");
  assert.match(source, /messages\/en\/errors\.ts/u);
  assert.match(source, /messages\/ar\/errors\.ts/u);
  assert.doesNotMatch(source, /messages\/index\.ts|getMessages/u);
});

test("locale endpoint is fail-closed and relative time advances only after hydration", async () => {
  const route = await readFile(new URL("../app/api/locale/route.ts", import.meta.url), "utf8");
  const switcher = await readFile(new URL("../app/LocaleSwitcher.tsx", import.meta.url), "utf8");
  const provider = await readFile(new URL("../app/I18nProvider.tsx", import.meta.url), "utf8");
  assert.match(route, /parseLocaleRequest\(\s*request\s*,?\s*\)/u);
  assert.match(route, /httpOnly:\s*true/u);
  assert.match(route, /sameSite:\s*"lax"/u);
  assert.match(route, /"cache-control":\s*"no-store"/u);
  assert.match(switcher, /credentials:\s*"same-origin"/u);
  assert.match(switcher, /window\s*\.location\s*\.reload\(\s*\)/u);
  assert.match(switcher, /wasalx:locale-focus/u);
  assert.match(switcher, /querySelector<HTMLButtonElement>\(\s*'\[aria-pressed="false"\]'\s*,?\s*\)\s*\?\.focus\(\s*\)/u);
  assert.doesNotMatch(switcher, /getMessages|translateMessage/u);
  assert.doesNotMatch(switcher, /<form/u);
  assert.match(switcher, /label:\s*string/u);
  assert.match(switcher, /errorMessage:\s*string/u);
  assert.match(provider, /useState\(\s*renderedAt\s*,?\s*\)/u);
  assert.match(provider, /useEffect\(\s*\(\s*\)\s*=>\s*\{/u);
  assert.match(provider, /setRelativeClock\(\s*Date\.now\(\s*\)\s*,?\s*\)/u);
  assert.match(provider, /window\.setInterval\(\s*update\s*,\s*60_000\s*,?\s*\)/u);
  assert.match(provider, /\bconst\s+RelativeClockContext\s*=\s*createContext<number\s*\|\s*null>\(\s*null\s*,?\s*\)/u);
  assert.match(provider, /<RelativeClockContext\.Provider\s+value=\{\s*relativeClock\s*\}\s*>/u);
  assert.match(provider, /\bexport\s+function\s+useRelativeClock\(\s*\)/u);
  assert.doesNotMatch(provider, /\brenderedAt\s*:\s*relativeClock\b/u);
  assert.match(provider, /\[\s*locale\s*,\s*t\s*,\s*timeZone\s*,?\s*\]/u);
  // Requests depend on the translator: it changes with the messages, never with the zone, or every screen loads twice.
  assert.match(provider, /useCallback<I18nContextValue\["t"\]>\(\s*\(key, values\) => translateMessage\(messages, key, values\),\s*\[messages\],?\s*\)/u);
});

test("the framework 404 is branded, localized, and safe", async () => {
  const source = await readFile(new URL("../app/not-found.tsx", import.meta.url), "utf8");
  assert.match(source, /common\.notFound\.title/u);
  // One line and one way out: the home of the surface the path belongs to, as a link that starts no sign-in early.
  assert.match(source, /<BoundaryHomeLink className="wx-button wx-button-primary">/u);
  const router = await readFile(new URL("../app/boundary-router.ts", import.meta.url), "utf8");
  assert.match(router, /surfaceHome = \{ tenant: "\/app", platform: "\/platform", public: "\/" \}/u);
  assert.match(router, /createElement\("a", \{ \.\.\.props, href \}\)/u);
  assert.match(source, /common\.actions\.goHome/u);
  assert.match(source, /\brobots\s*:\s*\{\s*index\s*:\s*false\s*,\s*follow\s*:\s*false\s*,?\s*\}/u);
  assert.doesNotMatch(source, /provider|zammad|waha|gows/iu);
});

test("operator catch boundaries localize transport and parser errors in both languages", () => {
  for (const locale of ["en", "ar"]) {
    const fallback = locale === "ar" ? "تعذّر إكمال الإجراء." : "The action could not be completed.";
    const network = operatorFailureMessage(new TypeError("Failed to fetch private.internal"), fallback, locale);
    assert.equal(network, localizedUiError(locale, new TypeError()).message);
    for (const error of [new SyntaxError("Unexpected token from private.internal"), new Error("private.internal token=secret"), { message: "private.internal" }]) {
      assert.equal(operatorFailureMessage(error, fallback, locale), fallback);
    }
    const forbidden = operatorFailureMessage({ code: "FORBIDDEN", message: "secret" }, fallback, locale);
    assert.equal(forbidden, localizedUiError(locale, { code: "FORBIDDEN" }).message);
    assert.doesNotMatch(network + forbidden, /private|secret|fetch/iu);
  }
});

test("explicit local validation and structured HTTP errors retain actionable translated feedback", async () => {
  for (const locale of ["en", "ar"]) {
    const validation = locale === "ar" ? "أدخل رقم هاتف صالحًا." : "Enter a valid phone number.";
    assert.equal(operatorFailureMessage(operatorLocalFailure(validation), "fallback", locale), validation);
    assert.equal(operatorFailureMessage(new Error(validation), "fallback", locale), "fallback");
    for (const [status, code] of [[403, "REAUTHENTICATION_REQUIRED"], [403, "FORBIDDEN"], [409, "CONFLICT"]]) {
      const response = new Response(JSON.stringify({ code, message: "private.internal secret" }), { status, headers: { "content-type": "application/json" } });
      const error = await operatorResponseFailure(response, "fallback", locale);
      assert.equal(error.code, code);
      assert.equal(operatorFailureMessage(error, "fallback", locale), localizedUiError(locale, { code }).message);
      assert.doesNotMatch(error.message, /private|secret/iu);
    }
  }
});
