"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { counted, librarySentence } from "./AutomationLibrary";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "./dialog-close-guard";
import { Card, Tag } from "./design-system/kit";
import { busyButton } from "./design-system/primitives";
import { EditorField, focusFirstInvalidField } from "./EditorForm";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import {
  useActiveRuleSets,
  readActiveRuleSets,
  useRuleDraft,
} from "./rule-sets-client";
import { type RecordRow, type TenantTranslator, apiError } from "./tenant-ui";
import type { RuleMatch, TriggerRule } from "../lib/domain";
import { groupsUsingRule, ruleSentence } from "../lib/automation-library";
import {
  activeSetOf,
  ruleExample,
  rulePattern,
  ruleSnapshot,
  withRule,
  type SavedExample,
} from "../lib/rule-editing";
import { formatDateTime, formatNumber } from "../lib/i18n/format.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import styles from "./Rules.module.css";

const hasBotActionCapability = (row: RecordRow, surface: string) => {
  const capabilities = row.capabilities;
  if (
    !capabilities ||
    typeof capabilities !== "object" ||
    Array.isArray(capabilities)
  )
    return false;
  const surfaces = (capabilities as RecordRow).invocation_surfaces;
  return Array.isArray(surfaces) && surfaces.includes(surface);
};

type RuleField =
  | "name"
  | "prefix"
  | "digits"
  | "pattern"
  | "sample"
  | "action"
  | "success"
  | "failure";

const COMMAND_INPUTS = [{ key: "query", value: "{{message.argument}}" }];
const GROUPS_SHOWN = 6;

async function testRules(
  mutationHeaders: Record<string, string>,
  message: string,
  rules: TriggerRule[],
) {
  const response = await fetch("/api/rules/test", {
    method: "POST",
    headers: { ...mutationHeaders, "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify({ message, sender: "customer", rules }),
  });
  if (!response.ok) throw operatorLocalFailure(await apiError(response));
  return (await response.json()) as {
    normalized?: string;
    matches?: RuleMatch[];
  };
}

export function RuleEditor({
  canWrite,
  close,
  groups,
  mutationHeaders,
  openVersions,
  rows,
  rule,
  saved,
}: {
  canWrite: boolean;
  close: () => void;
  groups: RecordRow[];
  mutationHeaders: Record<string, string>;
  openVersions: () => void;
  rows: TriggerRule[];
  /** null: a new rule. */
  rule: TriggerRule | null;
  /** The next version is saved as a draft; the caller opens its publish check. */
  saved: (draftId: string) => void;
}) {
  const { locale, t } = useI18n();
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const formElement = useRef<HTMLFormElement>(null);
  const { error: setsError, load: loadSets, sets } = useActiveRuleSets();
  const drafts = useRuleDraft(mutationHeaders);
  const [initial] = useState(() => ({
    name: rule?.name ?? "",
    matcherType:
      rule?.matcherType ?? ("exact_length" as TriggerRule["matcherType"]),
    pattern:
      rule && !["exact_length", "prefix_length"].includes(rule.matcherType)
        ? rule.pattern
        : "",
    prefix: rule?.prefix ?? "",
    digitLength: rule?.digitLength ?? 10,
    teamSenderPolicy:
      rule?.teamSenderPolicy ?? ("include" as "include" | "exclude"),
    enabled: rule?.enabled ?? true,
    groupCommand: Boolean(rule?.groupCommand),
    actionId: rule?.groupCommand?.actionId ?? "",
    successReply:
      rule?.groupCommand?.successReply ??
      t("tenant.rules.command.successDefault"),
    failureReply:
      rule?.groupCommand?.failureReply ??
      t("tenant.rules.command.failureDefault"),
  }));
  const [initialInputs] = useState(() => {
    const saved = Object.entries(rule?.groupCommand?.input ?? {}).map(
      ([key, value]) => ({ key, value: String(value) }),
    );
    return saved.length ? saved : COMMAND_INPUTS;
  });
  const [form, setForm] = useState(initial);
  const [commandInputs, setCommandInputs] = useState(initialInputs);
  const [commandActions, setCommandActions] = useState<
    Array<{ action_key: string; name: string }>
  >([]);
  const [chosenList, setChosenList] = useState<string | null>(null);
  const [sample, setSample] = useState(() => {
    const example = rule ? ruleExample(rule) : null;
    return example
      ? t("tenant.rules.sample.investigate", { example })
      : t("tenant.rules.modal.sampleDefault");
  });
  const [testedSignature, setTestedSignature] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    normalized?: string;
    matches?: RuleMatch[];
  } | null>(null);
  const [overlap, setOverlap] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The button last pressed with a rejected field; its errors show until it passes.
  const [rejectedBy, setRejectedBy] = useState<"try" | "publish" | null>(null);

  const candidatePattern = rulePattern(form);
  const candidate = useMemo(
    () =>
      ({
        id: "candidate-rule",
        name: form.name.trim(),
        teamSenderPolicy: form.teamSenderPolicy,
        matcherType: form.matcherType,
        pattern: candidatePattern,
        prefix:
          form.matcherType === "prefix_length" ? form.prefix.trim() : null,
        digitLength: ["exact_length", "prefix_length"].includes(
          form.matcherType,
        )
          ? Number(form.digitLength)
          : null,
        priority: rule?.priority ?? 10,
        enabled: true,
        matchCount: 0,
        version: 1,
        ...(form.groupCommand
          ? {
              groupCommand: {
                actionId: form.actionId,
                input: Object.fromEntries(
                  commandInputs
                    .filter((row) => row.key.trim())
                    .map((row) => [row.key.trim(), row.value]),
                ),
                successReply: form.successReply,
                failureReply: form.failureReply,
              },
            }
          : {}),
      }) satisfies TriggerRule,
    [candidatePattern, commandInputs, form, rule?.priority],
  );
  const signature = useMemo(
    () => JSON.stringify({ candidate, sample }),
    [candidate, sample],
  );
  const currentSignature = useRef(signature);
  useEffect(() => {
    currentSignature.current = signature;
  }, [signature]);
  const safeTestCurrent =
    testedSignature === signature && Boolean(testResult?.matches?.length);
  const dirty = useMemo(
    () =>
      canWrite &&
      (JSON.stringify(form) !== JSON.stringify(initial) ||
        JSON.stringify(commandInputs) !== JSON.stringify(initialInputs)),
    [canWrite, commandInputs, form, initial, initialInputs],
  );
  const guard = useDialogCloseGuard(close, saving, dirty, "rule");
  const source = rule ? sets && activeSetOf(sets, rule.id) : null;
  const list = rule
    ? (source?.id ?? "")
    : (chosenList ?? sets?.[0]?.id ?? "new");
  const groupsByRuleName = useMemo(() => {
    const grouped = new Map<string, RecordRow[]>();
    for (const group of groups) {
      const key = String(group.rule_name ?? "");
      const bucket = grouped.get(key);
      if (bucket) bucket.push(group);
      else grouped.set(key, [group]);
    }
    return grouped;
  }, [groups]);
  const usedBy = useMemo(
    () =>
      rule
        ? groupsUsingRule(rule, groups)
        : (groupsByRuleName.get(sets?.find((set) => set.id === list)?.name ?? "") ??
          []),
    [groups, groupsByRuleName, list, rule, sets],
  );
  const example = useMemo(
    () => ruleExample({ ...candidate, pattern: form.pattern }),
    [candidate, form.pattern],
  );

  const fieldErrors = (
    action: "try" | "publish" | null,
  ): Partial<Record<RuleField, string | null>> => {
    if (!action) return {};
    const publishing = action === "publish";
    const entered = (value: string) =>
      value.trim() ? null : t("automation.fields.enter");
    const digits = ["exact_length", "prefix_length"].includes(form.matcherType);
    const command = publishing && form.groupCommand;
    return {
      name: entered(form.name),
      prefix:
        form.matcherType === "prefix_length" ? entered(form.prefix) : null,
      digits:
        !digits ||
        (Number.isInteger(form.digitLength) &&
          form.digitLength >= 1 &&
          form.digitLength <= 64)
          ? null
          : t("automation.fields.integer", {
              min: formatNumber(1, locale),
              max: formatNumber(64, locale),
            }),
      pattern: digits ? null : entered(form.pattern),
      sample:
        entered(sample) ??
        (publishing && !safeTestCurrent
          ? t("tenant.rules.errors.testBeforeSave")
          : null),
      action: command && !form.actionId ? t("automation.fields.choose") : null,
      success: command ? entered(form.successReply) : null,
      failure: command ? entered(form.failureReply) : null,
    };
  };
  const errors = fieldErrors(rejectedBy);
  const rejects = (action: "try" | "publish") => {
    const rejected = Object.values(fieldErrors(action)).some(Boolean);
    flushSync(() => setRejectedBy(rejected ? action : null));
    if (rejected && formElement.current)
      focusFirstInvalidField(formElement.current);
    return rejected;
  };

  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  const updateForm = <K extends keyof typeof form>(
    key: K,
    value: (typeof form)[K],
  ) => {
    setForm((current) => ({ ...current, [key]: value }));
    forgetTest();
  };
  const forgetTest = () => {
    setTestedSignature(null);
    setTestResult(null);
    setOverlap([]);
    setError(null);
  };
  useEffect(() => {
    if (!form.groupCommand || !canWrite) return;
    let active = true;
    void fetch("/api/bot-flows/actions", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        return response.json() as Promise<
          RecordRow[] | { actions: RecordRow[] }
        >;
      })
      .then((value) => {
        if (!active) return;
        const actions = (Array.isArray(value) ? value : (value.actions ?? []))
          .filter(
            (row) =>
              row.state === "ACTIVE" &&
              hasBotActionCapability(row, "GROUP_COMMAND"),
          )
          .map((row) => ({
            action_key: String(row.action_key),
            name: String(row.name),
          }));
        setCommandActions(actions);
        setForm((current) =>
          current.actionId || !actions[0]
            ? current
            : { ...current, actionId: actions[0].action_key },
        );
      })
      .catch(() => {
        if (active) setError(t("tenant.rules.errors.actions"));
      });
    return () => {
      active = false;
    };
  }, [canWrite, form.groupCommand, t]);

  const testCandidate = async () => {
    if (rejects("try")) return;
    setTesting(true);
    forgetTest();
    try {
      const result = await testRules(mutationHeaders, sample, [candidate]);
      if (currentSignature.current !== signature) return;
      if (!result.matches?.length)
        throw operatorLocalFailure(t("tenant.rules.errors.noReference"));
      setTestResult(result);
      setTestedSignature(signature);
      // Tells about a clash early; the publish check is what stops it.
      const listName = rule
        ? rule.ruleSetName
        : sets?.find((set) => set.id === list)?.name;
      const others = rows.filter(
        (row) =>
          row.enabled && row.id !== rule?.id && row.ruleSetName === listName,
      );
      if (!others.length || (!rule && list === "new")) return;
      const found = new Set(
        result.matches.map((match) => match.normalizedValue),
      );
      const other = await testRules(mutationHeaders, sample, others).catch(
        () => null,
      );
      if (currentSignature.current === signature)
        setOverlap([
          ...new Set(
            (other?.matches ?? [])
              .filter((match) => found.has(match.normalizedValue))
              .map((match) => match.ruleName),
          ),
        ]);
    } catch (problem) {
      setTestedSignature(null);
      setError(
        operatorFailureMessage(problem, t("tenant.rules.errors.safeTest")),
      );
    } finally {
      setTesting(false);
    }
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || rejects("publish")) return;
    setSaving(true);
    setError(null);
    try {
      const tested: SavedExample = {
        name: t("tenant.rules.modal.creationValidation"),
        message: sample,
        sender: "customer",
        expectedMatches:
          testResult?.matches?.map((match) => match.normalizedValue) ?? [],
      };
      if (!rule && list === "new") {
        saved(
          await drafts.saveNewList({
            ...candidate,
            enabled: form.enabled,
            savedExamples: [tested],
          }),
        );
        return;
      }
      // Read again, so a version somebody published meanwhile is never overwritten.
      const current = await readActiveRuleSets();
      const target = rule
        ? activeSetOf(current, rule.id)
        : current.find((set) => set.id === list);
      if (!target)
        throw operatorLocalFailure(t("library.rule.changedElsewhere"));
      const rules = target.rules ?? [];
      const before = rules.find((item) => item.id === rule?.id);
      if (
        rules.some(
          (item) =>
            item !== before &&
            item.name.trim().toLocaleLowerCase("en-US") ===
              candidate.name.toLocaleLowerCase("en-US"),
        )
      )
        throw operatorLocalFailure(t("library.rule.nameTaken"));
      const sameMatch =
        before?.matcherType === candidate.matcherType &&
        before.pattern === candidate.pattern &&
        (before.matcherOptions?.teamSenderPolicy ?? "include") ===
          candidate.teamSenderPolicy;
      const next = ruleSnapshot(
        { ...candidate, enabled: form.enabled },
        sameMatch && before?.savedExamples?.length
          ? before.savedExamples
          : [tested],
      );
      saved(
        await drafts.saveNextVersion(
          target.id,
          withRule(rules, next, rule?.id ?? null),
        ),
      );
    } catch (problem) {
      setError(operatorFailureMessage(problem, t("tenant.rules.errors.save")));
    } finally {
      setSaving(false);
    }
  };

  const title = rule ? rule.name : t("library.rule.newTitle");
  return (
    <form
      aria-labelledby={`${id}-title`}
      className={styles.editor}
      data-unsaved={dirty || undefined}
      noValidate
      onSubmit={submit}
      ref={formElement}
      role="region"
    >
      <header className={styles.editorHead}>
        <button
          className={styles.back}
          onClick={guard.requestClose}
          type="button"
        >
          <MarketingIcon name="chevronstart" />
          {t("library.rule.back")}
        </button>
        <div className={styles.editorTitle}>
          <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
            <bdi>{title}</bdi>
          </h2>
          {rule ? (
            <span>{counted("groups", usedBy.length, locale, t)}</span>
          ) : null}
        </div>
        {canWrite ? (
          <button
            className="button primary"
            disabled={!saving && rule !== null && !dirty}
            {...busyButton(saving)}
          >
            {t(saving ? "tenant.rules.actions.saving" : "library.rule.publish")}
          </button>
        ) : null}
      </header>
      <DirtyCloseConfirmation guard={guard} />
      <div className={styles.columns}>
        <div className={styles.steps}>
          <Card aria-labelledby={`${id}-step-groups`} className={styles.step}>
            <h3 id={`${id}-step-groups`}>
              <span>{formatNumber(1, locale)}</span>
              {t("library.rule.step.groups")}
            </h3>
            {!rule && sets?.length ? (
              <label htmlFor={`${id}-list`}>
                {t("library.rule.addTo")}
                <select
                  id={`${id}-list`}
                  value={list}
                  onChange={(event) => {
                    setChosenList(event.target.value);
                    setOverlap([]);
                  }}
                >
                  {sets.map((set) => (
                    <option key={set.id} value={set.id}>
                      {set.name} ·{" "}
                      {counted("groups", groupsByRuleName.get(set.name)?.length ?? 0, locale, t)}
                    </option>
                  ))}
                  <option value="new">{t("library.rule.newList")}</option>
                </select>
              </label>
            ) : null}
            {setsError ? (
              <div className={styles.problem} role="alert">
                <p>{setsError}</p>
                <button
                  className="button small"
                  onClick={() => void loadSets()}
                  type="button"
                >
                  {t("common.actions.retry")}
                </button>
              </div>
            ) : null}
            {usedBy.length ? (
              <ul className={styles.tags}>
                {usedBy.slice(0, GROUPS_SHOWN).map((group) => (
                  <li key={String(group.id)}>
                    <Tag hue="teal" icon="groups">
                      {String(group.name ?? group.display_name ?? "")}
                    </Tag>
                  </li>
                ))}
                {usedBy.length > GROUPS_SHOWN ? (
                  <li>
                    {t("library.rule.moreGroups", {
                      count: formatNumber(usedBy.length - GROUPS_SHOWN, locale),
                    })}
                  </li>
                ) : null}
              </ul>
            ) : (
              <p className={styles.note}>{t("library.rule.noGroups")}</p>
            )}
          </Card>
          <Card aria-labelledby={`${id}-step-find`} className={styles.step}>
            <h3 id={`${id}-step-find`}>
              <span>{formatNumber(2, locale)}</span>
              {t("library.rule.step.find")}
            </h3>
            {rule && !canWrite ? (
              <>
                <p>
                  {librarySentence({ sentence: ruleSentence(rule) }, locale, t)}
                </p>
                <RuleMatcherCondition rule={rule} locale={locale} t={t} />
              </>
            ) : (
              <>
                <EditorField
                  label={t("tenant.rules.modal.name")}
                  immediateError={errors.name}
                >
                  <input
                    id={`${id}-name`}
                    required
                    maxLength={160}
                    value={form.name}
                    onChange={(event) => updateForm("name", event.target.value)}
                    placeholder={t("tenant.rules.modal.namePlaceholder")}
                  />
                </EditorField>
                <div className={styles.fields}>
                  <label htmlFor={`${id}-matcher`}>
                    {t("tenant.rules.modal.matcherType")}
                    <select
                      id={`${id}-matcher`}
                      value={form.matcherType}
                      onChange={(event) =>
                        updateForm(
                          "matcherType",
                          event.target.value as TriggerRule["matcherType"],
                        )
                      }
                    >
                      <option value="exact_length">
                        {t("tenant.rules.matcher.exact_length")}
                      </option>
                      <option value="prefix_length">
                        {t("tenant.rules.matcher.prefix_length")}
                      </option>
                      <option value="starts_with">
                        {t("tenant.rules.matcher.starts_with")}
                      </option>
                      <option value="contains">
                        {t("tenant.rules.matcher.contains")}
                      </option>
                      <option value="advanced">
                        {t("tenant.rules.matcher.advanced")}
                      </option>
                    </select>
                  </label>
                  {form.matcherType === "prefix_length" ? (
                    <EditorField
                      label={t("tenant.rules.modal.prefix")}
                      immediateError={errors.prefix}
                    >
                      <input
                        id={`${id}-prefix`}
                        dir="auto"
                        required
                        maxLength={64}
                        value={form.prefix}
                        onChange={(event) =>
                          updateForm("prefix", event.target.value)
                        }
                        placeholder={t("tenant.rules.modal.prefixPlaceholder")}
                      />
                    </EditorField>
                  ) : null}
                  {form.matcherType === "exact_length" ||
                  form.matcherType === "prefix_length" ? (
                    <EditorField
                      label={t("tenant.rules.modal.digitLength")}
                      immediateError={errors.digits}
                    >
                      <input
                        id={`${id}-digits`}
                        type="number"
                        required
                        min={1}
                        max={64}
                        value={form.digitLength}
                        onChange={(event) =>
                          updateForm("digitLength", Number(event.target.value))
                        }
                      />
                    </EditorField>
                  ) : (
                    <EditorField
                      label={t(
                        form.matcherType === "advanced"
                          ? "tenant.rules.modal.safeExpression"
                          : "tenant.rules.modal.literalPattern",
                      )}
                      immediateError={errors.pattern}
                    >
                      <input
                        id={`${id}-pattern`}
                        className="mono"
                        dir="auto"
                        required
                        maxLength={240}
                        value={form.pattern}
                        onChange={(event) =>
                          updateForm("pattern", event.target.value)
                        }
                        placeholder={t(
                          form.matcherType === "advanced"
                            ? "tenant.rules.modal.advancedPlaceholder"
                            : "tenant.rules.modal.literalPlaceholder",
                        )}
                      />
                    </EditorField>
                  )}
                </div>
                {example ? (
                  <p className={styles.example}>
                    {t("library.rule.example")} <bdi>{example}</bdi>
                  </p>
                ) : null}
                {form.matcherType === "advanced" ? (
                  <p className={styles.note}>
                    {t("tenant.rules.modal.advancedHelp")}
                  </p>
                ) : null}
                <label className={styles.toggle} htmlFor={`${id}-team-policy`}>
                  {t("tenant.rules.teamPolicy")}
                  <input
                    id={`${id}-team-policy`}
                    type="checkbox"
                    role="switch"
                    checked={form.teamSenderPolicy === "include"}
                    onChange={(event) =>
                      updateForm(
                        "teamSenderPolicy",
                        event.target.checked ? "include" : "exclude",
                      )
                    }
                  />
                </label>
                <EditorField
                  className={styles.try}
                  label={t("tenant.rules.modal.representativeMessage")}
                  immediateError={errors.sample}
                >
                  <textarea
                    id={`${id}-sample`}
                    dir="auto"
                    rows={3}
                    required
                    maxLength={10_000}
                    value={sample}
                    onChange={(event) => {
                      setSample(event.target.value);
                      forgetTest();
                    }}
                  />
                </EditorField>
                <div className={styles.tryActions}>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={saving}
                    {...busyButton(testing)}
                    onClick={() => void testCandidate()}
                  >
                    {t(
                      testing
                        ? "tenant.rules.actions.testingSafely"
                        : "tenant.rules.actions.runSafeTest",
                    )}
                  </button>
                  {safeTestCurrent ? (
                    <div className={styles.found} role="status">
                      {testResult?.matches?.map((match) => (
                        <Tag
                          hue="violet"
                          icon="tag"
                          key={`${match.start}-${match.normalizedValue}`}
                        >
                          {match.normalizedValue}
                        </Tag>
                      ))}
                      <b>{t("tenant.rules.modal.testPassed")}</b>
                    </div>
                  ) : errors.sample ? null : (
                    <p className={styles.note} role="status">
                      {t("tenant.rules.modal.testRequired")}
                    </p>
                  )}
                </div>
                {safeTestCurrent && overlap.length ? (
                  <div className={styles.warning} role="status">
                    <MarketingIcon name="alert" />
                    <p>
                      <b>
                        {t("library.rule.overlap", {
                          name: overlap.join(", "),
                        })}
                      </b>
                      {t("library.rule.overlapHelp")}
                    </p>
                  </div>
                ) : null}
              </>
            )}
          </Card>
          <Card aria-labelledby={`${id}-step-then`} className={styles.step}>
            <h3 id={`${id}-step-then`}>
              <span>{formatNumber(3, locale)}</span>
              {t("library.rule.step.then")}
            </h3>
            <p className={styles.fact}>
              <MarketingIcon name="check" />
              {t("library.rule.opensCase")}
            </p>
            {canWrite ? (
              <>
                <fieldset className={styles.command}>
                  <legend className={styles.hidden}>
                    {t("tenant.rules.command.title")}
                  </legend>
                  <label className={styles.toggle} htmlFor={`${id}-command`}>
                    {t("tenant.rules.command.enable")}
                    <input
                      id={`${id}-command`}
                      type="checkbox"
                      role="switch"
                      checked={form.groupCommand}
                      onChange={(event) => {
                        const enabled = event.target.checked;
                        setForm((current) => ({
                          ...current,
                          groupCommand: enabled,
                          ...(enabled
                            ? { matcherType: "starts_with", pattern: "/status" }
                            : {}),
                          actionId:
                            current.actionId ||
                            commandActions[0]?.action_key ||
                            "",
                        }));
                        if (enabled) setSample("/status 42");
                        forgetTest();
                      }}
                    />
                  </label>
                  {form.groupCommand ? (
                    <div className={styles.commandFields}>
                      <p className={styles.note}>
                        {t("tenant.rules.command.enableBody")}
                      </p>
                      <EditorField
                        label={t("tenant.rules.command.action")}
                        immediateError={errors.action}
                      >
                        <select
                          id={`${id}-action`}
                          required
                          value={form.actionId}
                          onChange={(event) =>
                            updateForm("actionId", event.target.value)
                          }
                        >
                          <option value="">
                            {t("tenant.rules.command.selectAction")}
                          </option>
                          {commandActions.map((action) => (
                            <option
                              key={action.action_key}
                              value={action.action_key}
                            >
                              {action.name}
                            </option>
                          ))}
                        </select>
                      </EditorField>
                      {commandActions.length ? null : (
                        <p className={styles.note}>
                          {t("tenant.rules.command.noActions")}
                        </p>
                      )}
                      <b>{t("tenant.rules.command.input")}</b>
                      {commandInputs.map((row, index) => (
                        <div className={styles.inputRow} key={index}>
                          <input
                            aria-label={t("tenant.rules.command.inputKey")}
                            placeholder={t("tenant.rules.command.inputKey")}
                            value={row.key}
                            maxLength={128}
                            onChange={(event) => {
                              setCommandInputs((current) =>
                                current.map((item, itemIndex) =>
                                  itemIndex === index
                                    ? { ...item, key: event.target.value }
                                    : item,
                                ),
                              );
                              forgetTest();
                            }}
                          />
                          <input
                            aria-label={t("tenant.rules.command.inputValue")}
                            placeholder={t(
                              "tenant.rules.command.inputValueExample",
                            )}
                            dir="auto"
                            value={row.value}
                            maxLength={500}
                            onChange={(event) => {
                              setCommandInputs((current) =>
                                current.map((item, itemIndex) =>
                                  itemIndex === index
                                    ? { ...item, value: event.target.value }
                                    : item,
                                ),
                              );
                              forgetTest();
                            }}
                          />
                          <button
                            type="button"
                            className="button small secondary"
                            disabled={commandInputs.length === 1}
                            onClick={() => {
                              setCommandInputs((current) =>
                                current.filter(
                                  (_, itemIndex) => itemIndex !== index,
                                ),
                              );
                              forgetTest();
                            }}
                          >
                            {t("tenant.rules.command.remove")}
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        className="text-button"
                        onClick={() =>
                          setCommandInputs((current) => [
                            ...current,
                            { key: "", value: "" },
                          ])
                        }
                      >
                        {t("tenant.rules.command.addInput")}
                      </button>
                      <EditorField
                        label={t("tenant.rules.command.successReply")}
                        immediateError={errors.success}
                      >
                        <textarea
                          id={`${id}-success`}
                          dir="auto"
                          rows={2}
                          required
                          maxLength={1000}
                          value={form.successReply}
                          onChange={(event) =>
                            updateForm("successReply", event.target.value)
                          }
                        />
                      </EditorField>
                      <EditorField
                        label={t("tenant.rules.command.failureReply")}
                        immediateError={errors.failure}
                      >
                        <textarea
                          id={`${id}-failure`}
                          dir="auto"
                          rows={2}
                          required
                          maxLength={1000}
                          value={form.failureReply}
                          onChange={(event) =>
                            updateForm("failureReply", event.target.value)
                          }
                        />
                      </EditorField>
                      <p className={styles.note}>
                        {t("tenant.rules.command.variables")}
                      </p>
                    </div>
                  ) : null}
                </fieldset>
                <label className={styles.toggle} htmlFor={`${id}-enabled`}>
                  {t("library.rule.on")}
                  <input
                    id={`${id}-enabled`}
                    type="checkbox"
                    role="switch"
                    checked={form.enabled}
                    onChange={(event) =>
                      updateForm("enabled", event.target.checked)
                    }
                  />
                </label>
              </>
            ) : rule ? (
              <p>
                {t("tenant.rules.state")}:{" "}
                {t(rule.enabled ? "library.state.on" : "library.state.off")}
              </p>
            ) : null}
          </Card>
          {error ? (
            <div className="settings-feedback error" role="alert">
              <span>!</span>
              <p>{error}</p>
            </div>
          ) : null}
        </div>
        {rule ? (
          <Card aria-labelledby={`${id}-versions`} className={styles.versions}>
            <h3 id={`${id}-versions`}>{t("library.rule.versions")}</h3>
            <p>
              <Tag hue="teal">{formatNumber(rule.version, locale)}</Tag>
              <span>
                <b>{t("library.rule.inUse")}</b>
                {source?.activated_at ? (
                  <small>
                    {formatDateTime(String(source.activated_at), locale, {
                      dateStyle: "medium",
                    })}
                  </small>
                ) : null}
              </span>
            </p>
            <button
              className="button secondary"
              onClick={openVersions}
              type="button"
            >
              {t("tenant.rules.compareVersions")}
            </button>
          </Card>
        ) : null}
      </div>
    </form>
  );
}

export function RuleMatcherCondition({
  rule,
  locale,
  t,
}: {
  rule: TriggerRule;
  locale: "en" | "ar";
  t: TenantTranslator;
}) {
  if (rule.matcherType === "advanced")
    return (
      <details className="rule-expression-details">
        <summary>{t("tenant.rules.advancedDetails")}</summary>
        <div className="normalized">
          <small>{t("tenant.rules.expression")}</small>
          <code>
            <bdi>{rule.pattern}</bdi>
          </code>
        </div>
      </details>
    );
  const hasDigitLength =
    rule.matcherType === "exact_length" || rule.matcherType === "prefix_length";
  return (
    <div className="normalized">
      <small>{t("tenant.rules.condition")}</small>
      {hasDigitLength ? (
        <>
          {rule.matcherType === "prefix_length" ? (
            <div>
              <b>{t("tenant.rules.modal.prefix")}: </b>
              <code>
                <bdi dir="auto">
                  {rule.prefix || t("tenant.rules.inspector.notConfigured")}
                </bdi>
              </code>
            </div>
          ) : null}
          <div>
            <b>{t("tenant.rules.modal.digitLength")}: </b>
            <bdi>
              {rule.digitLength == null
                ? t("tenant.rules.inspector.notConfigured")
                : formatNumber(rule.digitLength, locale)}
            </bdi>
          </div>
        </>
      ) : (
        <code>
          <bdi dir="auto">{rule.pattern}</bdi>
        </code>
      )}
    </div>
  );
}
