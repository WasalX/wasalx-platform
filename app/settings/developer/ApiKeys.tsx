"use client";

import { useRef, useState, type FormEvent } from "react";
import {
  apiKeyState,
  type ApiKeyRow,
} from "../../../lib/developer-contract.ts";
import { formatDateTime, formatList } from "../../../lib/i18n/format.ts";
import { can, type TenantRole } from "../../../lib/tenant-permissions.ts";
import {
  API_KEY_LIFETIME_DAYS,
  API_KEY_SCOPES,
  type ApiKeyScope,
} from "../../../packages/core/src/developer-api.ts";
import {
  Card,
  EmptyNote,
  IconButton,
  IconTile,
  Row,
  Tag,
} from "../../design-system/kit";
import { Button } from "../../design-system/primitives";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../../dialog-close-guard";
import { useI18n, useRelativeClock } from "../../I18nProvider";
import { MarketingIcon } from "../../MarketingIcon";
import { ModalDialog } from "../../ModalDialog";
import { PageActions } from "../../PageActions";
import {
  focusFirstProblem,
  SetupContent,
  SetupField,
} from "../conversation-setup-ui";
import { formatRetention } from "../parts";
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

const scopeLabel = (scope: ApiKeyScope) =>
  `developer.scope.${scope.slice(0, scope.indexOf(":"))}`;

export function ApiKeys({
  manage,
  mutationHeaders,
  role,
}: {
  manage: boolean;
  mutationHeaders: Record<string, string>;
  role: TenantRole;
}) {
  const { locale, t } = useI18n();
  const now = useRelativeClock();
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<ApiKeyRow | null>(null);
  const [rotating, setRotating] = useState<ApiKeyRow | null>(null);
  const paging = useDeveloperList<ApiKeyRow>(
    "api-keys",
    !creating && !revoking && !rotating,
  );
  const { list } = paging;
  const date = (value: string) =>
    formatDateTime(value, locale, { dateStyle: "medium" });
  const create = (
    <Button onClick={() => setCreating(true)} variant="primary">
      <span className={setup.withIcon}>
        <MarketingIcon name="plus" />
        {t("developer.keys.new")}
      </span>
    </Button>
  );
  return (
    <>
      {manage ? <PageActions>{create}</PageActions> : null}
      <SetupContent source={list}>
        {(data) => (
          <Card
            aria-label={t("developer.area.keys")}
            className={styles.rows}
            flush
          >
            {data.items.length ? (
              data.items.map((key) => {
                const state = apiKeyState(key, now);
                return (
                  <Row
                    detail={
                      <>
                        <bdi dir="ltr">{key.key_hint}</bdi>
                        {" · "}
                        {formatList(
                          key.scopes.map((scope) => t(scopeLabel(scope))),
                          locale,
                        )}
                      </>
                    }
                    end={
                      <>
                        <Tag
                          filled
                          hue={
                            state === "active"
                              ? "teal"
                              : state === "expired" || state === "overlap"
                                ? "amber"
                                : "gray"
                          }
                        >
                          {t(`developer.keys.state.${state}`)}
                        </Tag>
                        {manage && state === "active" ? (
                          <Button onClick={() => setRotating(key)}>
                            {t("developer.keys.rotate")}
                          </Button>
                        ) : null}
                        {manage &&
                        (state === "active" || state === "overlap") ? (
                          <Button
                            aria-label={t("developer.keys.revokeNamed", {
                              name: `${key.name} (${key.key_hint})`,
                            })}
                            onClick={() => setRevoking(key)}
                          >
                            {t("developer.keys.revoke")}
                          </Button>
                        ) : null}
                      </>
                    }
                    key={key.id}
                    lead={
                      <IconTile
                        hue={state === "active" ? "violet" : "gray"}
                        icon="key"
                      />
                    }
                    title={<bdi>{key.name}</bdi>}
                  >
                    <small>
                      {[
                        key.last_used_at
                          ? t("developer.keys.used", {
                              date: formatDateTime(key.last_used_at, locale),
                            })
                          : t("developer.keys.neverUsed"),
                        state === "overlap" && key.overlap_expires_at
                          ? t("developer.keys.expires", {
                              date: formatDateTime(
                                Math.min(
                                  Date.parse(key.overlap_expires_at),
                                  key.expires_at
                                    ? Date.parse(key.expires_at)
                                    : Infinity,
                                ),
                                locale,
                              ),
                            })
                          : key.revoked_at
                            ? t("developer.keys.revokedOn", {
                                date: date(key.revoked_at),
                              })
                            : key.expires_at
                              ? t("developer.keys.expires", {
                                  date: date(key.expires_at),
                                })
                              : t("developer.keys.neverExpires"),
                        ...(key.created_by_name
                          ? [
                              t("developer.keys.createdBy", {
                                name: key.created_by_name,
                              }),
                            ]
                          : []),
                      ].join(" · ")}
                    </small>
                  </Row>
                );
              })
            ) : (
              <EmptyNote icon="key" title={t("developer.keys.empty")} />
            )}
          </Card>
        )}
      </SetupContent>
      <MoreRows paging={paging} />
      {creating ? (
        <KeyEditor
          mutationHeaders={mutationHeaders}
          onClose={() => {
            setCreating(false);
            void list.reload();
          }}
          role={role}
        />
      ) : null}
      {revoking ? (
        <RevokeKey
          keyRow={revoking}
          mutationHeaders={mutationHeaders}
          onClose={() => {
            setRevoking(null);
            void list.reload();
          }}
        />
      ) : null}
      {rotating ? (
        <RotateKey
          keyRow={rotating}
          mutationHeaders={mutationHeaders}
          onClose={() => {
            setRotating(null);
            void list.reload();
          }}
        />
      ) : null}
    </>
  );
}

function KeyEditor({
  mutationHeaders,
  onClose,
  role,
}: {
  mutationHeaders: Record<string, string>;
  onClose: () => void;
  role: TenantRole;
}) {
  const { locale, t } = useI18n();
  const change = useDeveloperChange(mutationHeaders);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ApiKeyScope[]>([]);
  const [days, setDays] = useState<string>("90");
  const [rateLimit, setRateLimit] = useState("");
  const [checked, setChecked] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const dirty = !created && Boolean(name || scopes.length || rateLimit);
  const guard = useDialogCloseGuard(
    onClose,
    change.busy,
    dirty,
    JSON.stringify([name, scopes, days, rateLimit]),
  );
  const nameProblem =
    checked && (!name.trim() || name.trim().length > 100)
      ? name.trim()
        ? ({ problem: "tooLong", limit: 100 } as const)
        : ({ problem: "required" } as const)
      : undefined;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setChecked(true);
    if (!name.trim() || name.trim().length > 100 || !scopes.length) {
      focusFirstProblem(form.current);
      return;
    }
    const answer = await change.run<{ key: string }>("POST", "api-keys", {
      name: name.trim(),
      scopes,
      expiresInDays: days ? Number(days) : null,
      rateLimitPerMinute: rateLimit ? Number(rateLimit) : null,
    });
    if (answer) setCreated(answer.key);
  };
  return (
    <ModalDialog
      aria-labelledby="api-key-title"
      className="modal-backdrop"
      close={guard.requestClose}
      focusVersion={created}
    >
      <form
        className={`modal ${setup.editor}`}
        data-unsaved={dirty || undefined}
        noValidate
        onSubmit={(event) => void save(event)}
        ref={form}
      >
        <header className={setup.editorHead}>
          <h2 id="api-key-title">
            {t(created ? "developer.keys.created" : "developer.keys.new")}
          </h2>
          <IconButton
            icon="close"
            label={t("common.actions.close")}
            onClick={guard.requestClose}
          />
        </header>
        <DirtyCloseConfirmation guard={guard} />
        <div className={setup.editorBody}>
          <ChangeProblem area="keys" problem={change.problem} />
          {created ? (
            <SecretOnce
              label={t("developer.keys.key")}
              value={created}
              warning={t("developer.keys.once")}
            />
          ) : (
            <fieldset className={setup.fields} disabled={change.busy}>
              <SetupField
                label={t("conversationSetup.name")}
                problem={nameProblem}
              >
                {(attributes) => (
                  <input
                    {...attributes}
                    autoComplete="off"
                    data-modal-initial-focus
                    dir="auto"
                    onChange={(event) => setName(event.target.value)}
                    placeholder={t("developer.keys.namePlaceholder")}
                    value={name}
                  />
                )}
              </SetupField>
              <Choices
                legend={t("developer.keys.scopes")}
                onChange={setScopes}
                options={API_KEY_SCOPES.filter((scope) => can(role, scope)).map(
                  (scope) => ({
                    code: scope,
                    label: t(scopeLabel(scope)),
                    value: scope,
                  }),
                )}
                problem={
                  checked && !scopes.length
                    ? t("developer.keys.scopeRequired")
                    : null
                }
                value={scopes}
              />
              <SetupField label={t("developer.keys.expiry")}>
                {(attributes) => (
                  <select
                    {...attributes}
                    onChange={(event) => setDays(event.target.value)}
                    value={days}
                  >
                    {API_KEY_LIFETIME_DAYS.map((value) => (
                      <option key={value} value={value}>
                        {formatRetention(value, locale)}
                      </option>
                    ))}
                    <option value="">{t("developer.keys.neverExpires")}</option>
                  </select>
                )}
              </SetupField>
              <SetupField label={t("developer.keys.rateLimitLabel")}>
                {(attributes) => (
                  <input
                    {...attributes}
                    inputMode="numeric"
                    min="1"
                    max="100000"
                    onChange={(event) => setRateLimit(event.target.value)}
                    placeholder={t("developer.keys.rateLimitPlaceholder")}
                    type="number"
                    value={rateLimit}
                  />
                )}
              </SetupField>
            </fieldset>
          )}
        </div>
        <footer className="modal-actions">
          {created ? (
            <Button onClick={onClose} variant="primary">
              {t("developer.done")}
            </Button>
          ) : (
            <>
              <Button disabled={change.busy} onClick={guard.requestClose}>
                {t("common.actions.cancel")}
              </Button>
              <Button loading={change.busy} type="submit" variant="primary">
                {t("developer.keys.create")}
              </Button>
            </>
          )}
        </footer>
      </form>
    </ModalDialog>
  );
}

function RevokeKey({
  keyRow,
  mutationHeaders,
  onClose,
}: {
  keyRow: ApiKeyRow;
  mutationHeaders: Record<string, string>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const change = useDeveloperChange(mutationHeaders);
  const close = () => {
    if (!change.busy) onClose();
  };
  return (
    <ModalDialog
      aria-describedby="revoke-key-body"
      aria-labelledby="revoke-key-title"
      className="modal-backdrop"
      close={close}
    >
      <div className={`modal ${setup.editor}`}>
        <header className={setup.editorHead}>
          <h2 id="revoke-key-title">
            {t("developer.keys.revokeTitle", {
              name: `${keyRow.name} (${keyRow.key_hint})`,
            })}
          </h2>
        </header>
        <div className={setup.editorBody}>
          <p className={styles.text} id="revoke-key-body">
            {t("developer.keys.revokeBody")}
          </p>
          <ChangeProblem area="keys" problem={change.problem} />
        </div>
        <footer className="modal-actions">
          <Button data-modal-cancel disabled={change.busy} onClick={close}>
            {t("common.actions.cancel")}
          </Button>
          <Button
            loading={change.busy}
            onClick={() =>
              void change
                .run("DELETE", `api-keys/${keyRow.id}`)
                .then((answer) => {
                  if (answer) onClose();
                })
            }
            variant="danger"
          >
            {t("developer.keys.revoke")}
          </Button>
        </footer>
      </div>
    </ModalDialog>
  );
}

function RotateKey({
  keyRow,
  mutationHeaders,
  onClose,
}: {
  keyRow: ApiKeyRow;
  mutationHeaders: Record<string, string>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const change = useDeveloperChange(mutationHeaders);
  const [created, setCreated] = useState<string | null>(null);
  const close = () => {
    if (!change.busy) onClose();
  };
  const rotate = async () => {
    const answer = await change.run<{ key: string }>(
      "POST",
      `api-keys/${keyRow.id}/rotate`,
      {},
    );
    if (answer) setCreated(answer.key);
  };
  return (
    <ModalDialog
      aria-labelledby="rotate-key-title"
      className="modal-backdrop"
      close={close}
      focusVersion={created}
    >
      <div className={`modal ${setup.editor}`}>
        <header className={setup.editorHead}>
          <h2 id="rotate-key-title">{t("developer.keys.rotate")}</h2>
          <IconButton icon="close" label={t("common.actions.close")} onClick={close} />
        </header>
        <div className={setup.editorBody}>
          <ChangeProblem area="keys" problem={change.problem} />
          {created ? (
            <SecretOnce
              label={t("developer.keys.key")}
              value={created}
              warning={t("developer.keys.once")}
            />
          ) : null}
        </div>
        <footer className="modal-actions">
          {created ? (
            <Button onClick={onClose} variant="primary">{t("developer.done")}</Button>
          ) : (
            <>
              <Button disabled={change.busy} onClick={close}>{t("common.actions.cancel")}</Button>
              <Button loading={change.busy} onClick={() => void rotate()} variant="primary">
                {t("developer.keys.rotate")}
              </Button>
            </>
          )}
        </footer>
      </div>
    </ModalDialog>
  );
}
