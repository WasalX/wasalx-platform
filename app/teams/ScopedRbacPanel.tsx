"use client";

import { useEffect, useState } from "react";
import {
  authorizationScopes,
  can,
  customRolePermissions,
  type AuthorizationScope,
  type TenantRole,
} from "../../packages/core/src/tenant-permissions.ts";
import type { MailboxRow } from "../../lib/mailbox-contract";
import { listPagePath } from "../../lib/list-page";
import { scopedRoleMessages } from "../../lib/i18n/messages/scoped-roles.ts";
import { useI18n } from "../I18nProvider";
import { Card } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import type { TeamData } from "../people/types";
import { listAll } from "../settings/setup-records";
import { Field } from "./AdminParts";
import type { Execute, Team } from "./access";
import styles from "./AdminPages.module.css";

type Props = {
  role: TenantRole;
  execute: Execute;
  mutationHeaders: Record<string, string>;
};
type Grant = (typeof customRolePermissions)[number];
type Role = { id: string; name: string; permissions: Grant[] };
type Choice = { id: string; name: string };
const endpoint = "/api/team/roles";

async function read<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw new Error("Role administration unavailable");
  return response.json();
}

async function targets(
  execute: Execute,
  scope: AuthorizationScope,
  signal: AbortSignal,
): Promise<Choice[]> {
  if (scope === "TENANT") return [];
  if (scope === "TEAM") {
    const rows = await listAll<Team>(execute, "TEAM_LIST", {
      cursorKey: "before",
      signal,
    });
    return rows.filter((row) => row.active);
  }
  const rows = await listAll<MailboxRow>(
    (operation, { before }, abort) =>
      execute(operation, before ? { before } : {}, abort),
    "MAILBOX_LIST",
    { cursorKey: "before", signal },
  );
  return rows
    .filter((row) => row.active)
    .map((row) => ({ id: row.id, name: row.config.email }));
}

export function ScopedRbacPanel(props: Props) {
  const { locale } = useI18n();
  const labels = scopedRoleMessages[locale];
  const [open, setOpen] = useState(false);
  return (
    <details
      className={styles.moreSettings}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{labels.scopedRoles}</summary>
      {open ? <RoleEditor {...props} /> : null}
    </details>
  );
}

function RoleEditor({ role, execute, mutationHeaders }: Props) {
  const { locale, t } = useI18n();
  const labels = scopedRoleMessages[locale];
  const [roles, setRoles] = useState<Role[]>([]);
  const [members, setMembers] = useState<TeamData["members"]>([]);
  const [load, setLoad] = useState<"loading" | "failed" | "ready">("loading");
  const [name, setName] = useState("");
  const [permissions, setPermissions] = useState<Grant[]>([]);
  const [roleId, setRoleId] = useState("");
  const [userId, setUserId] = useState("");
  const [scope, setScope] = useState<AuthorizationScope>("TEAM");
  const [choices, setChoices] = useState<Choice[] | null>();
  const [scopeId, setScopeId] = useState("");
  const [busy, setBusy] = useState<"create" | "assign" | null>(null);
  const [notice, setNotice] = useState<
    "created" | "assigned" | "failed" | null
  >(null);
  const allowed = customRolePermissions.filter((p) => can(role, p));

  useEffect(() => {
    if (load !== "loading") return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      read<TeamData>("/api/team", signal),
      listAll<Role>(
        (url, { cursor }, abort) =>
          read(
            listPagePath(url, {
              cursor: typeof cursor === "string" ? cursor : undefined,
            }),
            abort,
          ),
        endpoint,
        { signal },
      ),
    ])
      .then(([team, items]) => {
        if (signal.aborted) return;
        setRoles(
          items.filter((item) =>
            item.permissions.every(
              (p) => customRolePermissions.includes(p) && can(role, p),
            ),
          ),
        );
        setMembers(
          team.members.filter(
            (m) =>
              m.state === "ACTIVE" &&
              !m.is_current_user &&
              (role === "tenant_owner" || m.role !== "tenant_owner"),
          ),
        );
        setLoad("ready");
      })
      .catch(() => {
        if (!signal.aborted) setLoad("failed");
      });
    return () => controller.abort();
  }, [load, role]);

  useEffect(() => {
    if (load !== "ready") return;
    const controller = new AbortController();
    void targets(execute, scope, controller.signal)
      .then((rows) => {
        if (!controller.signal.aborted) setChoices(rows);
      })
      .catch(() => {
        if (!controller.signal.aborted) setChoices(null);
      });
    return () => controller.abort();
  }, [execute, scope, load]);

  async function save(action: "create" | "assign") {
    if (busy) return;
    setBusy(action);
    setNotice(null);
    try {
      const body =
        action === "create"
          ? { action, name: name.trim(), permissions }
          : {
              action,
              user_id: userId,
              role_id: roleId,
              scope,
              scope_id: scope === "TENANT" ? null : scopeId,
            };
      const response = await fetch(endpoint, {
        method: "POST",
        headers: mutationHeaders,
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error("Role update refused");
      const result: unknown = await response.json();
      if (
        !result ||
        typeof result !== "object" ||
        !("id" in result) ||
        typeof result.id !== "string" ||
        !result.id
      )
        throw new Error("Missing role update receipt");
      if (action === "create") {
        const created = { id: result.id, name: name.trim(), permissions };
        setRoles((current) => [...current, created]);
        setRoleId(result.id);
        setName("");
        setPermissions([]);
        setNotice("created");
      } else {
        setUserId("");
        setNotice("assigned");
      }
    } catch {
      setNotice("failed");
    } finally {
      setBusy(null);
    }
  }

  if (load === "loading") return <p role="status">{t("teamsAdmin.loading")}</p>;
  if (load === "failed")
    return (
      <div className={styles.feedback}>
        <span role="alert">{labels.roleLoadFailed}</span>
        <Button onClick={() => setLoad("loading")}>
          {t("common.actions.retry")}
        </Button>
      </div>
    );
  const chosen = roles.find((item) => item.id === roleId);
  const validTarget =
    scope === "TENANT" || choices?.some((row) => row.id === scopeId);
  return (
    <Card className={styles.page} aria-label={labels.scopedRoles}>
      <form
        className={styles.fields}
        onSubmit={(event) => {
          event.preventDefault();
          void save("create");
        }}
      >
        <Field label={labels.roleName}>
          <input
            dir="auto"
            required
            maxLength={80}
            value={name}
            disabled={!!busy}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <fieldset className={styles.plainSet} disabled={!!busy}>
          <legend>{labels.permissions}</legend>
          <div className={styles.actions}>
            {allowed.map((p) => (
              <label key={p} className={styles.check}>
                <input
                  type="checkbox"
                  checked={permissions.includes(p)}
                  onChange={(event) =>
                    setPermissions(
                      event.target.checked
                        ? [...permissions, p]
                        : permissions.filter((value) => value !== p),
                    )
                  }
                />
                {t(`people.roles.may.${p}`)}
              </label>
            ))}
          </div>
        </fieldset>
        <div className={styles.actions}>
          <Button
            type="submit"
            loading={busy === "create"}
            disabled={!!busy || !name.trim() || !permissions.length}
          >
            {labels.createRole}
          </Button>
        </div>
      </form>
      {roles.length > 0 ? (
        <form
          className={styles.fields}
          onSubmit={(event) => {
            event.preventDefault();
            if (chosen && userId && validTarget) void save("assign");
          }}
        >
          <div className={`${styles.fields} ${styles.pair}`}>
            <Field label={t("tenant.team.columns.role")}>
              <select
                required
                value={roleId}
                disabled={!!busy}
                onChange={(event) => setRoleId(event.target.value)}
              >
                <option value="">{labels.choose}</option>
                {roles.map((item) => (
                  <option key={item.id} value={item.id} dir="auto">
                    {item.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t("teams.person")}>
              <select
                required
                value={userId}
                disabled={!!busy}
                onChange={(event) => setUserId(event.target.value)}
              >
                <option value="">{labels.choose}</option>
                {members.map((member) => (
                  <option
                    key={member.user_id}
                    value={member.user_id}
                    dir="auto"
                  >
                    {member.display_name} ({member.email})
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {chosen ? (
            <ul className={styles.hint}>
              {chosen.permissions.map((p) => (
                <li key={p}>{t(`people.roles.may.${p}`)}</li>
              ))}
            </ul>
          ) : null}
          <div className={`${styles.fields} ${styles.pair}`}>
            <Field label={labels.scope}>
              <select
                value={scope}
                disabled={!!busy}
                onChange={(event) => {
                  setScope(event.target.value as AuthorizationScope);
                  setChoices(undefined);
                  setScopeId("");
                  setNotice(null);
                }}
              >
                {authorizationScopes
                  .filter(
                    (kind) => kind !== "MAILBOX" || can(role, "settings:write"),
                  )
                  .map((kind) => (
                    <option key={kind} value={kind}>
                      {kind === "TENANT"
                        ? labels.scopeTenant
                        : kind === "TEAM"
                          ? t("teams.team")
                          : labels.mailbox}
                    </option>
                  ))}
              </select>
            </Field>
            {scope !== "TENANT" ? (
              <Field
                label={scope === "TEAM" ? t("teams.team") : labels.mailbox}
              >
                <select
                  required
                  value={scopeId}
                  disabled={!!busy || !choices?.length}
                  onChange={(event) => setScopeId(event.target.value)}
                >
                  <option value="">
                    {choices === undefined
                      ? t("teamsAdmin.loading")
                      : choices === null
                        ? labels.roleLoadFailed
                        : choices.length
                          ? labels.choose
                          : labels.noneAvailable}
                  </option>
                  {choices?.map((row) => (
                    <option key={row.id} value={row.id} dir="auto">
                      {row.name}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}
          </div>
          <div className={styles.actions}>
            <Button
              type="submit"
              loading={busy === "assign"}
              disabled={!!busy || !chosen || !userId || !validTarget}
            >
              {labels.assignRole}
            </Button>
          </div>
        </form>
      ) : null}
      {notice === "failed" ? (
        <p role="alert" className="field-error">
          {labels.roleSaveFailed}
        </p>
      ) : notice ? (
        <p role="status">
          {notice === "created" ? labels.roleCreated : labels.roleAssigned}
        </p>
      ) : null}
    </Card>
  );
}
