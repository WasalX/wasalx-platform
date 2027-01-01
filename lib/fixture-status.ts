// Only the fixture reset endpoint can select these synthetic, clock-controlled records.
const at = "2026-12-25T07:00:00Z";
const later = "2026-12-25T08:00:00Z";
const record = {
  id: "10000000-0000-4000-8000-000000000001",
  version: 1,
  updatedAt: at,
};
const name = { en: "File delivery", ar: "تسليم الملفات" };
const title = { en: "Delayed files", ar: "تأخر الملفات" };
const body = { en: "Checking delivery", ar: "جارٍ فحص التسليم" };

function scenario(phase: "outage" | "monitoring" | "recovered") {
  const recovered = phase === "recovered";
  return {
    now: new Date(at),
    probes: {
      signIn: async () => true,
      controlApi: async () => ({
        workspace: "operational",
        messaging: "operational",
        components: [
          {
            ...record,
            key: "files",
            position: 0,
            name,
            description: name,
            state: phase === "outage" ? "OUTAGE" : "OPERATIONAL",
          },
        ],
        incidents: [
          {
            ...record,
            componentKey: "files",
            title,
            body,
            startedAt: at,
            state: recovered
              ? "RESOLVED"
              : phase === "outage"
                ? "IDENTIFIED"
                : "MONITORING",
            resolvedAt: recovered ? at : null,
          },
        ],
        maintenance: [
          {
            ...record,
            title: { en: "Scheduled update", ar: "تحديث مجدول" },
            body: name,
            startsAt: later,
            endsAt: "2026-12-25T09:00:00Z",
            timeZone: "UTC",
          },
        ],
        notices: [],
      }),
    },
  };
}

export let fixtureStatus: ReturnType<typeof scenario> | undefined;

export function resetFixtureStatus(phase: unknown) {
  fixtureStatus =
    phase === "outage" || phase === "monitoring" || phase === "recovered"
      ? scenario(phase)
      : undefined;
}
