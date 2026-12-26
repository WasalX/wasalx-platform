// A synthetic workspace for the help desk setup screens, answered at POST /api/inbox.
// Versioned rows, idempotent writes and receipts follow lib/{hours,saved-replies,tags,reports}-contract.ts.

/** The input field that names the record of each kind. */
const idKey = {
  HOURS: "hours_id",
  TARGET: "target_id",
  SAVED_REPLY: "reply_id",
  TAG: "tag_id",
  FIELD: "field_id",
};
const WEEK = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const week = (/** @type {(day: string) => [string, string][]} */ ranges) =>
  Object.fromEntries(
    WEEK.map((day) => [
      day,
      { active: ranges(day).length > 0, ranges: ranges(day) },
    ]),
  );

const samples = {
  en: {
    office: "Riyadh office",
    always: "Always open",
    holidays: ["Founding Day", "National Day"],
    targets: ["VIP", "Standard", "Email"],
    teams: ["Priority", "Email", "Billing"],
    replies: [
      ["In progress", "Your request is in progress."],
      ["Closed for today", "We answer from 8 AM."],
      ["Refund approved", "Your refund is approved."],
    ],
    tags: ["Request", "VIP", "Prices", "Billing", "Complaint"],
    fields: ["Reference number", "City", "Appointment date"],
    cities:
      "Riyadh Jeddah Dammam Mecca Medina Taif Tabuk Abha Hail Jizan Najran Buraidah Khobar Yanbu",
  },
  ar: {
    office: "مكتب الرياض",
    always: "مفتوح دائمًا",
    holidays: ["يوم التأسيس", "اليوم الوطني"],
    targets: ["مهم", "عادي", "البريد"],
    teams: ["الأولوية", "البريد", "الفواتير"],
    replies: [
      ["قيد التنفيذ", "طلبك قيد التنفيذ."],
      ["مغلق اليوم", "نرد من الساعة 8 صباحًا."],
      ["قُبل الاسترداد", "تمت الموافقة على الاسترداد."],
    ],
    tags: ["طلب", "مهم", "أسعار", "فواتير", "شكوى"],
    fields: ["الرقم المرجعي", "المدينة", "تاريخ الموعد"],
    cities:
      "الرياض جدة الدمام مكة المدينة الطائف تبوك أبها حائل جازان نجران بريدة الخبر ينبع",
  },
};

/**
 * `targetAlerts: false` answers like an add-on that cannot send them yet.
 * @param {{ canManage?: boolean, locale?: "en" | "ar", targetAlerts?: boolean }} [options]
 */
export function setupWorkspace({
  canManage = true,
  locale = "en",
  targetAlerts: withTargetAlerts = true,
} = {}) {
  const text = samples[locale];
  /** @type {Record<string, any[]>} */
  const rows = {
    HOURS: [
      {
        id: "1",
        name: text.office,
        timezone: "Asia/Riyadh",
        default: true,
        days: week((day) =>
          day === "fri" || day === "sat"
            ? []
            : [["08:00", day === "thu" ? "15:00" : "17:00"]],
        ),
        holidays: [
          { date: "2027-02-22", name: text.holidays[0] },
          { date: "2027-09-23", name: text.holidays[1] },
        ],
        used_by: 4,
        editable: true,
        version: "1",
      },
      {
        id: "2",
        name: text.always,
        timezone: "Asia/Riyadh",
        default: false,
        days: week(() => [["00:00", "23:59"]]),
        holidays: [],
        used_by: 0,
        editable: true,
        version: "1",
      },
    ],
    TARGET: [
      [10, 240, ["1"]],
      [30, 1440, []],
      [120, 2880, ["2"]],
    ].map(([first, close, teams], index) => ({
      id: String(index + 1),
      name: text.targets[index],
      hours_id: "1",
      hours_name: text.office,
      first_reply_minutes: first,
      update_minutes: null,
      close_minutes: close,
      team_ids: teams,
      used_by: 0,
      editable: true,
      version: "1",
    })),
    SAVED_REPLY: text.replies.map(([name, body], index) => ({
      id: String(index + 1),
      name,
      shortcut: index ? "" : "progress",
      body,
      language: null,
      team_ids: index === 2 ? ["3"] : [],
      active: true,
      version: "1",
    })),
    TAG: text.tags.map((name, index) => ({
      id: String(index + 1),
      name,
      used: index * 7,
      version: "1",
    })),
    FIELD: text.fields.map((name, index) => ({
      id: String(index + 1),
      name,
      type: ["text", "choice", "date"][index],
      choices: index === 1 ? text.cities.split(" ") : [],
      required: index === 0,
      active: true,
      version: "1",
    })),
  };
  const teams = text.teams.map((name, index) => ({
    id: String(index + 1),
    name,
    active: true,
  }));
  /** @type {any} */
  let rating = {
    enabled: true,
    question_en: "How did we do? Reply 1 to 5.",
    question_ar: "كيف كانت خدمتنا؟ أرسل رقمًا من 1 إلى 5.",
    delay_minutes: 60,
    team_ids: [],
    version: "1",
  };
  /** @type {any} */
  let targetAlerts = {
    warn_minutes: null,
    missed_team_id: null,
    version: "0",
  };
  /** @type {Map<string, any>} */
  const receipts = new Map();
  /** @type {{ operation: string, input: any }[]} */
  const writes = [];
  /** @type {("before" | "after" | { status: number, code?: string })[]} */
  const failures = [];
  /** @type {{ status: number, code?: string } | null} */
  let readFailure = null;
  let nextId = 100;
  const conflict = { status: 409, json: { code: "WORKSPACE_CONFLICT" } };
  const next = (/** @type {string} */ version) => String(Number(version) + 1);

  const apply = (/** @type {string} */ operation, /** @type {any} */ input) => {
    if (receipts.has(input.operation_id)) return conflict;
    const { operation_id, expected_version, ...values } = input;
    /** @type {any} */
    let result;
    if (operation === "RATING_SAVE") {
      if (expected_version !== rating.version) return conflict;
      rating = { ...values, version: next(rating.version) };
      result = { state: "APPLIED", version: rating.version };
    } else if (operation === "TARGET_ALERTS_SAVE") {
      if (expected_version !== targetAlerts.version) return conflict;
      targetAlerts = { ...values, version: next(targetAlerts.version) };
      result = { state: "APPLIED", version: targetAlerts.version };
    } else {
      const [, kind, verb] = /** @type {any} */ (
        /^(.+)_(CREATE|SAVE|DELETE)$/u.exec(operation)
      );
      const key = idKey[/** @type {keyof typeof idKey} */ (kind)];
      const { [key]: id, ...row } = values;
      const list = rows[kind];
      let current = list.find((item) => item.id === id);
      if (verb !== "CREATE" && current?.version !== expected_version)
        return conflict;
      if (kind === "TARGET" && verb !== "DELETE")
        row.hours_name = rows.HOURS.find(
          (item) => item.id === row.hours_id,
        )?.name;
      if (verb === "DELETE") {
        if (current.default || (kind !== "TAG" && current.used_by))
          return conflict;
        list.splice(list.indexOf(current), 1);
      } else {
        if (kind === "HOURS" && row.default)
          for (const item of list) item.default = false;
        if (verb === "CREATE") {
          current = {
            ...(kind === "HOURS" ? { default: false } : {}),
            ...(kind === "TAG" ? { used: 0 } : {}),
            ...(kind === "HOURS" || kind === "TARGET"
              ? { used_by: 0, editable: true }
              : {}),
            ...row,
            id: String(nextId++),
            version: "1",
          };
          list.push(current);
        } else Object.assign(current, row, { version: next(current.version) });
      }
      result = { state: "APPLIED", id: current.id, [key]: current.id };
    }
    receipts.set(operation_id, result);
    writes.push({ operation, input });
    return { status: 200, json: result };
  };

  const answer = (
    /** @type {string} */ operation,
    /** @type {any} */ input,
  ) => {
    if (/_(?:CREATE|SAVE|DELETE)$/u.test(operation))
      return canManage
        ? apply(operation, input)
        : { status: 403, json: { code: "FORBIDDEN" } };
    if (operation === "SETUP_RECEIPT") {
      if (!receipts.has(input.operation_id) && input.cancel_if_missing)
        receipts.set(input.operation_id, { state: "CANCELLED" });
      return {
        status: 200,
        json: receipts.get(input.operation_id) ?? { state: "UNKNOWN" },
      };
    }
    if (readFailure)
      return { status: readFailure.status, json: { code: readFailure.code } };
    if (operation === "TEAM_LIST")
      return { status: 200, json: { items: teams, next_cursor: null } };
    if (operation === "RATING_SHOW")
      return { status: 200, json: { ...rating, can_manage: canManage } };
    if (operation === "TARGET_ALERTS_SHOW")
      return withTargetAlerts
        ? {
            status: 200,
            json: {
              ...targetAlerts,
              missed_team_name:
                teams.find((team) => team.id === targetAlerts.missed_team_id)
                  ?.name ?? null,
              can_manage: canManage,
            },
          }
        : { status: 400, json: { code: "INVALID_WORKSPACE_REQUEST" } };
    const list = rows[operation.replace(/_LIST$/u, "")];
    if (!list) return { status: 404, json: { code: "OPERATION_NOT_FOUND" } };
    const query = (input.query ?? "").toLowerCase();
    return {
      status: 200,
      json: {
        items: list.filter((row) =>
          `${row.name} ${row.shortcut ?? ""}`.toLowerCase().includes(query),
        ),
        next_cursor: null,
        can_manage: canManage,
        ...(operation === "HOURS_LIST"
          ? { timezones: ["Asia/Dubai", "Asia/Riyadh", "Europe/London"] }
          : {}),
      },
    };
  };

  return {
    rows,
    writes,
    /** Someone else saves the record first. */
    changeElsewhere(
      /** @type {string} */ kind,
      /** @type {string} */ id,
      /** @type {Record<string, unknown>} */ values,
    ) {
      if (kind === "RATING")
        rating = { ...rating, ...values, version: next(rating.version) };
      else if (kind === "TARGET_ALERTS")
        targetAlerts = {
          ...targetAlerts,
          ...values,
          version: next(targetAlerts.version),
        };
      else {
        const row = rows[kind].find((item) => item.id === id);
        Object.assign(row, values, { version: next(row.version) });
      }
    },
    /**
     * The next write: "before" never arrives, "after" is saved but its answer is lost, or a refusal.
     * @param {"before" | "after" | { status: number, code?: string }} failure
     */
    failNextWrite: (failure) => void failures.push(failure),
    /** @param {{ status: number, code?: string } | null} failure */
    failReads: (failure) => void (readFailure = failure),
    /** @param {import("@playwright/test").Route} route */
    async route(route) {
      const { operation, input } = route.request().postDataJSON();
      const write = /_(?:CREATE|SAVE|DELETE)$/u.test(operation);
      const failure =
        write && operation !== "AVAILABILITY_SAVE"
          ? failures.shift()
          : undefined;
      if (failure === "before") return route.abort("failed");
      if (typeof failure === "object")
        return route.fulfill({
          status: failure.status,
          json: { code: failure.code },
        });
      const result = answer(operation, input);
      return failure === "after"
        ? route.abort("failed")
        : route.fulfill(result);
    },
  };
}
