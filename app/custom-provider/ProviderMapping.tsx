"use client";

import { useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { formatNumber } from "../../lib/i18n/format";
import { arabicMappingMessages as ar } from "../../lib/i18n/messages/ar/provider-mapping";
import { englishMappingMessages as en } from "../../lib/i18n/messages/en/provider-mapping";
import { interpolateMessage } from "../../lib/i18n/translate";
import type { MappingDirection } from "../../packages/connectors/src/custom-http/mapping";
import { hasTargetCollision } from "../../packages/connectors/src/custom-http/pointer";
import {
  previewCustomHttpMapping,
  type MappingPreviewResult,
} from "../../packages/connectors/src/custom-http/preview";
import {
  CANONICAL_FIELDS,
  mappingDraftSchema,
  type CustomProviderDefinition,
} from "../../packages/connectors/src/custom-http/schema";
import { IconButton, Segmented } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import styles from "./ProviderMapping.module.css";

export type ProviderMappingProps = {
  definition: CustomProviderDefinition;
  onChange: (definition: CustomProviderDefinition) => void;
};
type Rule = CustomProviderDefinition["mappings"]["inbound"][number];
const fields = CANONICAL_FIELDS.map((field) => ({
  field,
  path: "/" + field.replaceAll(".", "/"),
}));

function pretty(value: unknown) {
  return JSON.stringify(value, null, 2);
}

// Seed the provider's own shape with synthetic values using the shared mapper.
// Never invert defaults or templates, which can contain operator-supplied data.
function initialSamples(
  { mappings, limits }: CustomProviderDefinition,
  text: string,
) {
  const outbound = pretty({
    messageId: "msg-1",
    participantId: "sender-1",
    participantPhone: "+12025550101",
    text,
  });
  const reversed = mappings.inbound.map(({ source, target }) => ({
    source: target,
    target: source,
    required: false,
  }));
  const seed = preview(
    "outbound",
    { limits, mappings: { inbound: [], outbound: reversed } },
    outbound,
  );
  return { inbound: seed.ok ? pretty(seed.value) : "{}", outbound };
}

function preview(
  direction: MappingDirection,
  { mappings, limits }: Pick<CustomProviderDefinition, "mappings" | "limits">,
  sample: string,
  body?: unknown,
): MappingPreviewResult {
  const draft = JSON.stringify({
    mappings,
    limits,
    ...(body !== undefined ? { outbound: { body } } : {}),
  });
  if (/secret:\/\//iu.test(draft) || /secret:\/\//iu.test(sample))
    return { ok: false, code: "INVALID_MAPPING" };
  return previewCustomHttpMapping(direction, draft, sample);
}

export function ProviderMapping({
  definition,
  onChange,
}: ProviderMappingProps) {
  const { locale } = useI18n();
  const m = { en, ar }[locale];
  const [direction, setDirection] = useState<MappingDirection>("inbound");
  const [samples, setSamples] = useState(() =>
    initialSamples(definition, m.example),
  );
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const { mappings, limits } = definition;
  const rules = mappings[direction];
  const incoming = direction === "inbound";
  const provider = incoming ? "source" : "target";
  const canonical = incoming ? "target" : "source";
  const sample = samples[direction];
  const result = preview(
    direction,
    { mappings, limits },
    sample,
    incoming ? undefined : definition.outbound.body,
  );
  const available = fields.find(
    ({ path }) => !rules.some((rule) => rule[canonical] === path),
  );
  const atLimit =
    rules.length >= limits.maxMappingCount || (incoming && !available);
  const schema =
    mappingDraftSchema.shape.mappings.shape[direction].unwrap().element;

  function problem() {
    if (result.ok) return null;
    if (result.code !== "INVALID_DRAFT") return m[result.code];
    if (hasTargetCollision(rules)) return m.collision;
    const other = incoming ? "outbound" : "inbound";
    const current = mappingDraftSchema.safeParse({
      mappings: { [direction]: rules },
      limits,
    });
    if (current.success) {
      const remaining = mappingDraftSchema.safeParse({
        mappings: { [other]: mappings[other] },
        limits,
      });
      return remaining.success
        ? m.INVALID_DRAFT
        : interpolateMessage(m.other, { direction: m[other] });
    }
    if (!mappingDraftSchema.shape.limits.safeParse(limits).success)
      return m.INVALID_DRAFT;
    if (rules.length > limits.maxMappingCount) return m.limit;
    if (rules.every((rule) => schema.safeParse(rule).success))
      return interpolateMessage(m.depth, {
        depth: formatNumber(limits.maxMappingDepth, locale),
      });
    return m.INVALID_DRAFT;
  }

  function change(next: Rule[]) {
    onChange({ ...definition, mappings: { ...mappings, [direction]: next } });
  }

  function resize(next: Rule[], focus: number) {
    flushSync(() => change(next));
    const root = list.current;
    const control = next.length
      ? root?.querySelectorAll<HTMLInputElement>("input[type=text]")[focus]
      : root?.querySelector("button");
    control?.focus();
  }

  function add() {
    const path = (available ?? fields[0]).path;
    const rule = incoming
      ? { source: "", target: path, required: false }
      : { source: path, target: "", required: false };
    resize([...rules, rule], rules.length);
  }

  const error = problem();
  return (
    <section className={styles.mapper} aria-labelledby={id}>
      <div className={styles.toolbar}>
        <h2 id={id}>{m.title}</h2>
        <Segmented<MappingDirection>
          label={m.direction}
          options={[
            { value: "inbound", label: m.inbound },
            { value: "outbound", label: m.outbound },
          ]}
          value={direction}
          onChange={setDirection}
        />
      </div>
      <div className={styles.split}>
        <div ref={list} className={styles.list}>
          <div className={styles.header} aria-hidden="true">
            <span>{incoming ? m.pointer : m.field}</span>
            <span />
            <span>{incoming ? m.field : m.pointer}</span>
            <span>{m.required}</span>
          </div>
          {rules.map((rule, index) => {
            const number = formatNumber(index + 1, locale);
            const update = (patch: Partial<Rule>) =>
              change(
                rules.map((item, i) =>
                  i === index ? { ...item, ...patch } : item,
                ),
              );
            const invalidPath = !schema.shape[provider].safeParse(
              rule[provider],
            ).success;
            const invalidField = !schema.shape[canonical].safeParse(
              rule[canonical],
            ).success;
            const errorId = id + "-" + index;
            const pointer = (
              <label>
                <span>{m.pointer}</span>
                <input
                  type="text"
                  dir="ltr"
                  spellCheck={false}
                  autoComplete="off"
                  value={rule[provider]}
                  aria-label={m.pointer}
                  aria-invalid={invalidPath || undefined}
                  aria-describedby={invalidPath ? errorId : undefined}
                  onChange={(e) => update({ [provider]: e.target.value })}
                />
              </label>
            );
            const select = (
              <label>
                <span>{m.field}</span>
                <select
                  dir="ltr"
                  value={rule[canonical]}
                  aria-label={m.field}
                  aria-invalid={invalidField || undefined}
                  aria-describedby={invalidField ? errorId : undefined}
                  onChange={(e) => update({ [canonical]: e.target.value })}
                >
                  {invalidField && (
                    <option value={rule[canonical]}>{m.invalidField}</option>
                  )}
                  {fields.map(({ field, path }) => (
                    <option key={path} value={path}>
                      {field}
                    </option>
                  ))}
                </select>
              </label>
            );
            return (
              <div
                key={index}
                role="group"
                aria-label={interpolateMessage(m.row, { number })}
                className={styles.row}
              >
                {incoming ? pointer : select}
                <span className="mirror-rtl">
                  <MarketingIcon name="arrow" />
                </span>
                {incoming ? select : pointer}
                <label className={styles.required}>
                  <input
                    type="checkbox"
                    aria-label={m.required}
                    checked={rule.required}
                    onChange={(e) => update({ required: e.target.checked })}
                  />
                  <span>{m.required}</span>
                </label>
                <IconButton
                  icon="trash"
                  label={interpolateMessage(m.remove, { number })}
                  onClick={() =>
                    resize(
                      rules.filter((_, i) => i !== index),
                      Math.min(index, rules.length - 2),
                    )
                  }
                />
                {(invalidPath || invalidField) && (
                  <span id={errorId} className="field-error">
                    {invalidPath ? m.invalidPointer : m.invalidField}
                  </span>
                )}
              </div>
            );
          })}
          {!rules.length && <span>{m.empty}</span>}
          <div className={styles.actions}>
            <Button onClick={add} disabled={atLimit}>
              <MarketingIcon name="plus" />
              {m.add}
            </Button>
            {atLimit && <span>{m.limit}</span>}
          </div>
        </div>
        <div className={styles.preview}>
          <div className={styles.toolbar}>
            <label htmlFor={id + "-sample"}>{m.sample}</label>
            <span>{m.local}</span>
          </div>
          <textarea
            id={id + "-sample"}
            dir="ltr"
            autoComplete="off"
            spellCheck={false}
            rows={8}
            value={sample}
            aria-invalid={
              (!result.ok && result.code === "INVALID_SAMPLE") || undefined
            }
            aria-describedby={error ? id + "-error" : undefined}
            onChange={(e) =>
              setSamples({ ...samples, [direction]: e.target.value })
            }
          />
          <span id={id + "-result"}>
            {incoming ? m.incomingResult : m.outgoingResult}
          </span>
          <div role="status">
            {error && (
              <span className="field-error" id={id + "-error"}>
                {error}
              </span>
            )}
          </div>
          {result.ok && (
            <textarea
              autoComplete="off"
              spellCheck={false}
              aria-labelledby={id + "-result"}
              dir="ltr"
              rows={7}
              readOnly
              value={pretty(result.value)}
            />
          )}
        </div>
      </div>
    </section>
  );
}
