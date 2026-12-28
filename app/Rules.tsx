"use client";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RuleMatch, TriggerRule } from "../lib/domain";
import { groupsUsingRule, ruleSentence } from "../lib/automation-library";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { formatNumber } from "../lib/i18n/format.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import { type RecordRow, SectionLoading, apiError } from "./tenant-ui";
import { counted, librarySentence } from "./AutomationLibrary";
import { Card, EmptyNote, SectionHead, Tag } from "./design-system/kit";
import { PageActions } from "./PageActions";
import {
  isCurrentUrlView,
  readWindowSearch,
  syncUrlViewParams,
} from "./url-view-state";
import { idempotentHeaders } from "./rule-sets-client";
import styles from "./Rules.module.css";

const RuleEditor = lazy(async () => ({
  default: (await import("./RuleEditor")).RuleEditor,
}));
const RuleGovernanceDialog = lazy(async () => ({
  default: (await import("./RuleVersions")).RuleGovernanceDialog,
}));
const RuleOrder = lazy(async () => ({
  default: (await import("./RuleOrder")).RuleOrder,
}));

export function Rules({
  rows,
  groups,
  onSaved,
  mutationHeaders,
  canCreate,
}: {
  rows: TriggerRule[];
  groups: RecordRow[];
  onSaved: () => void;
  mutationHeaders: Record<string, string>;
  canCreate: boolean;
}) {
  const { locale, t } = useI18n();
  const [sample, setSample] = useState(t("tenant.rules.sample.default"));
  const [result, setResult] = useState<{
    normalized: string;
    matches: RuleMatch[];
    warnings?: Array<{ code?: string }>;
  } | null>(null);
  const [testGroupId, setTestGroupId] = useState(() =>
    String(groups[0]?.id ?? ""),
  );
  const [testSender, setTestSender] = useState<"customer" | "team" | "unknown">(
    "customer",
  );
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ rule: TriggerRule | null } | null>(
    null,
  );
  const [ordering, setOrdering] = useState(false);
  const [versions, setVersions] = useState<{
    start?: { kind: "activate"; id: string };
  } | null>(null);
  const [additionalRuleGroups, setAdditionalRuleGroups] = useState<RecordRow[]>(
    [],
  );
  const [loadingGroups, setLoadingGroups] = useState(false);
  const [groupLoadError, setGroupLoadError] = useState<string | null>(null);
  const [loadedPageHasMore, setLoadedPageHasMore] = useState<boolean | null>(
    null,
  );
  const testOutput = useRef<HTMLDivElement>(null);
  const ruleGroups = [
    ...new Map(
      [...groups, ...additionalRuleGroups].map((group) => [
        String(group.id),
        group,
      ]),
    ).values(),
  ];
  const canLoadMoreGroups = loadedPageHasMore ?? groups.length === 200;
  const testGroup =
    ruleGroups.find((group) => String(group.id) === testGroupId) ??
    ruleGroups[0];
  const testGroupNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const group of groups) {
      const name = String(
        group.name ?? group.display_name ?? t("tenant.rules.tester.defaultGroup"),
      );
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const group of additionalRuleGroups) {
      if (groups.some((existing) => String(existing.id) === String(group.id)))
        continue;
      const name = String(
        group.name ?? group.display_name ?? t("tenant.rules.tester.defaultGroup"),
      );
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return counts;
  }, [additionalRuleGroups, groups, t]);
  const configuredLimit = Number(testGroup?.max_identifiers ?? 20);
  const maxIdentifiers =
    Number.isInteger(configuredLimit) &&
    configuredLimit >= 1 &&
    configuredLimit <= 100
      ? configuredLimit
      : 20;
  const limitExceeded = Boolean(
    result && result.matches.length > maxIdentifiers,
  );
  const warningCodes = [
    ...new Set(
      (result?.warnings ?? [])
        .map((warning) => String(warning.code ?? ""))
        .filter((code) =>
          [
            "OVERLAPPING_RULES",
            "BROAD_MATCH",
            "MATCH_LIMIT_REACHED",
            "TEAM_SENDER_EXCLUDED",
          ].includes(code),
        ),
    ),
  ];
  const loadMoreGroups = async () => {
    const after = String(ruleGroups.at(-1)?.id ?? "");
    if (!after || loadingGroups) return;
    setLoadingGroups(true);
    setGroupLoadError(null);
    try {
      const response = await fetch(
        `/api/groups?limit=200&after=${encodeURIComponent(after)}`,
        { cache: "no-store" },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const next = (await response.json()) as RecordRow[];
      setAdditionalRuleGroups((current) => [
        ...new Map(
          [...current, ...next].map((group) => [String(group.id), group]),
        ).values(),
      ]);
      setLoadedPageHasMore(next.length === 200);
    } catch (problem) {
      setGroupLoadError(
        operatorFailureMessage(
          problem,
          t("tenant.rules.tester.groupLoadFailed"),
        ),
      );
    } finally {
      setLoadingGroups(false);
    }
  };
  const run = async () => {
    if (!rows.length) return;
    setTesting(true);
    setTestError(null);
    try {
      const r = await fetch("/api/rules/test", {
        method: "POST",
        headers: idempotentHeaders(mutationHeaders),
        body: JSON.stringify({
          message: sample,
          sender: testSender,
          rules: rows,
        }),
      });
      if (!r.ok) throw operatorLocalFailure(await apiError(r));
      setResult(await r.json());
    } catch (problem) {
      setResult(null);
      setTestError(
        operatorFailureMessage(problem, t("tenant.rules.errors.test")),
      );
    } finally {
      setTesting(false);
      window.requestAnimationFrame(() =>
        testOutput.current?.focus({ preventScroll: true }),
      );
    }
  };
  const canCreateRef = useRef(canCreate);
  const rowsRef = useRef(rows);
  const openTab = useRef<string | null>(null);
  useEffect(() => {
    canCreateRef.current = canCreate;
    rowsRef.current = rows;
    openTab.current = editing ? (editing.rule?.id ?? "new") : null;
  }, [canCreate, editing, rows]);
  // The address names the open rule, so the library can link to it and Back returns to the list.
  useEffect(() => {
    const restore = () => {
      const search = readWindowSearch();
      if (!isCurrentUrlView(search, "rules")) return;
      const tab = new URLSearchParams(search).get("tab");
      // Back must not throw away an unsaved rule; its own Back button asks first.
      if (openTab.current && tab !== openTab.current && unsaved()) {
        syncUrlViewParams({ tab: openTab.current }, "rules", "push");
        return;
      }
      const rule = rowsRef.current.find((row) => row.id === tab);
      setEditing((current) => {
        if (tab === "new" && canCreateRef.current)
          return current && !current.rule ? current : { rule: null };
        return rule
          ? current?.rule?.id === rule.id
            ? current
            : { rule }
          : null;
      });
    };
    queueMicrotask(restore);
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  const openEditor = useCallback((rule: TriggerRule | null) => {
    setEditing({ rule });
    syncUrlViewParams({ tab: rule?.id ?? "new" }, "rules", "push");
  }, []);
  const closeEditor = useCallback(() => {
    const opened = editing?.rule?.id;
    setEditing(null);
    syncUrlViewParams({ tab: null }, "rules");
    window.requestAnimationFrame(() =>
      document
        .getElementById(opened ? `rule-open-${opened}` : "rule-new")
        ?.focus(),
    );
  }, [editing?.rule?.id]);
  const draftSaved = useCallback(
    (id: string) => {
      if (editing) closeEditor();
      setOrdering(false);
      setVersions({ start: { kind: "activate", id } });
      onSaved();
    },
    [closeEditor, editing, onSaved],
  );
  const groupedRules = useMemo(() => {
    const byList = new Map<string, TriggerRule[]>();
    for (const rule of rows) {
      const list = rule.ruleSetName ?? "";
      const bucket = byList.get(list);
      if (bucket) bucket.push(rule);
      else byList.set(list, [rule]);
    }
    return [...byList.entries()].map(([list, items]) => ({
      list,
      items: items.toSorted((left, right) => left.priority - right.priority),
    }));
  }, [rows]);
  return (
    <div className={`rules-layout ${styles.layout}`}>
      {editing ? (
        <Suspense fallback={<SectionLoading />}>
          <RuleEditor
            key={editing.rule?.id ?? "new"}
            canWrite={canCreate}
            close={closeEditor}
            groups={ruleGroups}
            mutationHeaders={mutationHeaders}
            openVersions={() => setVersions({})}
            rows={rows}
            rule={editing.rule}
            saved={draftSaved}
          />
        </Suspense>
      ) : (
        <>
          <PageActions>
            <button
              type="button"
              className="button secondary"
              onClick={() => setVersions({})}
            >
              {t("tenant.rules.compareVersions")}
            </button>
            {canCreate ? (
              <button
                id="rule-new"
                type="button"
                className="button primary icon-action"
                onClick={() => openEditor(null)}
              >
                <MarketingIcon name="plus" />
                {t("tenant.rules.new")}
              </button>
            ) : null}
          </PageActions>
          <Card aria-labelledby="rules-active-title">
            <SectionHead
              id="rules-active-title"
              title={t(
                rows.length
                  ? "tenant.rules.activeSet"
                  : "tenant.rules.noActiveSet",
              )}
              action={
                canCreate && rows.length > 1 ? (
                  <button
                    type="button"
                    className="button small secondary"
                    onClick={() => setOrdering(true)}
                  >
                    {t("library.rule.changeOrder")}
                  </button>
                ) : null
              }
            />
            {rows.length ? (
              groupedRules.map(({ list, items }) => (
                <div key={list}>
                  {groupedRules.length > 1 ? (
                    <h3 className={styles.listName}>
                      <bdi>{list}</bdi>
                    </h3>
                  ) : null}
                  <ol className={styles.rules}>
                    {items.map((rule, index) => (
                      <RuleRow
                        key={rule.id}
                        rule={rule}
                        position={index + 1}
                        usedCount={groupsUsingRule(rule, ruleGroups).length}
                        openEditor={openEditor}
                      />
                    ))}
                  </ol>
                </div>
              ))
            ) : (
              <EmptyNote
                icon="tag"
                title={t("tenant.rules.noActiveSetBody")}
                action={
                  canCreate ? (
                    <button
                      type="button"
                      className="button primary"
                      onClick={() => openEditor(null)}
                    >
                      {t("tenant.rules.new")}
                    </button>
                  ) : null
                }
              />
            )}
          </Card>
          {rows.length ? (
            <Card className={styles.tester} aria-labelledby="rule-tester-title">
              <SectionHead
                id="rule-tester-title"
                title={t("tenant.rules.tester.title")}
              />
              <label htmlFor="rule-test-sender">
                {t("tenant.rules.tester.sender")}
                <select
                  id="rule-test-sender"
                  value={testSender}
                  onChange={(event) => {
                    setTestSender(
                      event.target.value as "customer" | "team" | "unknown",
                    );
                    setResult(null);
                    setTestError(null);
                  }}
                >
                  <option value="customer">
                    {t("tenant.rules.tester.sender.customer")}
                  </option>
                  <option value="team">
                    {t("tenant.rules.tester.sender.team")}
                  </option>
                  <option value="unknown">
                    {t("tenant.rules.tester.sender.unknown")}
                  </option>
                </select>
              </label>
              <label htmlFor="rule-test-sample">
                <span id="rule-test-sample-label">
                  {t("tenant.rules.tester.sampleLabel")}
                </span>
                <textarea
                  id="rule-test-sample"
                  aria-labelledby="rule-test-sample-label"
                  value={sample}
                  onChange={(e) => {
                    setSample(e.target.value);
                    setResult(null);
                    setTestError(null);
                  }}
                  rows={5}
                />
              </label>
              {ruleGroups.length ? (
                <label>
                  {t("tenant.rules.tester.groupLabel")}
                  <select
                    value={String(testGroup?.id ?? "")}
                    onChange={(event) => {
                      setTestGroupId(event.target.value);
                      setResult(null);
                    }}
                  >
                    {ruleGroups.map((group) => {
                      const name = String(
                        group.name ??
                          group.display_name ??
                          t("tenant.rules.tester.defaultGroup"),
                      );
                      return (
                        <option
                          dir="auto"
                          key={String(group.id)}
                          value={String(group.id)}
                        >
                          {(testGroupNameCounts.get(name) ?? 0) > 1
                            ? t(
                                group.members === null
                                  ? "tenant.rules.tester.groupOptionDetailedUnknown"
                                  : "tenant.rules.tester.groupOptionDetailed",
                                {
                                  name,
                                  connection: String(
                                    group.connection_name ??
                                      t(
                                        "tenant.rules.tester.unknownConnection",
                                      ),
                                  ),
                                  members:
                                    group.members === null
                                      ? ""
                                      : formatNumber(
                                          Number(group.members ?? 0),
                                          locale,
                                        ),
                                },
                              )
                            : name}
                        </option>
                      );
                    })}
                  </select>
                  <small>
                    {t("tenant.rules.tester.groupLimit", {
                      limit: formatNumber(maxIdentifiers, locale),
                    })}
                  </small>
                  {canLoadMoreGroups ? (
                    <button
                      type="button"
                      className="text-button"
                      disabled={loadingGroups}
                      onClick={() => void loadMoreGroups()}
                    >
                      {t(
                        loadingGroups
                          ? "tenant.rules.tester.loadingGroups"
                          : "tenant.rules.tester.loadMoreGroups",
                      )}
                    </button>
                  ) : null}
                  {groupLoadError ? (
                    <small role="alert" className="bot-inline-error">
                      {groupLoadError}
                    </small>
                  ) : null}
                </label>
              ) : null}
              <div className={styles.tryActions}>
                <button
                  type="button"
                  className="button secondary"
                  onClick={run}
                  disabled={testing || !rows.length}
                  aria-controls="rule-test-output"
                >
                  {t(
                    testing
                      ? "tenant.rules.actions.testing"
                      : "tenant.rules.actions.runTest",
                  )}
                </button>
                <span>{t("tenant.rules.tester.digitHelp")}</span>
              </div>
              <div
                id="rule-test-output"
                className="rule-test-output"
                ref={testOutput}
                tabIndex={-1}
                aria-live="polite"
                aria-atomic="true"
              >
                {testError ? (
                  <div
                    className="settings-feedback error rule-test-feedback"
                    role="alert"
                  >
                    <span>!</span>
                    <p>{testError}</p>
                  </div>
                ) : null}
                {!testError && result ? (
                  <div className="test-result">
                    <div
                      className={`result-head ${limitExceeded ? "warning" : ""}`}
                    >
                      <span className="health-icon">
                        {limitExceeded ? "!" : "✓"}
                      </span>
                      <span>
                        <b>
                          {t(
                            `tenant.rules.tester.references.${countForm(result.matches.length)}`,
                            {
                              count: formatNumber(
                                result.matches.length,
                                locale,
                              ),
                            },
                          )}
                        </b>
                        <small>
                          {limitExceeded
                            ? t("tenant.rules.tester.limitExceeded", {
                                limit: formatNumber(maxIdentifiers, locale),
                              })
                            : t(
                                `tenant.rules.tester.supportCases.${countForm(result.matches.length)}`,
                                {
                                  count: formatNumber(
                                    result.matches.length,
                                    locale,
                                  ),
                                },
                              )}
                        </small>
                      </span>
                    </div>
                    {warningCodes.length ? (
                      <ul className="rule-test-warnings">
                        {warningCodes.map((code) => (
                          <li key={code}>
                            {t(`tenant.rules.tester.warning.${code}`)}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <div className="normalized">
                      <small>{t("tenant.rules.normalizedInput")}</small>
                      <code>
                        <bdi>{result.normalized}</bdi>
                      </code>
                    </div>
                    {result.matches.map((m) => (
                      <div className="match" key={`${m.ruleId}-${m.start}`}>
                        <span>
                          <bdi>{m.normalizedValue}</bdi>
                        </span>
                        <small>
                          <bdi>{m.ruleName}</bdi>
                        </small>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </Card>
          ) : null}
          {ordering ? (
            <Suspense fallback={<SectionLoading />}>
              <RuleOrder
                close={() => setOrdering(false)}
                mutationHeaders={mutationHeaders}
                saved={draftSaved}
              />
            </Suspense>
          ) : null}
        </>
      )}
      {versions ? (
        <Suspense fallback={<SectionLoading />}>
          <RuleGovernanceDialog
            canManage={canCreate}
            start={versions.start}
            mutationHeaders={mutationHeaders}
            close={() => setVersions(null)}
            changed={() => {
              if (editing && !unsaved()) closeEditor();
              onSaved();
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

const RuleRow = memo(function RuleRow({
  rule,
  position,
  usedCount,
  openEditor,
}: {
  rule: TriggerRule;
  position: number;
  usedCount: number;
  openEditor: (rule: TriggerRule) => void;
}) {
  const { locale, t } = useI18n();
  return (
    <li>
      <span className={styles.position}>{formatNumber(position, locale)}</span>
      <span className={styles.ruleText}>
        <button
          id={`rule-open-${rule.id}`}
          type="button"
          onClick={() => openEditor(rule)}
        >
          <bdi>{rule.name}</bdi>
        </button>
        <small>
          {librarySentence({ sentence: ruleSentence(rule) }, locale, t)}
        </small>
      </span>
      <span className={styles.used}>
        {counted("groups", usedCount, locale, t)}
      </span>
      {rule.enabled ? (
        <span className={styles.on}>
          <MarketingIcon name="check" />
          {t("library.state.on")}
        </span>
      ) : (
        <Tag>{t("library.state.off")}</Tag>
      )}
    </li>
  );
});

const unsaved = () =>
  Boolean(document.querySelector('.rules-layout [data-unsaved="true"]'));

function countForm(count: number) {
  if (count === 0) return "zero";
  if (count === 1) return "one";
  return "many";
}
