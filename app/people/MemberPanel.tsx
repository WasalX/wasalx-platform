"use client";
import { useState } from "react";
import type { NativeAccountObservation } from "../../lib/control-plane-data";
import { formatInitials } from "../../lib/i18n/format.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../../lib/operator-ui.ts";
import { Avatar, IconTile } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../dialog-close-guard";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { InlineConfirmation, ModalDialog } from "../ModalDialog";
import {
  NativeAccountStatus,
  nativeAccountStatusState,
} from "../NativeAccountStatus";
import { apiError, RelativeTime, ScrollRegion, Status } from "../tenant-ui";
import { ActiveMark } from "./ActiveMark";
import { accessLabel, type MemberTeams } from "./member-teams.ts";
import { PanelFeedback } from "./PanelFeedback";
import { RoleOptions } from "./RoleOptions";
import type { TeamMember } from "./types";
import styles from "./People.module.css";

const accountHue = {
  VERIFIED: "teal",
  UNVERIFIED: "amber",
  DRIFT: "coral",
  UNAVAILABLE: "coral",
} as const;

export function MemberPanel({
  member,
  role,
  observation,
  observationUnavailable,
  mutationHeaders,
  close,
  complete,
  openTeams,
  addTeam,
  teams,
}: {
  member: TeamMember;
  role: string;
  observation: NativeAccountObservation | undefined;
  observationUnavailable: boolean;
  mutationHeaders: Record<string, string>;
  close: () => void;
  complete: (message: string) => Promise<void>;
  /** Null when this account cannot manage support teams. */
  openTeams: (() => void) | null;
  /** Null when this person cannot be given a team. */
  addTeam: (() => void) | null;
  /** Undefined while reading, null when they cannot be shown. */
  teams: MemberTeams | null | undefined;
}) {
  const { t, locale } = useI18n();
  const savedNumbers = (member.whatsapp_numbers ?? []).join("\n");
  const [whatsappNumber, setWhatsappNumber] = useState(savedNumbers);
  const [memberRole, setMemberRole] = useState(member.role);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<"suspend" | "remove" | null>(
    null,
  );
  const closeGuard = useDialogCloseGuard(close, saving);
  const suspended = member.state === "SUSPENDED";
  const changed = memberRole !== member.role || whatsappNumber !== savedNumbers;
  const save = async (state: TeamMember["state"] = member.state) => {
    setSaving(true);
    setError(null);
    try {
      const numbers = whatsappNumber
        .split(/[,\n]/)
        .map((value) => value.trim())
        .filter(Boolean);
      const normalized = numbers.map((value) => value.replace(/[\s()-]/g, ""));
      if (normalized.some((value) => !/^\+[1-9][0-9]{1,14}$/.test(value)))
        throw operatorLocalFailure(t("tenant.team.errors.numberFormat"));
      if (new Set(normalized).size !== normalized.length)
        throw operatorLocalFailure(t("tenant.team.errors.numberDuplicate"));
      const response = await fetch(
        `/api/team/members/${encodeURIComponent(member.id)}`,
        {
          method: "PATCH",
          headers: mutationHeaders,
          body: JSON.stringify({
            role: memberRole,
            state,
            expectedVersion: member.version,
            whatsappNumbers: numbers,
          }),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      await complete(
        t("tenant.team.notice.updated", {
          name: `\u2068${member.display_name}\u2069`,
        }),
      );
    } catch (saveError) {
      setError(
        operatorFailureMessage(saveError, t("tenant.team.errors.update")),
      );
    } finally {
      setSaving(false);
    }
  };
  const remove = async () => {
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/team/members/${encodeURIComponent(member.id)}`,
        {
          method: "DELETE",
          headers: mutationHeaders,
          body: JSON.stringify({ expectedVersion: member.version }),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      await complete(
        t("tenant.team.notice.removed", {
          name: `\u2068${member.display_name}\u2069`,
        }),
      );
    } catch (removeError) {
      setError(
        operatorFailureMessage(removeError, t("tenant.team.errors.remove")),
      );
    } finally {
      setSaving(false);
    }
  };
  const accountState = nativeAccountStatusState(
    observation,
    undefined,
    observationUnavailable,
  );
  const cancelConfirmation = () => {
    setConfirming(null);
    setError(null);
  };
  return (
    <ModalDialog
      aria-labelledby="member-access-title"
      className="modal-backdrop group-drawer-backdrop"
      close={closeGuard.requestClose}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeGuard.requestClose();
      }}
    >
      <div
        className={`modal group-drawer ${styles.drawer}`}
        data-unsaved={closeGuard.dirty || undefined}
        onChangeCapture={closeGuard.markDirty}
      >
        <div className="modal-head group-drawer-head">
          <div>
            <h2 id="member-access-title">
              <bdi>{member.display_name}</bdi>
            </h2>
          </div>
          <button
            aria-label={t("tenant.team.member.close")}
            onClick={closeGuard.requestClose}
            type="button"
          >
            ×
          </button>
        </div>
        <DirtyCloseConfirmation guard={closeGuard} />
        <ScrollRegion
          aria-labelledby="member-access-title"
          className={styles.drawerBody}
        >
          <div className={styles.identity}>
            <Avatar
              initials={formatInitials(member.display_name, locale) || "U"}
              name={member.display_name}
            />
            <div>
              <b>
                <bdi dir="ltr">{member.email}</bdi>
              </b>
              <small>
                {t("tenant.team.columns.changed")}{" "}
                <RelativeTime pastOnly value={member.updated_at} />
              </small>
            </div>
            {member.state === "ACTIVE" ? (
              <ActiveMark />
            ) : (
              <Status value={member.state} />
            )}
          </div>
          <section
            aria-labelledby="member-access-heading"
            className={styles.section}
          >
            <div className={styles.sectionHead}>
              <h3 id="member-access-heading">
                {t("tenant.team.columns.access")}
              </h3>
              <div className={styles.sectionActions}>
                {openTeams ? (
                  <Button
                    disabled={saving}
                    onClick={() =>
                      closeGuard.dirty ? closeGuard.requestClose() : openTeams()
                    }
                  >
                    {t("people.member.teams")}
                  </Button>
                ) : null}
                {addTeam ? (
                  <button
                    className="wx-button"
                    disabled={saving}
                    onClick={addTeam}
                    type="button"
                  >
                    <MarketingIcon name="plus" />
                    <span>{t("people.member.addTeam")}</span>
                  </button>
                ) : null}
              </div>
            </div>
            <label htmlFor="member-role">
              <span>{t("tenant.team.invite.role")}</span>
              <select
                aria-describedby={
                  member.is_current_user ? "member-self-note" : undefined
                }
                disabled={member.is_current_user}
                id="member-role"
                onChange={(event) =>
                  setMemberRole(event.target.value as TeamMember["role"])
                }
                value={memberRole}
              >
                <RoleOptions role={role} />
              </select>
              {member.is_current_user ? (
                <small id="member-self-note">{t("people.member.self")}</small>
              ) : null}
            </label>
            <PersonTeams people={teams} personId={member.user_id} />
            <label htmlFor="member-whatsapp">
              <span>{t("tenant.team.member.whatsapp")}</span>
              <textarea
                id="member-whatsapp"
                rows={3}
                dir="ltr"
                autoComplete="off"
                value={whatsappNumber}
                onChange={(event) => setWhatsappNumber(event.target.value)}
                aria-describedby="member-whatsapp-help"
              />
              <small id="member-whatsapp-help">
                {t("tenant.team.member.whatsappHelp")}
              </small>
            </label>
          </section>
          <section
            aria-labelledby="member-account-heading"
            className={styles.section}
          >
            <h3 id="member-account-heading">{t("people.member.account")}</h3>
            <div className={styles.account}>
              <IconTile
                filled
                hue={accountHue[accountState]}
                icon={accountState === "VERIFIED" ? "check" : "alert"}
              />
              <div>
                <b>{t(`people.account.${accountState}`)}</b>
                <NativeAccountStatus
                  observation={observation}
                  unavailable={observationUnavailable}
                />
              </div>
            </div>
          </section>
          {confirming ? (
            <InlineConfirmation
              aria-labelledby="member-confirm-title"
              busy={saving}
              cancel={cancelConfirmation}
              className={styles.confirm}
            >
              <b id="member-confirm-title">
                {t(
                  confirming === "remove"
                    ? "tenant.team.member.removeTitle"
                    : "people.member.suspendTitle",
                )}
              </b>
              <p>
                {t(
                  confirming === "remove"
                    ? "tenant.team.member.removeBody"
                    : "people.member.suspendBody",
                )}
              </p>
              {error ? <PanelFeedback message={error} /> : null}
              <div className={styles.actions}>
                <Button
                  data-inline-confirm-initial-focus
                  disabled={saving}
                  onClick={cancelConfirmation}
                >
                  {t("tenant.team.member.keep")}
                </Button>
                <Button
                  loading={saving}
                  onClick={() =>
                    void (confirming === "remove"
                      ? remove()
                      : save("SUSPENDED"))
                  }
                  variant="danger"
                >
                  {t(
                    confirming === "remove"
                      ? saving
                        ? "tenant.team.member.removing"
                        : "tenant.team.member.removeAccess"
                      : saving
                        ? "tenant.team.actions.saving"
                        : "people.member.suspendConfirm",
                  )}
                </Button>
              </div>
            </InlineConfirmation>
          ) : (
            <div className={styles.actions}>
              {suspended ? (
                <Button
                  disabled={member.is_current_user || saving}
                  id="member-state"
                  onClick={() => void save("ACTIVE")}
                >
                  {t("people.member.restore")}
                </Button>
              ) : (
                <Button
                  disabled={member.is_current_user || saving}
                  id="member-state"
                  onClick={() => {
                    setError(null);
                    setConfirming("suspend");
                  }}
                >
                  {t("people.member.suspend")}
                </Button>
              )}
              <Button
                disabled={member.is_current_user || saving}
                onClick={() => {
                  setError(null);
                  setConfirming("remove");
                }}
                variant="danger"
              >
                {t("tenant.team.member.remove")}
              </Button>
            </div>
          )}
        </ScrollRegion>
        {error && !confirming ? <PanelFeedback message={error} /> : null}
        <div className={`modal-actions ${styles.footer}`}>
          <Button disabled={saving} onClick={closeGuard.requestClose}>
            {t("tenant.team.actions.cancel")}
          </Button>
          <Button
            disabled={saving || !changed}
            onClick={() => void save()}
            variant="primary"
          >
            {t(
              saving ? "tenant.team.actions.saving" : "tenant.team.member.save",
            )}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}

/** The person's teams and what they may do in each. Opened before the teams are read, it keeps its height. */
function PersonTeams({
  people,
  personId,
}: {
  people: MemberTeams | null | undefined;
  personId: string;
}) {
  const { t } = useI18n();
  const [reserved] = useState(people === undefined);
  const own = people?.people.get(personId);
  const content =
    people === undefined ? (
      <p className={styles.note} role="status">
        {t("teamsAdmin.loading")}
      </p>
    ) : !own ? null : own.length ? (
      <dl className={styles.facts}>
        {own.map((team) => (
          <div key={team.id}>
            <dt>
              <bdi>{team.name}</bdi>
            </dt>
            <dd>{t(accessLabel(team.access))}</dd>
          </div>
        ))}
      </dl>
    ) : (
      <p className={styles.note}>{t("people.member.noTeams")}</p>
    );
  return reserved ? (
    <ScrollRegion
      aria-label={t("teamsAdmin.title")}
      className={styles.reservedTeams}
    >
      {content}
    </ScrollRegion>
  ) : (
    content
  );
}
