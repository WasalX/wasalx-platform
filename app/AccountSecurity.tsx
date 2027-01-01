"use client";

import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { MessageKey } from "../lib/i18n/messages/index.ts";
import type { OwnAccount } from "../lib/own-account.ts";
import styles from "./AccountPanel.module.css";
import { Card, Row, SectionHead, Tag } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import { apiError, privilegedStepUpHref, RelativeTime } from "./tenant-ui";

const RETURN_TO = "/app?account=1";
const HISTORY_ACTIONS = new Map<string, MessageKey>([
  ["password_changed", "auditLog.action.account.password_changed"],
  ["authenticator_added", "auditLog.action.account.authenticator_added"],
  ["authenticator_removed", "auditLog.action.account.authenticator_removed"],
  ["name_changed", "auditLog.action.account.name_changed"],
  ["sessions_ended", "auditLog.action.account.sessions_ended"],
  ["signed_in", "auditLog.action.account.signed_in"],
  // The actor may have ended another member's access.
  ["offboarded", "account.memberAccessEnded"],
]);
function historyMessageKey(action: unknown): MessageKey {
  // Accept the API's account.* actions and the original short names.
  const name =
    typeof action === "string" ? action.replace(/^account\./u, "") : "";
  return HISTORY_ACTIONS.get(name) ?? "account.otherActivity";
}
const PROBLEMS: Readonly<Record<string, MessageKey>> = {
  NAME_INVALID: "account.nameInvalid",
  LAST_AUTHENTICATOR: "account.lastAuthenticator",
  REAUTHENTICATION_REQUIRED: "companySignIn.error.reauthenticate",
};
type Problem = { message: string; reauthenticate: boolean };

/** The person's own name, password, two-step sign-in and signed-in devices. */
export function AccountSecurity({
  mutationHeaders,
  onRenamed,
}: {
  mutationHeaders: Record<string, string>;
  onRenamed: (name: string) => void;
}) {
  const { t } = useI18n();
  const [account, setAccount] = useState<OwnAccount>();
  const [name, setName] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [problem, setProblem] = useState<Problem>();
  const [notice, setNotice] = useState<string>();
  const [history, setHistory] = useState<OwnAccount["sign_in_history"]>({
    events: [],
    next_cursor: null,
  });
  const [historyBusy, setHistoryBusy] = useState(false);

  const nameField = useRef<HTMLInputElement>(null);
  const editingName = name !== undefined;
  useEffect(() => {
    if (editingName) nameField.current?.focus();
  }, [editingName]);

  const fail = useCallback(
    async (response: Response | null) => {
      const { code = "" } = response
        ? ((await response
            .clone()
            .json()
            .catch(() => ({}))) as { code?: string })
        : {};
      const key = PROBLEMS[code];
      setProblem({
        message: key
          ? t(key)
          : response
            ? await apiError(response)
            : t("common.errors.network"),
        reauthenticate: code === "REAUTHENTICATION_REQUIRED",
      });
    },
    [t],
  );
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const response = await fetch("/api/account", {
          cache: "no-store",
          signal,
        });
        if (!response.ok) return await fail(response);
        const next = (await response.json()) as OwnAccount;
        if (signal?.aborted) return;
        setAccount(next);
        setProblem(undefined);
      } catch {
        if (!signal?.aborted) await fail(null);
      }
    },
    [fail],
  );
  const loadHistory = useCallback(async (cursor?: string) => {
    setHistoryBusy(true);
    try {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const response = await fetch(`/api/account/sign-in-history${query}`, {
        cache: "no-store",
      });
      if (!response.ok) return;
      const next = (await response.json()) as NonNullable<
        OwnAccount["sign_in_history"]
      >;
      setHistory((current) => ({
        events: cursor
          ? [...(current?.events ?? []), ...next.events]
          : next.events,
        next_cursor: next.next_cursor,
      }));
    } finally {
      setHistoryBusy(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => void load(controller.signal));
    queueMicrotask(() => void loadHistory());
    return () => controller.abort();
  }, [load, loadHistory]);

  /** Sends one change and returns the saved result. */
  const change = async <Result,>(
    path: string,
    method: string,
    done: MessageKey,
    body?: Record<string, unknown>,
  ) => {
    setBusy(path);
    setProblem(undefined);
    setNotice(undefined);
    try {
      const response = await fetch(`/api/account/${path}`, {
        method,
        headers: mutationHeaders,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        await fail(response);
        return null;
      }
      const result = (await response.json()) as Result;
      setNotice(t(done));
      return result;
    } catch {
      await fail(null);
      return null;
    } finally {
      setBusy(undefined);
    }
  };
  const rename = async (event: FormEvent) => {
    event.preventDefault();
    const saved = await change<{ name: string }>(
      "name",
      "PUT",
      "account.nameSaved",
      { name },
    );
    if (!saved || !account) return;
    setAccount({ ...account, name: saved.name });
    setName(undefined);
    onRenamed(saved.name);
  };
  const signOut = async (session: string) => {
    const next = await change<OwnAccount>(
      `sessions/${encodeURIComponent(session)}`,
      "DELETE",
      "account.deviceSignedOut",
    );
    if (next) setAccount(next);
  };
  const removeAuthenticator = async (id: string) => {
    const next = await change<OwnAccount>(
      `authenticators/${encodeURIComponent(id)}`,
      "DELETE",
      "account.authenticatorRemoved",
    );
    setRemoving(undefined);
    if (next) setAccount(next);
  };

  const twoStep = Boolean(account?.authenticators.length);
  // With an authenticator in place, changing how to sign in takes a code from it too.
  const signInHref = (action: string) =>
    twoStep
      ? `${privilegedStepUpHref(RETURN_TO)}&action=${action}`
      : `/auth/login?action=${action}&return_to=${encodeURIComponent(RETURN_TO)}`;
  const others = account?.sessions.filter((entry) => !entry.current) ?? [];

  return (
    <>
      <p className="sr-only" role="status">
        {notice}
      </p>
      {problem ? (
        <div
          className={`settings-feedback error ${styles.feedback}`}
          role="alert"
        >
          <span aria-hidden="true">!</span>
          <p>{problem.message}</p>
          {problem.reauthenticate ? (
            <a
              className="button small secondary"
              href={privilegedStepUpHref(RETURN_TO)}
            >
              {t("tenant.support.actions.reauthenticate")}
            </a>
          ) : account ? null : (
            <Button onClick={() => void load()}>
              {t("common.actions.retry")}
            </Button>
          )}
        </div>
      ) : null}
      {account ? (
        <>
          <Card aria-labelledby="account-sign-in" className={styles.settings}>
            <SectionHead id="account-sign-in" title={t("account.signIn")} />
            {name === undefined ? (
              <div className={styles.setting}>
                <span>
                  {t("account.name")}
                  <small>
                    <bdi>{account.name}</bdi>
                  </small>
                </span>
                <Button
                  aria-label={t("account.changeName")}
                  onClick={() => setName(account.name)}
                >
                  {t("account.change")}
                </Button>
              </div>
            ) : (
              <form className={styles.setting} onSubmit={rename}>
                <label htmlFor="account-name">{t("account.name")}</label>
                <span className={styles.edit}>
                  <input
                    id="account-name"
                    ref={nameField}
                    autoComplete="name"
                    dir="auto"
                    maxLength={100}
                    onChange={(event) => setName(event.target.value)}
                    value={name}
                  />
                  <Button onClick={() => setName(undefined)}>
                    {t("common.actions.cancel")}
                  </Button>
                  <Button
                    disabled={!name.trim() || name.trim() === account.name}
                    loading={busy === "name"}
                    type="submit"
                    variant="primary"
                  >
                    {t("account.saveName")}
                  </Button>
                </span>
              </form>
            )}
            <div className={styles.setting}>
              <span>
                {t("account.password")}
                <small>
                  {account.password_changed_at ? (
                    <>
                      {t("account.passwordChanged")}{" "}
                      <RelativeTime
                        pastOnly
                        value={account.password_changed_at}
                      />
                    </>
                  ) : account.company_sign_in ? (
                    t("account.companyPassword")
                  ) : null}
                </small>
              </span>
              {account.company_sign_in &&
              !account.password_changed_at ? null : (
                <a
                  aria-label={t("account.changePassword")}
                  className="wx-button"
                  href={signInHref("password")}
                >
                  {t("account.change")}
                </a>
              )}
            </div>
          </Card>
          {account.available ? (
            <>
              <Card aria-labelledby="account-two-step">
                <SectionHead
                  action={
                    <a
                      className="wx-button"
                      href={
                        // The first one is set up by the two-step sign-in itself.
                        twoStep
                          ? signInHref("authenticator")
                          : privilegedStepUpHref(RETURN_TO)
                      }
                    >
                      {t(
                        twoStep
                          ? "account.addAuthenticator"
                          : "account.setUpTwoStep",
                      )}
                    </a>
                  }
                  id="account-two-step"
                  title={t("account.twoStep")}
                />
                <p className={styles.note}>
                  {t(twoStep ? "account.twoStepOn" : "account.twoStepOff")}
                </p>
                <ul className={styles.rows} aria-labelledby="account-two-step">
                  {account.authenticators.map((entry) => {
                    const label = entry.label || t("account.authenticator");
                    return (
                      <li key={entry.id}>
                        <Row
                          title={<bdi>{label}</bdi>}
                          detail={
                            <>
                              {t("account.added")}{" "}
                              <RelativeTime pastOnly value={entry.created_at} />
                            </>
                          }
                          end={
                            account.authenticators.length <
                            2 ? null : removing === entry.id ? (
                              <>
                                <Button onClick={() => setRemoving(undefined)}>
                                  {t("common.actions.cancel")}
                                </Button>
                                <Button
                                  className={styles.danger}
                                  loading={busy?.startsWith("authenticators/")}
                                  onClick={() =>
                                    void removeAuthenticator(entry.id)
                                  }
                                >
                                  {t("account.confirmRemove")}
                                </Button>
                              </>
                            ) : (
                              <Button
                                aria-label={t("account.removeAuthenticator", {
                                  name: label,
                                })}
                                disabled={Boolean(busy)}
                                onClick={() => setRemoving(entry.id)}
                              >
                                {t("account.remove")}
                              </Button>
                            )
                          }
                        />
                      </li>
                    );
                  })}
                </ul>
              </Card>
              <Card aria-labelledby="account-devices">
                <SectionHead
                  action={
                    others.length > 1 ? (
                      <Button
                        disabled={Boolean(busy)}
                        loading={busy === "sessions/others"}
                        onClick={() => void signOut("others")}
                      >
                        {t("account.signOutOthers")}
                      </Button>
                    ) : null
                  }
                  id="account-devices"
                  title={t("account.devices")}
                />
                <ul className={styles.rows} aria-labelledby="account-devices">
                  {account.sessions.map((entry) => {
                    const place = entry.address ?? t("account.unknownAddress");
                    return (
                      <li key={entry.id}>
                        <Row
                          title={<bdi dir="ltr">{place}</bdi>}
                          detail={
                            <>
                              {t("account.lastActive")}{" "}
                              <RelativeTime
                                pastOnly
                                value={entry.last_active_at}
                              />
                            </>
                          }
                          end={
                            entry.current ? (
                              <Tag filled hue="teal" icon="check">
                                {t("account.thisDevice")}
                              </Tag>
                            ) : (
                              <Button
                                aria-label={t("account.signOutDevice", {
                                  address: place,
                                })}
                                disabled={Boolean(busy)}
                                loading={
                                  busy ===
                                  `sessions/${encodeURIComponent(entry.id)}`
                                }
                                onClick={() => void signOut(entry.id)}
                              >
                                {t("tenant.profile.signOut")}
                              </Button>
                            )
                          }
                        />
                      </li>
                    );
                  })}
                </ul>
              </Card>
              <Card aria-labelledby="account-security-history">
                <SectionHead
                  id="account-security-history"
                  title={t("security.signIn.title")}
                />
                <ul
                  className={styles.rows}
                  aria-labelledby="account-security-history"
                >
                  {(history?.events ?? []).map((entry) => (
                    <li key={entry.id}>
                      <Row
                        title={t(historyMessageKey(entry.action))}
                        detail={
                          <RelativeTime pastOnly value={entry.created_at} />
                        }
                      />
                    </li>
                  ))}
                </ul>
                {history?.next_cursor ? (
                  <Button
                    disabled={historyBusy}
                    loading={historyBusy}
                    onClick={() => void loadHistory(history.next_cursor!)}
                  >
                    {t("common.more")}
                  </Button>
                ) : null}
              </Card>
            </>
          ) : null}
        </>
      ) : null}
    </>
  );
}

export default AccountSecurity;
