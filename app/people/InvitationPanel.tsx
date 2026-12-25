"use client";
import { useState } from "react";
import { formatInitials } from "../../lib/i18n/format.ts";
import { Avatar } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { InlineConfirmation, ModalDialog } from "../ModalDialog";
import { RelativeTime, ScrollRegion, Status } from "../tenant-ui";
import { accessLabel, type MemberTeam } from "./member-teams.ts";
import { PanelFeedback } from "./PanelFeedback";
import { invitationDeliveryUnknown, type TeamInvitation } from "./types";
import styles from "./People.module.css";

export function InvitationPanel({
  invitation,
  teams,
  busy,
  error,
  close,
  mutate,
}: {
  invitation: TeamInvitation;
  /** The teams the person joins, by name. */
  teams: readonly MemberTeam[];
  busy: "resend" | "revoke" | null;
  error: string | null;
  close: () => void;
  mutate: (
    action: "resend" | "revoke",
    confirmUnknownDelivery?: boolean,
  ) => void;
}) {
  const { t, locale } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const [resendText, setResendText] = useState("");
  const name = invitation.display_name || invitation.email;
  const unknown = invitationDeliveryUnknown(invitation);
  const sending = invitation.delivery_state === "SENDING";
  const open =
    invitation.state !== "ACCEPTED" && invitation.state !== "REVOKED";
  const closeConfirmation = () => {
    setConfirming(false);
    setResendText("");
  };
  return (
    <ModalDialog
      aria-labelledby="invitation-panel-title"
      className="modal-backdrop group-drawer-backdrop"
      close={busy ? () => {} : close}
      onMouseDown={(event) => {
        if (!busy && event.target === event.currentTarget) close();
      }}
    >
      <div className={`modal group-drawer ${styles.drawer}`}>
        <div className="modal-head group-drawer-head">
          <div>
            <h2 id="invitation-panel-title">{t("people.invitation.title")}</h2>
          </div>
          <button
            aria-label={t("tenant.team.invite.close")}
            disabled={busy !== null}
            onClick={close}
            type="button"
          >
            ×
          </button>
        </div>
        <ScrollRegion
          aria-labelledby="invitation-panel-title"
          className={styles.drawerBody}
        >
          <div className={styles.identity}>
            <Avatar
              initials={formatInitials(name, locale) || "?"}
              name={name}
            />
            <div>
              <b>
                <bdi>{name}</bdi>
              </b>
              {invitation.display_name ? (
                <small>
                  <bdi dir="ltr">{invitation.email}</bdi>
                </small>
              ) : null}
            </div>
          </div>
          <dl className={styles.facts}>
            <div>
              <dt>{t("tenant.team.columns.role")}</dt>
              <dd>{t(`tenant.role.${invitation.role}`)}</dd>
            </div>
            {teams.length ? (
              <div>
                <dt>{t("teamsAdmin.title")}</dt>
                <dd>
                  <ul className={styles.invitedTeams} role="list">
                    {teams.map((team) => (
                      <li key={team.id}>
                        <bdi>{team.name}</bdi>
                        <small>{t(accessLabel(team.access))}</small>
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            ) : null}
            <div>
              <dt>{t("people.columns.status")}</dt>
              <dd>
                {invitation.state === "PENDING" ? (
                  t("people.invited")
                ) : (
                  <Status value={invitation.state} />
                )}
              </dd>
            </div>
            <div className="team-delivery">
              <dt>{t("people.invitation.email")}</dt>
              <dd>
                <Status value={invitation.delivery_state ?? "UNKNOWN"} />
              </dd>
            </div>
            {invitation.state === "PENDING" ? (
              <div>
                <dt>{t("tenant.team.invitations.expires")}</dt>
                <dd>
                  <RelativeTime value={invitation.expires_at} />
                </dd>
              </div>
            ) : null}
          </dl>
          {unknown ? (
            <p className={styles.problem}>
              {t("tenant.team.errors.deliveryUnknown")}
            </p>
          ) : sending ? (
            <p className={styles.problem}>
              {t("tenant.team.invitations.deliveryInProgress")}
            </p>
          ) : invitation.delivery_error ? (
            <p className={styles.problem}>{t("tenant.team.errors.delivery")}</p>
          ) : null}
          {error ? <PanelFeedback message={error} /> : null}
          {open && confirming ? (
            <InlineConfirmation
              aria-labelledby="invitation-resend-title"
              cancel={closeConfirmation}
              className={styles.confirm}
            >
              <b id="invitation-resend-title">
                {t("tenant.team.resendConfirmation.title")}
              </b>
              <p>{t("tenant.team.resendConfirmation.body")}</p>
              <label htmlFor="invitation-resend-confirmation">
                <span>
                  {t("tenant.team.resendConfirmation.type")}{" "}
                  <code dir="ltr">
                    {t("tenant.team.resendConfirmation.token")}
                  </code>
                </span>
                <input
                  autoComplete="off"
                  data-inline-confirm-initial-focus
                  dir="ltr"
                  id="invitation-resend-confirmation"
                  maxLength={6}
                  onChange={(event) => setResendText(event.target.value)}
                  pattern="RESEND"
                  required
                  spellCheck={false}
                  value={resendText}
                />
              </label>
              <div className={styles.actions}>
                <Button onClick={closeConfirmation}>
                  {t("tenant.team.actions.cancel")}
                </Button>
                <Button
                  disabled={resendText !== "RESEND"}
                  onClick={() => {
                    closeConfirmation();
                    mutate("resend", true);
                  }}
                  variant="danger"
                >
                  {t("tenant.team.actions.verifiedResend")}
                </Button>
              </div>
            </InlineConfirmation>
          ) : open ? (
            <div className={styles.actions}>
              <Button
                disabled={busy !== null || sending}
                loading={busy === "resend"}
                onClick={() =>
                  unknown ? setConfirming(true) : mutate("resend")
                }
              >
                {t(
                  busy === "resend"
                    ? "tenant.team.actions.scheduling"
                    : unknown
                      ? "tenant.team.actions.reviewResend"
                      : sending
                        ? "tenant.team.actions.sending"
                        : "tenant.team.actions.resend",
                )}
              </Button>
              <Button
                disabled={busy !== null || sending}
                loading={busy === "revoke"}
                onClick={() => mutate("revoke")}
                variant="danger"
              >
                {t(
                  busy === "revoke"
                    ? "tenant.team.actions.revoking"
                    : "tenant.team.actions.revoke",
                )}
              </Button>
            </div>
          ) : null}
        </ScrollRegion>
      </div>
    </ModalDialog>
  );
}
