"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type {
  WebhookDeliveryRow,
  WebhookRow,
} from "../../../lib/developer-contract.ts";
import {
  formatDateTime,
  formatList,
  formatNumber,
} from "../../../lib/i18n/format.ts";
import {
  isWebhookEventType,
  parseWebhookUrl,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_LOG_DAYS,
  WEBHOOK_LIMITS,
  webhookNumber,
  WEBHOOK_SECRET_OVERLAP_HOURS,
  type WebhookEventType,
} from "../../../packages/core/src/developer-api.ts";
import {
  Card,
  EmptyNote,
  IconButton,
  IconTile,
  Row,
  SectionHead,
  Segmented,
  Tag,
  type Hue,
} from "../../design-system/kit";
import { Button } from "../../design-system/primitives";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../../dialog-close-guard";
import { useI18n } from "../../I18nProvider";
import { MarketingIcon } from "../../MarketingIcon";
import { ModalDialog } from "../../ModalDialog";
import { PageActions, PageRecord } from "../../PageActions";
import {
  focusFirstProblem,
  SetupContent,
  SetupField,
  SetupSwitch,
} from "../conversation-setup-ui";
import { formatHours, formatRetention } from "../parts";
import {
  ChangeProblem,
  Choices,
  MoreRows,
  SecretOnce,
  useDeveloperChange,
  useDeveloperList,
} from "./developer-ui";
import setup from "../ConversationSetup.module.css";
import styles from "./Developer.module.css";

type Props = { manage: boolean; mutationHeaders: Record<string, string> };

const eventLabel = (type: string) =>
  isWebhookEventType(type)
    ? `developer.event.${type}`
    : "developer.event.webhook.test";

/** Off, on, or on while its last events did not arrive. */
function endpointTag(webhook: WebhookRow): { hue: Hue; key: string } {
  if (webhook.state === "PAUSED") return { hue: "gray", key: "off" };
  return webhook.consecutive_failures > 0
    ? { hue: "coral", key: "failing" }
    : { hue: "teal", key: "on" };
}

export function Webhooks({ manage, mutationHeaders }: Props) {
  const { locale, t } = useI18n();
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const paging = useDeveloperList<WebhookRow>("webhooks", !creating);
  const { list } = paging;
  const open = list.data?.items.find((row) => row.id === openId);
  if (open)
    return (
      <WebhookDetail
        manage={manage}
        mutationHeaders={mutationHeaders}
        onBack={() => setOpenId(null)}
        onChanged={() => void list.reload()}
        webhook={open}
      />
    );
  return (
    <>
      {manage ? (
        <PageActions>
          <Button onClick={() => setCreating(true)} variant="primary">
            <span className={setup.withIcon}>
              <MarketingIcon name="plus" />
              {t("developer.webhooks.new")}
            </span>
          </Button>
        </PageActions>
      ) : null}
      <SetupContent source={list}>
        {(data) => (
          <Card
            aria-label={t("developer.area.webhooks")}
            className={styles.rows}
            flush
          >
            {data.items.length ? (
              data.items.map((webhook) => {
                const tag = endpointTag(webhook);
                return (
                  <Row
                    detail={formatList(
                      webhook.event_types.map((type) => t(eventLabel(type))),
                      locale,
                    )}
                    end={
                      <Tag filled hue={tag.hue}>
                        {t(`developer.webhooks.state.${tag.key}`)}
                      </Tag>
                    }
                    key={webhook.id}
                    lead={<IconTile hue="sky" icon="link" />}
                    onOpen={() => setOpenId(webhook.id)}
                    title={
                      <bdi dir={webhook.description ? undefined : "ltr"}>
                        {webhook.description || webhook.url}
                      </bdi>
                    }
                  >
                    {webhook.description ? (
                      <small>
                        <bdi dir="ltr">{webhook.url}</bdi>
                      </small>
                    ) : null}
                  </Row>
                );
              })
            ) : (
              <EmptyNote icon="link" title={t("developer.webhooks.empty")} />
            )}
          </Card>
        )}
      </SetupContent>
      <MoreRows paging={paging} />
      {creating ? (
        <WebhookEditor
          mutationHeaders={mutationHeaders}
          onClose={() => {
            setCreating(false);
            void list.reload();
          }}
          webhook={null}
        />
      ) : null}
    </>
  );
}

function WebhookDetail({
  manage,
  mutationHeaders,
  onBack,
  onChanged,
  webhook,
}: Props & {
  onBack: () => void;
  onChanged: () => void;
  webhook: WebhookRow;
}) {
  const { locale, t } = useI18n();
  const [dialog, setDialog] = useState<"edit" | "secret" | "delete" | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const change = useDeveloperChange(mutationHeaders);
  const [filter, setFilter] = useState<"all" | "DEAD_LETTER">("all");
  const paging = useDeveloperList<WebhookDeliveryRow>(
    `webhooks/${webhook.id}/deliveries${filter === "all" ? "" : "?state=DEAD_LETTER"}`,
    dialog === null,
  );
  const { list } = paging;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus({ preventScroll: true }), []);
  const waiting = webhook.state === "ACTIVE" && webhook.circuit_state !== "OPEN" && list.data?.items.some(
    (row) =>
      row.state === "SENDING" || (row.state === "PENDING" && !row.attempts),
  );
  // An event that was just queued goes out within seconds, so its result is worth waiting for.
  const { reload } = list;
  useEffect(() => {
    if (!waiting || list.loading) return;
    const timer = window.setTimeout(() => void reload(), 3_000);
    return () => window.clearTimeout(timer);
  }, [list.loading, reload, waiting]);

  const send = async (path: string, done: string) => {
    const trigger = document.activeElement;
    setNotice(null);
    const result = await change.run<{ replayed?: number }>("POST", `webhooks/${webhook.id}/${path}`);
    if (!result) return;
    if (path !== "circuit/reset") setNotice(t(done, { count: formatNumber(result.replayed ?? 0, locale) }));
    if (document.activeElement === trigger && (path === "circuit/reset" || path === "deliveries/replay"))
      title.current?.focus({ preventScroll: true });
    void list.reload();
    onChanged();
  };
  const closeDialog = () => {
    setDialog(null);
    onChanged();
  };
  const on = webhook.state === "ACTIVE";
  const tag = endpointTag(webhook);
  const circuit = webhook.circuit_state;
  const dead = Number(webhook.dlq_count);
  const facts: [string, React.ReactNode][] = [
    [
      "developer.webhooks.url",
      <bdi dir="ltr" key="url">
        {webhook.url}
      </bdi>,
    ],
    [
      "developer.webhooks.events",
      formatList(
        webhook.event_types.map((type) => t(eventLabel(type))),
        locale,
      ),
    ],
    [
      "developer.webhooks.lastSuccess",
      webhook.last_success_at
        ? formatDateTime(webhook.last_success_at, locale)
        : t("developer.webhooks.never"),
    ],
    [
      "developer.webhooks.lastFailure",
      webhook.last_failure_at
        ? formatDateTime(webhook.last_failure_at, locale)
        : t("developer.webhooks.never"),
    ],
  ];
  return (
    <>
      <PageRecord
        back={t("developer.area.webhooks")}
        onBack={onBack}
        title={webhook.description || webhook.url}
        titleRef={title}
      />
      {manage ? (
        <PageActions>
          <Button
            disabled={!on}
            loading={change.busy}
            onClick={() => void send("test", "developer.webhooks.testSent")}
          >
            {t("developer.webhooks.test")}
          </Button>
          <Button onClick={() => setDialog("edit")} variant="primary">
            {t("developer.webhooks.edit")}
          </Button>
        </PageActions>
      ) : null}
      <ChangeProblem area="webhooks" problem={change.problem} />
      {notice && !change.problem ? (
        <p className={setup.status} data-tone="success" role="status">
          {notice}
        </p>
      ) : null}
      <Card aria-label={t("developer.webhooks.about")}>
        <div className={styles.about}>
          <Tag filled hue={tag.hue}>
            {t(`developer.webhooks.state.${tag.key}`)}
          </Tag>
          <Tag filled hue={circuit === "CLOSED" ? "teal" : circuit === "OPEN" ? "coral" : "amber"}>
            {t(`developer.circuit.${circuit}`)}
          </Tag>
          {manage ? (
            <span className={setup.actions}>
              {circuit !== "CLOSED" ? (
                <Button loading={change.busy} onClick={() => void send("circuit/reset", "developer.circuit.CLOSED")}>
                  {t("developer.circuit.reset")}
                </Button>
              ) : null}
              <Button onClick={() => setDialog("secret")}>
                {t("developer.webhooks.replaceSecret")}
              </Button>
              <Button onClick={() => setDialog("delete")} variant="danger">
                {t("conversationSetup.delete")}
              </Button>
            </span>
          ) : null}
        </div>
        <dl className={styles.metrics}>
          <div><dt>{t("tenant.status.delivered")}</dt><dd>{formatNumber(Number(webhook.delivered_count), locale)}</dd></div>
          <div><dt>{t("developer.log.state.FAILED")}</dt><dd>{formatNumber(Number(webhook.failed_count), locale)}</dd></div>
          <div><dt>{t("developer.log.state.DEAD_LETTER")}</dt><dd>{formatNumber(dead, locale)}</dd></div>
          <div><dt>{t("developer.circuit.duration")}</dt><dd>{webhook.last_duration_ms === null ? "—" : formatNumber(webhook.last_duration_ms, locale)}</dd></div>
        </dl>
        <dl className={setup.facts}>
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{t(label)}</dt>
              <dd className={styles.long}>{value}</dd>
            </div>
          ))}
        </dl>
      </Card>
      <SectionHead title={t("developer.log.title")} />
      <div className={setup.actions}>
        <Segmented<"all" | "DEAD_LETTER">
          label={t("developer.log.title")}
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: t("tenant.deliveries.filters.all") },
            { value: "DEAD_LETTER", label: t("developer.log.state.DEAD_LETTER") },
          ]}
        />
        {manage && dead > 0 ? (
          <Button disabled={!on || circuit === "OPEN"} loading={change.busy}
            onClick={() => void send("deliveries/replay", "developer.log.queued")}>
            {t("developer.log.replay", { count: formatNumber(Math.min(dead, WEBHOOK_LIMITS.replay.initial), locale) })}
          </Button>
        ) : null}
      </div>
      <p className={styles.hint}>
        {t("developer.log.kept", {
          time: formatRetention(WEBHOOK_LOG_DAYS, locale),
        })}
      </p>
      <SetupContent source={list}>
        {(data) => (
          <Card
            aria-label={t("developer.log.title")}
            className={styles.rows}
            flush
          >
            {data.items.length ? (
              data.items.map((row) => (
                <LogRow
                  busy={change.busy}
                  key={row.id}
                  onResend={
                    manage && on
                      ? () =>
                          void send(
                            `deliveries/${row.id}/resend`,
                            "developer.log.resent",
                          )
                      : null
                  }
                  row={row}
                />
              ))
            ) : (
              <EmptyNote icon="list" title={t("developer.log.empty")} />
            )}
          </Card>
        )}
      </SetupContent>
      <MoreRows paging={paging} />
      {dialog === "edit" ? (
        <WebhookEditor
          mutationHeaders={mutationHeaders}
          onClose={closeDialog}
          webhook={webhook}
        />
      ) : null}
      {dialog === "secret" ? (
        <ReplaceSecret
          mutationHeaders={mutationHeaders}
          onClose={closeDialog}
          webhook={webhook}
        />
      ) : null}
      {dialog === "delete" ? (
        <DeleteWebhook
          mutationHeaders={mutationHeaders}
          onClose={() => setDialog(null)}
          onDeleted={() => {
            onBack();
            onChanged();
          }}
          webhook={webhook}
        />
      ) : null}
    </>
  );
}

function LogRow({
  busy,
  onResend,
  row,
}: {
  busy: boolean;
  onResend: (() => void) | null;
  row: WebhookDeliveryRow;
}) {
  const { locale, t } = useI18n();
  const finished = row.state === "SUCCEEDED" || row.state === "FAILED" || row.state === "DEAD_LETTER";
  const retrying = row.state === "PENDING" && row.attempts > 0;
  const state = retrying ? "RETRYING" : row.state;
  const event = t(eventLabel(row.event_type));
  const number = (value: number) => formatNumber(value, locale);
  return (
    <Row
      detail={[
        formatDateTime(row.created_at, locale, {
          dateStyle: "medium",
          timeStyle: "medium",
        }),
        t("developer.log.attempts", { count: number(row.attempts) }),
        ...(retrying
          ? [
              t("developer.log.next", {
                date: formatDateTime(row.available_at, locale),
              }),
            ]
          : []),
      ].join(" · ")}
      end={
        <>
          <Tag
            filled
            hue={
              state === "SUCCEEDED"
                ? "teal"
                : state === "FAILED" || state === "DEAD_LETTER"
                  ? "coral"
                  : state === "RETRYING"
                    ? "amber"
                    : "gray"
            }
          >
            {t(`developer.log.state.${state}`)}
          </Tag>
          {onResend && finished ? (
            <Button disabled={busy} onClick={onResend}>
              {t("developer.log.resend")}
            </Button>
          ) : null}
        </>
      }
      title={event}
    >
      {row.error_code && row.attempts > 0 ? (
        <small className={styles.failure}>
          {t(`developer.log.error.${row.error_code}`, {
            status: String(row.response_status ?? ""),
          })}
        </small>
      ) : null}
      <details className={styles.payload}>
        <summary>{t("developer.log.details")}</summary>
        {row.attempts > 0 && row.response_status !== null && row.duration_ms !== null ? (
          <p>
            {t("developer.log.answer", {
              status: String(row.response_status),
              milliseconds: number(row.duration_ms),
            })}
          </p>
        ) : null}
        <pre className={styles.code} dir="ltr">
          {JSON.stringify(row.payload, null, 2)}
        </pre>
      </details>
    </Row>
  );
}

function WebhookEditor({
  mutationHeaders,
  onClose,
  webhook,
}: {
  mutationHeaders: Record<string, string>;
  onClose: () => void;
  webhook: WebhookRow | null;
}) {
  const { locale, t } = useI18n();
  const change = useDeveloperChange(mutationHeaders);
  // The version being edited: a refresh behind the dialog must not hide someone else's change.
  const [base] = useState(webhook);
  const initial = {
    url: base?.url ?? "",
    description: base?.description ?? "",
    eventTypes: base?.event_types ?? ([] as WebhookEventType[]),
    state: base?.state ?? "ACTIVE",
    failureThreshold: String(base?.failure_threshold ?? WEBHOOK_LIMITS.failureThreshold.initial),
    circuitCooldownSeconds: String(base?.circuit_cooldown_seconds ?? WEBHOOK_LIMITS.circuitCooldownSeconds.initial),
  };
  const [draft, setDraft] = useState(initial);
  const [checked, setChecked] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const urlId = useId();
  const dirty = !secret && JSON.stringify(draft) !== JSON.stringify(initial);
  const guard = useDialogCloseGuard(
    onClose,
    change.busy,
    dirty,
    JSON.stringify(draft),
  );
  const url = parseWebhookUrl(draft.url);
  const urlProblem =
    (checked && !url) || change.problem?.code === "WEBHOOK_URL_INVALID"
      ? t("developer.problem.WEBHOOK_URL_INVALID")
      : null;
  const fields = ["failureThreshold", "circuitCooldownSeconds"] as const;
  const valid = (key: typeof fields[number]) => webhookNumber(Number(draft[key]), key);
  const longDescription = draft.description.trim().length > 200;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setChecked(true);
    if (!url || !draft.eventTypes.length || longDescription || !fields.every(valid)) {
      focusFirstProblem(form.current);
      return;
    }
    const input = {
      url,
      description: draft.description.trim(),
      eventTypes: draft.eventTypes,
      failureThreshold: Number(draft.failureThreshold),
      circuitCooldownSeconds: Number(draft.circuitCooldownSeconds),
    };
    if (base) {
      const answer = await change.run("PATCH", `webhooks/${base.id}`, {
        ...input,
        state: draft.state,
        expectedVersion: base.version,
      });
      if (answer) onClose();
      return;
    }
    const answer = await change.run<{ signing_secret: string }>(
      "POST",
      "webhooks",
      input,
    );
    if (answer) setSecret(answer.signing_secret);
  };
  const title = secret
    ? "developer.webhooks.created"
    : base
      ? "developer.webhooks.edit"
      : "developer.webhooks.new";
  return (
    <ModalDialog
      aria-labelledby="webhook-title"
      className="modal-backdrop"
      close={guard.requestClose}
      focusVersion={secret}
    >
      <form
        className={`modal ${setup.editor}`}
        data-unsaved={dirty || undefined}
        noValidate
        onSubmit={(event) => void save(event)}
        ref={form}
      >
        <header className={setup.editorHead}>
          <h2 id="webhook-title">{t(title)}</h2>
          <IconButton
            icon="close"
            label={t("common.actions.close")}
            onClick={guard.requestClose}
          />
        </header>
        <DirtyCloseConfirmation guard={guard} />
        <div className={setup.editorBody}>
          {change.problem?.code === "WEBHOOK_URL_INVALID" ? null : (
            <ChangeProblem area="webhooks" problem={change.problem} />
          )}
          {secret ? (
            <SecretOnce
              label={t("developer.webhooks.secret")}
              value={secret}
              warning={t("developer.webhooks.secretOnce")}
            />
          ) : (
            <fieldset className={setup.fields} disabled={change.busy}>
              <div className={setup.field}>
                <label htmlFor={urlId}>{t("developer.webhooks.url")}</label>
                <input
                  aria-describedby={`${urlId}-note`}
                  aria-invalid={urlProblem ? true : undefined}
                  autoComplete="off"
                  data-modal-initial-focus
                  dir="ltr"
                  id={urlId}
                  inputMode="url"
                  onChange={(event) => {
                    change.clear();
                    setDraft({ ...draft, url: event.target.value });
                  }}
                  spellCheck={false}
                  value={draft.url}
                />
                <p
                  className={urlProblem ? setup.fieldError : styles.hint}
                  id={`${urlId}-note`}
                >
                  {urlProblem ?? t("developer.webhooks.urlHint")}
                </p>
              </div>
              <SetupField
                label={t("developer.webhooks.description")}
                problem={
                  longDescription
                    ? { problem: "tooLong", limit: 200 }
                    : undefined
                }
              >
                {(attributes) => (
                  <input
                    {...attributes}
                    autoComplete="off"
                    dir="auto"
                    onChange={(event) =>
                      setDraft({ ...draft, description: event.target.value })
                    }
                    value={draft.description}
                  />
                )}
              </SetupField>
              <Choices
                legend={t("developer.webhooks.events")}
                onChange={(eventTypes) => setDraft({ ...draft, eventTypes })}
                options={WEBHOOK_EVENT_TYPES.map((type) => ({
                  code: type,
                  label: t(eventLabel(type)),
                  value: type,
                }))}
                problem={
                  checked && !draft.eventTypes.length
                    ? t("developer.webhooks.eventRequired")
                    : null
                }
                value={draft.eventTypes}
              />
              {fields.map(key => {
                const { min, max } = WEBHOOK_LIMITS[key];
                const label = t(`developer.circuit.${key}`);
                const invalid = checked && !valid(key);
                const id = `${urlId}-${key}`;
                return (
                  <div className={setup.field} key={key}>
                    <label htmlFor={id}>{label}</label>
                    <input id={id} type="number" min={min} max={max} required value={draft[key]}
                      aria-invalid={invalid || undefined} aria-describedby={invalid ? `${id}-error` : undefined}
                      onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
                    {invalid ? <p className={setup.fieldError} id={`${id}-error`}>
                      {t("tenant.privacy.validation.range", { name: label, min: formatNumber(min, locale), max: formatNumber(max, locale) })}
                    </p> : null}
                  </div>
                );
              })}
              {base ? (
                <SetupSwitch
                  checked={draft.state === "ACTIVE"}
                  label={t("conversationSetup.on")}
                  onChange={(active) =>
                    setDraft({ ...draft, state: active ? "ACTIVE" : "PAUSED" })
                  }
                />
              ) : null}
            </fieldset>
          )}
        </div>
        <footer className="modal-actions">
          {secret ? (
            <Button onClick={onClose} variant="primary">
              {t("developer.done")}
            </Button>
          ) : (
            <>
              <Button disabled={change.busy} onClick={guard.requestClose}>
                {t("common.actions.cancel")}
              </Button>
              <Button
                disabled={!dirty || change.problem?.code === "VERSION_CONFLICT"}
                loading={change.busy}
                type="submit"
                variant="primary"
              >
                {t(base ? "common.actions.save" : "developer.webhooks.create")}
              </Button>
            </>
          )}
        </footer>
      </form>
    </ModalDialog>
  );
}

function ReplaceSecret({
  mutationHeaders,
  onClose,
  webhook,
}: {
  mutationHeaders: Record<string, string>;
  onClose: () => void;
  webhook: WebhookRow;
}) {
  const { locale, t } = useI18n();
  const change = useDeveloperChange(mutationHeaders);
  const [secret, setSecret] = useState<string | null>(null);
  const close = () => {
    if (!change.busy) onClose();
  };
  return (
    <ModalDialog
      aria-labelledby="replace-secret-title"
      className="modal-backdrop"
      close={close}
      focusVersion={secret}
    >
      <div className={`modal ${setup.editor}`}>
        <header className={setup.editorHead}>
          <h2 id="replace-secret-title">
            {t("developer.webhooks.replaceSecret")}
          </h2>
        </header>
        <div className={setup.editorBody}>
          <ChangeProblem area="webhooks" problem={change.problem} />
          {secret ? (
            <SecretOnce
              label={t("developer.webhooks.secret")}
              value={secret}
              warning={t("developer.webhooks.secretOnce")}
            />
          ) : null}
          <p className={styles.text}>
            {t("developer.webhooks.replaceBody", {
              time: formatHours(WEBHOOK_SECRET_OVERLAP_HOURS, locale),
            })}
          </p>
        </div>
        <footer className="modal-actions">
          {secret ? (
            <Button onClick={close} variant="primary">
              {t("developer.done")}
            </Button>
          ) : (
            <>
              <Button data-modal-cancel disabled={change.busy} onClick={close}>
                {t("common.actions.cancel")}
              </Button>
              <Button
                loading={change.busy}
                onClick={() =>
                  void change
                    .run<{
                      signing_secret: string;
                    }>("POST", `webhooks/${webhook.id}/secret`)
                    .then((answer) => {
                      if (answer) setSecret(answer.signing_secret);
                    })
                }
                variant="primary"
              >
                {t("developer.webhooks.replaceConfirm")}
              </Button>
            </>
          )}
        </footer>
      </div>
    </ModalDialog>
  );
}

function DeleteWebhook({
  mutationHeaders,
  onClose,
  onDeleted,
  webhook,
}: {
  mutationHeaders: Record<string, string>;
  onClose: () => void;
  onDeleted: () => void;
  webhook: WebhookRow;
}) {
  const { t } = useI18n();
  const change = useDeveloperChange(mutationHeaders);
  const close = () => {
    if (!change.busy) onClose();
  };
  return (
    <ModalDialog
      aria-describedby="delete-webhook-body"
      aria-labelledby="delete-webhook-title"
      className="modal-backdrop"
      close={close}
    >
      <div className={`modal ${setup.editor}`}>
        <header className={setup.editorHead}>
          <h2 id="delete-webhook-title">
            {t("developer.webhooks.deleteTitle")}
          </h2>
        </header>
        <div className={setup.editorBody}>
          <p className={styles.text} id="delete-webhook-body">
            {t("developer.webhooks.deleteBody")}
          </p>
          <ChangeProblem area="webhooks" problem={change.problem} />
        </div>
        <footer className="modal-actions">
          <Button data-modal-cancel disabled={change.busy} onClick={close}>
            {t("common.actions.cancel")}
          </Button>
          <Button
            loading={change.busy}
            onClick={() =>
              void change
                .run("DELETE", `webhooks/${webhook.id}`)
                .then((answer) => {
                  if (answer) onDeleted();
                })
            }
            variant="danger"
          >
            {t("conversationSetup.delete")}
          </Button>
        </footer>
      </div>
    </ModalDialog>
  );
}
