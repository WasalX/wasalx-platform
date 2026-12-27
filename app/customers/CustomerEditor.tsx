"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  customerConflicts,
  keepConflictWith,
  type CustomerConflict,
} from "../../lib/customers";
import type { SupportQueueOrigin } from "../../lib/client-routing-draft";
import { formatList, formatNumber } from "../../lib/i18n/format";
import {
  ClientRoutingRowError,
  parseClientRouting,
  type ClientRoutingDefinition,
} from "../../packages/core/src/client-routing";
import { Card, hueFor, Segmented, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { ModalDialog } from "../ModalDialog";
import { CustomerAvatar, RoutingQueueWarnings } from "./CustomerList";
import {
  groupLabel,
  isolate,
  matcherKindLabel,
  sourceKindLabel,
  type RoutingCatalog,
  type RoutingIntegration,
  type Row,
} from "./shared";
import styles from "./customers.module.css";

type Source = ClientRoutingDefinition["sources"][number];
type Customer = ClientRoutingDefinition["clients"][number];
type Matcher = Customer["matchers"][number];
type Step = "customers" | "sources" | "everyone";

const PAGE = 25;

/** A new customer goes where unmatched conversations go until someone picks a team. */
export function withNewCustomer(
  value: ClientRoutingDefinition,
  name: string,
): ClientRoutingDefinition {
  const sourceId = (
    value.sources.find((source) => source.kind === "MANUAL") ??
    value.sources[0]!
  ).id;
  return {
    ...value,
    clients: [
      ...value.clients,
      {
        id: nextId(
          "client",
          value.clients.map((client) => client.id),
        ),
        name,
        routeSourceId: sourceId,
        zammadGroupId: value.fallback.zammadGroupId,
        matchers: [{ kind: "DOMAIN", value: "", sourceId }],
      },
    ],
  };
}

export function RoutingDraftEditor({
  value,
  initial,
  openCustomer,
  separateDraft,
  connections,
  busy,
  externalConnectorsEnabled,
  setValue,
  cancel,
  save,
  catalog,
  catalogAvailable,
  integrations,
  error,
  supportOrigin,
}: {
  value: ClientRoutingDefinition;
  /** The saved list this draft starts from; anything else is an unsaved change. */
  initial: ClientRoutingDefinition;
  openCustomer: number | null;
  /** Version number of a newer draft that this one does not include. */
  separateDraft: number | null;
  error: string | null;
  supportOrigin: SupportQueueOrigin;
  connections: Row[];
  busy: boolean;
  externalConnectorsEnabled: boolean;
  setValue: (value: ClientRoutingDefinition) => void;
  cancel: () => void;
  save: (event: React.FormEvent) => Promise<void>;
  catalog: RoutingCatalog;
  catalogAvailable: boolean;
  integrations: RoutingIntegration[];
}) {
  const { locale, t } = useI18n();
  const [step, setStep] = useState<Step>("customers");
  const form = useRef<HTMLFormElement>(null);
  const revealing = useRef(false);
  const canonicalRaw = useMemo(() => JSON.stringify(value, null, 2), [value]);
  const [rawDraft, setRawDraft] = useState(() => {
    const text = JSON.stringify(value, null, 2);
    return { initial: JSON.stringify(initial, null, 2), text, base: text };
  });
  const [rawError, setRawError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const dirty =
    canonicalRaw !== rawDraft.initial || rawDraft.text !== rawDraft.base;
  const updateValue = (next: ClientRoutingDefinition) => {
    const nextRaw = JSON.stringify(next, null, 2);
    setRawDraft((current) =>
      current.text === current.base
        ? { ...current, text: nextRaw, base: nextRaw }
        : current,
    );
    setValue(next);
  };
  useEffect(() => {
    if (!dirty) return;
    const protectDraft = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", protectDraft);
    return () => window.removeEventListener("beforeunload", protectDraft);
  }, [dirty]);
  const applyRaw = () => {
    if (rawDraft.base !== canonicalRaw) {
      setRawError(t("routing.errors.rawConflict"));
      return;
    }
    try {
      const parsed = parseClientRouting(JSON.parse(rawDraft.text));
      const normalized = JSON.stringify(parsed, null, 2);
      setValue(parsed);
      setRawDraft((current) => ({
        ...current,
        text: normalized,
        base: normalized,
      }));
      setRawError(null);
    } catch (problem) {
      setRawError(
        problem instanceof ClientRoutingRowError
          ? t("routing.errors.rejectedClient", {
              client: isolate(problem.clientId),
            })
          : t("routing.errors.raw"),
      );
    }
  };
  const submit = (event: React.FormEvent) => {
    if (rawDraft.text !== rawDraft.base) {
      event.preventDefault();
      setRawError(t("routing.errors.rawUnapplied"));
      document
        .getElementById("routing-definition")
        ?.focus({ preventScroll: true });
      document
        .getElementById("routing-definition")
        ?.scrollIntoView({ block: "center" });
      return;
    }
    void save(event);
  };
  // The browser cannot point at a missing value in a closed step, so open its step first.
  const revealInvalid = (event: React.FormEvent) => {
    const field = event.target as HTMLInputElement;
    if (field.getClientRects().length) return;
    event.preventDefault();
    const seen = [
      ...(form.current?.querySelectorAll<HTMLInputElement>(
        "input:invalid, select:invalid",
      ) ?? []),
    ].some((item) => item.getClientRects().length);
    if (seen || revealing.current) return;
    revealing.current = true;
    const section = field.closest<HTMLElement>("[data-editor-step]");
    if (section) setStep(section.dataset.editorStep as Step);
    const details = field.closest("details");
    if (details) details.open = true;
    window.requestAnimationFrame(() => {
      revealing.current = false;
      field.reportValidity();
    });
  };
  const steps: { value: Step; label: string; count?: string }[] = [
    {
      value: "customers",
      label: t("routing.clients.title"),
      count: formatNumber(value.clients.length, locale),
    },
    {
      value: "sources",
      label: t("customers.step.sources"),
      count: formatNumber(value.sources.length, locale),
    },
    { value: "everyone", label: t("customers.everyone") },
  ];
  return (
    <form
      ref={form}
      className={`routing-editor ${styles.editor}`}
      data-unsaved={dirty || undefined}
      onInvalidCapture={revealInvalid}
      onSubmit={submit}
    >
      <Card as="div" className={styles.editorHead}>
        <h2 id="routing-editor-title" tabIndex={-1}>
          {t("routing.editor.title")}
        </h2>
        <label className={styles.field}>
          {t("routing.editor.versionName")}
          <input
            required
            maxLength={160}
            value={value.name}
            onChange={(event) =>
              updateValue({ ...value, name: event.target.value })
            }
          />
        </label>
        {separateDraft === null ? null : (
          <p className={styles.note} role="note">
            {t("customers.editor.separateDraft", {
              version: formatNumber(separateDraft, locale),
            })}
          </p>
        )}
        <Segmented
          className={styles.steps}
          label={t("customers.step.label")}
          onChange={setStep}
          options={steps}
          value={step}
        />
      </Card>
      {catalogAvailable ? (
        <RoutingQueueWarnings definition={value} catalog={catalog} />
      ) : null}
      <CustomerStep
        catalog={catalog}
        connections={connections}
        hidden={step !== "customers"}
        openCustomer={openCustomer}
        updateValue={updateValue}
        value={value}
      />
      <SourceStep
        externalConnectorsEnabled={externalConnectorsEnabled}
        hidden={step !== "sources"}
        integrations={integrations}
        updateValue={updateValue}
        value={value}
      />
      <EveryoneStep
        catalog={catalog}
        hidden={step !== "everyone"}
        supportOrigin={supportOrigin}
        updateValue={updateValue}
        value={value}
      />
      <details className={`routing-raw ${styles.raw}`}>
        <summary>{t("routing.editor.rawTitle")}</summary>
        <label className={styles.field} htmlFor="routing-definition">
          {t("routing.editor.rawLabel")}
        </label>
        <textarea
          id="routing-definition"
          dir="ltr"
          spellCheck={false}
          value={rawDraft.text}
          onChange={(event) => {
            setRawDraft((current) => ({
              ...current,
              text: event.target.value,
            }));
            setRawError(null);
          }}
          aria-invalid={Boolean(rawError)}
          aria-errormessage={rawError ? "routing-definition-error" : undefined}
        />
        {rawError ? (
          <p
            id="routing-definition-error"
            className="bot-inline-error"
            role="alert"
          >
            {rawError}
          </p>
        ) : null}
        <div className={styles.actions}>
          <button
            type="button"
            className="button secondary small"
            onClick={() => {
              setRawDraft((current) => ({
                ...current,
                text: canonicalRaw,
                base: canonicalRaw,
              }));
              setRawError(null);
            }}
          >
            {t("routing.editor.loadFields")}
          </button>
          <button
            type="button"
            className="button secondary small"
            onClick={applyRaw}
          >
            {t("routing.editor.applyJson")}
          </button>
        </div>
      </details>
      <div className={styles.editorBar}>
        {error ? (
          <p className="bot-inline-error" role="alert">
            {error}
          </p>
        ) : null}
        <button
          type="button"
          className="button secondary"
          onClick={() => (dirty ? setConfirmDiscard(true) : cancel())}
        >
          {t("automation.common.cancel")}
        </button>
        <button className="button primary" disabled={busy}>
          {t(busy ? "routing.editor.validating" : "routing.editor.create")}
        </button>
      </div>
      {confirmDiscard ? (
        <ModalDialog
          close={() => setConfirmDiscard(false)}
          className="modal-backdrop"
          aria-labelledby="routing-discard-title"
        >
          <div className="modal bot-confirm">
            <div>
              <h2 id="routing-discard-title">
                {t("routing.editor.discardTitle")}
              </h2>
              <p>{t("routing.editor.discardHelp")}</p>
            </div>
            <span>
              <button
                data-modal-initial-focus
                type="button"
                className="button secondary"
                onClick={() => setConfirmDiscard(false)}
              >
                {t("routing.editor.keepEditing")}
              </button>
              <button type="button" className="button primary" onClick={cancel}>
                {t("routing.editor.discard")}
              </button>
            </span>
          </div>
        </ModalDialog>
      ) : null}
    </form>
  );
}

type StepProps = {
  hidden: boolean;
  updateValue: (next: ClientRoutingDefinition) => void;
  value: ClientRoutingDefinition;
};

function CustomerStep({
  catalog,
  connections,
  hidden,
  openCustomer,
  updateValue,
  value,
}: StepProps & {
  catalog: RoutingCatalog;
  connections: Row[];
  openCustomer: number | null;
}) {
  const { locale, t } = useI18n();
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [open, setOpen] = useState<ReadonlySet<number>>(
    () =>
      new Set(
        openCustomer !== null
          ? [openCustomer]
          : value.clients.length === 1
            ? [0]
            : [],
      ),
  );
  const list = useRef<HTMLUListElement>(null);
  const conflicts = useMemo(
    () => customerConflicts(value.clients),
    [value.clients],
  );
  const setClients = (clients: Customer[]) =>
    updateValue({ ...value, clients });
  const replaceClient = (index: number, client: Customer) =>
    setClients(
      value.clients.map((item, itemIndex) =>
        itemIndex === index ? client : item,
      ),
    );
  const toggle = (index: number) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(index)) next.add(index);
      return next;
    });
  const show = (index: number) => {
    setQuery("");
    setOpen((current) => new Set(current).add(index));
    window.requestAnimationFrame(() => {
      const row = list.current?.querySelector<HTMLElement>(
        `[data-customer="${index}"]`,
      );
      row?.scrollIntoView({ block: "nearest" });
      row?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    });
  };
  const remove = (index: number) => {
    setClients(value.clients.filter((_, itemIndex) => itemIndex !== index));
    setOpen(
      (current) =>
        new Set(
          [...current]
            .filter((item) => item !== index)
            .map((item) => (item > index ? item - 1 : item)),
        ),
    );
  };
  const wanted = query.trim().toLocaleLowerCase(locale);
  const matching = value.clients
    .map((client, index) => ({ client, index }))
    .filter(
      ({ client }) =>
        !wanted ||
        [client.name, client.id, ...client.matchers.map(({ value }) => value)]
          .join("\n")
          .toLocaleLowerCase(locale)
          .includes(wanted),
    );
  // An open customer stays on the page while its name or the search changes.
  const visible = matching
    .slice(0, shown)
    .concat(matching.slice(shown).filter(({ index }) => open.has(index)));
  return (
    <fieldset
      className={styles.step}
      data-editor-step="customers"
      hidden={hidden}
    >
      <legend className="sr-only">{t("routing.editor.clients")}</legend>
      {conflicts.length ? (
        <ConflictList
          conflicts={conflicts}
          customers={value.clients}
          keep={setClients}
          show={show}
        />
      ) : null}
      {value.clients.length > 8 ? (
        <input
          aria-label={t("routing.clients.searchLabel")}
          className={styles.search}
          onChange={(event) => {
            setQuery(event.target.value);
            setShown(PAGE);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
          placeholder={t("routing.clients.searchPlaceholder")}
          type="search"
          value={query}
        />
      ) : null}
      {visible.length ? (
        <ul className={styles.customers} ref={list}>
          {visible.map(({ client, index }) => {
            const expanded = open.has(index);
            return (
              <li data-customer={index} key={index}>
                <button
                  aria-expanded={expanded}
                  className={styles.customerToggle}
                  onClick={() => toggle(index)}
                  type="button"
                >
                  <CustomerAvatar name={client.name} />
                  <b>
                    <bdi>{client.name || t("customers.unnamed")}</bdi>
                  </b>
                  <Tag
                    hue={hueFor(groupLabel(catalog, client.zammadGroupId, t))}
                  >
                    {groupLabel(catalog, client.zammadGroupId, t)}
                  </Tag>
                  <MarketingIcon name="chevrondown" />
                </button>
                {expanded ? (
                  <CustomerFields
                    catalog={catalog}
                    client={client}
                    connections={connections}
                    remove={() => remove(index)}
                    replace={(next) => replaceClient(index, next)}
                    sources={value.sources}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : value.clients.length ? (
        <p className={styles.note} role="status">
          {t("routing.clients.noMatchTitle")}
        </p>
      ) : null}
      <div className="wx-card-actions">
        <button
          type="button"
          className="button secondary small"
          onClick={() => {
            const next = withNewCustomer(value, t("routing.editor.newClient"));
            updateValue(next);
            setQuery("");
            setOpen((current) => new Set(current).add(next.clients.length - 1));
          }}
        >
          {t("routing.editor.addClient")}
        </button>
      </div>
      {matching.length > shown ? (
        <button
          className={styles.more}
          onClick={() => setShown((current) => current + PAGE)}
          type="button"
        >
          {t("customers.showMore", {
            count: formatNumber(matching.length - shown, locale),
          })}
        </button>
      ) : null}
    </fieldset>
  );
}

/** One value that several customers claim: say who, and let the person pick. */
function ConflictList({
  conflicts,
  customers,
  keep,
  show,
}: {
  conflicts: CustomerConflict[];
  customers: Customer[];
  keep: (clients: Customer[]) => void;
  show: (index: number) => void;
}) {
  const { locale, t } = useI18n();
  return (
    <div className={styles.conflicts} role="status">
      {conflicts.slice(0, 5).map((conflict) => (
        <section key={conflict.key}>
          <MarketingIcon name="alert" />
          <p>
            {t("customers.conflict.title", {
              value: isolate(conflict.matcher.value),
              customers: formatList(
                conflict.customers.map((index) =>
                  isolate(customers[index]!.name || t("customers.unnamed")),
                ),
                locale,
              ),
            })}
          </p>
          <span>
            {conflict.customers.map((index) => {
              const resolved = keepConflictWith(customers, conflict, index);
              const name = isolate(
                customers[index]!.name || t("customers.unnamed"),
              );
              return (
                <button
                  className="button secondary small"
                  key={index}
                  onClick={() => (resolved ? keep(resolved) : show(index))}
                  type="button"
                >
                  {t(
                    resolved
                      ? "customers.conflict.keep"
                      : "customers.conflict.open",
                    { customer: name },
                  )}
                </button>
              );
            })}
          </span>
        </section>
      ))}
    </div>
  );
}

function CustomerFields({
  catalog,
  client,
  connections,
  remove,
  replace,
  sources,
}: {
  catalog: RoutingCatalog;
  client: Customer;
  connections: Row[];
  remove: () => void;
  replace: (client: Customer) => void;
  sources: Source[];
}) {
  const { t } = useI18n();
  const setMatchers = (matchers: Matcher[]) => replace({ ...client, matchers });
  return (
    <div className={styles.customerFields}>
      <div className="routing-editor-grid">
        <label>
          {t("routing.editor.clientName")}
          <input
            required
            maxLength={160}
            value={client.name}
            onChange={(event) =>
              replace({ ...client, name: event.target.value })
            }
          />
        </label>
        <label>
          {t("routing.editor.supportTeam")}
          <GroupSelect
            catalog={catalog}
            value={client.zammadGroupId}
            onChange={(zammadGroupId) =>
              replace({
                ...client,
                zammadGroupId,
                ownerId: ownerInGroup(catalog, client.ownerId, zammadGroupId),
              })
            }
          />
        </label>
        <label>
          {t("routing.editor.supportOwner")}
          <OwnerSelect
            catalog={catalog}
            groupId={client.zammadGroupId}
            value={client.ownerId ?? ""}
            onChange={(ownerId) =>
              replace({ ...client, ownerId: ownerId || undefined })
            }
          />
        </label>
      </div>
      <fieldset className={`routing-matchers ${styles.matchers}`}>
        <legend>{t("routing.editor.matchValues")}</legend>
        {client.matchers.map((matcher, index) => (
          <MatcherFields
            connections={connections}
            key={index}
            matcher={matcher}
            remove={
              client.matchers.length === 1
                ? null
                : () =>
                    setMatchers(
                      client.matchers.filter(
                        (_, itemIndex) => itemIndex !== index,
                      ),
                    )
            }
            replace={(next) =>
              setMatchers(
                client.matchers.map((item, itemIndex) =>
                  itemIndex === index ? next : item,
                ),
              )
            }
            sources={sources}
          />
        ))}
        <div className="wx-card-actions">
          <button
            type="button"
            className="button secondary small"
            onClick={() =>
              setMatchers([
                ...client.matchers,
                {
                  kind: "DOMAIN",
                  value: "",
                  sourceId: client.matchers.at(-1)?.sourceId ?? sources[0]!.id,
                },
              ])
            }
          >
            {t("routing.editor.addMatch")}
          </button>
        </div>
      </fieldset>
      {sources.length > 1 ? (
        <div className="routing-editor-grid">
          <label>
            {t("routing.editor.ownershipSource")}
            <SourceSelect
              onChange={(routeSourceId) =>
                replace({ ...client, routeSourceId })
              }
              sources={sources}
              value={client.routeSourceId}
            />
          </label>
        </div>
      ) : null}
      <details className="routing-raw">
        <summary>{t("routing.editor.advancedClient")}</summary>
        <div className="routing-editor-grid">
          <label>
            {t("routing.editor.escalationGroup")}
            <GroupSelect
              catalog={catalog}
              optional
              value={client.escalationGroupId ?? ""}
              onChange={(escalationGroupId) =>
                replace({
                  ...client,
                  escalationGroupId: escalationGroupId || undefined,
                  escalationOwnerId: ownerInGroup(
                    catalog,
                    client.escalationOwnerId,
                    escalationGroupId,
                  ),
                })
              }
            />
          </label>
          <label>
            {t("routing.editor.escalationOwner")}
            <OwnerSelect
              catalog={catalog}
              groupId={client.escalationGroupId ?? ""}
              value={client.escalationOwnerId ?? ""}
              onChange={(escalationOwnerId) =>
                replace({
                  ...client,
                  escalationOwnerId: escalationOwnerId || undefined,
                })
              }
            />
          </label>
          <label>
            {t("routing.editor.clientId")}
            <input
              required
              pattern={"[a-z][a-z0-9_.\\-]{0,127}"}
              dir="ltr"
              value={client.id}
              onChange={(event) =>
                replace({ ...client, id: event.target.value })
              }
            />
          </label>
        </div>
      </details>
      <div className="wx-card-actions">
        <button
          type="button"
          className="button secondary small"
          onClick={remove}
        >
          {t("routing.editor.removeClient")}
        </button>
      </div>
    </div>
  );
}

function MatcherFields({
  connections,
  matcher,
  remove,
  replace,
  sources,
}: {
  connections: Row[];
  matcher: Matcher;
  remove: (() => void) | null;
  replace: (matcher: Matcher) => void;
  sources: Source[];
}) {
  const { t } = useI18n();
  return (
    <div className="routing-matcher-row">
      <label>
        {t("routing.editor.type")}
        <select
          value={matcher.kind}
          onChange={(event) => {
            const kind = event.target.value as Matcher["kind"];
            replace({
              kind,
              value: matcher.value,
              sourceId: matcher.sourceId,
              ...(kind === "CLIENT_IDENTIFIER"
                ? { namespace: matcher.namespace ?? "crm" }
                : {}),
              ...(kind === "WHATSAPP_GROUP"
                ? {
                    connectionId:
                      matcher.connectionId ?? String(connections[0]?.id ?? ""),
                  }
                : {}),
            });
          }}
        >
          {(
            ["DOMAIN", "EMAIL", "CLIENT_IDENTIFIER", "WHATSAPP_GROUP"] as const
          ).map((kind) => (
            <option key={kind} value={kind}>
              {matcherKindLabel(kind, t)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("routing.editor.value")}
        <input
          required
          dir="ltr"
          value={matcher.value}
          onChange={(event) =>
            replace({ ...matcher, value: event.target.value })
          }
        />
      </label>
      {sources.length > 1 ? (
        <label>
          {t("routing.editor.source")}
          <SourceSelect
            onChange={(sourceId) => replace({ ...matcher, sourceId })}
            sources={sources}
            value={matcher.sourceId}
          />
        </label>
      ) : null}
      {matcher.kind === "CLIENT_IDENTIFIER" ? (
        <label>
          {t("routing.editor.namespace")}
          <input
            required
            dir="ltr"
            value={matcher.namespace ?? ""}
            onChange={(event) =>
              replace({ ...matcher, namespace: event.target.value })
            }
          />
        </label>
      ) : null}
      {matcher.kind === "WHATSAPP_GROUP" ? (
        <label>
          {t("routing.editor.connection")}
          <select
            required
            value={matcher.connectionId ?? ""}
            onChange={(event) =>
              replace({ ...matcher, connectionId: event.target.value })
            }
          >
            <option value="">{t("routing.editor.chooseConnection")}</option>
            {connections.map((connection) => (
              <option key={String(connection.id)} value={String(connection.id)}>
                {String(connection.name)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {remove ? (
        <button
          type="button"
          className="button secondary small"
          onClick={remove}
        >
          {t("routing.editor.removeMatch")}
        </button>
      ) : null}
    </div>
  );
}

function SourceStep({
  externalConnectorsEnabled,
  hidden,
  integrations,
  updateValue,
  value,
}: StepProps & {
  externalConnectorsEnabled: boolean;
  integrations: RoutingIntegration[];
}) {
  const { t } = useI18n();
  const setSources = (sources: Source[]) => updateValue({ ...value, sources });
  const uses = (id: string) =>
    value.clients.some(
      (client) =>
        client.routeSourceId === id ||
        client.matchers.some((matcher) => matcher.sourceId === id),
    );
  return (
    <fieldset
      className={styles.step}
      data-editor-step="sources"
      hidden={hidden}
    >
      <legend className="sr-only">{t("routing.editor.sources")}</legend>
      {value.sources.map((source, index) => (
        <SourceFields
          externalConnectorsEnabled={externalConnectorsEnabled}
          integrations={integrations}
          key={index}
          only={value.sources.length === 1}
          referenced={uses(source.id)}
          remove={() =>
            setSources(
              value.sources.filter((_, itemIndex) => itemIndex !== index),
            )
          }
          replaceSource={(next) =>
            setSources(
              value.sources.map((item, itemIndex) =>
                itemIndex === index ? next : item,
              ),
            )
          }
          source={source}
        />
      ))}
      <div className="wx-card-actions">
        <button
          type="button"
          className="button secondary small"
          onClick={() =>
            setSources([
              ...value.sources,
              {
                id: nextId(
                  "source",
                  value.sources.map((source) => source.id),
                ),
                name: t("routing.editor.newSource"),
                kind: "MANUAL",
                syncMode: "MANUAL",
                fieldMapping: {},
              },
            ])
          }
        >
          {t("routing.editor.addSource")}
        </button>
      </div>
    </fieldset>
  );
}

function SourceFields({
  externalConnectorsEnabled,
  integrations,
  only,
  referenced,
  remove,
  replaceSource,
  source,
}: {
  externalConnectorsEnabled: boolean;
  integrations: RoutingIntegration[];
  only: boolean;
  referenced: boolean;
  remove: () => void;
  replaceSource: (source: Source) => void;
  source: Source;
}) {
  const { t } = useI18n();
  const usedNote = useId();
  const available = integrations.filter(
    (integration) =>
      integration.provider === source.kind && integration.binding_reference,
  );
  return (
    <Card as="article" className={styles.sourceFields}>
      <div className="routing-editor-grid">
        <label>
          {t("routing.editor.displayName")}
          <input
            required
            maxLength={160}
            value={source.name}
            onChange={(event) =>
              replaceSource({ ...source, name: event.target.value })
            }
          />
        </label>
        <label>
          {t("routing.editor.connector")}
          <select
            value={source.kind}
            onChange={(event) => {
              const kind = event.target.value as typeof source.kind;
              replaceSource(
                kind === "MANUAL"
                  ? {
                      id: source.id,
                      name: source.name,
                      kind,
                      syncMode: "MANUAL",
                      fieldMapping: source.fieldMapping,
                    }
                  : {
                      ...source,
                      kind,
                      syncMode:
                        source.syncMode === "MANUAL"
                          ? "SCHEDULED"
                          : source.syncMode,
                      scheduleMinutes:
                        source.syncMode === "MANUAL"
                          ? 60
                          : source.scheduleMinutes,
                      secretReference:
                        (kind === source.kind
                          ? source.secretReference
                          : undefined) ??
                        integrations.find(
                          (integration) =>
                            integration.provider === kind &&
                            integration.binding_reference,
                        )?.binding_reference ??
                        "",
                    },
              );
            }}
          >
            <option value="MANUAL">{t("routing.sources.kind.manual")}</option>
            {externalConnectorsEnabled ? (
              <>
                <option value="NOTION">
                  {t("routing.sources.kind.notion")}
                </option>
                <option value="ZOHO">{t("routing.sources.kind.zoho")}</option>
                <option value="HTTP_JSON">
                  {t("routing.sources.kind.httpJson")}
                </option>
              </>
            ) : source.kind !== "MANUAL" ? (
              <option value={source.kind} disabled>
                {sourceKindLabel(source.kind, t)} ·{" "}
                {t("automation.common.unavailable")}
              </option>
            ) : null}
          </select>
        </label>
        {source.kind !== "MANUAL" ? (
          <>
            <label>
              {source.kind === "NOTION"
                ? t("routing.editor.connectedWorkspace")
                : t("routing.editor.connectedService")}
              <select
                required
                value={source.secretReference ?? ""}
                onChange={(event) =>
                  replaceSource({
                    ...source,
                    secretReference: event.target.value,
                  })
                }
              >
                <option value="">
                  {t(
                    source.kind === "NOTION"
                      ? "routing.editor.chooseWorkspace"
                      : "routing.editor.chooseService",
                  )}
                </option>
                {source.secretReference &&
                !integrations.some(
                  (integration) =>
                    integration.binding_reference === source.secretReference,
                ) ? (
                  <option value={source.secretReference}>
                    {t("routing.editor.previouslyConfiguredCredential")}
                  </option>
                ) : null}
                {available.map((integration) => (
                  <option
                    key={integration.id}
                    value={integration.binding_reference!}
                  >
                    {integration.display_name}
                  </option>
                ))}
              </select>
              {available.length ? null : (
                <small>
                  {t(
                    source.kind === "NOTION"
                      ? "routing.editor.connectWorkspaceFirst"
                      : "routing.editor.connectServiceFirst",
                  )}
                </small>
              )}
            </label>
            <label>
              {source.kind === "NOTION"
                ? t("routing.editor.notionUrl")
                : source.kind === "ZOHO"
                  ? t("routing.editor.zohoUrl")
                  : t("routing.editor.httpsEndpoint")}
              <input
                required
                type="url"
                pattern="https://.*"
                dir="ltr"
                placeholder={
                  source.kind === "NOTION"
                    ? "https://api.notion.com/v1/data_sources/.../query"
                    : source.kind === "ZOHO"
                      ? "https://www.zohoapis.com/crm/v8/Accounts"
                      : "https://crm.example.com/client-routing"
                }
                value={source.endpointUrl ?? ""}
                onChange={(event) =>
                  replaceSource({ ...source, endpointUrl: event.target.value })
                }
              />
            </label>
            <label>
              {t("routing.editor.syncMode")}
              <select
                value={source.syncMode}
                onChange={(event) => {
                  const syncMode = event.target.value as typeof source.syncMode;
                  replaceSource({
                    ...source,
                    syncMode,
                    scheduleMinutes:
                      syncMode === "SCHEDULED" || syncMode === "HYBRID"
                        ? (source.scheduleMinutes ?? 60)
                        : undefined,
                  });
                }}
              >
                <option value="MANUAL">{t("routing.editor.syncManual")}</option>
                <option value="WEBHOOK">
                  {t("routing.editor.syncWebhook")}
                </option>
                <option value="SCHEDULED">
                  {t("routing.editor.syncScheduled")}
                </option>
                <option value="HYBRID">{t("routing.editor.syncHybrid")}</option>
              </select>
            </label>
          </>
        ) : null}
        {source.syncMode === "SCHEDULED" || source.syncMode === "HYBRID" ? (
          <label>
            {t("routing.editor.refreshMinutes")}
            <input
              required
              type="number"
              min={5}
              max={10080}
              dir="ltr"
              value={source.scheduleMinutes ?? 60}
              onChange={(event) =>
                replaceSource({
                  ...source,
                  scheduleMinutes: Number(event.target.value),
                })
              }
            />
          </label>
        ) : null}
      </div>
      {source.kind !== "MANUAL" || Object.keys(source.fieldMapping).length ? (
        <FieldMappings
          value={source.fieldMapping}
          setValue={(fieldMapping) =>
            replaceSource({ ...source, fieldMapping })
          }
        />
      ) : null}
      <details className="routing-raw">
        <summary>{t("routing.editor.advancedSource")}</summary>
        <div className="routing-editor-grid">
          <label>
            {t("routing.editor.sourceId")}
            <input
              required
              pattern={"[a-z][a-z0-9_.\\-]{0,127}"}
              dir="ltr"
              value={source.id}
              onChange={(event) =>
                replaceSource({ ...source, id: event.target.value })
              }
            />
          </label>
        </div>
      </details>
      {referenced && !only ? (
        <p className={styles.note} id={usedNote}>
          {t("routing.editor.moveSourceMatchers")}
        </p>
      ) : null}
      <div className="wx-card-actions">
        <button
          type="button"
          className="button secondary small"
          disabled={only || referenced}
          aria-describedby={referenced && !only ? usedNote : undefined}
          onClick={remove}
        >
          {t("routing.editor.removeSource")}
        </button>
      </div>
    </Card>
  );
}

function EveryoneStep({
  catalog,
  hidden,
  supportOrigin,
  updateValue,
  value,
}: StepProps & {
  catalog: RoutingCatalog;
  supportOrigin: SupportQueueOrigin;
}) {
  const { t } = useI18n();
  const setFallback = (
    fallback: Partial<ClientRoutingDefinition["fallback"]>,
  ) => updateValue({ ...value, fallback: { ...value.fallback, ...fallback } });
  return (
    <div className={styles.step} data-editor-step="everyone" hidden={hidden}>
      <Card as="div">
        <fieldset className={styles.plain}>
          <legend>{t("routing.editor.versionFallback")}</legend>
          <div className="routing-editor-grid">
            <label>
              {t("routing.editor.fallbackTeam")}
              <GroupSelect
                catalog={catalog}
                value={value.fallback.zammadGroupId}
                onChange={(zammadGroupId) =>
                  setFallback({
                    zammadGroupId,
                    ownerId: ownerInGroup(
                      catalog,
                      value.fallback.ownerId,
                      zammadGroupId,
                    ),
                  })
                }
              />
            </label>
            <label>
              {t("routing.editor.fallbackOwner")}
              <OwnerSelect
                catalog={catalog}
                groupId={value.fallback.zammadGroupId}
                value={value.fallback.ownerId ?? ""}
                onChange={(ownerId) =>
                  setFallback({ ownerId: ownerId || undefined })
                }
              />
            </label>
          </div>
        </fieldset>
      </Card>
      <Card as="div">
        <fieldset className={styles.plain}>
          <legend>{t("routing.editor.supportEntries")}</legend>
          <p className={styles.note}>
            {t("routing.editor.supportEntriesHelp")}
          </p>
          {supportOrigin ? (
            <p className={`routing-support-origin ${styles.note}`}>
              {t(
                supportOrigin === "active"
                  ? "routing.editor.supportFromActive"
                  : "routing.editor.supportSingle",
              )}
            </p>
          ) : null}
          <div className="routing-editor-grid">
            {catalog.groups
              .filter((group) => group.active && group.serviceIdentityCanCreate)
              .map((group) => (
                <label key={group.id}>
                  <input
                    type="checkbox"
                    checked={value.supportGroupIds?.includes(group.id) ?? false}
                    onChange={(event) =>
                      updateValue({
                        ...value,
                        supportGroupIds: event.target.checked
                          ? [...(value.supportGroupIds ?? []), group.id]
                          : (value.supportGroupIds ?? []).filter(
                              (id) => id !== group.id,
                            ),
                      })
                    }
                  />
                  {group.name}
                </label>
              ))}
          </div>
          <details className="routing-raw">
            <summary>{t("customers.missingTeam")}</summary>
            <p className={styles.note}>
              {t("routing.editor.targetAccessHelp")}
            </p>
          </details>
        </fieldset>
      </Card>
    </div>
  );
}

function SourceSelect({
  onChange,
  sources,
  value,
}: {
  onChange: (id: string) => void;
  sources: Source[];
  value: string;
}) {
  return (
    <select value={value} onChange={(event) => onChange(event.target.value)}>
      {sources.map((source) => (
        <option key={source.id} value={source.id}>
          {source.name}
        </option>
      ))}
    </select>
  );
}

/** Keep a chosen person only while they can work in the chosen team. */
function ownerInGroup(
  catalog: RoutingCatalog,
  ownerId: string | undefined,
  groupId: string,
) {
  return catalog.owners.some(
    (owner) => owner.id === ownerId && owner.groupIds.includes(groupId),
  )
    ? ownerId
    : undefined;
}

function FieldMappings({
  value,
  setValue,
}: {
  value: Record<string, string>;
  setValue: (value: Record<string, string>) => void;
}) {
  const { t } = useI18n();
  const entries = Object.entries(value);
  return (
    <fieldset className="routing-field-mapping">
      <legend>{t("routing.fields.title")}</legend>
      {entries.map(([key, mapped], index) => (
        <div key={`${key}-${index}`}>
          <label>
            {t("routing.fields.wasalx")}
            <input
              required
              pattern={"[a-z][a-z0-9_.\\-]{0,127}"}
              dir="ltr"
              value={key}
              onChange={(event) => {
                const nextKey = event.currentTarget.value;
                if (nextKey !== key && Object.hasOwn(value, nextKey)) {
                  event.currentTarget.setCustomValidity(
                    t("routing.fields.unique"),
                  );
                  event.currentTarget.reportValidity();
                  return;
                }
                event.currentTarget.setCustomValidity("");
                setValue(
                  Object.fromEntries(
                    entries.map(([entryKey, entryValue], entryIndex) => [
                      entryIndex === index ? nextKey : entryKey,
                      entryValue,
                    ]),
                  ),
                );
              }}
            />
          </label>
          <label>
            {t("routing.fields.connector")}
            <input
              required
              maxLength={160}
              value={mapped}
              onChange={(event) =>
                setValue({ ...value, [key]: event.target.value })
              }
            />
          </label>
          <button
            type="button"
            className="button secondary small"
            onClick={() =>
              setValue(
                Object.fromEntries(
                  entries.filter((_, itemIndex) => itemIndex !== index),
                ),
              )
            }
          >
            {t("routing.fields.remove")}
          </button>
        </div>
      ))}
      <div className="wx-card-actions">
        <button
          type="button"
          className="button secondary small"
          onClick={() =>
            setValue({
              ...value,
              [nextId("field", Object.keys(value))]: "source_field",
            })
          }
        >
          {t("routing.fields.add")}
        </button>
      </div>
    </fieldset>
  );
}

function GroupSelect({
  catalog,
  value,
  onChange,
  optional = false,
}: {
  catalog: RoutingCatalog;
  value: string;
  onChange: (value: string) => void;
  optional?: boolean;
}) {
  const { t } = useI18n();
  const groups = catalog.groups.filter(
    (group) => group.active && group.serviceIdentityCanCreate,
  );
  const known = groups.some((group) => group.id === value);
  return (
    <select
      required={!optional}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      {optional ? (
        <option value="">{t("routing.editor.noEscalationTeam")}</option>
      ) : null}
      {!known && value ? (
        <option value={value}>{t("routing.editor.unavailableTeam")}</option>
      ) : null}
      {!groups.length && !value ? (
        <option value="">{t("routing.editor.noAvailableTeams")}</option>
      ) : null}
      {groups.map((group) => (
        <option key={group.id} value={group.id}>
          {group.name}
        </option>
      ))}
    </select>
  );
}

function OwnerSelect({
  catalog,
  groupId,
  value,
  onChange,
}: {
  catalog: RoutingCatalog;
  groupId: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const owners = catalog.owners.filter(
    (owner) => owner.active && owner.groupIds.includes(groupId),
  );
  const known = owners.some((owner) => owner.id === value);
  return (
    <select
      value={value}
      disabled={!groupId}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">{t("routing.editor.automaticOwner")}</option>
      {!known && value ? (
        <option value={value}>{t("routing.editor.unavailableOwner")}</option>
      ) : null}
      {owners.map((owner) => (
        <option key={owner.id} value={owner.id}>
          {owner.name}
        </option>
      ))}
    </select>
  );
}

function nextId(prefix: string, values: string[]) {
  const used = new Set(values);
  for (let index = 1; ; index += 1) {
    const candidate = `${prefix}_${index}`;
    if (!used.has(candidate)) return candidate;
  }
}
