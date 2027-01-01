"use client";

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { formatDateTime, formatNumber } from "../../lib/i18n/format.ts";
import { platformRequest } from "../../lib/platform-client";
import {
  type PlatformSettingKey,
  type PlatformSetting,
} from "@wasalx/core/platform-settings";
import { IconTile, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { StatusEditor } from "./StatusEditor";
import { kinds, readSnapshot, type RecordDraft, type Kind } from "./status-editor";
import { MarketingIcon } from "../MarketingIcon";
import tools from "./OperatorTools.module.css";
import styles from "./PlatformConsole.module.css";
import settings from "./PlatformSettings.module.css";

type Operator = { csrfToken: string };
type Mode = "EVERYONE" | "SELECTED" | "NOBODY";
type Feature = {
  key: string;
  mode: Mode | null;
  version: number;
  defaultEnabled: boolean;
  configured: boolean;
  workspacesOn: number;
  workspacesOff: number;
};
type Workspace = {
  tenantId: string;
  name: string;
  override: boolean | null;
  version: number;
};
type Change = {
  id: string;
  at: string;
  tenantId: string | null;
  workspace: string | null;
  previous: Mode | boolean | null;
  value: Mode | boolean | null;
};
type MetaApp = {
  appId: string;
  secretReference: string;
  verifyTokenReference: string;
  enabled: boolean;
  version: number;
  source: "SERVER" | "CONSOLE";
};
type Page<T> = { items: T[]; nextCursor: string | null };

const MODES = ["EVERYONE", "SELECTED", "NOBODY"] as const;
const REFERENCE = "secret://[A-Za-z0-9][A-Za-z0-9._~:/\\-]*";
const APP_ERRORS: Record<string, string> = {
  META_APP_SECRET_MISSING: "platformSettings.apps.secretMissing",
  META_APP_REFERENCE_IN_USE: "platformSettings.apps.inUse",
  META_APP_IS_MAIN: "platformSettings.apps.isMain",
  PLATFORM_SETTING_CHANGED: "platformSettings.changed",
};

function failure(error: unknown) {
  return (error && typeof error === "object" ? error : {}) as {
    status?: number;
    code?: string;
  };
}

export function PlatformSettings({ operator }: { operator: Operator }) {
  return (
    <div className={styles.stack} id="settings">
      <PlatformRegistry operator={operator} />
      <StatusSettings operator={operator} />
      <FeatureSettings operator={operator} />
      <MetaAppSettings operator={operator} />
    </div>
  );
}

const REGISTRY_FIELDS: Record<
  PlatformSettingKey,
  Array<{
    key: string;
    type: "text" | "number" | "checkbox" | "provider";
  }>
> = {
  maintenance_mode: [
    { key: "enabled", type: "checkbox" },
    { key: "messageEn", type: "text" },
    { key: "messageAr", type: "text" },
  ],
  retention: [
    { key: "resolvedCaseDays", type: "number" },
    { key: "mediaDays", type: "number" },
    { key: "groupHistoryDays", type: "number" },
  ],
  provider_defaults: [
    { key: "inbound", type: "provider" },
    { key: "outbound", type: "provider" },
  ],
  notification_defaults: [
    { key: "inApp", type: "checkbox" },
    { key: "email", type: "checkbox" },
  ],
  guardrails: [
    { key: "maxOutboundPerMinute", type: "number" },
    { key: "maxAutomationDepth", type: "number" },
    { key: "requireApproval", type: "checkbox" },
  ],
};

function PlatformRegistry({ operator }: { operator: Operator }) {
  const { t } = useI18n();
  const { data, failed, reload } = useList<{ items: PlatformSetting[] }>(
    operator,
    "settings/registry",
  );
  const items = failed ? undefined : data?.items;
  const [open, setOpen] = useState<PlatformSettingKey>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<"saved" | "changed" | "saveFailed">();
  async function save(
    setting: PlatformSetting,
    value: Record<string, unknown>,
  ) {
    setBusy(true);
    setMessage(undefined);
    try {
      await platformRequest(operator, `settings/registry/${setting.key}`, {
        method: "PUT",
        body: { value, expectedVersion: setting.version },
      });
      await reload();
      setOpen(undefined);
      setMessage("saved");
    } catch (error) {
      if (failure(error).code === "PLATFORM_SETTING_CHANGED") {
        await reload();
        setMessage("changed");
      } else {
        setMessage("saveFailed");
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className={styles.panel} aria-labelledby="platform-registry-title">
      <div className={styles.panelHeader}>
        <div>
          <h2 id="platform-registry-title">
            {t("platformSettings.registry.title")}
          </h2>
          <p>{t("platformSettings.registry.help")}</p>
        </div>
      </div>
      <ListState loading={!data} failed={failed} retry={() => void reload()} />
      {message === "saved" ? (
        <p className={tools.loading} role="status">
          {t("platformSettings.saved")}
        </p>
      ) : null}
      <div className={`${tools.list} ${tools.inset}`}>
        {items?.map((setting) => {
          const expanded = open === setting.key;
          const name = t(`platformSettings.registry.${setting.key}.title`);
          const action = t(
            expanded ? "platformSettings.close" : "platformSettings.change",
          );
          return (
            <div key={setting.key} className={settings.row}>
              <article>
                <span className={tools.text}>
                  <b>{name}</b>
                  <small>
                    {t(`platformSettings.registry.${setting.key}.help`)}
                  </small>
                </span>
                <span className={tools.end}>
                  <Tag hue="violet">v{setting.version}</Tag>
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    aria-expanded={expanded}
                    aria-label={t("platformSettings.actionFor", {
                      action,
                      name,
                    })}
                    disabled={busy}
                    onClick={() => {
                      setMessage(undefined);
                      setOpen(expanded ? undefined : setting.key);
                    }}
                  >
                    {action}
                  </button>
                </span>
              </article>
              {expanded ? (
                <RegistryForm
                  key={setting.version}
                  setting={setting}
                  busy={busy}
                  problem={message === "saved" ? undefined : message}
                  save={(value) => save(setting, value)}
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function RegistryForm({
  setting,
  busy,
  problem,
  save,
}: {
  setting: PlatformSetting;
  busy: boolean;
  problem?: "changed" | "saveFailed";
  save: (value: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState<Record<string, unknown>>({
    ...setting.value,
  });
  return (
    <form
      className={`${tools.detail} ${settings.detail}`}
      onSubmit={(event) => {
        event.preventDefault();
        void save(value);
      }}
    >
      {REGISTRY_FIELDS[setting.key].map((field) => {
        const id = `platform-${setting.key}-${field.key}`;
        const label = t(`platformSettings.registry.field.${field.key}`);
        if (field.type === "checkbox")
          return (
            <label key={field.key} className={settings.check} htmlFor={id}>
              <input
                id={id}
                type="checkbox"
                checked={value[field.key] === true}
                disabled={busy}
                onChange={(event) =>
                  setValue({ ...value, [field.key]: event.target.checked })
                }
              />
              {label}
            </label>
          );
        if (field.type === "provider")
          return (
            <label key={field.key} htmlFor={id}>
              {label}
              <select
                id={id}
                value={String(value[field.key] ?? "")}
                disabled={busy}
                onChange={(event) =>
                  setValue({ ...value, [field.key]: event.target.value })
                }
              >
                <option value="WAHA">WAHA</option>
                <option value="META">Meta</option>
              </select>
            </label>
          );
        return (
          <label key={field.key} htmlFor={id}>
            {label}
            <input
              id={id}
              type={field.type}
              value={String(value[field.key] ?? "")}
              disabled={busy}
              onChange={(event) =>
                setValue({
                  ...value,
                  [field.key]:
                    field.type === "number"
                      ? Number(event.target.value)
                      : event.target.value,
                })
              }
            />
          </label>
        );
      })}
      <div className={settings.actions}>
        <button type="submit" className={styles.primaryButton} disabled={busy}>
          {t("platformSettings.save")}
        </button>
      </div>
      {problem ? (
        <p className={tools.problem} role="alert">
          {t(`platformSettings.${problem}`)}
        </p>
      ) : null}
    </form>
  );
}

/** Loads on first show and again after each save; a failed reload keeps the last list and says so. */
function useList<T>(operator: Operator, path: string, parse?: (raw: unknown) => T) {
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);
  const reload = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await platformRequest<T>(operator, path, { signal });
        if (signal?.aborted) return;
        setData(parse ? parse(next) : next);
        setFailed(false);
      } catch {
        if (!signal?.aborted) setFailed(true);
      }
    },
    [operator, path, parse],
  );
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void reload(controller.signal);
    });
    return () => controller.abort();
  }, [reload]);
  return { data, failed, reload };
}

function ListState({
  loading,
  failed,
  retry,
}: {
  loading: boolean;
  failed: boolean;
  retry: () => void;
}) {
  const { t } = useI18n();
  if (failed)
    return (
      <div className={styles.pagination} role="alert">
        <span>{t("platformSettings.loadFailed")}</span>
        <button
          type="button"
          className={styles.secondaryButton}
          onClick={retry}
        >
          {t("platformSettings.retry")}
        </button>
      </div>
    );
  return loading ? (
    <p className={tools.loading} role="status">
      {t("platformSettings.loading")}
    </p>
  ) : null;
}

function FeatureSettings({ operator }: { operator: Operator }) {
  const { locale, t } = useI18n();
  const { data, failed, reload } = useList<{ items: Feature[] }>(
    operator,
    "settings/features",
  );
  const [open, setOpen] = useState<string>();
  return (
    <section className={styles.panel} aria-labelledby="platform-features-title">
      <div className={styles.panelHeader}>
        <div>
          <h2 id="platform-features-title">
            {t("platformSettings.features.title")}
          </h2>
          <p>{t("platformSettings.features.help")}</p>
        </div>
      </div>
      <ListState loading={!data} failed={failed} retry={() => void reload()} />
      <div className={`${tools.list} ${tools.inset}`}>
        {data?.items.map((feature) => {
          const name = t(`billing.feature.${feature.key}`),
            expanded = open === feature.key;
          const action = t(
            expanded ? "platformSettings.close" : "platformSettings.change",
          );
          return (
            <div key={feature.key} className={settings.row}>
              <article>
                <span className={tools.text}>
                  <b>{name}</b>
                  <small>
                    {t(`platformSettings.feature.${feature.key}.help`)}
                  </small>
                  {feature.workspacesOn || feature.workspacesOff ? (
                    <small>
                      {t("platformSettings.exceptions", {
                        on: formatNumber(feature.workspacesOn, locale),
                        off: formatNumber(feature.workspacesOff, locale),
                      })}
                    </small>
                  ) : null}
                </span>
                <span className={tools.end}>
                  <FeatureState feature={feature} />
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    aria-expanded={expanded}
                    aria-label={t("platformSettings.actionFor", {
                      action,
                      name,
                    })}
                    onClick={() => setOpen(expanded ? undefined : feature.key)}
                  >
                    {action}
                  </button>
                </span>
              </article>
              {expanded ? (
                <FeatureDetail
                  operator={operator}
                  feature={feature}
                  name={name}
                  reload={reload}
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function FeatureState({ feature }: { feature: Feature }) {
  const { t } = useI18n();
  const off =
    feature.mode === "NOBODY" ||
    (feature.mode === null && !feature.defaultEnabled);
  if (!feature.configured && !off)
    return (
      <Tag filled hue="amber" icon="alert">
        {t("platformSettings.state.notReady")}
      </Tag>
    );
  return (
    <Tag
      hue={off ? "gray" : feature.mode === "SELECTED" ? "violet" : "teal"}
      icon={off ? "pause" : "check"}
    >
      {t(stateKey(feature))}
    </Tag>
  );
}
function stateKey(feature: Feature) {
  if (feature.mode) return `platformSettings.state.${feature.mode}`;
  return feature.defaultEnabled
    ? "platformSettings.state.defaultOn"
    : "platformSettings.state.defaultOff";
}

function FeatureDetail({
  operator,
  feature,
  name,
  reload,
}: {
  operator: Operator;
  feature: Feature;
  name: string;
  reload: () => Promise<void>;
}) {
  const { t } = useI18n();
  const path = `settings/features/${feature.key}`;
  const [draft, setDraft] = useState<Mode>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ key: string; problem: boolean }>();
  const [changes, setChanges] = useState(0);
  const mode = draft ?? feature.mode ?? "";

  async function save(target: string, body: Record<string, unknown>) {
    setBusy(true);
    setMessage(undefined);
    try {
      await platformRequest(operator, target, { method: "PUT", body });
      setMessage({ key: "platformSettings.saved", problem: false });
    } catch (error) {
      setMessage({
        key:
          failure(error).status === 409
            ? "platformSettings.changed"
            : "platformSettings.saveFailed",
        problem: true,
      });
      // An unclear result keeps the choice, so saving again confirms it.
      if (failure(error).status !== 409) {
        setBusy(false);
        return;
      }
    }
    setDraft(undefined);
    await reload();
    setChanges((count) => count + 1);
    setBusy(false);
  }

  return (
    <div
      className={`${tools.detail} ${settings.detail}`}
      role="group"
      aria-label={name}
    >
      {feature.configured ? null : <p>{t("platformSettings.notReady.help")}</p>}
      <form
        className={settings.mode}
        onSubmit={(event) => {
          event.preventDefault();
          if (draft)
            void save(path, { mode: draft, expectedVersion: feature.version });
        }}
      >
        <label htmlFor={`mode-${feature.key}`}>
          {t("platformSettings.mode.label")}
        </label>
        <select
          id={`mode-${feature.key}`}
          value={mode}
          disabled={busy}
          onChange={(event) => setDraft(event.target.value as Mode)}
        >
          {feature.mode ? null : (
            <option value="" disabled>
              {t("platformSettings.mode.default", {
                state: t(stateKey(feature)),
              })}
            </option>
          )}
          {MODES.map((value) => (
            <option key={value} value={value}>
              {t(`platformSettings.mode.${value}`)}
            </option>
          ))}
        </select>
        <button
          type="submit"
          className={styles.primaryButton}
          disabled={busy || !draft || draft === feature.mode}
        >
          {t("platformSettings.save")}
        </button>
      </form>
      {message ? (
        <p
          className={message.problem ? tools.problem : undefined}
          role={message.problem ? "alert" : "status"}
        >
          {t(message.key)}
        </p>
      ) : null}
      <FeatureWorkspaces
        operator={operator}
        path={path}
        busy={busy}
        changes={changes}
        change={(tenantId, enabled, version) =>
          save(`${path}/workspaces/${tenantId}`, {
            enabled,
            expectedVersion: version,
          })
        }
      />
      <FeatureHistory
        key={changes}
        operator={operator}
        path={path}
        feature={feature}
      />
    </div>
  );
}

function FeatureWorkspaces({
  operator,
  path,
  busy,
  changes,
  change,
}: {
  operator: Operator;
  path: string;
  busy: boolean;
  changes: number;
  change: (
    tenantId: string,
    enabled: boolean | null,
    version: number,
  ) => Promise<void>;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const search = query.trim();
  const list = usePages<Workspace>(
    operator,
    `${path}/workspaces`,
    search,
    changes,
  );
  return (
    <section
      className={settings.section}
      aria-label={t("platformSettings.workspaces.title")}
    >
      <h3>{t("platformSettings.workspaces.title")}</h3>
      <div className={styles.toolbar}>
        <label>
          <MarketingIcon name="search" />
          <span className="wx-visually-hidden">
            {t("platformSettings.workspaces.search")}
          </span>
          <input
            type="search"
            value={query}
            maxLength={160}
            placeholder={t("platformSettings.workspaces.search")}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      <ListState
        loading={!list.items}
        failed={list.failed}
        retry={list.retry}
      />
      {list.items?.length ? (
        <ul className={settings.workspaces}>
          {list.items.map((workspace) => (
            <FeatureWorkspaceRow
              key={workspace.tenantId}
              workspace={workspace}
              busy={busy}
              change={change}
            />
          ))}
        </ul>
      ) : list.items ? (
        <p className={tools.help} role="status">
          {t(
            search
              ? "platformSettings.workspaces.noMatch"
              : "platformSettings.workspaces.none",
          )}
        </p>
      ) : null}
      {list.more ? (
        <button
          type="button"
          className={styles.secondaryButton}
          disabled={list.loading}
          onClick={list.more}
        >
          {t("platformSettings.more")}
        </button>
      ) : null}
    </section>
  );
}

const FeatureWorkspaceRow = memo(function FeatureWorkspaceRow({
  workspace,
  busy,
  change,
}: {
  workspace: Workspace;
  busy: boolean;
  change: (
    tenantId: string,
    enabled: boolean | null,
    version: number,
  ) => Promise<void>;
}) {
  const { t } = useI18n();
  return (
    <li>
      <span>
        <bdi>{workspace.name}</bdi>
      </span>
      <select
        aria-label={t("platformSettings.workspaces.setting", {
          name: workspace.name,
        })}
        disabled={busy}
        value={
          workspace.override === null
            ? "follow"
            : workspace.override
              ? "on"
              : "off"
        }
        onChange={(event) =>
          void change(
            workspace.tenantId,
            event.target.value === "follow"
              ? null
              : event.target.value === "on",
            workspace.version,
          )
        }
      >
        <option value="follow">
          {t("platformSettings.workspaces.follow")}
        </option>
        <option value="on">{t("platformSettings.workspaces.on")}</option>
        <option value="off">{t("platformSettings.workspaces.off")}</option>
      </select>
    </li>
  );
});

function FeatureHistory({
  operator,
  path,
  feature,
}: {
  operator: Operator;
  path: string;
  feature: Feature;
}) {
  const { locale, t } = useI18n();
  const list = usePages<Change>(operator, `${path}/history`);
  const label = (value: Change["value"], workspace: boolean) =>
    value === null
      ? t(
          workspace
            ? "platformSettings.workspaces.follow"
            : "platformSettings.history.default",
        )
      : typeof value === "boolean"
        ? t(
            value
              ? "platformSettings.workspaces.on"
              : "platformSettings.workspaces.off",
          )
        : t(`platformSettings.state.${value}`);
  return (
    <section
      className={settings.section}
      aria-labelledby={`history-${feature.key}`}
    >
      <h3 id={`history-${feature.key}`}>
        {t("platformSettings.history.title")}
      </h3>
      <ListState
        loading={!list.items}
        failed={list.failed}
        retry={list.retry}
      />
      {list.items?.length ? (
        <ol className={settings.history}>
          {list.items.map((change) => (
            <li key={change.id}>
              <span>
                {change.tenantId
                  ? t("platformSettings.history.workspace", {
                      name: `\u2068${change.workspace ?? t("platformSettings.history.deleted")}\u2069`,
                      from: label(change.previous, true),
                      to: label(change.value, true),
                    })
                  : t("platformSettings.history.everyone", {
                      from: label(change.previous, false),
                      to: label(change.value, false),
                    })}
              </span>
              <time dateTime={change.at}>
                {formatDateTime(change.at, locale, {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </time>
            </li>
          ))}
        </ol>
      ) : list.items ? (
        <p className={tools.help}>{t("platformSettings.history.none")}</p>
      ) : null}
      {list.more ? (
        <button
          type="button"
          className={styles.secondaryButton}
          disabled={list.loading}
          onClick={list.more}
        >
          {t("platformSettings.more")}
        </button>
      ) : null}
    </section>
  );
}

/** A list read page by page. Typing restarts it after a short pause, and older answers are dropped. */
function usePages<T>(
  operator: Operator,
  path: string,
  query = "",
  version = 0,
) {
  const [page, setPage] = useState<Page<T>>();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const request = useRef<AbortController>(undefined);
  const load = useCallback(
    async (previous?: Page<T>) => {
      request.current?.abort();
      const controller = (request.current = new AbortController());
      const values = new URLSearchParams({
        ...(query ? { query } : {}),
        ...(previous?.nextCursor ? { cursor: previous.nextCursor } : {}),
      });
      setLoading(true);
      try {
        const next = await platformRequest<Page<T> & { next_cursor?: string }>(
          operator,
          values.size ? `${path}?${values}` : path,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setPage({
          items: [...(previous?.items ?? []), ...next.items],
          nextCursor: next.nextCursor ?? next.next_cursor ?? null,
        });
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [operator, path, query],
  );
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), query ? 300 : 0);
    return () => {
      window.clearTimeout(timer);
      request.current?.abort();
    };
  }, [load, query, version, attempt]);
  return {
    items: page?.items,
    failed,
    loading,
    retry: () => setAttempt((count) => count + 1),
    more: page?.nextCursor ? () => void load(page) : undefined,
  };
}

function MetaAppSettings({ operator }: { operator: Operator }) {
  const { t } = useI18n();
  const { data, failed, reload } = useList<{
    mainAppId: string | null;
    items: MetaApp[];
  }>(operator, "settings/meta-apps");
  const [open, setOpen] = useState<string>();
  const [saved, setSaved] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  async function done() {
    await reload();
    setOpen(undefined);
    setSaved(true);
    title.current?.focus();
  }
  function show(id?: string) {
    setSaved(false);
    setOpen(id);
  }
  return (
    <section
      className={styles.panel}
      aria-labelledby="platform-meta-apps-title"
    >
      <div className={styles.panelHeader}>
        <div>
          <h2 ref={title} tabIndex={-1} id="platform-meta-apps-title">
            {t("platformSettings.apps.title")}
          </h2>
          <p>{t("platformSettings.apps.help")}</p>
        </div>
        <button
          type="button"
          className={styles.secondaryButton}
          disabled={!data}
          aria-expanded={open === "new"}
          onClick={() => show(open === "new" ? undefined : "new")}
        >
          {t("platformSettings.apps.add")}
        </button>
      </div>
      <ListState loading={!data} failed={failed} retry={() => void reload()} />
      {saved ? (
        <p className={tools.loading} role="status">
          {t("platformSettings.saved")}
        </p>
      ) : null}
      <div className={`${tools.list} ${tools.inset}`}>
        {open === "new" ? (
          <MetaAppForm
            operator={operator}
            done={done}
            reload={reload}
            cancel={() => show()}
          />
        ) : null}
        {data?.mainAppId ? (
          <div className={settings.row}>
            <article>
              <IconTile icon="plugin" />
              <span className={tools.text}>
                <b>
                  {t("platformSettings.apps.name", {
                    id: `\u2066${data.mainAppId}\u2069`,
                  })}
                </b>
                <small>{t("platformSettings.apps.main")}</small>
              </span>
            </article>
          </div>
        ) : null}
        {data?.items.map((app) => {
          const name = t("platformSettings.apps.name", {
              id: `\u2066${app.appId}\u2069`,
            }),
            expanded = open === app.appId;
          const action = t(
            expanded ? "platformSettings.close" : "platformSettings.change",
          );
          return (
            <div key={app.appId} className={settings.row}>
              <article>
                <IconTile icon="plugin" />
                <span className={tools.text}>
                  <b>{name}</b>
                  <small>
                    {t(
                      app.source === "SERVER"
                        ? "platformSettings.apps.fromServer"
                        : "platformSettings.apps.fromConsole",
                    )}
                  </small>
                </span>
                <span className={tools.end}>
                  <Tag
                    hue={app.enabled ? "teal" : "gray"}
                    icon={app.enabled ? "check" : "pause"}
                  >
                    {t(
                      app.enabled
                        ? "platformSettings.apps.on"
                        : "platformSettings.apps.off",
                    )}
                  </Tag>
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    aria-expanded={expanded}
                    aria-label={t("platformSettings.actionFor", {
                      action,
                      name,
                    })}
                    onClick={() => show(expanded ? undefined : app.appId)}
                  >
                    {action}
                  </button>
                </span>
              </article>
              {expanded ? (
                <MetaAppForm
                  key={app.version}
                  operator={operator}
                  app={app}
                  done={done}
                  reload={reload}
                  cancel={() => show()}
                />
              ) : null}
            </div>
          );
        })}
        {data && !data.mainAppId && !data.items.length && open !== "new" ? (
          <p className={styles.empty}>{t("platformSettings.apps.none")}</p>
        ) : null}
      </div>
    </section>
  );
}

function MetaAppForm({
  operator,
  app,
  done,
  reload,
  cancel,
}: {
  operator: Operator;
  app?: MetaApp;
  done: () => Promise<void>;
  reload: () => Promise<void>;
  cancel: () => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const id = `meta-app-${app?.appId ?? "new"}`;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setProblem(undefined);
    try {
      await platformRequest(
        operator,
        `settings/meta-apps/${app?.appId ?? String(form.get("appId")).trim()}`,
        {
          method: "PUT",
          body: {
            secretReference: String(form.get("secretReference")).trim(),
            verifyTokenReference: String(
              form.get("verifyTokenReference"),
            ).trim(),
            enabled: form.get("enabled") === "on",
            expectedVersion: app?.version ?? 0,
          },
        },
      );
      await done();
    } catch (error) {
      const { code, status } = failure(error);
      setProblem(
        (code && APP_ERRORS[code]) ||
          (status === 400
            ? "platformSettings.apps.invalid"
            : "platformSettings.saveFailed"),
      );
      if (code === "PLATFORM_SETTING_CHANGED") await reload();
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className={`${tools.detail} ${settings.app}`}
      onSubmit={(event) => void submit(event)}
    >
      {app ? null : (
        <label>
          {t("platformSettings.apps.id")}
          <input
            name="appId"
            dir="ltr"
            inputMode="numeric"
            required
            pattern="[0-9]{5,32}"
            maxLength={32}
            autoComplete="off"
            disabled={busy}
            aria-describedby={`${id}-id-help`}
          />
          <small id={`${id}-id-help`} className={tools.help}>
            {t("platformSettings.apps.idHelp")}
          </small>
        </label>
      )}
      <label>
        {t("platformSettings.apps.secret")}
        <input
          name="secretReference"
          dir="ltr"
          required
          pattern={REFERENCE}
          maxLength={512}
          autoComplete="off"
          spellCheck={false}
          placeholder="secret://"
          defaultValue={app?.secretReference}
          disabled={busy}
          aria-describedby={`${id}-help`}
        />
      </label>
      <label>
        {t("platformSettings.apps.verify")}
        <input
          name="verifyTokenReference"
          dir="ltr"
          required
          pattern={REFERENCE}
          maxLength={512}
          autoComplete="off"
          spellCheck={false}
          placeholder="secret://"
          defaultValue={app?.verifyTokenReference}
          disabled={busy}
          aria-describedby={`${id}-help`}
        />
      </label>
      <p className={tools.help} id={`${id}-help`}>
        {t("platformSettings.apps.referenceHelp")}
      </p>
      <label className={settings.check}>
        <input
          name="enabled"
          type="checkbox"
          defaultChecked={app?.enabled ?? true}
          disabled={busy}
        />
        {t("platformSettings.apps.enabled")}
      </label>
      {problem ? (
        <p className={tools.problem} role="alert">
          {t(problem)}
        </p>
      ) : null}
      <div className={settings.actions}>
        <button type="submit" className={styles.primaryButton} disabled={busy}>
          {t("platformSettings.save")}
        </button>
        <button
          type="button"
          className={styles.secondaryButton}
          disabled={busy}
          onClick={cancel}
        >
          {t("platform.actions.cancel")}
        </button>
      </div>
    </form>
  );
}

function StatusSettings({ operator }: { operator: Operator }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <section className={styles.panel} aria-labelledby="status-title">
      <div className={styles.panelHeader}>
        <h2 id="status-title">{t("platformSettings.status.title")}</h2>
        <button type="button" className={styles.secondaryButton} aria-expanded={open} onClick={() => setOpen(!open)}>
          {t(open ? "platformSettings.close" : "platformSettings.status.manage")}
        </button>
      </div>
      {open && <StatusRecords operator={operator} />}
    </section>
  );
}

function StatusRecords({ operator }: { operator: Operator }) {
  const { locale, t } = useI18n();
  const { data, failed, reload } = useList(operator, "status", readSnapshot);
  const [kind, setKind] = useState<Kind>("incident");
  const [limit, setLimit] = useState(20);
  const [draft, setDraft] = useState<RecordDraft>();
  const [saved, setSaved] = useState(false);
  if (!data || failed) return <ListState loading={!data} failed={failed} retry={() => void reload()} />;
  const rows = data[kind];
  const title = t(`platformSettings.status.${kind}`);
  return (
    <div className={`${tools.list} ${tools.inset}`}>
      <div className={tools.pages}>
        <div className={styles.toolbar}>
          <select
            aria-label={t("platformSettings.status.kind")}
            value={kind}
            onChange={(event) => {
              setKind(event.target.value as Kind);
              setLimit(20);
              setSaved(false);
            }}
          >
            {kinds.map((k) => (
              <option key={k} value={k}>
                {t(`platformSettings.status.${k}`)} ({formatNumber(data[k].length, locale)})
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          className={styles.secondaryButton}
          onClick={() => {
            setSaved(false);
            setDraft({ id: crypto.randomUUID(), fields: {}, ack: false });
          }}
        >
          {t(`platformSettings.status.add.${kind}`)}
        </button>
        {saved && <span role="status">{t("platformSettings.saved")}</span>}
      </div>
      {rows.length === 0 && <p className={styles.empty}>{t("platformSettings.status.empty")}</p>}
      {rows.slice(0, limit).map((row) => {
        const f = row.fields;
        const name = f[locale === "ar" ? "titleAr" : "titleEn"] ?? f[locale === "ar" ? "nameAr" : "nameEn"]!;
        const start = f.startedAt ?? f.startsAt;
        const zone = f.timeZone ?? "UTC";
        const hue = f.state === "OUTAGE" ? "coral" : ["OPERATIONAL", "RESOLVED"].includes(f.state!) ? "teal" : "amber";
        return (
          <article key={row.id}>
            <span className={tools.text}>
              <b dir="auto">{name}</b>
              <small>
                {f.key && <bdi>{f.key}</bdi>}
                {f.scope && (
                  <>
                    {t(`platformSettings.status.${f.scope}`)} <bdi>{f.tenantId}</bdi> ·{" "}
                  </>
                )}
                {start && formatDateTime(start + "Z", locale, { dateStyle: "medium", timeStyle: "short", timeZone: zone })}
                {start && (
                  <>
                    {" "}
                    <bdi>{zone}</bdi>
                  </>
                )}
              </small>
              {f.state && <Tag hue={hue}>{t(`platformSettings.status.${f.state}`)}</Tag>}
            </span>
            <button
              type="button"
              className={styles.secondaryButton}
              aria-label={t("platformSettings.actionFor", { action: t("platformSettings.change"), name })}
              onClick={() => {
                setSaved(false);
                setDraft(row);
              }}
            >
              {t("platformSettings.change")}
            </button>
          </article>
        );
      })}
      {rows.length > limit && (
        <button type="button" className={styles.secondaryButton} onClick={() => setLimit(limit + 20)}>
          {t("platformSettings.more")}
        </button>
      )}
      {draft && (
        <StatusEditor
          operator={operator}
          kind={kind}
          title={draft.version ? title : t(`platformSettings.status.add.${kind}`)}
          draft={draft}
          components={data.component}
          close={(result) => {
            setDraft(undefined);
            if (result) {
              setSaved(result === "saved");
              void reload();
            }
          }}
          workspace={(error) => <StatusWorkspace operator={operator} error={error} />}
        />
      )}
    </div>
  );
}

function StatusWorkspace({ operator, error }: { operator: Operator; error?: string }) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const list = usePages<{ tenant_id: string; name: string; slug: string }>(operator, "operations/tenants", query.trim());
  return (
    <div className={styles.wide}>
      <label>
        {t("platformSettings.workspaces.search")}
        <input type="search" maxLength={160} value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <ListState loading={!list.items} failed={list.failed} retry={list.retry} />
      <label>
        <span>
          {t("platform.tenants.columns.workspace")} <span aria-hidden="true">{t("common.forms.required")}</span>
        </span>
        <select
          key={query}
          name="tenantId"
          required
          aria-invalid={!!error}
          aria-describedby={error ? "status-tenant-error" : undefined}
          defaultValue=""
        >
          <option value="">{t("platformSettings.status.choose")}</option>
          {list.items?.map((row) => (
            <option key={row.tenant_id} value={row.tenant_id}>
              {row.name} ({row.slug})
            </option>
          ))}
        </select>
      </label>
      {error && (
        <small className="field-error" id="status-tenant-error">
          {error}
        </small>
      )}
      {list.more && (
        <button type="button" className={styles.secondaryButton} disabled={list.loading} onClick={list.more}>
          {t("platformSettings.more")}
        </button>
      )}
    </div>
  );
}
