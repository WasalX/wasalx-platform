"use client";
import { useEffect, useState, type FormEvent } from "react";
import { IconButton } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import type { Execute } from "../teams/access.ts";
import { PendingChange } from "../teams/AdminParts";
import {
  parseTeamRecovery,
  teamRecoveryKey,
  type TeamIntent,
} from "../teams/recovery.ts";
import { AccessSelect } from "./InviteTeams";
import type { MemberTeam } from "./member-teams.ts";
import {
  findTeamMember,
  NO_PICK,
  pickedAccess,
  useTeamChoices,
} from "./team-choices.ts";
import type { TeamMember } from "./types";
import styles from "./People.module.css";

/** The server refused these before it changed anything; any other failure may have been saved. */
const NOT_SAVED = new Set([400, 404, 409]);

export function AddTeamDialog({
  member,
  own,
  execute,
  scope,
  close,
  added,
}: {
  member: TeamMember;
  /** The teams the person is in, when they are known. */
  own: readonly MemberTeam[] | undefined;
  execute: Execute;
  /** Names the record of a change whose result is unknown; the Teams section uses the same one. */
  scope: string;
  close: () => void;
  added: (team: MemberTeam) => void;
}) {
  const { t } = useI18n();
  const choices = useTeamChoices(execute);
  const [pick, setPick] = useState(NO_PICK);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reauthenticate, setReauthenticate] = useState(false);
  const [pending, setPending] = useState<TeamIntent | null>(null);
  const [recovery, setRecovery] = useState<"reading" | "ready" | "corrupt">(
    "reading",
  );
  const storageKey = teamRecoveryKey(scope);
  useEffect(() => {
    queueMicrotask(() => {
      try {
        setPending(parseTeamRecovery(sessionStorage.getItem(storageKey)));
        setRecovery("ready");
      } catch {
        setRecovery("corrupt");
      }
    });
  }, [storageKey]);
  const blocked = busy || pending !== null || recovery !== "ready";
  const teams = choices?.teams.filter(
    (team) => !own?.some((item) => item.id === team.id),
  );

  const settled = async (
    result: { state: string },
    intent: TeamIntent,
  ): Promise<void> => {
    if (result.state !== "APPLIED" && result.state !== "CANCELLED") {
      setError(null);
      return;
    }
    sessionStorage.removeItem(storageKey);
    setPending(null);
    if (result.state === "CANCELLED") {
      setNotice(t("teamsAdmin.cancelled"));
      return;
    }
    if (intent.member_id !== member.user_id || !intent.team_id) {
      setNotice(t("teamsAdmin.saved"));
      return;
    }
    // The change is saved. Reading it back only brings the lists up to date.
    const found = await findTeamMember(
      execute,
      intent.team_id,
      member.user_id,
    ).catch(() => null);
    if (found)
      added({
        id: found.team.id,
        name: found.team.name,
        access: found.member.effective_access,
      });
    else {
      setPick(NO_PICK);
      setNotice(t("teamsAdmin.saved"));
    }
  };
  /** Leaves the change waiting when nobody can tell whether it was saved. */
  const failed = (cause: unknown, sent: boolean) => {
    const { status, code } = (cause ?? {}) as {
      status?: number;
      code?: string;
    };
    const refused = code === "REAUTHENTICATION_REQUIRED";
    setReauthenticate(refused);
    if (sent && !refused && !NOT_SAVED.has(status ?? 0)) return;
    if (sent) {
      sessionStorage.removeItem(storageKey);
      setPending(null);
    }
    setError(t("teamsAdmin.failed"));
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked || !pick.teamId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    let sent = false;
    try {
      const found = await findTeamMember(execute, pick.teamId, member.user_id);
      if (!found?.member.editable) {
        setError(t("people.member.noCaseAccount"));
        return;
      }
      if (found.member.direct_access.length) {
        setError(t("people.member.alreadyInTeam"));
        return;
      }
      const intent: TeamIntent = {
        operation_id: crypto.randomUUID(),
        kind: "TEAM_GRANT_SAVE",
        team_id: pick.teamId,
        member_id: member.user_id,
      };
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(intent));
      } catch {
        setError(t("teamsAdmin.storage"));
        return;
      }
      setPending(intent);
      sent = true;
      const result = await execute<{ state: string }>(intent.kind, {
        operation_id: intent.operation_id,
        team_id: intent.team_id,
        member_id: intent.member_id,
        expected_version: found.member.version,
        access: pickedAccess(pick),
      });
      await settled(result, intent);
    } catch (cause) {
      failed(cause, sent);
    } finally {
      setBusy(false);
    }
  };
  const check = async (cancel: boolean) => {
    if (!pending || busy) return;
    setBusy(true);
    setChecking(true);
    setError(null);
    try {
      const { operation_id, kind, team_id, member_id } = pending;
      await settled(
        await execute<{ state: string }>("TEAM_RECEIPT", {
          operation_id,
          kind,
          ...(team_id ? { team_id } : {}),
          ...(member_id ? { member_id } : {}),
          cancel_if_missing: cancel,
        }),
        pending,
      );
    } catch (cause) {
      failed(cause, false);
    } finally {
      setBusy(false);
      setChecking(false);
    }
  };
  const problem =
    recovery === "corrupt"
      ? t("teamsAdmin.corruptRecovery")
      : choices === null
        ? t("teamsAdmin.listFailed")
        : error;
  return (
    <ModalDialog
      aria-labelledby="add-team-title"
      className="modal-backdrop"
      close={busy ? () => {} : close}
    >
      <form className="modal team-dialog" onSubmit={submit}>
        <div className="modal-head">
          <h2 id="add-team-title">
            {t("people.member.addTeamTo", {
              name: `\u2068${member.display_name}\u2069`,
            })}
          </h2>
          <IconButton
            disabled={busy}
            icon="close"
            label={t("teams.close")}
            onClick={close}
          />
        </div>
        <div className={styles.addTeamBody}>
          {problem ? (
            <div
              className={`settings-feedback error ${styles.feedback}`}
              role="alert"
            >
              <span aria-hidden="true">!</span>
              <p>{problem}</p>
              {reauthenticate ? (
                <a
                  className="button small secondary"
                  href="/auth/login?step_up=privileged&return_to=%2Fapp%3Fview%3Dteam"
                >
                  {t("tenant.support.actions.reauthenticate")}
                </a>
              ) : null}
            </div>
          ) : null}
          {notice ? (
            <p
              className={`settings-feedback success ${styles.feedback}`}
              role="status"
            >
              {notice}
            </p>
          ) : null}
          {pending && (!busy || checking) ? (
            <PendingChange
              busy={busy}
              cancel={t("teamsAdmin.cancelMissing")}
              check={t("teamsAdmin.check")}
              message={t("teamsAdmin.unknown")}
              onCancel={() => void check(true)}
              onCheck={() => void check(false)}
            />
          ) : null}
          {teams && !teams.length ? (
            <p className={styles.note}>
              {t(
                choices?.teams.length
                  ? "people.member.inEveryTeam"
                  : "teamsAdmin.empty",
              )}
            </p>
          ) : null}
        </div>
        {choices !== null && (!teams || teams.length) ? (
          <div className="team-dialog-grid">
            <label htmlFor="add-team">
              {t("teams.team")}
              <select
                data-modal-initial-focus
                disabled={blocked || !teams}
                id="add-team"
                onChange={(event) =>
                  setPick({ ...pick, teamId: event.target.value })
                }
                required
                value={pick.teamId}
              >
                <option value="">
                  {t(teams ? "ticketExtras.chooseTeam" : "teamsAdmin.loading")}
                </option>
                {teams?.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor="add-team-access">
              {t("tenant.team.columns.access")}
              <AccessSelect
                disabled={blocked}
                id="add-team-access"
                onChange={(access) => setPick({ ...pick, access })}
                value={pick.access}
              />
            </label>
          </div>
        ) : null}
        <div className="modal-actions">
          <Button data-modal-cancel disabled={busy} onClick={close}>
            {t("tenant.team.actions.cancel")}
          </Button>
          <Button
            disabled={blocked || !pick.teamId}
            loading={busy}
            type="submit"
            variant="primary"
          >
            {t("teams.add")}
          </Button>
        </div>
      </form>
    </ModalDialog>
  );
}
