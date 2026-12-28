"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { formatDateTime } from "../../../lib/i18n/format.ts";
import { platformRequest } from "../../../lib/platform-client";
import {
  COMPANY_DETAIL_NAMES,
  COMPANY_DETAILS,
  companyDetailKeys,
  isCalendarDate,
  LEGAL_TEXT_LIMIT,
  legalSections,
  missingCompanyDetails,
  parseCompanyDetails,
  parseLegalText,
  PUBLIC_SITE_KINDS,
  type CompanyDetail,
  type CompanyDetails,
  type LegalKind,
  type LegalText,
  type LegalTextProblem,
  type PublicSiteKind,
  type PublicSiteLocale,
} from "../../../packages/core/src/public-site.ts";
import { busyButton, Button } from "../../design-system/primitives";
import { useI18n } from "../../I18nProvider";
import { ContentSections } from "../../public-pages/ContentSections";
import { NativeDateField } from "../../tenant-ui";
import styles from "./public-site.module.css";

type Content = Record<string, string>;
type Version = {
  version: number;
  content: Content;
  effectiveFrom: string | null;
};
type Versions = Partial<Record<PublicSiteKind, Version>>;
type Site = { live: Versions; latest: Versions };
type History = {
  items: { version: number; effectiveFrom: string | null; savedAt: string }[];
  nextCursor: number | null;
};
type Request = <T>(path: string, body?: unknown) => Promise<T>;
type Save = (
  kind: PublicSiteKind,
  content: Content,
  effectiveFrom?: string,
) => void;
type FormProps = {
  busy: boolean;
  latest: Version | undefined;
  onDirty: (kind: PublicSiteKind, dirty: boolean) => void;
  request: Request;
  save: Save;
};

const same = (left: Content, right: Content) =>
  [...Object.keys(left), ...Object.keys(right)].every(
    (key) => (left[key] ?? "") === (right[key] ?? ""),
  );
const DATE = { dateStyle: "long", timeZone: "UTC" } as const;

function focusFirstInvalid(form: HTMLFormElement | null) {
  // The invalid state is on the page only after the next render.
  requestAnimationFrame(() =>
    form?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
  );
}

export function PublicSiteEditor({
  csrfToken,
  defaults,
}: {
  csrfToken: string;
  defaults: Record<LegalKind, LegalText>;
}) {
  const { t } = useI18n();
  const [kind, setKind] = useState<PublicSiteKind>("company");
  const [site, setSite] = useState<Site>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState<Partial<Record<PublicSiteKind, boolean>>>(
    {},
  );
  const [notice, setNotice] = useState<{
    kind: PublicSiteKind;
    text: string;
    failure?: "conflict" | "failed";
  }>();
  const request = useMemo<Request>(
    () => (path, body) =>
      platformRequest(
        { csrfToken },
        path,
        body === undefined ? {} : { method: "POST", body },
      ),
    [csrfToken],
  );
  const load = useCallback(
    () => request<Site>("public-site").then(setSite),
    [request],
  );

  useEffect(() => {
    load().catch(() => setFailed(true));
  }, [load]);

  const unsaved = Object.values(dirty).some(Boolean);
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  const onDirty = useCallback(
    (changed: PublicSiteKind, value: boolean) =>
      setDirty((current) =>
        Boolean(current[changed]) === value
          ? current
          : { ...current, [changed]: value },
      ),
    [],
  );

  async function reload() {
    setFailed(false);
    setBusy(true);
    try {
      await load();
      setNotice(undefined);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  async function save(
    changed: PublicSiteKind,
    content: Content,
    effectiveFrom?: string,
  ) {
    setBusy(true);
    setNotice(undefined);
    try {
      const { version } = await request<{ version: number }>(
        `public-site/${changed}`,
        {
          expectedVersion: site?.latest[changed]?.version ?? 0,
          content,
          ...(effectiveFrom ? { effectiveFrom } : {}),
        },
      );
      const saved = {
        version,
        content,
        effectiveFrom: effectiveFrom ?? null,
      };
      const live =
        !effectiveFrom ||
        effectiveFrom <= new Date().toISOString().slice(0, 10);
      setSite(
        (current) =>
          current && {
            latest: { ...current.latest, [changed]: saved },
            live: live ? { ...current.live, [changed]: saved } : current.live,
          },
      );
      setNotice({ kind: changed, text: t("public.site.saved", { version }) });
    } catch (error) {
      const conflict =
        error instanceof Error && "status" in error && error.status === 409;
      setNotice({
        kind: changed,
        text: t(conflict ? "public.site.conflict" : "public.site.saveFailed"),
        failure: conflict ? "conflict" : "failed",
      });
    } finally {
      setBusy(false);
    }
  }

  const company = site?.latest.company?.content ?? {};
  const missing = missingCompanyDetails(company);
  const form = (name: PublicSiteKind): FormProps => ({
    busy,
    latest: site?.latest[name],
    onDirty,
    request,
    save: (...values) => void save(...values),
  });

  return (
    <div className={styles.content}>
      <a href="/platform">{t("public.queue.back")}</a>
      <h1>{t("public.site.title")}</h1>
      <p>{t("public.site.description")}</p>
      {failed ? (
        <p className={styles.failure} role="alert">
          {t("public.queue.failed")}{" "}
          <Button disabled={busy} onClick={() => void reload()}>
            {t("public.queue.retry")}
          </Button>
        </p>
      ) : null}
      {!site ? (
        failed ? null : (
          <p role="status">{t("public.queue.loading")}</p>
        )
      ) : (
        <>
          <MissingDetails missing={missing} />
          <div
            className={styles.views}
            role="group"
            aria-label={t("public.site.choose")}
          >
            {PUBLIC_SITE_KINDS.map((option) => (
              <Button
                key={option}
                aria-pressed={kind === option}
                onClick={() => setKind(option)}
              >
                {t(`public.site.${option}`)}
              </Button>
            ))}
          </div>
          {/* Every form stays mounted, so switching between them keeps what was typed. */}
          {PUBLIC_SITE_KINDS.map((name) => {
            const version = site.latest[name]?.version ?? 0;
            return (
              <section
                key={name}
                className={styles.panel}
                aria-labelledby={`public-site-${name}`}
                hidden={kind !== name}
              >
                <h2 id={`public-site-${name}`}>{t(`public.site.${name}`)}</h2>
                {name === "company" ? (
                  <p>{t("public.site.companyNote")}</p>
                ) : (
                  <LegalState
                    live={site.live[name]}
                    latest={site.latest[name]}
                  />
                )}
                {name === "company" ? (
                  <CompanyForm key={version} {...form(name)} />
                ) : (
                  <LegalForm
                    key={version}
                    {...form(name)}
                    kind={name}
                    initial={defaults[name]}
                    details={company}
                    shown={kind === name}
                  />
                )}
                {notice?.kind === name && (notice.failure || !dirty[name]) ? (
                  <div
                    className={notice.failure ? styles.failure : styles.success}
                    role={notice.failure ? "alert" : "status"}
                  >
                    {notice.text}{" "}
                    {notice.failure === "conflict" ? (
                      <Button disabled={busy} onClick={() => void reload()}>
                        {t("public.site.loadLatest")}
                      </Button>
                    ) : null}
                  </div>
                ) : dirty[name] ? (
                  <p>{t("public.site.unsaved")}</p>
                ) : null}
              </section>
            );
          })}
        </>
      )}
    </div>
  );
}

function MissingDetails({ missing }: { missing: string[] }) {
  const { t, locale } = useI18n();
  if (!missing.length) return <p>{t("public.site.complete")}</p>;
  // A detail that is missing in both languages is named once.
  const names = COMPANY_DETAIL_NAMES.flatMap((name) => {
    const keys = companyDetailKeys(name);
    const empty = keys.filter((key) => missing.includes(key));
    return empty.length === keys.length
      ? [t(`public.site.detail.${name}`)]
      : empty.map((key) => detailLabel(t, name, key));
  });
  return (
    <div className={styles.missing} role="note">
      <strong>
        {t("public.site.missing", {
          names: new Intl.ListFormat(locale).format(names),
        })}
      </strong>
      <p>{t("public.site.missingDetail")}</p>
    </div>
  );
}

function detailLabel(
  t: ReturnType<typeof useI18n>["t"],
  name: CompanyDetail,
  key: string,
) {
  const label = t(`public.site.detail.${name}`);
  return key === name
    ? label
    : t(`public.site.localized.${key.endsWith(".ar") ? "ar" : "en"}`, {
        name: label,
      });
}

function LegalState({
  live,
  latest,
}: {
  live: Version | undefined;
  latest: Version | undefined;
}) {
  const { t, locale } = useI18n();
  const date = (version: Version) =>
    formatDateTime(version.effectiveFrom!, locale, DATE);
  return (
    <>
      <p>
        {live
          ? t("public.site.live.version", {
              version: live.version,
              date: date(live),
            })
          : t("public.site.live.default")}
      </p>
      {latest && latest.version !== live?.version ? (
        <p>
          {t("public.site.scheduled", {
            version: latest.version,
            date: date(latest),
          })}
        </p>
      ) : null}
    </>
  );
}

function Field({
  id,
  label,
  help,
  error,
  children,
}: {
  id: string;
  label: string;
  help?: string;
  error?: string;
  children: (props: {
    id: string;
    "aria-invalid": true | undefined;
    "aria-describedby": string | undefined;
  }) => ReactNode;
}) {
  const described = [error && `${id}-error`, help && `${id}-help`]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        "aria-invalid": error ? true : undefined,
        "aria-describedby": described || undefined,
      })}
      {error ? (
        <span className="field-error" id={`${id}-error`}>
          {error}
        </span>
      ) : null}
      {help ? <small id={`${id}-help`}>{help}</small> : null}
    </div>
  );
}

function CompanyForm({ busy, latest, onDirty, request, save }: FormProps) {
  const { t } = useI18n();
  const form = useRef<HTMLFormElement>(null);
  const [saved] = useState<CompanyDetails>(latest?.content ?? {});
  const [values, setValues] = useState<CompanyDetails>(saved);
  const [invalid, setInvalid] = useState<readonly string[]>([]);
  const dirty = !same(values, saved);
  useEffect(() => onDirty("company", dirty), [dirty, onDirty]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = parseCompanyDetails(values);
    setInvalid(parsed.ok ? [] : parsed.invalid);
    if (parsed.ok) save("company", parsed.content);
    else focusFirstInvalid(form.current);
  }

  const input = (name: CompanyDetail, key: string) => {
    const { kind, max } = COMPANY_DETAILS[name];
    const error = !invalid.includes(key)
      ? undefined
      : t(
          kind === "email"
            ? "public.site.invalid.contactEmail"
            : kind === "days"
              ? "public.site.invalid.days"
              : "public.site.invalid.detail",
        );
    const change = (value: string) =>
      setValues((current) => ({ ...current, [key]: value }));
    return (
      <Field
        key={key}
        id={`detail-${key.replace(".", "-")}`}
        label={detailLabel(t, name, key)}
        error={error}
        help={
          name === "contactEmail"
            ? t("public.site.contactEmailHelp")
            : undefined
        }
      >
        {(props) =>
          kind === "language" ? (
            <select
              {...props}
              value={values[key] ?? ""}
              onChange={(event) => change(event.currentTarget.value)}
            >
              <option value="">{t("public.site.notSet")}</option>
              <option value="en">{t("public.site.language.en")}</option>
              <option value="ar">{t("public.site.language.ar")}</option>
            </select>
          ) : (
            <input
              {...props}
              type={kind === "email" ? "email" : "text"}
              inputMode={kind === "days" ? "numeric" : undefined}
              dir={
                kind !== "text"
                  ? "ltr"
                  : key.endsWith(".ar")
                    ? "rtl"
                    : key.endsWith(".en")
                      ? "ltr"
                      : "auto"
              }
              lang={
                key.endsWith(".ar")
                  ? "ar"
                  : key.endsWith(".en")
                    ? "en"
                    : undefined
              }
              maxLength={max}
              autoComplete="off"
              value={values[key] ?? ""}
              onChange={(event) => change(event.currentTarget.value)}
            />
          )
        }
      </Field>
    );
  };

  return (
    <>
      <form className={styles.form} ref={form} onSubmit={submit} noValidate>
        {COMPANY_DETAIL_NAMES.flatMap((name) =>
          companyDetailKeys(name).map((key) => input(name, key)),
        )}
        <Button type="submit" variant="primary" disabled={busy}>
          {t(busy ? "public.site.saving" : "public.site.save")}
        </Button>
      </form>
      <VersionHistory kind="company" request={request} onUse={setValues} />
    </>
  );
}

function LegalForm({
  busy,
  kind,
  initial,
  latest,
  details,
  shown,
  onDirty,
  request,
  save,
}: FormProps & {
  kind: LegalKind;
  initial: LegalText;
  details: CompanyDetails;
  shown: boolean;
}) {
  const { t } = useI18n();
  const form = useRef<HTMLFormElement>(null);
  const [today] = useState(() => new Date().toISOString().slice(0, 10));
  const [saved] = useState(() => (latest?.content ?? initial) as LegalText);
  const [firstDate] = useState(() =>
    latest?.effectiveFrom && latest.effectiveFrom > today
      ? latest.effectiveFrom
      : today,
  );
  const [text, setText] = useState(saved);
  const [effectiveFrom, setEffectiveFrom] = useState(firstDate);
  const [problems, setProblems] = useState<
    Partial<Record<PublicSiteLocale, LegalTextProblem>>
  >({});
  const [dateInvalid, setDateInvalid] = useState(false);
  const [preview, setPreview] = useState<PublicSiteLocale>();
  const dirty = !same(text, saved) || effectiveFrom !== firstDate;
  useEffect(() => onDirty(kind, dirty), [dirty, kind, onDirty]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = parseLegalText(text);
    // Read the clock again, because the page may have been open since yesterday.
    const badDate =
      !isCalendarDate(effectiveFrom) ||
      effectiveFrom < new Date().toISOString().slice(0, 10);
    setProblems(parsed.ok ? {} : parsed.problems);
    setDateInvalid(badDate);
    if (parsed.ok && !badDate) save(kind, parsed.content, effectiveFrom);
    else focusFirstInvalid(form.current);
  }

  const problemText = (problem: LegalTextProblem | undefined) =>
    problem === undefined
      ? undefined
      : problem === "tooLong"
        ? t("public.site.invalid.tooLong", { limit: LEGAL_TEXT_LIMIT })
        : t(
            problem === "detail"
              ? "public.site.invalid.detailCode"
              : `public.site.invalid.${problem}`,
          );

  return (
    <>
      <form className={styles.form} ref={form} onSubmit={submit} noValidate>
        <p className={styles.wide}>
          {t("public.site.format", { example: "{legalName}" })}
        </p>
        <details className={styles.wide}>
          <summary>{t("public.site.codes")}</summary>
          <dl className={styles.codes}>
            {COMPANY_DETAIL_NAMES.map((name) => (
              <div key={name}>
                <dt>
                  <code dir="ltr">{`{${name}}`}</code>
                </dt>
                <dd>{t(`public.site.detail.${name}`)}</dd>
              </div>
            ))}
          </dl>
        </details>
        {(["en", "ar"] as const).map((language) => (
          <Field
            key={language}
            id={`${kind}-${language}`}
            label={t(
              language === "en" ? "public.site.english" : "public.site.arabic",
            )}
            error={problemText(problems[language])}
          >
            {(props) => (
              <textarea
                {...props}
                rows={18}
                lang={language}
                dir={language === "ar" ? "rtl" : "ltr"}
                spellCheck
                value={text[language]}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setText((current) => ({ ...current, [language]: value }));
                }}
              />
            )}
          </Field>
        ))}
        <div className={styles.field}>
          <NativeDateField
            type="date"
            label={t("public.site.effective")}
            help={t(
              dateInvalid
                ? "public.site.invalid.effective"
                : "public.site.effectiveHelp",
            )}
            aria-invalid={dateInvalid || undefined}
            min={today}
            value={effectiveFrom}
            onChange={(event) => setEffectiveFrom(event.currentTarget.value)}
          />
        </div>
        <Button type="submit" variant="primary" disabled={busy}>
          {t(busy ? "public.site.saving" : "public.site.save")}
        </Button>
      </form>
      <div
        className={styles.views}
        role="group"
        aria-label={t("public.site.preview")}
      >
        <span>{t("public.site.preview")}</span>
        {(["en", "ar"] as const).map((language) => (
          <Button
            key={language}
            aria-pressed={preview === language}
            onClick={() =>
              setPreview(preview === language ? undefined : language)
            }
          >
            {t(`public.site.language.${language}`)}
          </Button>
        ))}
      </div>
      {preview && shown ? (
        <div
          className={styles.preview}
          lang={preview}
          dir={preview === "ar" ? "rtl" : "ltr"}
        >
          <ContentSections
            sections={legalSections(text[preview], preview, details)}
            contents={t("public.legal.contents")}
          />
        </div>
      ) : null}
      <VersionHistory
        kind={kind}
        request={request}
        initial={initial}
        onUse={(content) => setText(content as LegalText)}
      />
    </>
  );
}

function VersionHistory({
  kind,
  initial,
  request,
  onUse,
}: {
  kind: PublicSiteKind;
  initial?: Content;
  request: Request;
  onUse: (content: Content) => void;
}) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<History>();
  const [notice, setNotice] = useState<"failed" | "loaded">();
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setNotice(undefined);
    try {
      await work();
    } catch {
      setNotice("failed");
    } finally {
      setBusy(false);
    }
  }
  const load = (cursor?: number) =>
    run(async () => {
      const next = await request<History>(
        `public-site/${kind}/history${cursor ? `?cursor=${cursor}` : ""}`,
      );
      setHistory((current) => ({
        ...next,
        items: [...(cursor ? (current?.items ?? []) : []), ...next.items],
      }));
    });
  const put = (content: Content) => {
    onUse(content);
    setNotice("loaded");
  };

  return (
    <div className={styles.history}>
      <Button
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          if (!open) void load();
        }}
      >
        {t("public.site.history")}
      </Button>
      {open ? (
        <>
          {history?.items.length ? (
            <ul>
              {history.items.map((item) => (
                <li key={item.version}>
                  <strong>
                    {t("public.site.version", { version: item.version })}
                  </strong>
                  <span>
                    {t("public.site.savedAt", {
                      time: formatDateTime(item.savedAt, locale, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      }),
                    })}
                  </span>
                  {item.effectiveFrom ? (
                    <span>
                      {t("public.site.starts", {
                        date: formatDateTime(item.effectiveFrom, locale, DATE),
                      })}
                    </span>
                  ) : null}
                  <Button
                    disabled={busy}
                    {...busyButton(busy)}
                    aria-label={t("public.site.useFor", {
                      version: item.version,
                    })}
                    onClick={() =>
                      void run(async () =>
                        put(
                          (
                            await request<Version>(
                              `public-site/${kind}/versions/${item.version}`,
                            )
                          ).content,
                        ),
                      )
                    }
                  >
                    {t("public.site.use")}
                  </Button>
                </li>
              ))}
            </ul>
          ) : history ? (
            <p>{t("public.site.historyEmpty")}</p>
          ) : busy ? (
            <p role="status">{t("public.queue.loading")}</p>
          ) : null}
          <div className={styles.views}>
            {history?.nextCursor ? (
              <Button
                disabled={busy}
                {...busyButton(busy)}
                onClick={() => void load(history.nextCursor!)}
              >
                {t("public.queue.more")}
              </Button>
            ) : null}
            {initial ? (
              <Button onClick={() => put(initial)}>
                {t("public.site.useDefault")}
              </Button>
            ) : null}
          </div>
          {notice ? (
            <p
              className={notice === "failed" ? styles.failure : styles.success}
              role={notice === "failed" ? "alert" : "status"}
            >
              {t(
                notice === "failed"
                  ? "public.queue.failed"
                  : "public.site.loaded",
              )}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
