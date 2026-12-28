"use client";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { MetaSignupCapabilities } from "../lib/meta-signup-contract";
import { localizedUiError } from "../lib/ui-error.ts";
import { ModalDialog } from "./ModalDialog";
import { guardBusyButton } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { ConnectPhone, type PhoneLinkPhase } from "./ConnectPhone";
import { IconTile } from "./design-system/kit";
import {
  apiError,
  SectionLoading,
  Status,
  type TenantTranslator,
} from "./tenant-ui";
import {
  useDialogCloseGuard,
  DirtyCloseConfirmation,
} from "./dialog-close-guard";
import { formatNumber } from "../lib/i18n/format.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import {
  CONNECTION_NAME_ERROR,
  CONNECTION_NAME_MAX_LENGTH,
  connectionNameProblem,
  META_ACCESS_TOKEN_LENGTH,
  META_NUMERIC_ID_DIGITS,
  metaAccessTokenProblem,
  metaNumericIdProblem,
} from "../packages/core/src/operator-field-rules.ts";
import styles from "./ConnectNumber.module.css";

const MetaSignup = lazy(async () => ({
  default: (await import("./MetaSignup")).MetaSignup,
}));

// One catalogue sentence per answer of the control API's own token rule, for Connect number and token replacement.
export function metaAccessTokenError(
  token: string,
  t: TenantTranslator,
  locale: Parameters<typeof formatNumber>[1],
) {
  const problem = metaAccessTokenProblem(token);
  return problem === "required"
    ? t("tenant.setup.fieldErrors.tokenRequired")
    : problem === "short"
      ? t("tenant.setup.fieldErrors.tokenShort")
      : problem === "long"
        ? t("common.forms.tooLong", {
            max: formatNumber(META_ACCESS_TOKEN_LENGTH.max, locale),
          })
        : problem === "control"
          ? t("common.forms.controlCharacters")
          : null;
}

type MetaCapabilityState =
  | { status: "idle" }
  | { status: "available"; capability: MetaSignupCapabilities }
  | { status: "unavailable" }
  | { status: "error"; message: string };

export function ConnectionModal({
  close,
  mutationHeaders,
  dashboardChanged,
  created,
}: {
  close: () => void;
  mutationHeaders: Record<string, string>;
  dashboardChanged: () => Promise<boolean>;
  created: (id: string) => void;
}) {
  const { locale, t } = useI18n();
  const [provider, setProvider] = useState<"waha" | "meta">("waha");
  const [step, setStep] = useState(1);
  const [phase, setPhase] = useState<PhoneLinkPhase>("preparing");
  const [codeShown, setCodeShown] = useState(false);
  const [creating, setCreating] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [name, setName] = useState(() => t("tenant.setup.defaultName"));
  const [showStepErrors, setShowStepErrors] = useState(false);
  const modal = useRef<HTMLDivElement>(null);
  const [metaAccessToken, setMetaAccessToken] = useState("");
  const [metaManual, setMetaManual] = useState(false);
  const [metaCapability, setMetaCapability] = useState<MetaCapabilityState>({
    status: "idle",
  });
  // Field errors are catalogue text linked to their field (WCAG 3.3.1); every action stays enabled and moves focus to the first one.
  const [nameRejected, setNameRejected] = useState(false);
  const sentName = name.trim();
  const nameProblem = connectionNameProblem(sentName);
  const nameLimit = formatNumber(CONNECTION_NAME_MAX_LENGTH, locale);
  const nameError =
    nameProblem === "required"
      ? t("tenant.setup.fieldErrors.nameRequired")
      : nameProblem === "long"
        ? t("tenant.setup.fieldErrors.nameTooLong", { max: nameLimit })
        : nameProblem === "control"
          ? t("tenant.setup.fieldErrors.nameControl")
          : nameRejected
            ? t("tenant.setup.fieldErrors.nameInvalid", { max: nameLimit })
            : null;
  const nameValid = nameError === null;
  const rejectName = () => {
    flushSync(() => {
      setStep(1);
      setMetaManual(false);
      setNameRejected(true);
    });
    modal.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  };
  const [metaPurpose, setMetaPurpose] = useState<"NEW_NUMBER" | "ADD_ACCESS">(
    "NEW_NUMBER",
  );
  const [metaPhoneNumberId, setMetaPhoneNumberId] = useState("");
  const [metaWabaId, setMetaWabaId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [assetConflict, setAssetConflict] = useState(false);
  const [result, setResult] = useState<{
    id: string;
    state?: string;
    operation?: { id?: string; state?: string };
  } | null>(null);
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const closeGuard = useDialogCloseGuard(close, creating);
  const metaIdError = (value: string, missingKey: string) => {
    const problem = metaNumericIdProblem(value);
    return problem === "required"
      ? t(missingKey)
      : problem
        ? t("tenant.setup.fieldErrors.idDigits", {
            min: formatNumber(META_NUMERIC_ID_DIGITS.min, locale),
            max: formatNumber(META_NUMERIC_ID_DIGITS.max, locale),
          })
        : null;
  };
  const phoneIdError = metaIdError(
    metaPhoneNumberId,
    "tenant.setup.fieldErrors.phoneIdRequired",
  );
  const wabaIdError = metaIdError(
    metaWabaId,
    "tenant.setup.fieldErrors.wabaIdRequired",
  );
  const tokenError = metaAccessTokenError(metaAccessToken, t, locale);
  const metaConfigurationReady = !phoneIdError && !wabaIdError && !tokenError;
  const acceptError =
    provider === "waha" && !accepted
      ? t("tenant.setup.fieldErrors.acceptRequired")
      : null;
  const shownError = (fieldError: string | null) =>
    showStepErrors ? fieldError : null;
  /** Shows the errors with their descriptions, then moves focus to the first rejected field. */
  const showErrors = () => {
    flushSync(() => setShowStepErrors(true));
    modal.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  };
  const choose = (value: "waha" | "meta") => {
    if (!nameValid) return showErrors();
    if (value !== provider) {
      setProvider(value);
      setAccepted(false);
    }
    if (value === "meta" && metaCapability.status === "error") {
      setMetaCapability({ status: "idle" });
    }
    setError(null);
    setShowStepErrors(false);
    setStep(2);
  };
  const start = () => {
    if (provider === "waha" ? acceptError : !metaConfigurationReady)
      return showErrors();
    void create();
  };
  const back = () => {
    setMetaManual(false);
    setShowStepErrors(false);
    setError(null);
    setStep(1);
  };
  // Signing in with Meta has its own way back once guided setup is confirmed available.
  const metaSignIn = step === 2 && provider === "meta" && !metaManual;
  const metaGuidedReady = metaSignIn && metaCapability.status === "available";
  const canStepBack = step === 2 && !metaGuidedReady;
  useEffect(() => {
    if (!metaSignIn || metaCapability.status !== "idle") return;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(20_000),
    ]);
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      void (async () => {
        try {
          const response = await fetch(
            "/api/connections/meta/signup/capabilities",
            { cache: "no-store", signal },
          );
          if (controller.signal.aborted) return;
          if (response.status === 503) {
            setMetaCapability({ status: "unavailable" });
            return;
          }
          if (!response.ok) {
            const body: unknown = await response.json().catch(() => null);
            const code =
              body &&
              typeof body === "object" &&
              "code" in body &&
              typeof body.code === "string" &&
              /^[A-Z_]{1,80}$/u.test(body.code)
                ? body.code
                : undefined;
            setMetaCapability({
              status: "error",
              message: localizedUiError(locale, {
                status: response.status,
                code,
              }).message,
            });
            return;
          }
          const capability = (await response.json()) as MetaSignupCapabilities;
          if (controller.signal.aborted) return;
          setMetaCapability(
            capability?.enabled === true
              ? { status: "available", capability }
              : { status: "unavailable" },
          );
        } catch (failure) {
          if (controller.signal.aborted) return;
          setMetaCapability({
            status: "error",
            message: localizedUiError(locale, failure).message,
          });
        }
      })();
    });
    return () => controller.abort();
  }, [locale, metaCapability.status, metaSignIn]);
  const create = async () => {
    if (
      (provider === "waha" && !accepted) ||
      !nameValid ||
      (provider === "meta" && !metaConfigurationReady)
    )
      return;
    setCreating(true);
    setError(null);
    setAssetConflict(false);
    try {
      const response = await fetch("/api/connections", {
        method: "POST",
        headers: {
          ...mutationHeaders,
          "idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          provider,
          name: sentName,
          engine: provider === "waha" ? "GOWS" : undefined,
          disclosureAccepted: provider === "waha" ? accepted : undefined,
          disclosureVersion: provider === "waha" ? "2026-08-09" : undefined,
          accessToken: provider === "meta" ? metaAccessToken : undefined,
          phoneNumberId: provider === "meta" ? metaPhoneNumberId : undefined,
          wabaId: provider === "meta" ? metaWabaId : undefined,
          eligibilityAccepted:
            provider === "meta" && accepted ? true : undefined,
          eligibilityVersion:
            provider === "meta" && accepted ? "2026-08-09" : undefined,
        }),
      });
      if (!response.ok) {
        if (
          response.status === 400 ||
          (provider === "meta" && response.status === 409)
        ) {
          const failure = (await response
            .clone()
            .json()
            .catch(() => null)) as { code?: unknown } | null;
          if (
            response.status === 400 &&
            failure?.code === CONNECTION_NAME_ERROR.code
          )
            return rejectName();
          if (
            response.status === 409 &&
            failure?.code === "META_SIGNUP_ASSET_CONFLICT"
          ) {
            setAssetConflict(true);
            throw operatorLocalFailure(
              t("tenant.metaSignup.reason.META_SIGNUP_ASSET_CONFLICT"),
            );
          }
        }
        throw operatorLocalFailure(await apiError(response));
      }
      const acceptedResult = (await response.json()) as {
        id: string;
        state?: string;
        operation?: { id?: string; state?: string };
      };
      setResult(acceptedResult);
      setStep(3);
      closeGuard.resetDirty();
      void dashboardChanged();
    } catch (requestError) {
      setError(
        operatorFailureMessage(requestError, t("tenant.setup.errors.request")),
      );
    } finally {
      // Provider credentials live only in this transient setup form. The
      // control plane stores the accepted token in the private secret manager.
      setMetaAccessToken("");
      setCreating(false);
    }
  };
  return (
    <ModalDialog
      close={closeGuard.requestClose}
      focusVersion={`${step}:${metaManual}`}
      className={`modal-backdrop ${styles.frame}`}
      aria-label={t("tenant.setup.ariaLabel")}
    >
      <div
        ref={modal}
        className={`modal connection-modal ${styles.page}`}
        data-unsaved={closeGuard.dirty || undefined}
        onChangeCapture={closeGuard.markDirty}
      >
        <header className={styles.top}>
          <button
            className={styles.back}
            disabled={creating}
            onClick={canStepBack ? back : closeGuard.requestClose}
            type="button"
          >
            <MarketingIcon name="chevronstart" />
            <span>
              {t(
                canStepBack
                  ? "tenant.setup.actions.back"
                  : "shell.place.channels",
              )}
            </span>
          </button>
          <div className={styles.progress}>
            <b>{t("tenant.connections.connect")}</b>
            <span className={styles.steps}>
              {[1, 2, 3].map((value) => (
                <i
                  aria-hidden="true"
                  data-current={value === step || undefined}
                  data-done={value < step || undefined}
                  key={value}
                />
              ))}
              <span>
                {t("tenant.setup.eyebrow", {
                  step: formatNumber(step, locale),
                  total: formatNumber(3, locale),
                })}
              </span>
            </span>
          </div>
        </header>
        <DirtyCloseConfirmation guard={closeGuard} />
        <div className={styles.body} data-step={step}>
          <div className={styles.question}>
            {step === 3 && provider === "waha" && phase === "link" ? (
              <IconTile hue="violet" icon="phone" />
            ) : null}
            <h2 data-modal-initial-focus tabIndex={-1}>
              {t(
                step === 1
                  ? "channels.connect.question"
                  : step === 2
                    ? metaSignIn
                      ? "tenant.setup.steps.metaTitle"
                      : "tenant.setup.steps.reviewTitle"
                    : provider === "waha"
                      ? codeShown
                        ? "channels.link.enterCode"
                        : "channels.link.title"
                      : "tenant.setup.steps.startedTitle",
              )}
            </h2>
          </div>
          {step === 1 ? (
            <>
              <div className={styles.kinds}>
                {(["waha", "meta"] as const).map((value) => (
                  <button
                    className={styles.kind}
                    key={value}
                    onClick={() => choose(value)}
                    type="button"
                  >
                    <IconTile
                      filled
                      hue="violet"
                      icon={value === "waha" ? "people" : "person"}
                    />
                    <span>
                      <b>
                        {t(
                          value === "waha"
                            ? "tenant.setup.providers.linkedTitle"
                            : "tenant.setup.providers.metaTitle",
                        )}
                      </b>
                      <small>
                        {t(
                          value === "waha"
                            ? "tenant.setup.providers.linkedBody"
                            : "tenant.setup.providers.metaBody",
                        )}
                      </small>
                    </span>
                    <MarketingIcon name="chevronend" />
                  </button>
                ))}
              </div>
              <label className={styles.name}>
                <span id="connection-name-label">
                  {t("tenant.setup.name.label")}{" "}
                  <small aria-hidden="true">{t("common.forms.required")}</small>
                </span>
                <input
                  required
                  value={name}
                  dir="auto"
                  aria-labelledby="connection-name-label"
                  aria-invalid={!nameValid || undefined}
                  aria-describedby={
                    nameError
                      ? "connection-name-error connection-name-help"
                      : "connection-name-help"
                  }
                  onChange={(event) => {
                    setName(event.target.value);
                    setNameRejected(false);
                  }}
                  placeholder={t("tenant.setup.name.placeholder")}
                />
                {nameError ? (
                  <small id="connection-name-error" className="field-error">
                    {nameError}
                  </small>
                ) : null}
                <small id="connection-name-help">
                  {t("tenant.setup.name.help", { max: nameLimit })}
                </small>
              </label>
            </>
          ) : metaSignIn ? (
            metaCapability.status === "idle" ? (
              <div className="review-loading compact" role="status">
                <span aria-hidden="true" />
                <b>{t("tenant.metaSignup.loading")}</b>
              </div>
            ) : metaCapability.status === "unavailable" ? (
              <>
                <div className="disclosure" role="status">
                  <span className="warning-box" aria-hidden="true">
                    !
                  </span>
                  <div>
                    <p>{t("tenant.metaSignup.unavailable")}</p>
                  </div>
                </div>
                <div className={styles.next}>
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => setMetaManual(true)}
                  >
                    {t("tenant.metaSignup.manual")}
                  </button>
                </div>
              </>
            ) : metaCapability.status === "error" ? (
              <>
                <div className={styles.problem}>
                  <p role="alert">{metaCapability.message}</p>
                </div>
                <div className={styles.next}>
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => setMetaManual(true)}
                  >
                    {t("tenant.metaSignup.manual")}
                  </button>
                </div>
              </>
            ) : (
              <>
                <fieldset className="provider-options" disabled={creating}>
                  <legend>
                    {t("tenant.metaSignup.addAccess.purposeLabel")}
                  </legend>
                  {(["NEW_NUMBER", "ADD_ACCESS"] as const).map((value) => (
                    <label key={value} className="check">
                      <input
                        type="radio"
                        name="meta-connection-purpose"
                        value={value}
                        checked={metaPurpose === value}
                        onChange={() => setMetaPurpose(value)}
                      />
                      <span>
                        {t(`tenant.metaSignup.addAccess.purpose.${value}`)}
                      </span>
                    </label>
                  ))}
                </fieldset>
                <Suspense fallback={<SectionLoading />}>
                  <MetaSignup
                    name={sentName}
                    onNameRejected={rejectName}
                    purpose={metaPurpose}
                    initialCapability={metaCapability.capability}
                    mutationHeaders={mutationHeaders}
                    busyChanged={setCreating}
                    created={(id) => {
                      closeGuard.resetDirty();
                      void dashboardChanged();
                      created(id);
                    }}
                    back={() => setStep(1)}
                    manual={() => setMetaManual(true)}
                  />
                </Suspense>
              </>
            )
          ) : step === 2 ? (
            <div className="meta-setup-step">
              <div className="disclosure">
                <span className="warning-box" aria-hidden="true">
                  !
                </span>
                <div>
                  <b>
                    {provider === "waha"
                      ? t("tenant.setup.review.linkedTitle")
                      : t("tenant.setup.review.metaTitle")}
                  </b>
                  <p>
                    {provider === "waha"
                      ? t("tenant.setup.review.linkedBody")
                      : t("tenant.setup.review.metaBody")}
                  </p>
                  <label className="check">
                    <input
                      type="checkbox"
                      required={provider === "waha"}
                      checked={accepted}
                      aria-invalid={
                        Boolean(shownError(acceptError)) || undefined
                      }
                      aria-describedby={
                        shownError(acceptError)
                          ? "connection-accept-error"
                          : undefined
                      }
                      onChange={(event) => setAccepted(event.target.checked)}
                    />{" "}
                    {provider === "meta" ? (
                      t("tenant.setup.review.metaGroupsAccept")
                    ) : (
                      <span>
                        {t("tenant.setup.review.accept")}{" "}
                        <small aria-hidden="true">
                          {t("common.forms.required")}
                        </small>
                      </span>
                    )}
                  </label>
                  {shownError(acceptError) ? (
                    <small id="connection-accept-error" className="field-error">
                      {acceptError}
                    </small>
                  ) : null}
                </div>
              </div>
              {provider === "meta" ? (
                <div className="meta-credential-grid">
                  <label>
                    <span id="connection-meta-phone-label">
                      {t("tenant.setup.meta.phoneId")}{" "}
                      <small aria-hidden="true">
                        {t("common.forms.required")}
                      </small>
                    </span>
                    <input
                      required
                      inputMode="numeric"
                      dir="ltr"
                      autoComplete="off"
                      maxLength={32}
                      value={metaPhoneNumberId}
                      aria-labelledby="connection-meta-phone-label"
                      aria-invalid={
                        Boolean(shownError(phoneIdError)) || undefined
                      }
                      aria-describedby={
                        shownError(phoneIdError)
                          ? "connection-meta-phone-error"
                          : undefined
                      }
                      onChange={(event) =>
                        setMetaPhoneNumberId(event.target.value.trim())
                      }
                      placeholder={t("tenant.setup.meta.phoneIdPlaceholder")}
                    />
                    {shownError(phoneIdError) ? (
                      <small
                        id="connection-meta-phone-error"
                        className="field-error"
                      >
                        {phoneIdError}
                      </small>
                    ) : null}
                  </label>
                  <label>
                    <span id="connection-meta-waba-label">
                      {t("tenant.setup.meta.wabaId")}{" "}
                      <small aria-hidden="true">
                        {t("common.forms.required")}
                      </small>
                    </span>
                    <input
                      required
                      inputMode="numeric"
                      dir="ltr"
                      autoComplete="off"
                      maxLength={32}
                      value={metaWabaId}
                      aria-labelledby="connection-meta-waba-label"
                      aria-invalid={
                        Boolean(shownError(wabaIdError)) || undefined
                      }
                      aria-describedby={
                        shownError(wabaIdError)
                          ? "connection-meta-waba-error"
                          : undefined
                      }
                      onChange={(event) =>
                        setMetaWabaId(event.target.value.trim())
                      }
                      placeholder={t("tenant.setup.meta.wabaIdPlaceholder")}
                    />
                    {shownError(wabaIdError) ? (
                      <small
                        id="connection-meta-waba-error"
                        className="field-error"
                      >
                        {wabaIdError}
                      </small>
                    ) : null}
                  </label>
                  <label className="meta-token-field">
                    <span id="connection-meta-token-label">
                      {t("tenant.setup.meta.token")}{" "}
                      <small aria-hidden="true">
                        {t("common.forms.required")}
                      </small>
                    </span>
                    <input
                      required
                      type="password"
                      dir="ltr"
                      autoComplete="new-password"
                      spellCheck={false}
                      maxLength={4096}
                      value={metaAccessToken}
                      aria-labelledby="connection-meta-token-label"
                      aria-invalid={
                        Boolean(shownError(tokenError)) || undefined
                      }
                      aria-describedby={
                        shownError(tokenError)
                          ? "connection-meta-token-error connection-meta-token-help"
                          : "connection-meta-token-help"
                      }
                      onChange={(event) =>
                        setMetaAccessToken(event.target.value)
                      }
                      placeholder={t("tenant.setup.meta.tokenPlaceholder")}
                    />
                    {shownError(tokenError) ? (
                      <small
                        id="connection-meta-token-error"
                        className="field-error"
                      >
                        {tokenError}
                      </small>
                    ) : null}
                    <small id="connection-meta-token-help">
                      {t("tenant.setup.meta.tokenHelp")}
                    </small>
                  </label>
                </div>
              ) : null}
            </div>
          ) : provider === "waha" && result ? (
            <ConnectPhone
              id={result.id}
              mutationHeaders={mutationHeaders}
              codeShown={setCodeShown}
              settled={closeGuard.resetDirty}
              phaseChanged={(next) => {
                setPhase(next);
                if (next === "connected") void dashboardChanged();
              }}
            />
          ) : (
            <div className={styles.link}>
              <div className={styles.outcome} role="status">
                <IconTile filled hue="teal" icon="check" />
                <h3>{t("tenant.setup.ready.metaAccepted")}</h3>
                {result?.operation ? (
                  <Status value={result.operation.state ?? "QUEUED"} />
                ) : null}
              </div>
            </div>
          )}
          {error ? (
            <div className="disclosure" role="alert">
              <span className="warning-box" aria-hidden="true">
                !
              </span>
              <div>
                <b>{t("tenant.setup.errors.title")}</b>
                <p>{error}</p>
                {!assetConflict && (
                  <small>
                    {t("tenant.setup.errors.retry")}
                    {provider === "meta"
                      ? ` ${t("tenant.setup.errors.reenterToken")}`
                      : ""}
                  </small>
                )}
              </div>
            </div>
          ) : null}
          {step === 1 || metaSignIn ? null : (
            <div className={styles.next}>
              <button
                type="button"
                className={`button ${step === 3 && provider === "waha" && phase !== "connected" && phase !== "help" ? "secondary" : "primary"}`}
                aria-busy={creating || undefined}
                aria-disabled={creating || undefined}
                onClickCapture={guardBusyButton}
                onClick={() =>
                  step === 2
                    ? start()
                    : result
                      ? created(result.id)
                      : closeGuard.requestClose()
                }
              >
                {t(
                  step === 2
                    ? creating
                      ? "tenant.setup.actions.creating"
                      : "tenant.setup.actions.start"
                    : "tenant.setup.actions.view",
                )}
              </button>
            </div>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
