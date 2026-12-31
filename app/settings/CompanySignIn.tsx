"use client";

import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { CompanySignInSettings } from "../../lib/company-sign-in.ts";
import type { MessageKey } from "../../lib/i18n/messages/index.ts";
import { arabicCompanySignInLabels } from "../../lib/i18n/messages/ar/company-sign-in.ts";
import { englishCompanySignInLabels } from "../../lib/i18n/messages/en/company-sign-in.ts";
import { Card, Row, SectionHead, Tag } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { apiError, privilegedStepUpHref } from "../tenant-ui";
import { SwitchRow } from "./parts";
import styles from "./Settings.module.css";

const PATH = "/api/settings/company-sign-in";
const RETURN_TO = "/app?view=settings&tab=security";
const PROBLEMS: Readonly<Record<string, MessageKey>> = {
  COMPANY_SIGN_IN_ADDRESS_INVALID: "companySignIn.error.address",
  COMPANY_SIGN_IN_SECRET_REQUIRED: "companySignIn.error.secret",
  COMPANY_SIGN_IN_INVALID: "companySignIn.error.fields",
  COMPANY_SIGN_IN_NOT_TESTED: "companySignIn.error.notTested",
  COMPANY_SIGN_IN_UNAVAILABLE: "companySignIn.unavailable",
  SIGN_IN_DOMAIN_INVALID: "companySignIn.error.domain",
  SIGN_IN_DOMAIN_LIMIT: "companySignIn.error.domainLimit",
  SIGN_IN_DOMAIN_NOT_PROVED: "companySignIn.error.notProved",
  SIGN_IN_DOMAIN_TAKEN: "companySignIn.error.domainTaken",
  REAUTHENTICATION_REQUIRED: "companySignIn.error.reauthenticate",
};
type Problem = { message: string; reauthenticate: boolean };
type FieldLabel = MessageKey | { text: string };

/** The workspace's own sign-in provider. Every change saves by itself, apart from the settings form. */
export function CompanySignIn({
  editable,
  mutationHeaders,
}: {
  editable: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { locale, t } = useI18n();
  const technicalLabels =
    locale === "ar" ? arabicCompanySignInLabels : englishCompanySignInLabels;
  const [settings, setSettings] = useState<CompanySignInSettings>();
  const [form, setForm] = useState({
    protocol: "oidc" as "oidc" | "saml",
    name: "",
    issuer: "",
    clientId: "",
    clientSecret: "",
    samlSsoUrl: "",
    samlCertificate: "",
  });
  const [domain, setDomain] = useState("");
  const [busy, setBusy] = useState<string>();
  const [removing, setRemoving] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [notice, setNotice] = useState<string>();

  const show = useCallback((next: CompanySignInSettings) => {
    setSettings(next);
    setForm({
      protocol: next.provider?.protocol ?? "oidc",
      name: next.provider?.name ?? "",
      issuer: next.provider?.saml_entity_id ?? next.provider?.issuer ?? "",
      clientId: next.provider?.client_id ?? "",
      clientSecret: "",
      samlSsoUrl: next.provider?.saml_sso_url ?? "",
      samlCertificate: "",
    });
  }, []);
  const fail = useCallback(
    async (response: Response | null) => {
      const code = response
        ? ((
            (await response
              .clone()
              .json()
              .catch(() => ({}))) as { code?: string }
          ).code ?? "")
        : "";
      const key = PROBLEMS[code];
      setProblem({
        message: key
          ? t(key)
          : response
            ? await apiError(response)
            : t("common.errors.network"),
        reauthenticate: code === "REAUTHENTICATION_REQUIRED",
      });
    },
    [t],
  );
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const response = await fetch(PATH, { cache: "no-store", signal });
        if (!response.ok) return await fail(response);
        const next = (await response.json()) as CompanySignInSettings;
        if (signal?.aborted) return;
        show(next);
        setProblem(undefined);
      } catch {
        if (!signal?.aborted) await fail(null);
      }
    },
    [fail, show],
  );
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => void load(controller.signal));
    return () => controller.abort();
  }, [load]);

  /** Sends one change and shows the saved result. */
  const change = async (
    name: string,
    path: string,
    method: string,
    body?: Record<string, unknown>,
    done?: string,
  ) => {
    setBusy(name);
    setProblem(undefined);
    setNotice(undefined);
    try {
      const response = await fetch(`${PATH}${path}`, {
        method,
        headers: mutationHeaders,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        await fail(response);
        return false;
      }
      const next = (await response.json()) as CompanySignInSettings;
      // A change to the domains keeps what is being typed in the provider form.
      if (path) setSettings(next);
      else show(next);
      setNotice(done);
      return true;
    } catch {
      await fail(null);
      return false;
    } finally {
      setBusy(undefined);
    }
  };
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(t("companySignIn.copied"));
    } catch {
      setNotice(t("companySignIn.copyFailed"));
    }
  };

  const provider = settings?.provider ?? null;
  const verified = settings?.domains.some((entry) => entry.verified) ?? false;
  const canEdit = editable && Boolean(settings?.available);
  const unchanged =
    form.protocol === (provider?.protocol ?? "oidc") &&
    form.name === (provider?.name ?? "") &&
    form.issuer === (provider?.saml_entity_id ?? provider?.issuer ?? "") &&
    form.clientId === (provider?.client_id ?? "") &&
    !form.clientSecret &&
    form.samlSsoUrl === (provider?.saml_sso_url ?? "") &&
    !form.samlCertificate;
  const save = (event: FormEvent) => {
    event.preventDefault();
    void change(
      "save",
      "",
      "PUT",
      {
        protocol: form.protocol,
        name: form.name,
        ...(form.protocol === "saml"
          ? {
              samlEntityId: form.issuer,
              samlSsoUrl: form.samlSsoUrl,
              samlCertificate: form.samlCertificate,
            }
          : {
              issuer: form.issuer,
              clientId: form.clientId,
              clientSecret: form.clientSecret || undefined,
            }),
        clientSecret:
          form.protocol === "oidc" ? form.clientSecret || undefined : undefined,
        expectedVersion: provider?.version ?? 0,
      },
      t("companySignIn.saved"),
    );
  };
  const addDomain = async (event: FormEvent) => {
    event.preventDefault();
    if (await change("add", "/domains", "POST", { domain })) setDomain("");
  };
  const field = (
    name: keyof typeof form,
    label: FieldLabel,
    input: { placeholder?: string; type?: string; dir?: "auto" | "ltr" } = {},
  ) => (
    <label htmlFor={`company-${name}`}>
      {typeof label === "string" ? t(label) : label.text}
      {name === "samlCertificate" ? (
        <textarea
          id={`company-${name}`}
          dir="ltr"
          maxLength={8_192}
          autoComplete="off"
          spellCheck={false}
          rows={6}
          value={form[name]}
          readOnly={!canEdit}
          onChange={(event) =>
            setForm((current) => ({ ...current, [name]: event.target.value }))
          }
        />
      ) : (
        <input
          id={`company-${name}`}
          dir="ltr"
          maxLength={name === "clientSecret" ? 1_024 : 500}
          autoComplete="off"
          spellCheck={false}
          value={form[name]}
          readOnly={!canEdit}
          onChange={(event) =>
            setForm((current) => ({ ...current, [name]: event.target.value }))
          }
          {...input}
        />
      )}
    </label>
  );

  return (
    <Card className={styles.card} aria-labelledby="company-sign-in-title">
      <SectionHead
        id="company-sign-in-title"
        title={t("tenant.settings.sections.identity")}
        action={
          provider ? (
            <Tag
              filled
              hue={verified ? "teal" : "amber"}
              icon={verified ? "check" : "clock"}
            >
              {t(
                verified ? "companySignIn.ready" : "companySignIn.needsDomain",
              )}
            </Tag>
          ) : null
        }
      />
      <p className={styles.note}>
        {settings && !settings.available
          ? t("companySignIn.unavailable")
          : technicalLabels.intro}
      </p>
      {problem ? (
        <div
          className={`settings-feedback error ${styles.feedback}`}
          role="alert"
        >
          <span aria-hidden="true">!</span>
          <p>{problem.message}</p>
          {problem.reauthenticate ? (
            <a
              className="button small secondary"
              href={privilegedStepUpHref(RETURN_TO)}
            >
              {t("tenant.support.actions.reauthenticate")}
            </a>
          ) : settings ? null : (
            <Button onClick={() => void load()}>
              {t("tenant.settings.actions.tryAgain")}
            </Button>
          )}
        </div>
      ) : null}
      <p className="sr-only" role="status">
        {notice}
      </p>
      {settings && (settings.available || provider) ? (
        <>
          <form className={styles.form} onSubmit={save}>
            <div className={`settings-fields ${styles.fields}`}>
              <label htmlFor="company-protocol">
                {t("tenant.settings.identity.provider")}
                <select
                  id="company-protocol"
                  value={form.protocol}
                  disabled={!canEdit}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      protocol: event.target.value as "oidc" | "saml",
                    }))
                  }
                >
                  <option value="oidc">{technicalLabels.oidc}</option>
                  <option value="saml">{technicalLabels.saml}</option>
                </select>
              </label>
              {field("name", "tenant.settings.identity.provider", {
                dir: "auto",
                placeholder: t("tenant.settings.identity.providerPlaceholder"),
              })}
              {field("issuer", "tenant.settings.identity.issuer", {
                placeholder: t("tenant.settings.identity.issuerPlaceholder"),
              })}
              {form.protocol === "saml" ? (
                <>
                  {field("samlSsoUrl", { text: technicalLabels.sso })}
                  {field(
                    "samlCertificate",
                    { text: technicalLabels.cert },
                    {
                      dir: "ltr",
                    },
                  )}
                </>
              ) : (
                <>
                  {field("clientId", "companySignIn.clientId")}
                  {field("clientSecret", "companySignIn.clientSecret", {
                    type: "password",
                    placeholder: provider ? t("companySignIn.secretSaved") : "",
                  })}
                </>
              )}
            </div>
            <div className={styles.fact}>
              <span>
                {t("companySignIn.callback")}
                <small>
                  <bdi dir="ltr">{settings.callback_url}</bdi>
                </small>
              </span>
              <Button onClick={() => void copy(settings.callback_url)}>
                {t("companySignIn.copy")}
              </Button>
            </div>
            {canEdit ? (
              <div className={styles.save}>
                {provider ? (
                  <Button
                    className={styles.danger}
                    aria-expanded={removing}
                    onClick={() => setRemoving(!removing)}
                  >
                    {t("companySignIn.remove")}
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  variant="primary"
                  loading={busy === "save"}
                  disabled={
                    Boolean(busy) ||
                    unchanged ||
                    !form.name.trim() ||
                    !form.issuer.trim() ||
                    (form.protocol === "oidc" && !form.clientId.trim()) ||
                    (form.protocol === "saml" &&
                      (!form.samlSsoUrl.trim() || !form.samlCertificate.trim()))
                  }
                >
                  {t("tenant.settings.actions.save")}
                </Button>
              </div>
            ) : null}
          </form>
          {removing && provider ? (
            <div className={styles.editGroup}>
              <p className={styles.note}>{t("companySignIn.removeDetail")}</p>
              <div className={styles.save}>
                <Button onClick={() => setRemoving(false)}>
                  {t("companySignIn.keep")}
                </Button>
                <Button
                  className={styles.danger}
                  loading={busy === "remove"}
                  onClick={async () => {
                    if (await change("remove", "", "DELETE"))
                      setRemoving(false);
                  }}
                >
                  {t("companySignIn.removeConfirm")}
                </Button>
              </div>
            </div>
          ) : null}
          <div className={styles.editGroup}>
            <h3 id="company-domains-title">
              {t("tenant.settings.identity.domains")}
            </h3>
            <p className={styles.note}>{t("companySignIn.domainsHelp")}</p>
            <ul className={styles.list} aria-labelledby="company-domains-title">
              {settings.domains.map((entry) => (
                <li key={entry.domain}>
                  <Row
                    title={<bdi dir="ltr">{entry.domain}</bdi>}
                    end={
                      <>
                        <Tag
                          filled
                          hue={entry.verified ? "teal" : "amber"}
                          icon={entry.verified ? "check" : "clock"}
                        >
                          {t(
                            entry.verified
                              ? "companySignIn.verified"
                              : "companySignIn.waiting",
                          )}
                        </Tag>
                        {canEdit && !entry.verified ? (
                          <Button
                            aria-label={t("companySignIn.checkDomain", {
                              domain: entry.domain,
                            })}
                            loading={busy === `check:${entry.domain}`}
                            disabled={Boolean(busy)}
                            onClick={() =>
                              void change(
                                `check:${entry.domain}`,
                                `/domains/${encodeURIComponent(entry.domain)}`,
                                "POST",
                                undefined,
                                t("companySignIn.domainVerified"),
                              )
                            }
                          >
                            {t("companySignIn.check")}
                          </Button>
                        ) : null}
                        {canEdit ? (
                          <Button
                            aria-label={t("companySignIn.removeDomain", {
                              domain: entry.domain,
                            })}
                            disabled={Boolean(busy)}
                            onClick={() =>
                              void change(
                                `drop:${entry.domain}`,
                                `/domains/${encodeURIComponent(entry.domain)}`,
                                "DELETE",
                              )
                            }
                          >
                            {t("companySignIn.removeShort")}
                          </Button>
                        ) : null}
                      </>
                    }
                  />
                  {entry.verified ? null : (
                    <dl className={styles.facts}>
                      {[
                        [
                          "companySignIn.recordName",
                          entry.record_name,
                        ] as const,
                        [
                          "companySignIn.recordValue",
                          entry.record_value,
                        ] as const,
                      ].map(([label, value]) => (
                        <div className={styles.fact} key={label}>
                          <dt>{t(label)}</dt>
                          <dd>
                            <bdi dir="ltr">{value}</bdi>
                            <Button
                              aria-label={`${t("companySignIn.copy")} ${t(label)}`}
                              onClick={() => void copy(value)}
                            >
                              {t("companySignIn.copy")}
                            </Button>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </li>
              ))}
            </ul>
            {canEdit ? (
              <form className={styles.fact} onSubmit={addDomain}>
                <label htmlFor="company-domain">
                  {t("companySignIn.addDomain")}
                </label>
                <span className={styles.end}>
                  <input
                    id="company-domain"
                    dir="ltr"
                    value={domain}
                    maxLength={253}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t("companySignIn.domainPlaceholder")}
                    onChange={(event) => setDomain(event.target.value)}
                  />
                  <Button
                    type="submit"
                    loading={busy === "add"}
                    disabled={Boolean(busy) || !domain.trim()}
                  >
                    {t("companySignIn.add")}
                  </Button>
                </span>
              </form>
            ) : null}
          </div>
          {provider ? (
            <div className={styles.editGroup}>
              {canEdit ? (
                <div className={styles.fact}>
                  <span>
                    {t("companySignIn.test")}
                    <small>
                      {t(
                        settings.signed_in_with_it
                          ? "companySignIn.testPassed"
                          : verified
                            ? "companySignIn.testHelp"
                            : "companySignIn.testNeedsDomain",
                      )}
                    </small>
                  </span>
                  {settings.signed_in_with_it ? (
                    <Tag filled hue="teal" icon="check">
                      {t("companySignIn.works")}
                    </Tag>
                  ) : verified ? (
                    <a
                      className="wx-button"
                      href={`${privilegedStepUpHref(RETURN_TO)}&company=1`}
                    >
                      {t("companySignIn.testAction")}
                    </a>
                  ) : null}
                </div>
              ) : null}
              <SwitchRow
                label={t("companySignIn.require")}
                hint={t(
                  provider.required || settings.signed_in_with_it
                    ? "companySignIn.requireHelp"
                    : "companySignIn.requireNeedsTest",
                )}
                on={provider.required}
                disabled={
                  !canEdit ||
                  Boolean(busy) ||
                  (!provider.required && !settings.signed_in_with_it)
                }
                toggle={() =>
                  void change("require", "/required", "PUT", {
                    required: !provider.required,
                    expectedVersion: provider.version,
                  })
                }
              />
            </div>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}
