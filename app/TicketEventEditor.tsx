"use client";

import { useId, useState, type ReactNode } from "react";
import { renderBotTemplate } from "../packages/core/src/bot-flow.ts";
import {
  planTicketEvent,
  ticketEvents,
  ticketEventVariables,
  type TicketEvent,
  type TicketEventDefinition,
  type TicketEventNode,
  type TicketQuote,
} from "../packages/core/src/ticket-event-flow.ts";
import { formatNumber } from "../lib/i18n/format.ts";
import { Button } from "./design-system/primitives.tsx";
import { IconButton } from "./design-system/kit.tsx";
import { Choices } from "./event-rules/Choices.tsx";
import styles from "./event-rules/EventRules.module.css";
import { MessageText } from "./event-rules/MessageText.tsx";
import { RuleCard } from "./event-rules/RuleCard.tsx";
import {
  addableActions,
  MAX_RULE_STEPS,
  newNode,
  nextStepId,
  nodeTypes,
  sampleMember,
  sampleValue,
  simpleRule,
  targets,
  ticketEventStarter,
  variableDefault,
  withSimpleRule,
  type Action,
  type Condition,
  type MemberOption,
  type NodeType,
  type SimpleRule,
  type VariableSpec,
} from "./event-rules/rule-shape.ts";
import { useI18n } from "./I18nProvider.tsx";
import { InlineConfirmation } from "./ModalDialog.tsx";

type Props = {
  definition: TicketEventDefinition;
  onChange: (definition: TicketEventDefinition) => void;
  disabled?: boolean;
  memberOptions?: readonly MemberOption[];
};

function reroute(
  node: TicketEventNode,
  from: string,
  to: string,
): TicketEventNode {
  if (node.type === "condition")
    return {
      ...node,
      onTrue: node.onTrue === from ? to : node.onTrue,
      onFalse: node.onFalse === from ? to : node.onFalse,
    };
  return node.type === "end"
    ? node
    : { ...node, next: node.next === from ? to : node.next };
}

function Field({
  children,
  id,
  label,
}: {
  children: ReactNode;
  id: string;
  label: string;
}) {
  return (
    <label className={styles.field} htmlFor={id}>
      <span className={styles.label}>{label}</span>
      {children}
    </label>
  );
}

function Select({
  id,
  label,
  onChange,
  options,
  value,
}: {
  id: string;
  label: string;
  onChange: (value: string) => void;
  options: readonly { value: string; label: string }[];
  value: string;
}) {
  return (
    <Field id={id} label={label}>
      <select
        id={id}
        name={id}
        onChange={(event) => onChange(event.target.value)}
        value={value}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

function TypedValue({
  id,
  label,
  onChange,
  spec,
  value,
}: {
  id: string;
  label: string;
  onChange: (value: string | number | boolean) => void;
  spec: VariableSpec;
  value: string | number | boolean;
}) {
  const { t } = useI18n();
  if (typeof spec !== "string" || spec === "boolean")
    return (
      <Select
        id={id}
        label={label}
        onChange={(next) =>
          onChange(spec === "boolean" ? next === "true" : next)
        }
        options={(typeof spec !== "string" ? spec : ["true", "false"]).map(
          (option) => ({
            value: option,
            label: t(`eventRules.value.${option}`),
          }),
        )}
        value={String(value)}
      />
    );
  return (
    <Field id={id} label={label}>
      <input
        dir="auto"
        id={id}
        name={id}
        onChange={(event) =>
          onChange(
            spec === "number" ? event.target.valueAsNumber : event.target.value,
          )
        }
        step={spec === "number" ? "any" : undefined}
        type={spec === "number" ? "number" : "text"}
        value={String(value)}
      />
    </Field>
  );
}

function CheckFields({
  check,
  event,
  id,
  onChange,
}: {
  check: Condition;
  event: TicketEvent;
  id: string;
  onChange: (check: Condition) => void;
}) {
  const { t } = useI18n();
  const catalog = ticketEventVariables[event];
  const spec = catalog[check.variable] ?? "string";
  const operators = [
    "eq",
    "ne",
    ...(spec === "number" ? ["gt", "gte", "lt", "lte"] : []),
    "exists",
  ];
  return (
    <>
      <Select
        id={`${id}-condition`}
        label={t("eventRules.check.variable")}
        onChange={(variable) =>
          onChange({
            ...check,
            variable,
            operator: "eq",
            value: variableDefault(catalog[variable]!),
          })
        }
        options={Object.keys(catalog)
          // The rule already says which event starts it.
          .filter((key) => key !== "event.kind" || key === check.variable)
          .map((key) => ({
            value: key,
            label: t(`eventRules.variable.${key}`),
          }))}
        value={check.variable}
      />
      <Select
        id={`${id}-operator`}
        label={t("eventRules.check.operator")}
        onChange={(value) => {
          const operator = value as Condition["operator"];
          const { value: previous, ...rest } = check;
          onChange({
            ...rest,
            operator,
            ...(operator === "exists"
              ? {}
              : { value: previous ?? variableDefault(spec) }),
          });
        }}
        options={operators.map((operator) => ({
          value: operator,
          label: t(`eventRules.operator.${operator}`),
        }))}
        value={check.operator}
      />
      {check.operator === "exists" ? null : (
        <TypedValue
          id={`${id}-value`}
          label={t("eventRules.check.value")}
          onChange={(value) => onChange({ ...check, value })}
          spec={spec}
          value={check.value ?? variableDefault(spec)}
        />
      )}
    </>
  );
}

function ActionFields({
  action,
  definition,
  disabled,
  id,
  onChange,
}: {
  action: Action;
  definition: TicketEventDefinition;
  disabled: boolean;
  id: string;
  onChange: (action: Action) => void;
}) {
  const { t } = useI18n();
  const { event } = definition;
  const catalog = ticketEventVariables[event];
  if (action.type === "close_ticket")
    return <p className={styles.note}>{t("eventRules.closeHelp")}</p>;
  const quotes: readonly string[] = [
    "ORIGINAL",
    "LATEST",
    ...(event === "reference_received" ? ["CURRENT"] : []),
    ...(action.type === "reaction" && event === "ticket_closed"
      ? ["REFERENCE_MESSAGES"]
      : []),
    ...(action.type === "reaction" ? [] : ["NONE"]),
  ];
  const quote = (
    <Select
      id={`${id}-quote`}
      label={t(
        action.type === "reaction" ? "eventRules.reactTo" : "eventRules.quote",
      )}
      onChange={(value) =>
        onChange({ ...action, quote: value as TicketQuote } as Action)
      }
      options={quotes.map((value) => ({
        value,
        label: t(`eventRules.quote.${value}`),
      }))}
      value={action.quote}
    />
  );
  const quoteHelp =
    action.quote === "NONE" ? null : (
      <p className={styles.note}>
        {t(
          action.quote === "REFERENCE_MESSAGES"
            ? "eventRules.referenceMessagesHelp"
            : "eventRules.quoteHelp",
        )}
      </p>
    );
  if (action.type === "reaction")
    return (
      <>
        <div className={styles.fields}>
          <Field id={`${id}-emoji`} label={t("eventRules.emoji")}>
            <input
              aria-describedby={`${id}-reaction-help`}
              dir="auto"
              id={`${id}-emoji`}
              name={`${id}-emoji`}
              onChange={(event) =>
                onChange({ ...action, emoji: event.target.value })
              }
              required
              value={action.emoji}
            />
          </Field>
          {quote}
        </div>
        <p className={styles.note} id={`${id}-reaction-help`}>
          {t("eventRules.reactionHelp")}
        </p>
        {quoteHelp}
      </>
    );
  const details = Object.entries(catalog).map(([key, spec]) => ({
    key,
    label: t(`eventRules.variable.${key}`),
    spec,
  }));
  const samples = Object.fromEntries(
    details.map(({ key, spec }) => {
      const value = String(sampleValue(key, definition, "WAHA", t));
      return [key, spec === "string" ? value : t(`eventRules.value.${value}`)];
    }),
  );
  const replyOnce =
    action.type === "format_reply" && action.text.includes("{{reply.text}}");
  return (
    <>
      <MessageText
        addLabel={t("eventRules.addDetail")}
        describedBy={action.type === "format_reply" ? `${id}-help` : undefined}
        details={details}
        disabled={disabled}
        id={`${id}-text`}
        label={t(
          action.type === "format_reply"
            ? "eventRules.replyText"
            : "eventRules.text",
        )}
        offered={details.filter(
          ({ key, spec }) =>
            spec === "string" && !(replyOnce && key === "reply.text"),
        )}
        onChange={(text) => onChange({ ...action, text })}
        value={action.text}
      />
      {action.type === "format_reply" ? (
        <p className={styles.note} id={`${id}-help`}>
          {t("eventRules.replyHelp")}
        </p>
      ) : null}
      <figure className={styles.example}>
        <figcaption>{t("eventRules.example")}</figcaption>
        <p dir="auto">{renderBotTemplate(action.text, samples)}</p>
      </figure>
      <div className={styles.fields}>
        {quote}
        {action.type === "send_text" ? (
          <Select
            id={`${id}-missing`}
            label={t("eventRules.missing")}
            onChange={(value) =>
              onChange({
                ...action,
                missingVariable: value as "ERROR" | "SKIP",
              })
            }
            options={["ERROR", "SKIP"].map((policy) => ({
              value: policy,
              label: t(`eventRules.missing.${policy}`),
            }))}
            value={action.missingVariable}
          />
        ) : null}
      </div>
      {quoteHelp}
    </>
  );
}

export function TicketEventEditor({
  definition,
  onChange,
  disabled = false,
  memberOptions = [],
}: Props) {
  const { t, locale, direction } = useI18n();
  const id = useId();
  const [askEvent, setAskEvent] = useState<TicketEvent | null>(null);
  const [stepList, setStepList] = useState(false);
  const { event, permission } = definition;
  const rule = simpleRule(definition);
  const showSteps = stepList || !rule;
  const replace = (node: TicketEventNode) =>
    onChange({
      ...definition,
      nodes: definition.nodes.map((item) =>
        item.id === node.id ? node : item,
      ),
    });

  function startFrom(next: TicketEvent) {
    const starter = ticketEventStarter(next, t);
    const untitled =
      !definition.name.trim() ||
      definition.name === t(`eventRules.event.${event}`);
    onChange(untitled ? starter : { ...starter, name: definition.name });
    setAskEvent(null);
    setStepList(false);
  }
  function chooseEvent(next: TicketEvent) {
    const untouched =
      JSON.stringify(definition.nodes) ===
      JSON.stringify(ticketEventStarter(event, t).nodes);
    if (untouched) startFrom(next);
    else setAskEvent(next);
  }

  return (
    <section
      aria-label={t("eventRules.rule")}
      className={styles.editor}
      dir={direction}
    >
      <fieldset className={styles.plain} disabled={disabled}>
        <RuleCard hue="violet" icon="bolt" title={t("eventRules.when")}>
          <Select
            id={`${id}-event`}
            label={t("eventRules.when.event")}
            onChange={(value) => chooseEvent(value as TicketEvent)}
            options={ticketEvents.map((value) => ({
              value,
              label: t(`eventRules.event.${value}`),
            }))}
            value={event}
          />
          {askEvent ? (
            <InlineConfirmation
              aria-labelledby={`${id}-replace`}
              cancel={() => setAskEvent(null)}
              className={styles.confirm}
            >
              <h4 id={`${id}-replace`}>{t("eventRules.replace.title")}</h4>
              <p>{t("eventRules.replace.help")}</p>
              <div className={styles.buttons}>
                <Button
                  data-inline-confirm-initial-focus
                  onClick={() => setAskEvent(null)}
                >
                  {t("eventRules.replace.keep")}
                </Button>
                <Button onClick={() => startFrom(askEvent)} variant="primary">
                  {t("eventRules.replace.confirm")}
                </Button>
              </div>
            </InlineConfirmation>
          ) : null}
          {event === "quoted_command" ? (
            <>
              <div className={styles.fields}>
                <Field id={`${id}-command`} label={t("eventRules.command")}>
                  <input
                    aria-describedby={`${id}-command-help`}
                    autoCapitalize="none"
                    dir="ltr"
                    id={`${id}-command`}
                    maxLength={33}
                    name={`${id}-command`}
                    onChange={(event) =>
                      onChange({ ...definition, command: event.target.value })
                    }
                    pattern="/[a-zA-Z][a-zA-Z0-9_-]{0,31}"
                    required
                    spellCheck={false}
                    value={definition.command ?? ""}
                  />
                </Field>
                <Select
                  id={`${id}-permission`}
                  label={t("eventRules.permission")}
                  onChange={(mode) =>
                    onChange({
                      ...definition,
                      permission:
                        mode === "SPECIFIC"
                          ? { mode, memberIds: [] }
                          : { mode: mode as "AGENTS" | "ANYONE" },
                    })
                  }
                  options={["AGENTS", "SPECIFIC", "ANYONE"].map((mode) => ({
                    value: mode,
                    label: t(`eventRules.permission.${mode}`),
                  }))}
                  value={permission?.mode ?? "AGENTS"}
                />
              </div>
              <p className={styles.note} id={`${id}-command-help`}>
                {t("eventRules.commandHelp")}
              </p>
              {permission?.mode === "SPECIFIC" ? (
                <Members
                  chosen={permission.memberIds}
                  name={`${id}-members`}
                  onChange={(memberIds) =>
                    onChange({
                      ...definition,
                      permission: { mode: "SPECIFIC", memberIds },
                    })
                  }
                  options={memberOptions}
                />
              ) : null}
            </>
          ) : null}
        </RuleCard>
        {showSteps ? (
          <StepList
            definition={definition}
            disabled={disabled}
            id={id}
            locale={locale}
            onChange={onChange}
            onSimple={rule ? () => setStepList(false) : undefined}
            replace={replace}
            t={t}
          />
        ) : (
          <SimpleCards
            definition={definition}
            disabled={disabled}
            id={id}
            onChange={onChange}
            onSteps={() => setStepList(true)}
            replace={replace}
            rule={rule}
          />
        )}
      </fieldset>
    </section>
  );
}

function Members({
  chosen,
  name,
  onChange,
  options,
}: {
  chosen: readonly string[];
  name: string;
  onChange: (memberIds: string[]) => void;
  options: readonly MemberOption[];
}) {
  const { t } = useI18n();
  const unavailable =
    !options.length ||
    chosen.some((member) => !options.some((option) => option.id === member));
  return (
    <fieldset className={styles.members}>
      <legend>{t("eventRules.members")}</legend>
      {options.map((member) => (
        <label className={styles.check} key={member.id}>
          <input
            checked={chosen.includes(member.id)}
            name={name}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? [...chosen, member.id]
                  : chosen.filter((value) => value !== member.id),
              )
            }
            type="checkbox"
            value={member.id}
          />
          <span dir="auto">{member.label}</span>
        </label>
      ))}
      {unavailable || !chosen.length ? (
        <p className={styles.note}>
          {t(
            unavailable
              ? "eventRules.problem.membersUnavailable"
              : "eventRules.problem.members",
          )}
        </p>
      ) : null}
    </fieldset>
  );
}

/** Only if every check matches, then these actions in order. */
function SimpleCards({
  definition,
  disabled,
  id,
  onChange,
  onSteps,
  replace,
  rule,
}: {
  definition: TicketEventDefinition;
  disabled: boolean;
  id: string;
  onChange: (definition: TicketEventDefinition) => void;
  onSteps: () => void;
  replace: (node: TicketEventNode) => void;
  rule: SimpleRule;
}) {
  const { t } = useI18n();
  const { event } = definition;
  const { checks, actions } = rule;
  const write = (part: Partial<SimpleRule>) =>
    onChange(withSimpleRule(definition, { ...rule, ...part }));
  const addable = addableActions(event, rule);
  const full = checks.length + actions.length + 1 >= MAX_RULE_STEPS;
  return (
    <>
      <RuleCard hue="sky" icon="tag" title={t("eventRules.onlyIf")}>
        {checks.length ? (
          <ul className={styles.checks} role="list">
            {checks.map((check, index) => (
              <li key={check.id}>
                <CheckFields
                  check={check}
                  event={event}
                  id={`${id}-${check.id}`}
                  onChange={(next) =>
                    write({ checks: checks.with(index, next) })
                  }
                />
                {disabled ? null : (
                  <IconButton
                    icon="trash"
                    label={t("eventRules.check.remove")}
                    onClick={() =>
                      write({ checks: checks.toSpliced(index, 1) })
                    }
                  />
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.always}>{t("eventRules.onlyIf.always")}</p>
        )}
        {disabled ? null : (
          <Button
            className={styles.start}
            disabled={full}
            onClick={() =>
              write({
                checks: [
                  ...checks,
                  newNode(
                    "condition",
                    nextStepId(definition.nodes),
                    rule.endId,
                    event,
                    t,
                  ) as Condition,
                ],
              })
            }
          >
            {t("eventRules.check.add")}
          </Button>
        )}
      </RuleCard>
      <RuleCard hue="teal" icon="send" title={t("eventRules.then")}>
        {actions.length ? (
          <ol className={styles.actions} role="list">
            {actions.map((action, index) => (
              <li key={action.id}>
                <div className={styles.actionHead}>
                  <h4>{t(`eventRules.action.${action.type}`)}</h4>
                  {disabled ? null : (
                    <IconButton
                      icon="trash"
                      label={t("eventRules.action.remove", {
                        action: t(`eventRules.action.${action.type}`),
                      })}
                      onClick={() =>
                        write({ actions: actions.toSpliced(index, 1) })
                      }
                    />
                  )}
                </div>
                <ActionFields
                  action={action}
                  definition={definition}
                  disabled={disabled}
                  id={`${id}-${action.id}`}
                  onChange={replace}
                />
              </li>
            ))}
          </ol>
        ) : (
          <p className={styles.always}>{t("eventRules.then.nothing")}</p>
        )}
        {disabled ? null : (
          <Choices
            label={t("eventRules.action.add")}
            onChoose={(type) =>
              write({
                actions: [
                  ...actions,
                  newNode(
                    type as NodeType,
                    nextStepId(definition.nodes),
                    rule.endId,
                    event,
                    t,
                  ) as Action,
                ],
              })
            }
            options={addable.map((type) => ({
              value: type,
              label: t(`eventRules.action.${type}`),
            }))}
          />
        )}
      </RuleCard>
      {disabled ? null : (
        <button className={styles.link} onClick={onSteps} type="button">
          {t("eventRules.steps.show")}
        </button>
      )}
    </>
  );
}

/** Every step with where it goes next, for rules that branch. */
function StepList({
  definition,
  disabled,
  id,
  locale,
  onChange,
  onSimple,
  replace,
  t,
}: {
  definition: TicketEventDefinition;
  disabled: boolean;
  id: string;
  locale: ReturnType<typeof useI18n>["locale"];
  onChange: (definition: TicketEventDefinition) => void;
  onSimple?: () => void;
  replace: (node: TicketEventNode) => void;
  t: ReturnType<typeof useI18n>["t"];
}) {
  const [newType, setNewType] = useState<NodeType>("condition");
  const [insertAt, setInsertAt] = useState(definition.start);
  const available = nodeTypes(definition.event);
  const selectedType = available.includes(newType) ? newType : available[0]!;
  const insertionTarget = definition.nodes.some((node) => node.id === insertAt)
    ? insertAt
    : definition.start;
  const stepLabel = (key: string) => {
    const index = definition.nodes.findIndex((node) => node.id === key);
    const node = definition.nodes[index];
    return node
      ? t("eventRules.step", {
          number: formatNumber(index + 1, locale),
          type: t(`eventRules.node.${node.type}`),
        })
      : t("eventRules.step.missing");
  };
  const choices = (nodes: readonly TicketEventNode[]) =>
    nodes.map((node) => ({ value: node.id, label: stepLabel(node.id) }));

  function insertNode() {
    const key = nextStepId(definition.nodes);
    // End nodes have no output: append one for an explicit branch target, without silently dropping a path.
    const terminal = selectedType === "end";
    const node = newNode(
      selectedType,
      key,
      insertionTarget,
      definition.event,
      t,
    );
    const nodes = definition.nodes.map((item) =>
      terminal ? item : reroute(item, insertionTarget, key),
    );
    const index = nodes.findIndex((item) => item.id === insertionTarget);
    nodes.splice(terminal ? nodes.length : Math.max(index, 0), 0, node);
    onChange({
      ...definition,
      start:
        !terminal && definition.start === insertionTarget
          ? key
          : definition.start,
      nodes,
    });
  }
  function edge(
    node: TicketEventNode,
    field: "next" | "onTrue" | "onFalse",
    target: string,
  ) {
    const known = definition.nodes.some((item) => item.id === target);
    return (
      <Select
        id={`${id}-${node.id}-${field}`}
        label={t(`eventRules.step.${field}`)}
        onChange={(value) =>
          replace({ ...node, [field]: value } as TicketEventNode)
        }
        options={[
          ...(known
            ? []
            : [{ value: target, label: t("eventRules.step.missing") }]),
          ...choices(definition.nodes.filter((item) => item.id !== node.id)),
        ]}
        value={target}
      />
    );
  }
  return (
    <RuleCard
      action={
        onSimple ? (
          <button className={styles.link} onClick={onSimple} type="button">
            {t("eventRules.steps.hide")}
          </button>
        ) : undefined
      }
      hue="teal"
      icon="route"
      title={t("eventRules.steps")}
    >
      <p className={styles.note}>{t("eventRules.steps.help")}</p>
      <div className={styles.fields}>
        <Select
          id={`${id}-start`}
          label={t("eventRules.steps.start")}
          onChange={(start) => onChange({ ...definition, start })}
          options={choices(definition.nodes)}
          value={definition.start}
        />
        <Field id={`${id}-max`} label={t("eventRules.steps.max")}>
          <input
            id={`${id}-max`}
            max={MAX_RULE_STEPS}
            min={1}
            name={`${id}-max`}
            onChange={(event) =>
              onChange({ ...definition, maxSteps: event.target.valueAsNumber })
            }
            step={1}
            type="number"
            value={
              Number.isFinite(definition.maxSteps) ? definition.maxSteps : ""
            }
          />
        </Field>
      </div>
      <ol className={styles.steps} role="list">
        {definition.nodes.map((node) => {
          const nodeId = `${id}-${node.id}`;
          const removable =
            node.id !== definition.start &&
            !definition.nodes.some(
              (item) => item.id !== node.id && targets(item).includes(node.id),
            );
          return (
            <li key={node.id}>
              <fieldset className={styles.step}>
                <legend>{stepLabel(node.id)}</legend>
                {node.type === "condition" ? (
                  <div className={styles.fields}>
                    <CheckFields
                      check={node}
                      event={definition.event}
                      id={nodeId}
                      onChange={replace}
                    />
                    {edge(node, "onTrue", node.onTrue)}
                    {edge(node, "onFalse", node.onFalse)}
                  </div>
                ) : node.type === "end" ? null : (
                  <>
                    <ActionFields
                      action={node}
                      definition={definition}
                      disabled={disabled}
                      id={nodeId}
                      onChange={replace}
                    />
                    {edge(node, "next", node.next)}
                  </>
                )}
                {disabled ? null : (
                  <>
                    <Button
                      aria-describedby={
                        removable ? undefined : `${nodeId}-remove-help`
                      }
                      className={styles.start}
                      disabled={!removable}
                      onClick={() =>
                        onChange({
                          ...definition,
                          nodes: definition.nodes.filter(
                            (item) => item.id !== node.id,
                          ),
                        })
                      }
                    >
                      {t("eventRules.step.remove")}
                    </Button>
                    {removable ? null : (
                      <p className={styles.note} id={`${nodeId}-remove-help`}>
                        {t("eventRules.step.removeHelp")}
                      </p>
                    )}
                  </>
                )}
              </fieldset>
            </li>
          );
        })}
      </ol>
      {disabled ? null : (
        <fieldset
          className={styles.addStep}
          disabled={definition.nodes.length >= 100}
        >
          <legend>{t("eventRules.step.add")}</legend>
          <div className={styles.fields}>
            <Select
              id={`${id}-new-type`}
              label={t("eventRules.step.type")}
              onChange={(value) => setNewType(value as NodeType)}
              options={available.map((type) => ({
                value: type,
                label: t(`eventRules.node.${type}`),
              }))}
              value={selectedType}
            />
            {selectedType !== "end" ? (
              <Select
                id={`${id}-insert`}
                label={t("eventRules.step.before")}
                onChange={setInsertAt}
                options={choices(definition.nodes)}
                value={insertionTarget}
              />
            ) : null}
          </div>
          <Button className={styles.start} onClick={insertNode}>
            {t("eventRules.step.add")}
          </Button>
          <p className={styles.note}>{t("eventRules.step.addHelp")}</p>
        </fieldset>
      )}
    </RuleCard>
  );
}

/** Render outside the draft form, so Enter in a preview value cannot save a version. */
export function TicketEventPreviewPanel({
  definition,
  memberOptions,
}: Pick<Props, "definition" | "memberOptions">) {
  const { direction } = useI18n();
  return (
    <div className={styles.editor} dir={direction}>
      <TicketEventPreview
        key={definition.event}
        definition={definition}
        memberOptions={memberOptions}
      />
    </div>
  );
}

function TicketEventPreview({
  definition,
  memberOptions,
}: Pick<Props, "definition" | "memberOptions">) {
  const { t, locale } = useI18n();
  const id = useId();
  const [provider, setProvider] = useState<"WAHA" | "META">("WAHA");
  const [shown, setShown] = useState(false);
  const [values, setValues] = useState<
    Record<string, string | number | boolean | undefined>
  >({});
  const [missing, setMissing] = useState<string[]>([]);
  const [actor, setActor] = useState(sampleMember);
  const [facts, setFacts] = useState({
    reactions: true,
    latest: true,
    original: true,
    current: true,
    explicit: definition.event === "quoted_command",
    authorized: true,
    sourceAuthorized: true,
    agent: true,
    activeMember: true,
  });
  const { authorized, explicit } = facts;
  const catalog = ticketEventVariables[definition.event];
  const variables = Object.fromEntries(
    Object.keys(catalog).map((key) => [
      key,
      missing.includes(key)
        ? undefined
        : (values[key] ?? sampleValue(key, definition, provider, t)),
    ]),
  );
  variables["event.kind"] = definition.event;
  variables["provider.kind"] = provider;
  if (Object.hasOwn(catalog, "reply.has_explicit_quote"))
    variables["reply.has_explicit_quote"] = explicit;
  let plan: ReturnType<typeof planTicketEvent> | undefined;
  let blocked = false;
  if (shown)
    try {
      plan = planTicketEvent(definition, {
        provider,
        reactions: facts.reactions,
        variables,
        quotes: {
          ...(facts.latest
            ? { latest: { messageId: "preview-latest", authorized } }
            : {}),
          ...(facts.original
            ? { original: { messageId: "preview-original", authorized } }
            : {}),
          ...(definition.event === "reference_received" && facts.current
            ? { current: { messageId: "preview-current", authorized } }
            : {}),
          explicitRequested: explicit,
          ...(explicit
            ? { explicit: { messageId: "preview-explicit", authorized } }
            : {}),
        },
        actor: {
          memberId: actor,
          activeAgent: facts.agent,
          activeMember: facts.activeMember,
          sourceAuthorized: facts.sourceAuthorized,
        },
      });
    } catch {
      blocked = true;
    }
  const switches: (keyof typeof facts)[] = [
    "reactions",
    "latest",
    "original",
    ...(definition.event === "reference_received"
      ? (["current"] as const)
      : []),
    "explicit",
    "authorized",
    ...(definition.event === "quoted_command"
      ? (["sourceAuthorized", "agent", "activeMember"] as const)
      : []),
  ];
  return (
    <RuleCard
      action={
        <Button onClick={() => setShown(true)}>
          {t("eventRules.test.run")}
        </Button>
      }
      hue="amber"
      icon="play"
      title={t("eventRules.test")}
    >
      <p className={styles.note}>{t("eventRules.test.help")}</p>
      {shown ? (
        <div aria-live="polite" className={styles.result} role="status">
          {blocked ? (
            <p>{t("eventRules.test.blocked")}</p>
          ) : plan ? (
            <>
              <p>
                {t("eventRules.test.summary", {
                  count: formatNumber(plan.effects.length, locale),
                  steps: formatNumber(plan.steps, locale),
                  skipped: formatNumber(plan.skippedNodeIds.length, locale),
                })}
              </p>
              {plan.effects.length ? (
                <ol>
                  {plan.effects.map((effect) => (
                    <li key={effect.nodeId}>
                      <b>{t(`eventRules.action.${effect.type}`)}</b>
                      {"text" in effect ? (
                        <p className={styles.bubble} dir="auto">
                          {effect.text}
                        </p>
                      ) : "emoji" in effect ? (
                        <p>{effect.emoji}</p>
                      ) : null}
                      {effect.type === "reaction" &&
                      effect.referenceMessages ? (
                        <small>{t("eventRules.test.target.references")}</small>
                      ) : "replyToMessageId" in effect &&
                        effect.replyToMessageId ? (
                        <small>
                          {t(
                            `eventRules.test.target.${effect.replyToMessageId.replace("preview-", "")}`,
                          )}
                        </small>
                      ) : null}
                    </li>
                  ))}
                </ol>
              ) : (
                <p>{t("eventRules.test.nothing")}</p>
              )}
            </>
          ) : null}
        </div>
      ) : null}
      <details className={styles.disclosure}>
        <summary>{t("eventRules.test.change")}</summary>
        <div className={styles.stack}>
          <div className={styles.fields}>
            <Select
              id={`${id}-provider`}
              label={t("eventRules.test.provider")}
              onChange={(value) => setProvider(value as "WAHA" | "META")}
              options={["WAHA", "META"].map((value) => ({
                value,
                label: t(`eventRules.value.${value}`),
              }))}
              value={provider}
            />
            {definition.event === "quoted_command" ? (
              <Select
                id={`${id}-actor`}
                label={t("eventRules.test.actor")}
                onChange={setActor}
                options={[
                  { value: sampleMember, label: t("eventRules.sample.agent") },
                  ...(memberOptions ?? []).map((member) => ({
                    value: member.id,
                    label: member.label,
                  })),
                ]}
                value={actor}
              />
            ) : null}
          </div>
          <div className={styles.switches}>
            {switches.map((key) => (
              <label className={styles.check} key={key}>
                <input
                  checked={facts[key]}
                  name={`${id}-${key}`}
                  onChange={(event) =>
                    setFacts({ ...facts, [key]: event.target.checked })
                  }
                  type="checkbox"
                />
                <span>{t(`eventRules.test.${key}`)}</span>
              </label>
            ))}
          </div>
          {Object.entries(catalog)
            .filter(
              ([key]) =>
                key !== "event.kind" &&
                key !== "provider.kind" &&
                key !== "reply.has_explicit_quote",
            )
            .map(([key, spec]) => (
              <fieldset className={styles.sample} key={key}>
                <legend>{t(`eventRules.variable.${key}`)}</legend>
                <label className={styles.check}>
                  <input
                    checked={!missing.includes(key)}
                    name={`${id}-${key}-available`}
                    onChange={(event) =>
                      setMissing(
                        event.target.checked
                          ? missing.filter((item) => item !== key)
                          : [...missing, key],
                      )
                    }
                    type="checkbox"
                  />
                  <span>{t("eventRules.test.available")}</span>
                </label>
                {!missing.includes(key) ? (
                  <TypedValue
                    id={`${id}-${key}`}
                    label={t("eventRules.test.value")}
                    onChange={(value) => setValues({ ...values, [key]: value })}
                    spec={spec}
                    value={variables[key] ?? variableDefault(spec)}
                  />
                ) : null}
              </fieldset>
            ))}
        </div>
      </details>
    </RuleCard>
  );
}
