"use client";

import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatNumber } from "../lib/i18n/format.ts";
import { localeMetadata, supportedLocales } from "../lib/i18n/locales.ts";
import {
  confirmUnsavedNavigation,
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import { workspaceContactEmailValid } from "../packages/core/src/workspace-profile.ts";
import { Card, SectionHead, Tag } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { PageActions } from "./PageActions";
import { GroupHistoryDefaults, PrivacySettings } from "./settings/Privacy";
import { Fact, SwitchRow, formatMinutes } from "./settings/parts";
import styles from "./settings/Settings.module.css";
import { WorkspaceLogo } from "./settings/WorkspaceLogo";
import { apiError, ReauthenticateLink, RelativeTime } from "./tenant-ui";
import {
  isCurrentUrlView,
  readUrlEnumParam,
  readWindowSearch,
} from "./url-view-state";
import { useVisibleRefresh } from "./use-visible-refresh";

export { PrivacyHoldDialog, PrivacyRequestDialog } from "./settings/Privacy";

type WorkspaceSettings = {
  id: string;
  name: string;
  slug: string;
  accent_color: string;
  default_theme: "LIGHT" | "DARK" | "SYSTEM";
  group_disclosure_enabled: boolean;
  group_disclosure_message: string;
  sso_enforcement_state: "DISABLED" | "REQUESTED" | "ACTIVE";
  sso_provider_name: string | null;
  sso_issuer: string | null;
  sso_email_domains: string[];
  mfa_required_roles: string[];
  session_timeout_minutes: number;
  privileged_reauth_minutes: number;
  support_access_requires_approval: boolean;
  security_policy_state: "REQUESTED" | "ACTIVE";
  policy_verified_at: string | null;
  default_locale: "en" | "ar" | null;
  time_zone: string | null;
  contact_email: string | null;
  /** The help desk has not yet taken the saved time zone. */
  help_desk_time_zone_pending?: boolean;
  logo_sha256?: string | null;
  version: number;
  updated_at: string;
};

type SettingsSection = "general" | "security" | "privacy" | "mailboxes";
/** Links from before sections were merged. */
const MERGED_SECTIONS: Readonly<Record<string, SettingsSection>> = {
  identity: "security",
  groupHistory: "privacy",
};
const ROLES = [
  "tenant_owner",
  "tenant_admin",
  "supervisor",
  "agent",
  "auditor",
] as const;
const SESSION_MINUTES = [15, 30, 60, 120, 240, 480, 720, 1440];
const REAUTH_MINUTES = [5, 10, 15, 30, 60, 120];
const withCurrent = (choices: number[], current: string) =>
  [...new Set([...choices, Number(current)])].sort((a, b) => a - b);

const timeZoneChoices = (current: string) =>
  [
    ...new Set([
      "UTC",
      ...Intl.supportedValuesOf("timeZone"),
      ...(current ? [current] : []),
    ]),
  ].sort();

type WorkspaceForm = {
  name: string;
  slug: string;
  accentColor: string;
  defaultTheme: "LIGHT" | "DARK" | "SYSTEM";
  groupDisclosureEnabled: boolean;
  groupDisclosureMessage: string;
  ssoEnforcementRequested: boolean;
  ssoProviderName: string;
  ssoIssuer: string;
  ssoEmailDomains: string;
  mfaRequiredRoles: string[];
  sessionTimeoutMinutes: string;
  privilegedReauthMinutes: string;
  supportAccessRequiresApproval: boolean;
  /** Empty follows each person's browser. */
  defaultLocale: string;
  timeZone: string;
  contactEmail: string;
};

function workspaceForm(settings: WorkspaceSettings): WorkspaceForm {
  return {
    name: settings.name,
    slug: settings.slug,
    accentColor: settings.accent_color,
    defaultTheme: settings.default_theme,
    groupDisclosureEnabled: settings.group_disclosure_enabled,
    groupDisclosureMessage: settings.group_disclosure_message,
    ssoEnforcementRequested: settings.sso_enforcement_state !== "DISABLED",
    ssoProviderName: settings.sso_provider_name ?? "",
    ssoIssuer: settings.sso_issuer ?? "",
    ssoEmailDomains: settings.sso_email_domains.join(", "),
    mfaRequiredRoles: settings.mfa_required_roles,
    sessionTimeoutMinutes: String(settings.session_timeout_minutes),
    privilegedReauthMinutes: String(settings.privileged_reauth_minutes),
    supportAccessRequiresApproval: settings.support_access_requires_approval,
    defaultLocale: settings.default_locale ?? "",
    timeZone: settings.time_zone ?? "",
    contactEmail: settings.contact_email ?? "",
  };
}

export function Settings({
  recoveryScope,
  editable,
  role,
  isPrivateDemo,
  isFixturePreview,
  mutationHeaders,
  mailboxAdministration,
  saved,
}: {
  recoveryScope: string;
  editable: boolean;
  role: string;
  isPrivateDemo: boolean;
  isFixturePreview: boolean;
  mutationHeaders: Record<string, string>;
  mailboxAdministration?: ReactNode;
  /** The workspace changed, so the shell shows its new name, color and time zone. */
  saved?: () => void;
}) {
  const { locale, t } = useI18n();
  const canReadPrivacy =
    role === "tenant_owner" || role === "tenant_admin" || role === "auditor";
  const canManageMailboxes =
    editable && !isPrivateDemo && Boolean(mailboxAdministration);
  const [section, setSection] = useState<SettingsSection>(
    isPrivateDemo ? "privacy" : "general",
  );
  const [settings, setSettings] = useState<WorkspaceSettings | null>(null);
  const [form, setForm] = useState<WorkspaceForm | null>(null);
  const [savedForm, setSavedForm] = useState<WorkspaceForm | null>(null);
  const savedFormRef = useRef<WorkspaceForm | null>(null);
  useLayoutEffect(() => {
    savedFormRef.current = savedForm;
  }, [savedForm]);
  const [loading, setLoading] = useState(!isPrivateDemo);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [chooseRoles, setChooseRoles] = useState(false);
  const settingsSections = useMemo<SettingsSection[]>(
    () => [
      "general",
      "security",
      ...(canReadPrivacy ? (["privacy"] as const) : []),
      ...(canManageMailboxes ? (["mailboxes"] as const) : []),
    ],
    [canManageMailboxes, canReadPrivacy],
  );
  const activeSection: SettingsSection = isPrivateDemo
    ? "privacy"
    : settingsSections.includes(section)
      ? section
      : "general";
  useEffect(() => {
    let active = true;
    const openFromUrl = (leaving: boolean) => {
      if (!active) return;
      const search = readWindowSearch();
      if (!isCurrentUrlView(search, "settings")) return;
      const params = new URLSearchParams(search);
      const tab = params.get("tab");
      if (tab && Object.hasOwn(MERGED_SECTIONS, tab))
        params.set("tab", MERGED_SECTIONS[tab]!);
      const next = isPrivateDemo
        ? "privacy"
        : readUrlEnumParam(params, "tab", settingsSections, "general");
      setSection(next);
      if (leaving && savedFormRef.current) {
        setForm(savedFormRef.current);
        setChooseRoles(false);
        setError(null);
        setNotice(null);
      }
    };
    queueMicrotask(() => openFromUrl(false));
    const onUrlChange = () => openFromUrl(true);
    window.addEventListener("popstate", onUrlChange);
    window.addEventListener("wasalx:settings-tab", onUrlChange);
    return () => {
      active = false;
      window.removeEventListener("popstate", onUrlChange);
      window.removeEventListener("wasalx:settings-tab", onUrlChange);
    };
  }, [isPrivateDemo, settingsSections]);

  const load = useCallback(
    async (background = false, signal?: AbortSignal) => {
      if (isPrivateDemo) return;
      if (!background) setLoading(true);
      setError(null);
      try {
        const response = await fetch("/api/settings", {
          cache: "no-store",
          signal,
        });
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const next = (await response.json()) as WorkspaceSettings;
        const nextForm = workspaceForm(next);
        setSettings(next);
        setForm(nextForm);
        setSavedForm(nextForm);
      } catch (loadError) {
        if (
          loadError instanceof DOMException &&
          loadError.name === "AbortError"
        )
          return;
        setError(
          operatorFailureMessage(loadError, t("tenant.settings.errors.load")),
        );
      } finally {
        if (!background) setLoading(false);
      }
    },
    [isPrivateDemo, t],
  );

  useEffect(() => {
    if (isPrivateDemo) return;
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [isPrivateDemo, load]);
  const dirty = Boolean(
    form && savedForm && JSON.stringify(form) !== JSON.stringify(savedForm),
  );
  useVisibleRefresh(
    (signal) => load(true, signal),
    !isPrivateDemo && !dirty && !saving,
  );
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const update = <K extends keyof WorkspaceForm>(
    key: K,
    value: WorkspaceForm[K],
  ) => {
    setForm((current) => (current ? { ...current, [key]: value } : current));
    setError(null);
    setNotice(null);
  };
  const blockers: string[] = [];
  if (form) {
    if (form.name.trim().length < 2)
      blockers.push(t("tenant.settings.validation.name"));
    if (
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(form.slug) ||
      form.slug.includes("--")
    )
      blockers.push(t("tenant.settings.validation.slug"));
    if (
      form.contactEmail.trim() &&
      !workspaceContactEmailValid(form.contactEmail)
    )
      blockers.push(t("tenant.settings.validation.contactEmail"));
    if (!/^#[0-9a-f]{6}$/iu.test(form.accentColor))
      blockers.push(t("tenant.settings.validation.accent"));
    if (!form.groupDisclosureMessage.trim())
      blockers.push(t("tenant.settings.validation.disclosure"));
    if (
      form.ssoEnforcementRequested &&
      (!form.ssoProviderName.trim() ||
        !form.ssoIssuer.trim() ||
        !form.ssoEmailDomains.trim())
    )
      blockers.push(t("tenant.settings.validation.sso"));
    if (!form.mfaRequiredRoles.includes("tenant_owner"))
      blockers.push(t("tenant.settings.validation.ownerMfa"));
    const sessionMinutes = Number(form.sessionTimeoutMinutes);
    if (
      !Number.isInteger(sessionMinutes) ||
      sessionMinutes < 15 ||
      sessionMinutes > 1440
    )
      blockers.push(t("tenant.settings.validation.session"));
    const reauthMinutes = Number(form.privilegedReauthMinutes);
    if (
      !Number.isInteger(reauthMinutes) ||
      reauthMinutes < 5 ||
      reauthMinutes > 120
    )
      blockers.push(t("tenant.settings.validation.reauth"));
  }

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form || !settings || !editable || blockers.length || saving) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: mutationHeaders,
        body: JSON.stringify({
          expectedVersion: settings.version,
          ...form,
          name: form.name.trim(),
          slug: form.slug.trim().toLowerCase(),
          accentColor: form.accentColor.toUpperCase(),
          ssoProviderName: form.ssoProviderName.trim() || null,
          ssoIssuer: form.ssoIssuer.trim() || null,
          ssoEmailDomains: form.ssoEmailDomains
            .split(",")
            .map((domain) => domain.trim())
            .filter(Boolean),
          defaultLocale: form.defaultLocale || null,
          timeZone: form.timeZone || null,
          contactEmail: form.contactEmail.trim() || null,
          sessionTimeoutMinutes: Number(form.sessionTimeoutMinutes),
          privilegedReauthMinutes: Number(form.privilegedReauthMinutes),
        }),
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const updated = (await response.json()) as WorkspaceSettings;
      const nextForm = workspaceForm(updated);
      setSettings({ ...settings, ...updated });
      setForm(nextForm);
      setSavedForm(nextForm);
      setNotice(t("tenant.settings.notice.saved"));
      saved?.();
    } catch (saveError) {
      setError(
        operatorFailureMessage(saveError, t("tenant.settings.errors.save")),
      );
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    setForm(savedForm);
    setChooseRoles(false);
    setError(null);
    setNotice(null);
  };
  const panel = {
    id: "settings-panel",
    role: "region",
    "aria-label": t(`tenant.settings.sections.${activeSection}`),
    className: styles.panel,
  };

  if (activeSection === "privacy" && (isPrivateDemo || canReadPrivacy)) {
    return (
      <div {...panel}>
        <PrivacySettings
          recoveryScope={recoveryScope}
          role={role}
          isPrivateDemo={isPrivateDemo}
          isFixturePreview={!isPrivateDemo && isFixturePreview}
          mutationHeaders={mutationHeaders}
        />
      </div>
    );
  }
  // Customer email brings its own named region.
  if (activeSection === "mailboxes" && canManageMailboxes)
    return (
      <div id={panel.id} className={styles.panel}>
        {mailboxAdministration}
      </div>
    );
  if (loading) return <SettingsSkeleton />;
  if (!settings || !form) {
    return (
      <section className="panel settings-load-error" role="alert">
        <span aria-hidden="true">!</span>
        <div>
          <b>{t("tenant.settings.errors.unavailable")}</b>
          <p>{error ?? t("tenant.settings.errors.empty")}</p>
          <Button onClick={() => void load()}>
            {t("tenant.settings.actions.tryAgain")}
          </Button>
        </div>
      </section>
    );
  }
  const everyone = ROLES.every((item) => form.mfaRequiredRoles.includes(item));
  const showRoles = chooseRoles || !everyone;
  const fields = `settings-fields ${styles.fields}`;
  return (
    <div {...panel}>
      {!editable ? (
        <p className={styles.owner}>
          <MarketingIcon name="lock" />
          {t("tenant.settings.readOnly.title")}
        </p>
      ) : null}
      {error ? (
        <div
          className={`settings-feedback error ${styles.feedback}`}
          role="alert"
        >
          <span aria-hidden="true">!</span>
          <p>{error}</p>
          <ReauthenticateLink
            error={error}
            returnTo={`/app?view=settings&tab=${activeSection}`}
          />
          <Button
            onClick={() => {
              if (confirmUnsavedNavigation(t("tenant.settings.confirmLeave")))
                void load();
            }}
          >
            {t("tenant.settings.actions.reload")}
          </Button>
        </div>
      ) : null}
      {notice ? (
        <div
          className={`settings-feedback success ${styles.feedback}`}
          role="status"
        >
          <span aria-hidden="true">✓</span>
          <p>{notice}</p>
        </div>
      ) : null}
      {blockers.length ? (
        <div className={`settings-validation ${styles.feedback}`} role="status">
          <ul>
            {blockers.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <form
        id="settings-form"
        className={styles.form}
        data-unsaved={dirty || undefined}
        onSubmit={save}
      >
        {activeSection === "general" ? (
          <>
            <Card className={styles.card}>
              <div className={fields}>
                <label htmlFor="workspace-name" className="settings-wide">
                  {t("tenant.settings.general.name")}
                  <input
                    id="workspace-name"
                    dir="auto"
                    value={form.name}
                    maxLength={100}
                    readOnly={!editable}
                    onChange={(event) => update("name", event.target.value)}
                  />
                </label>
                <label htmlFor="workspace-contact" className="settings-wide">
                  {t("tenant.settings.general.contactEmail")}
                  <input
                    id="workspace-contact"
                    dir="ltr"
                    type="email"
                    autoComplete="off"
                    value={form.contactEmail}
                    maxLength={320}
                    readOnly={!editable}
                    onChange={(event) =>
                      update("contactEmail", event.target.value)
                    }
                  />
                  <small>{t("tenant.settings.general.contactEmailHelp")}</small>
                </label>
              </div>
              <div
                className={`settings-fields ${styles.facts} ${styles.controls}`}
              >
                <div className={styles.fact}>
                  <label htmlFor="workspace-slug">
                    {t("tenant.settings.general.slug")}
                  </label>
                  {editable ? (
                    <input
                      id="workspace-slug"
                      dir="ltr"
                      aria-describedby="workspace-slug-help"
                      value={form.slug}
                      maxLength={48}
                      spellCheck={false}
                      onChange={(event) =>
                        update("slug", event.target.value.toLowerCase())
                      }
                    />
                  ) : (
                    <output id="workspace-slug">
                      <bdi dir="ltr">{form.slug}</bdi>
                    </output>
                  )}
                  <small id="workspace-slug-help" className={styles.factHelp}>
                    {t("tenant.settings.general.slugHelp")}
                  </small>
                </div>
                <WorkspaceLogo
                  name={settings.name}
                  accent={settings.accent_color}
                  logo={settings.logo_sha256 ?? null}
                  editable={editable}
                  mutationHeaders={mutationHeaders}
                  changed={(logo) => {
                    setSettings((current) =>
                      current ? { ...current, logo_sha256: logo } : current,
                    );
                    saved?.();
                  }}
                />
                <div className={styles.fact}>
                  <label htmlFor="workspace-accent">
                    {t("tenant.settings.general.accent")}
                  </label>
                  {editable ? (
                    <input
                      id="workspace-accent"
                      type="color"
                      className={styles.color}
                      value={form.accentColor.toLowerCase()}
                      onChange={(event) =>
                        update("accentColor", event.target.value.toUpperCase())
                      }
                    />
                  ) : (
                    <output id="workspace-accent">
                      <span className="sr-only">{form.accentColor}</span>
                      <i
                        aria-hidden="true"
                        className={styles.swatch}
                        style={{
                          backgroundColor: /^#[0-9a-f]{6}$/iu.test(
                            form.accentColor,
                          )
                            ? form.accentColor
                            : "transparent",
                        }}
                      />
                    </output>
                  )}
                </div>
                <div className={styles.fact}>
                  <label htmlFor="workspace-locale">
                    {t("tenant.settings.general.locale")}
                  </label>
                  <select
                    id="workspace-locale"
                    value={form.defaultLocale}
                    disabled={!editable}
                    aria-describedby="workspace-locale-help"
                    onChange={(event) =>
                      update("defaultLocale", event.target.value)
                    }
                  >
                    <option value="">
                      {t("tenant.settings.general.followBrowser")}
                    </option>
                    {supportedLocales.map((item) => (
                      <option key={item} value={item}>
                        {localeMetadata[item].label}
                      </option>
                    ))}
                  </select>
                  <small id="workspace-locale-help" className={styles.factHelp}>
                    {t("tenant.settings.general.localeHelp")}
                  </small>
                </div>
                <div className={styles.fact}>
                  <label htmlFor="workspace-time-zone">
                    {t("tenant.settings.general.timeZone")}
                  </label>
                  <select
                    id="workspace-time-zone"
                    value={form.timeZone}
                    disabled={!editable}
                    aria-describedby="workspace-time-zone-help"
                    onChange={(event) => update("timeZone", event.target.value)}
                  >
                    <option value="">
                      {t("tenant.settings.general.followBrowser")}
                    </option>
                    {timeZoneChoices(form.timeZone).map((zone) => (
                      <option key={zone} value={zone}>
                        {zone.replaceAll("_", " ")}
                      </option>
                    ))}
                  </select>
                  <small
                    id="workspace-time-zone-help"
                    className={styles.factHelp}
                  >
                    {t("tenant.settings.general.timeZoneHelp")}
                  </small>
                  {settings.help_desk_time_zone_pending ? (
                    <small className={styles.factHelp} role="status">
                      {t("tenant.settings.general.timeZonePending")}
                    </small>
                  ) : null}
                </div>
                <div className={styles.fact}>
                  <label htmlFor="workspace-theme">
                    {t("tenant.settings.general.theme")}
                  </label>
                  <select
                    id="workspace-theme"
                    value={form.defaultTheme}
                    disabled={!editable}
                    onChange={(event) =>
                      update(
                        "defaultTheme",
                        event.target.value as WorkspaceForm["defaultTheme"],
                      )
                    }
                  >
                    <option value="SYSTEM">
                      {t("tenant.settings.general.themeSystem")}
                    </option>
                    <option value="DARK">
                      {t("tenant.settings.general.themeDark")}
                    </option>
                    <option value="LIGHT">
                      {t("tenant.settings.general.themeLight")}
                    </option>
                  </select>
                </div>
              </div>
            </Card>
            <Card className={styles.card} aria-labelledby="group-notice-title">
              <SectionHead
                id="group-notice-title"
                title={t("tenant.settings.general.disclosureTitle")}
              />
              <SwitchRow
                label={t("tenant.settings.general.disclosureToggle")}
                hint={t("tenant.settings.general.disclosureBody")}
                on={form.groupDisclosureEnabled}
                disabled={!editable}
                toggle={() =>
                  update("groupDisclosureEnabled", !form.groupDisclosureEnabled)
                }
              />
              <div className={fields}>
                <label htmlFor="workspace-disclosure" className="settings-wide">
                  {t("tenant.settings.general.disclosureMessage")}
                  <textarea
                    id="workspace-disclosure"
                    dir="auto"
                    value={form.groupDisclosureMessage}
                    maxLength={500}
                    readOnly={!editable}
                    rows={3}
                    onChange={(event) =>
                      update("groupDisclosureMessage", event.target.value)
                    }
                  />
                  <small>
                    {t("tenant.settings.general.disclosureHelp", {
                      count: formatNumber(
                        form.groupDisclosureMessage.length,
                        locale,
                      ),
                      max: formatNumber(500, locale),
                    })}
                  </small>
                </label>
              </div>
            </Card>
            {canReadPrivacy ? null : (
              <Card>
                <dl className={styles.facts}>
                  <GroupHistoryDefaults
                    editable={false}
                    mutationHeaders={mutationHeaders}
                  />
                </dl>
              </Card>
            )}
          </>
        ) : (
          <>
            <Card
              className={styles.card}
              aria-labelledby="company-sign-in-title"
            >
              <SectionHead
                id="company-sign-in-title"
                title={t("tenant.settings.sections.identity")}
              />
              <div className={fields}>
                <label htmlFor="sso-provider">
                  {t("tenant.settings.identity.provider")}
                  <input
                    id="sso-provider"
                    dir="auto"
                    value={form.ssoProviderName}
                    maxLength={100}
                    readOnly={!editable}
                    placeholder={t(
                      "tenant.settings.identity.providerPlaceholder",
                    )}
                    onChange={(event) =>
                      update("ssoProviderName", event.target.value)
                    }
                  />
                </label>
                <label htmlFor="sso-issuer">
                  {t("tenant.settings.identity.issuer")}
                  <input
                    id="sso-issuer"
                    dir="ltr"
                    value={form.ssoIssuer}
                    maxLength={500}
                    readOnly={!editable}
                    inputMode="url"
                    placeholder={t(
                      "tenant.settings.identity.issuerPlaceholder",
                    )}
                    onChange={(event) =>
                      update("ssoIssuer", event.target.value)
                    }
                  />
                </label>
                <label htmlFor="sso-domains" className="settings-wide">
                  {t("tenant.settings.identity.domains")}
                  <input
                    id="sso-domains"
                    dir="ltr"
                    value={form.ssoEmailDomains}
                    readOnly={!editable}
                    placeholder={t(
                      "tenant.settings.identity.domainsPlaceholder",
                    )}
                    onChange={(event) =>
                      update("ssoEmailDomains", event.target.value)
                    }
                  />
                  <small>{t("tenant.settings.identity.domainsHelp")}</small>
                </label>
              </div>
              <SwitchRow
                label={t("tenant.settings.identity.enforceTitle")}
                hint={
                  form.ssoEnforcementRequested
                    ? t(
                        settings.sso_enforcement_state === "ACTIVE"
                          ? "tenant.settings.identity.enforceActive"
                          : "tenant.settings.identity.enforcePending",
                      )
                    : undefined
                }
                on={form.ssoEnforcementRequested}
                disabled={!editable}
                toggle={() =>
                  update(
                    "ssoEnforcementRequested",
                    !form.ssoEnforcementRequested,
                  )
                }
              />
            </Card>
            <Card className={styles.card} aria-labelledby="sign-in-rules-title">
              <SectionHead
                id="sign-in-rules-title"
                title={t("security.signIn.title")}
                action={
                  settings.security_policy_state === "ACTIVE" ? (
                    <Tag filled hue="teal" icon="check">
                      {t("tenant.settings.security.activeTitle")}
                    </Tag>
                  ) : (
                    <Tag filled hue="amber" icon="clock">
                      {t("tenant.settings.security.pendingTitle")}
                    </Tag>
                  )
                }
              />
              {settings.security_policy_state === "ACTIVE" ? null : (
                <p className={styles.note}>
                  {t("tenant.settings.security.pendingBody")}
                </p>
              )}
              <div className={fields}>
                <label htmlFor="two-step">
                  {t("security.signIn.twoStep")}
                  <select
                    id="two-step"
                    value={showRoles ? "ROLES" : "ALL"}
                    disabled={!editable}
                    onChange={(event) => {
                      const all = event.target.value === "ALL";
                      setChooseRoles(!all);
                      if (all) update("mfaRequiredRoles", [...ROLES]);
                    }}
                  >
                    <option value="ALL">{t("security.signIn.everyone")}</option>
                    <option value="ROLES">
                      {t("security.signIn.someRoles")}
                    </option>
                  </select>
                </label>
                <label htmlFor="session-timeout">
                  {t("tenant.settings.security.sessionTimeout")}
                  <select
                    id="session-timeout"
                    value={form.sessionTimeoutMinutes}
                    disabled={!editable}
                    onChange={(event) =>
                      update("sessionTimeoutMinutes", event.target.value)
                    }
                  >
                    {withCurrent(
                      SESSION_MINUTES,
                      form.sessionTimeoutMinutes,
                    ).map((minutes) => (
                      <option key={minutes} value={minutes}>
                        {formatMinutes(minutes, locale)}
                      </option>
                    ))}
                  </select>
                </label>
                {showRoles ? (
                  <fieldset className="settings-role-grid settings-wide">
                    <legend>{t("tenant.settings.security.mfaRoles")}</legend>
                    {ROLES.map((item) => (
                      <label key={item}>
                        <input
                          type="checkbox"
                          checked={form.mfaRequiredRoles.includes(item)}
                          disabled={!editable || item === "tenant_owner"}
                          onChange={(event) => {
                            setChooseRoles(true);
                            update(
                              "mfaRequiredRoles",
                              event.target.checked
                                ? [...form.mfaRequiredRoles, item]
                                : form.mfaRequiredRoles.filter(
                                    (entry) => entry !== item,
                                  ),
                            );
                          }}
                        />
                        {t(`tenant.role.${item}`)}
                      </label>
                    ))}
                  </fieldset>
                ) : null}
              </div>
              <div
                className={`settings-fields ${styles.facts} ${styles.controls}`}
              >
                <div className={styles.fact}>
                  <label htmlFor="reauth-timeout">
                    {t("tenant.settings.security.reauthTimeout")}
                  </label>
                  <select
                    id="reauth-timeout"
                    value={form.privilegedReauthMinutes}
                    disabled={!editable}
                    onChange={(event) =>
                      update("privilegedReauthMinutes", event.target.value)
                    }
                  >
                    {withCurrent(
                      REAUTH_MINUTES,
                      form.privilegedReauthMinutes,
                    ).map((minutes) => (
                      <option key={minutes} value={minutes}>
                        {t("security.signIn.after", {
                          time: formatMinutes(minutes, locale),
                        })}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <dl className={`${styles.facts} ${styles.continued}`}>
                <Fact
                  label={t("tenant.settings.security.supportApprovalTitle")}
                >
                  {t("security.signIn.always")}
                </Fact>
                {settings.security_policy_state === "ACTIVE" ? (
                  <Fact label={t("tenant.settings.security.verified")}>
                    <RelativeTime
                      value={settings.policy_verified_at}
                      pastOnly
                    />
                  </Fact>
                ) : null}
              </dl>
            </Card>
          </>
        )}
      </form>
      {dirty ? (
        <PageActions>
          <Button disabled={saving} onClick={discard}>
            {t("tenant.settings.actions.discard")}
          </Button>
          <Button
            type="submit"
            form="settings-form"
            variant="primary"
            loading={saving}
            disabled={!editable || blockers.length > 0}
          >
            {t("tenant.settings.actions.save")}
          </Button>
        </PageActions>
      ) : null}
    </div>
  );
}

function SettingsSkeleton() {
  const { t } = useI18n();
  return (
    <Card className={styles.card} aria-busy="true">
      <p
        className="sr-only"
        role="status"
        aria-label={t("tenant.settings.loading")}
      >
        {t("tenant.settings.loading")}
      </p>
      <span
        aria-hidden="true"
        className="group-skeleton group-skeleton-title"
      />
      <span aria-hidden="true" className="group-skeleton" />
      <span aria-hidden="true" className="group-skeleton" />
    </Card>
  );
}
