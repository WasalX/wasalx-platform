"use client";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { busyButton } from "./design-system/primitives";
import { focusResult, InlineConfirmation, ModalDialog } from "./ModalDialog";
import { describeRuleChange } from "../lib/rule-version-diff";
import { ruleSetFamily, type RuleSetVersion } from "../lib/rule-editing";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { formatNumber } from "../lib/i18n/format.ts";
import { pluralCategory } from "../lib/i18n/translate.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import {
  type RecordRow,
  type TenantTranslator,
  apiError,
  Status,
  Empty,
} from "./tenant-ui";
import { idempotentHeaders } from "./rule-sets-client";
import styles from "./Rules.module.css";

function ruleReadinessIssue(value: unknown, t: TenantTranslator) {
  const key =
    (
      {
        NO_ENABLED_RULES: "tenant.rules.readiness.issue.noEnabledRules",
        DUPLICATE_MATCHER: "tenant.rules.readiness.issue.duplicateMatcher",
        NO_SAVED_EXAMPLES: "tenant.rules.readiness.issue.noSavedExamples",
        INVALID_SAVED_EXAMPLE:
          "tenant.rules.readiness.issue.invalidSavedExample",
        SAVED_EXAMPLE_MISMATCH:
          "tenant.rules.readiness.issue.savedExampleMismatch",
        OVERLAPPING_RULES: "tenant.rules.readiness.issue.overlappingRules",
        BROAD_MATCH: "tenant.rules.readiness.issue.broadMatch",
        MATCH_LIMIT_REACHED: "tenant.rules.readiness.issue.matchLimitReached",
      } as Record<string, string>
    )[String(value)] ?? "tenant.rules.readiness.issue.unknown";
  return t(key);
}

export function RuleGovernanceDialog({
  canManage,
  start,
  mutationHeaders,
  close,
  changed,
}: {
  canManage: boolean;
  /** Opens the publish or restore check of one version once the list is read. */
  start?: { kind: "activate" | "rollback"; id: string };
  mutationHeaders: Record<string, string>;
  close: () => void;
  changed: () => void;
}) {
  const { locale, t } = useI18n();
  const [versions, setVersions] = useState<RuleSetVersion[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [canLoadOlder, setCanLoadOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [leftId, setLeftId] = useState("");
  const [rightId, setRightId] = useState("");
  const [comparison, setComparison] = useState<RecordRow | null>(null);
  const [comparing, setComparing] = useState(false);
  const [operation, setOperation] = useState<{
    kind: "activate" | "rollback";
    target: RuleSetVersion;
  } | null>(null);
  const [clonePolicies, setClonePolicies] = useState<
    Record<string, "include" | "exclude">
  >({});
  const cloneRequest = useRef<{
    sourceId: string;
    key: string;
    pending: boolean;
    body: string;
  } | null>(null);
  const [cloneSourceId, setCloneSourceId] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<RecordRow | null>(null);
  const [operating, setOperating] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const readinessTarget = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const noticeElement = useRef<HTMLDivElement>(null);
  const firstOlder = useRef<string | null>(null);
  // A new list can remove the button that asked for it, such as Retry or Publish.
  useLayoutEffect(() => {
    if (!versions) return;
    const older =
      firstOlder.current &&
      document.getElementById(`rule-version-${firstOlder.current}`);
    firstOlder.current = null;
    focusResult(older || noticeElement.current || heading.current);
  }, [notice, versions]);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/rule-sets?limit=200", {
        cache: "no-store",
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const value = (await response.json()) as RuleSetVersion[];
      setError(null);
      setVersions(value);
      setCanLoadOlder(value.length === 200);
      const active = value.find((item) => item.state === "ACTIVE");
      const family = active
        ? ruleSetFamily(active)
        : value[0]
          ? ruleSetFamily(value[0])
          : "";
      const prior = value.find(
        (item) => item.state === "RETIRED" && ruleSetFamily(item) === family,
      );
      const draft = value.find(
        (item) => item.state === "DRAFT" && ruleSetFamily(item) === family,
      );
      setLeftId((current) =>
        value.some((item) => item.id === current)
          ? current
          : ((prior ?? draft ?? active)?.id ?? ""),
      );
      setRightId((current) =>
        value.some((item) => item.id === current)
          ? current
          : (active?.id ?? draft?.id ?? ""),
      );
    } catch (problem) {
      setError(
        operatorFailureMessage(problem, t("tenant.rules.errors.versionsLoad")),
      );
    } finally {
      setLoading(false);
    }
  }, [t]);
  const loadOlder = async () => {
    const before = versions?.at(-1)?.id;
    if (!before || loadingOlder) return;
    setLoadingOlder(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/rule-sets?limit=200&before=${encodeURIComponent(before)}`,
        { cache: "no-store" },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const next = (await response.json()) as RuleSetVersion[];
      firstOlder.current = next[0]?.id ?? null;
      setVersions((current) => [
        ...(current ?? []),
        ...next.filter(
          (item) => !current?.some((existing) => existing.id === item.id),
        ),
      ]);
      setCanLoadOlder(next.length === 200);
    } catch (problem) {
      setError(
        operatorFailureMessage(problem, t("tenant.rules.errors.versionsLoad")),
      );
    } finally {
      setLoadingOlder(false);
    }
  };
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);
  const compare = async () => {
    if (!leftId || !rightId || comparing) return;
    setComparing(true);
    setError(null);
    setComparison(null);
    try {
      const response = await fetch(
        `/api/rule-sets/compare?left=${encodeURIComponent(leftId)}&right=${encodeURIComponent(rightId)}`,
        { cache: "no-store" },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      setComparison((await response.json()) as RecordRow);
    } catch (problem) {
      setError(
        operatorFailureMessage(problem, t("tenant.rules.errors.compare")),
      );
    } finally {
      setComparing(false);
    }
  };
  const prepare = async (
    kind: "activate" | "rollback",
    target: RuleSetVersion,
  ) => {
    if (operating || cloneRequest.current?.pending) return;
    setError(null);
    setReadiness(null);
    setConfirmation("");
    readinessTarget.current = target.id;
    setOperation({ kind, target });
    try {
      const response = await fetch(
        `/api/rule-sets/${encodeURIComponent(target.id)}/readiness`,
        { cache: "no-store" },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const next = (await response.json()) as RecordRow;
      // Ignore a readiness answer for a version the operator has already moved away from.
      if (readinessTarget.current === target.id) setReadiness(next);
    } catch (problem) {
      if (readinessTarget.current !== target.id) return;
      setOperation(null);
      setError(
        operatorFailureMessage(problem, t("tenant.rules.errors.readiness")),
      );
    }
  };
  const execute = async () => {
    if (!operation || operating || readiness?.ready !== true) return;
    const active = versions?.find(
      (item) =>
        item.state === "ACTIVE" &&
        ruleSetFamily(item) === ruleSetFamily(operation.target),
    );
    setOperating(true);
    setError(null);
    try {
      const body =
        operation.kind === "activate"
          ? {
              expectedRevision: Number(operation.target.revision),
              expectedActiveRuleSetId: active?.id ?? null,
              expectedActiveRevision: active ? Number(active.revision) : null,
            }
          : {
              expectedSourceRevision: Number(operation.target.revision),
              expectedActiveRuleSetId: active?.id ?? null,
              expectedActiveRevision: active ? Number(active.revision) : null,
            };
      const response = await fetch(
        `/api/rule-sets/${encodeURIComponent(operation.target.id)}/${operation.kind}`,
        {
          method: "POST",
          headers: idempotentHeaders(mutationHeaders),
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      setNotice(
        t(
          operation.kind === "activate"
            ? "tenant.rules.notice.activated"
            : "tenant.rules.notice.restored",
          { version: formatNumber(operation.target.version, locale) },
        ),
      );
      setOperation(null);
      setReadiness(null);
      await load();
      changed();
    } catch (problem) {
      setError(
        operatorFailureMessage(problem, t("tenant.rules.errors.operation")),
      );
    } finally {
      setOperating(false);
    }
  };
  const cloneVersion = async (target: RuleSetVersion) => {
    if (operating || cloneRequest.current?.pending) return;
    if (cloneRequest.current && cloneRequest.current.sourceId !== target.id)
      return;
    const rules = (target.rules ?? []).map((rule, index) => ({
      name: rule.name,
      matcherType: rule.matcherType,
      pattern: rule.pattern,
      matcherOptions: {
        ...(rule.matcherOptions ?? {}),
        teamSenderPolicy:
          clonePolicies[`${target.id}:${index}`] ??
          rule.matcherOptions?.teamSenderPolicy ??
          "include",
      },
      priority: rule.priority,
      enabled: rule.enabled,
      savedExamples: rule.savedExamples,
    }));
    const request = cloneRequest.current ?? {
      sourceId: target.id,
      key: crypto.randomUUID(),
      pending: false,
      body: JSON.stringify({ rules }),
    };
    cloneRequest.current = request;
    setCloneSourceId(request.sourceId);
    request.pending = true;
    setOperating(true);
    setError(null);
    let rejected = false;
    try {
      const response = await fetch(
        `/api/rule-sets/${encodeURIComponent(target.id)}/clone`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": request.key },
          body: request.body,
        },
      );
      if (!response.ok) {
        rejected = response.status < 500;
        throw operatorLocalFailure(await apiError(response));
      }
      const result = (await response.json()) as { resultId: string };
      cloneRequest.current = null;
      setNotice(t("tenant.rules.notice.cloned"));
      setLeftId(result.resultId);
      await load();
      // Only now: its button stays the busy one until the list is read again.
      setCloneSourceId(null);
      changed();
    } catch (problem) {
      setError(operatorFailureMessage(problem, t("common.errors.network")));
      // A definite rejection releases the other clone actions; an unknown outcome keeps the retry key.
      if (rejected) {
        cloneRequest.current = null;
        setCloneSourceId(null);
      }
    } finally {
      request.pending = false;
      setOperating(false);
    }
  };
  const prepareRef = useRef(prepare);
  useEffect(() => {
    prepareRef.current = prepare;
  });
  const started = useRef(false);
  useEffect(() => {
    if (!start || started.current || !versions) return;
    started.current = true;
    const target = versions.find((item) => item.id === start.id);
    if (target && canManage)
      queueMicrotask(() => void prepareRef.current(start.kind, target));
  }, [canManage, start, versions]);
  const items = versions ?? [];
  const left = items.find((item) => item.id === leftId);
  const comparable = left
    ? items.filter(
        (item) =>
          ruleSetFamily(item) === ruleSetFamily(left) && item.id !== left.id,
      )
    : items;
  const changes = Array.isArray(comparison?.changes)
    ? (comparison.changes as RecordRow[])
    : [];
  const presentedChanges = changes.map((change) => {
    const fields = change.kind === "CHANGED" ? describeRuleChange(change) : [];
    return {
      change,
      fields,
      kind:
        change.kind === "CHANGED" && fields.length === 0
          ? "UNCHANGED"
          : String(change.kind),
    };
  });
  const comparisonSummary = {
    added: presentedChanges.filter((change) => change.kind === "ADDED").length,
    removed: presentedChanges.filter((change) => change.kind === "REMOVED")
      .length,
    changed: presentedChanges.filter((change) => change.kind === "CHANGED")
      .length,
    unchanged: presentedChanges.filter((change) => change.kind === "UNCHANGED")
      .length,
  };
  const blockers = Array.isArray(readiness?.blockers)
    ? (readiness.blockers as RecordRow[])
    : [];
  const warnings = Array.isArray(readiness?.warnings)
    ? (readiness.warnings as RecordRow[])
    : [];
  return (
    <ModalDialog
      close={operating ? () => {} : close}
      className="modal-backdrop"
      aria-labelledby="rule-history-title"
    >
      <div className="modal rule-governance-dialog">
        <div className="modal-head">
          <div>
            <h2 id="rule-history-title" ref={heading} tabIndex={-1}>
              {t("tenant.rules.governance.title")}
            </h2>
          </div>
          <button
            disabled={operating}
            aria-label={t("tenant.rules.governance.close")}
            onClick={close}
          >
            ×
          </button>
        </div>
        {notice ? (
          <div
            className="settings-feedback success"
            ref={noticeElement}
            role="status"
            tabIndex={-1}
          >
            <span>✓</span>
            <p>{notice}</p>
          </div>
        ) : null}
        {error ? (
          <div className="settings-feedback error" role="alert">
            <span>!</span>
            <p>{error}</p>
            {versions === null ? (
              <button
                className="button small"
                {...busyButton(loading)}
                onClick={() => void load()}
              >
                {t(loading ? "common.status.loading" : "common.actions.retry")}
              </button>
            ) : (
              <button className="text-button" onClick={() => setError(null)}>
                {t("tenant.rules.actions.dismiss")}
              </button>
            )}
          </div>
        ) : null}
        {loading && versions === null && !error ? (
          <div className="review-loading" role="status">
            <span />
            <span />
            <b>{t("tenant.rules.governance.loading")}</b>
          </div>
        ) : error && versions === null ? null : items.length ? (
          <div className="rule-governance-body">
            <section
              className="rule-version-list"
              aria-labelledby="version-list-heading"
            >
              <div className="connection-detail-section-head">
                <div>
                  <h3 id="version-list-heading">
                    {t("tenant.rules.governance.history")}
                  </h3>
                </div>
                <button
                  className="button small secondary"
                  {...busyButton(loading)}
                  onClick={() => void load()}
                >
                  {t(
                    loading
                      ? "tenant.rules.actions.refreshing"
                      : "tenant.rules.actions.refresh",
                  )}
                </button>
              </div>
              {items.map((item) => (
                <article
                  id={`rule-version-${item.id}`}
                  key={item.id}
                  tabIndex={-1}
                >
                  <span className="rule-version-number">
                    {t("tenant.rules.versionShort")}
                    <bdi>{formatNumber(item.version, locale)}</bdi>
                  </span>
                  <span>
                    <b>
                      <bdi>{item.name}</bdi>
                    </b>
                    <small>
                      {t(
                        `tenant.rules.ruleCount.${pluralCategory(locale, item.rules?.length ?? 0)}`,
                        {
                          count: formatNumber(item.rules?.length ?? 0, locale),
                        },
                      )}{" "}
                      · {t("tenant.rules.revision")}{" "}
                      <bdi>{formatNumber(item.revision, locale)}</bdi>
                    </small>
                  </span>
                  <Status value={item.state} />
                  <span className="rule-version-actions">
                    {canManage
                      ? (item.rules ?? []).map((rule, index) => (
                          <label
                            className={styles.policy}
                            key={`${item.id}:${index}`}
                          >
                            <bdi>{String(rule.name)}</bdi>
                            <select
                              disabled={operating || cloneSourceId !== null}
                              value={
                                clonePolicies[`${item.id}:${index}`] ??
                                String(
                                  rule.matcherOptions?.teamSenderPolicy ??
                                    "include",
                                )
                              }
                              onChange={(event) =>
                                setClonePolicies((current) => ({
                                  ...current,
                                  [`${item.id}:${index}`]: event.target
                                    .value as "include" | "exclude",
                                }))
                              }
                            >
                              <option value="include">
                                {t("tenant.rules.teamPolicy.include")}
                              </option>
                              <option value="exclude">
                                {t("tenant.rules.teamPolicy.exclude")}
                              </option>
                            </select>
                          </label>
                        ))
                      : null}
                    {canManage ? (
                      <button
                        className="button small secondary"
                        disabled={
                          cloneSourceId === null
                            ? operating
                            : cloneSourceId !== item.id
                        }
                        {...busyButton(operating && cloneSourceId === item.id)}
                        onClick={() => void cloneVersion(item)}
                      >
                        {t(
                          operating && cloneSourceId === item.id
                            ? "tenant.rules.actions.recording"
                            : "tenant.rules.actions.clone",
                        )}
                      </button>
                    ) : null}
                    <button
                      className="text-button"
                      onClick={() => {
                        setLeftId(item.id);
                        setComparison(null);
                        setRightId((current) => {
                          const right = items.find(
                            (other) => other.id === current,
                          );
                          return right &&
                            right.id !== item.id &&
                            ruleSetFamily(right) === ruleSetFamily(item)
                            ? current
                            : (items.find(
                                (other) =>
                                  other.id !== item.id &&
                                  ruleSetFamily(other) === ruleSetFamily(item),
                              )?.id ?? "");
                        });
                      }}
                    >
                      {t("tenant.rules.actions.compare")}
                    </button>
                    {canManage && item.state === "DRAFT" ? (
                      <button
                        className="button small"
                        onClick={() => void prepare("activate", item)}
                      >
                        {t("tenant.rules.actions.activateEllipsis")}
                      </button>
                    ) : null}
                    {canManage && item.state === "RETIRED" ? (
                      <button
                        className="button small secondary"
                        onClick={() => void prepare("rollback", item)}
                      >
                        {t("tenant.rules.actions.rollbackEllipsis")}
                      </button>
                    ) : null}
                  </span>
                </article>
              ))}
              {canLoadOlder ? (
                <div className="audit-pagination">
                  <button
                    className="button secondary"
                    {...busyButton(loadingOlder)}
                    onClick={() => void loadOlder()}
                  >
                    {t(
                      loadingOlder
                        ? "tenant.rules.governance.loadingOlder"
                        : "tenant.rules.governance.loadOlder",
                    )}
                  </button>
                </div>
              ) : null}
            </section>
            <section
              className="rule-compare-panel"
              aria-labelledby="rule-compare-heading"
            >
              <div className="connection-detail-section-head">
                <div>
                  <h3 id="rule-compare-heading">
                    {t("tenant.rules.comparison.title")}
                  </h3>
                </div>
              </div>
              <div className="rule-compare-selectors">
                <label>
                  {t("tenant.rules.comparison.from")}
                  <select
                    value={leftId}
                    onChange={(event) => {
                      setLeftId(event.target.value);
                      setComparison(null);
                      const selected = items.find(
                        (item) => item.id === event.target.value,
                      );
                      const candidate = items.find(
                        (item) =>
                          selected &&
                          ruleSetFamily(item) === ruleSetFamily(selected) &&
                          item.id !== selected.id,
                      );
                      setRightId(candidate?.id ?? "");
                    }}
                  >
                    {items.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name} · {t("tenant.rules.versionShort")}
                        {formatNumber(item.version, locale)} ·{" "}
                        {t(`tenant.rules.state.${item.state.toLowerCase()}`)}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="reading-arrow" aria-hidden="true">
                  <MarketingIcon name="arrow" />
                </span>
                <label>
                  {t("tenant.rules.comparison.to")}
                  <select
                    value={rightId}
                    onChange={(event) => {
                      setRightId(event.target.value);
                      setComparison(null);
                    }}
                  >
                    {comparable.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name} · {t("tenant.rules.versionShort")}
                        {formatNumber(item.version, locale)} ·{" "}
                        {t(`tenant.rules.state.${item.state.toLowerCase()}`)}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  className="button primary"
                  disabled={
                    !comparing && (!leftId || !rightId || leftId === rightId)
                  }
                  {...busyButton(comparing)}
                  onClick={() => void compare()}
                >
                  {t(
                    comparing
                      ? "tenant.rules.actions.comparing"
                      : "tenant.rules.actions.compare",
                  )}
                </button>
              </div>
              {comparison ? (
                <div className="rule-comparison-result">
                  <div className="rule-comparison-summary">
                    <span>
                      <b>{formatNumber(comparisonSummary.added, locale)}</b>
                      <small>{t("tenant.rules.comparison.added")}</small>
                    </span>
                    <span>
                      <b>{formatNumber(comparisonSummary.removed, locale)}</b>
                      <small>{t("tenant.rules.comparison.removed")}</small>
                    </span>
                    <span>
                      <b>{formatNumber(comparisonSummary.changed, locale)}</b>
                      <small>{t("tenant.rules.comparison.changed")}</small>
                    </span>
                    <span>
                      <b>{formatNumber(comparisonSummary.unchanged, locale)}</b>
                      <small>{t("tenant.rules.comparison.unchanged")}</small>
                    </span>
                  </div>
                  <div className="rule-change-list">
                    {presentedChanges.map(({ change, fields, kind }, index) => (
                      <div key={`${String(change.name)}-${index}`}>
                        <Status value={kind} />
                        <span>
                          <b>
                            <bdi>{String(change.name)}</bdi>
                          </b>
                          {kind === "CHANGED" ? (
                            <ul
                              className="rule-change-evidence"
                              aria-label={t(
                                "tenant.rules.comparison.changedFields",
                                { name: String(change.name) },
                              )}
                            >
                              {fields.map((field) => (
                                <li key={field.key}>
                                  <bdi>{field.summary}</bdi>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <small>
                              {t(
                                kind === "UNCHANGED" &&
                                  change.kind === "CHANGED"
                                  ? "tenant.rules.comparison.noMaterialChanges"
                                  : `tenant.rules.change.${kind.toLowerCase()}`,
                              )}
                            </small>
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="rule-history-empty">
                  <span>◇</span>
                  <div>
                    <b>{t("tenant.rules.comparison.selectTwo")}</b>
                    <p>{t("tenant.rules.comparison.readOnly")}</p>
                  </div>
                </div>
              )}
            </section>
            {operation ? (
              <InlineConfirmation
                busy={operating}
                className={`rule-operation-confirm ${operation.kind}`}
                aria-labelledby="rule-operation-title"
                cancel={() => {
                  setOperation(null);
                  setReadiness(null);
                  setConfirmation("");
                }}
              >
                <div>
                  <h3 id="rule-operation-title">
                    {t(
                      operation.kind === "activate"
                        ? "tenant.rules.operation.activateTitle"
                        : "tenant.rules.operation.restoreTitle",
                      {
                        version: formatNumber(operation.target.version, locale),
                      },
                    )}
                  </h3>
                  <p>
                    {t(
                      operation.kind === "activate"
                        ? "tenant.rules.operation.activateBody"
                        : "tenant.rules.operation.restoreBody",
                    )}
                  </p>
                </div>
                {readiness ? (
                  <div
                    className={`rule-readiness ${readiness.ready === true ? "ready" : "blocked"}`}
                  >
                    <span>{readiness.ready === true ? "✓" : "!"}</span>
                    <div>
                      <b>
                        {t(
                          readiness.ready === true
                            ? "tenant.rules.readiness.passed"
                            : "tenant.rules.readiness.blocked",
                        )}
                      </b>
                      <small>
                        <bdi>
                          {formatNumber(
                            Number(readiness.enabledRuleCount ?? 0),
                            locale,
                          )}
                        </bdi>{" "}
                        {t("tenant.rules.readiness.enabledRules")} ·{" "}
                        <bdi>
                          {formatNumber(
                            Number(readiness.checkedExamples ?? 0),
                            locale,
                          )}
                        </bdi>{" "}
                        {t("tenant.rules.readiness.examplesChecked")}
                      </small>
                    </div>
                  </div>
                ) : (
                  <div className="review-loading compact" role="status">
                    <span />
                    <b>{t("tenant.rules.readiness.checking")}</b>
                  </div>
                )}
                {blockers.length ? (
                  <ul className="rule-issue-list blockers">
                    {blockers.map((item, index) => (
                      <li key={`${String(item.code)}-${index}`}>
                        <b>{ruleReadinessIssue(item.code, t)}</b>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {warnings.length ? (
                  <ul className="rule-issue-list warnings">
                    {warnings.map((item, index) => (
                      <li key={`${String(item.code)}-${index}`}>
                        <b>{ruleReadinessIssue(item.code, t)}</b>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {operation.kind === "rollback" ? (
                  <div className="rule-rollback-confirmation">
                    <span id="rule-rollback-instruction">
                      {t("tenant.rules.operation.typeRollback")}{" "}
                      <code dir="ltr">
                        {t("tenant.rules.operation.rollbackConfirmation")}
                      </code>{" "}
                      {t("tenant.rules.operation.typeRollbackSuffix")}
                    </span>
                    <label htmlFor="rule-rollback-phrase">
                      {t("tenant.rules.operation.confirmationLabel")}
                    </label>
                    <input
                      aria-describedby="rule-rollback-instruction"
                      autoComplete="off"
                      dir="ltr"
                      id="rule-rollback-phrase"
                      onChange={(event) => setConfirmation(event.target.value)}
                      spellCheck={false}
                      value={confirmation}
                    />
                  </div>
                ) : null}
                <div className="modal-actions">
                  <button
                    className="button secondary"
                    data-inline-confirm-initial-focus
                    disabled={operating}
                    onClick={() => {
                      setOperation(null);
                      setReadiness(null);
                      setConfirmation("");
                    }}
                  >
                    {t("tenant.rules.actions.cancel")}
                  </button>
                  <button
                    className={
                      operation.kind === "activate"
                        ? "button primary"
                        : "button connection-detail-danger-button"
                    }
                    disabled={
                      !operating &&
                      (readiness?.ready !== true ||
                        (operation.kind === "rollback" &&
                          confirmation !== "ROLLBACK"))
                    }
                    {...busyButton(operating)}
                    onClick={() => void execute()}
                  >
                    {t(
                      operating
                        ? "tenant.rules.actions.recording"
                        : operation.kind === "activate"
                          ? "tenant.rules.actions.activateVersion"
                          : "tenant.rules.actions.createRollback",
                    )}
                  </button>
                </div>
              </InlineConfirmation>
            ) : null}
          </div>
        ) : (
          <Empty
            title={t("tenant.rules.empty.title")}
            body={t("tenant.rules.empty.body")}
          />
        )}
      </div>
    </ModalDialog>
  );
}
