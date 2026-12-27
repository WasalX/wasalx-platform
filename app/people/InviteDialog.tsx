"use client";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  INVITATION_DISPLAY_NAME_MAX_LENGTH,
  INVITATION_EXPIRY_DAYS,
  invitationDisplayNameProblem,
  invitationEmailValid,
  invitationExpiryValid,
} from "../../packages/core/src/operator-field-rules.ts";
import { formatList, formatNumber } from "../../lib/i18n/format.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../../lib/operator-ui.ts";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../dialog-close-guard";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import { apiError, ReauthenticateLink } from "../tenant-ui";
import type { Execute } from "../teams/access.ts";
import { capabilityLevel, ROLE_CAPABILITIES } from "./role-capabilities.ts";
import { InviteTeams } from "./InviteTeams";
import { RoleOptions } from "./RoleOptions";
import { NO_PICK, pickedAccess, useTeamChoices } from "./team-choices.ts";
import type { TeamMember } from "./types";
import styles from "./People.module.css";

export function InviteDialog({
  role,
  mutationHeaders,
  idempotencyKey,
  readTeams,
  close,
  complete,
}: {
  role: string;
  mutationHeaders: Record<string, string>;
  idempotencyKey: string;
  /** Absent when the server cannot keep teams with an invitation, or this account may not manage them. */
  readTeams: Execute | undefined;
  close: () => void;
  complete: () => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [memberRole, setMemberRole] = useState<TeamMember["role"]>("agent");
  const [expires, setExpires] = useState(
    String(INVITATION_EXPIRY_DAYS.default),
  );
  const choices = useTeamChoices(readTeams);
  const [picks, setPicks] = useState([NO_PICK]);
  // Owners and administrators manage every team, and an auditor has no help desk account.
  const offersTeams =
    (memberRole === "supervisor" || memberRole === "agent") &&
    (choices === undefined ||
      Boolean(choices?.invited && choices.teams.length));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<
    "email" | "name" | "role" | "expiry" | "teams" | null
  >(null);
  const closeGuard = useDialogCloseGuard(close, saving);
  // Field errors are catalogue text linked to their field (WCAG 3.3.1); Send stays enabled and moves focus to the first one.
  // The checks are the control API's own rule (operator-field-rules), and a named server rejection lands under its field too.
  const [showFieldErrors, setShowFieldErrors] = useState(false);
  const emailInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const roleInput = useRef<HTMLSelectElement>(null);
  const expiryInput = useRef<HTMLInputElement>(null);
  const teamsInput = useRef<HTMLSelectElement>(null);
  const expiryRange = t("tenant.team.invite.fieldErrors.expiryRange", {
    min: formatNumber(INVITATION_EXPIRY_DAYS.min, locale),
    max: formatNumber(INVITATION_EXPIRY_DAYS.max, locale),
  });
  const emailError = !email.trim()
    ? t("tenant.team.invite.fieldErrors.emailRequired")
    : invitationEmailValid(email)
      ? null
      : t("tenant.team.invite.fieldErrors.emailFormat");
  const nameProblem = invitationDisplayNameProblem(displayName);
  const nameError =
    nameProblem === "long"
      ? t("common.forms.tooLong", {
          max: formatNumber(INVITATION_DISPLAY_NAME_MAX_LENGTH, locale),
        })
      : nameProblem
        ? t("tenant.team.invite.fieldErrors.nameControl")
        : null;
  const expiryError = invitationExpiryValid(expires) ? null : expiryRange;
  const emailFieldError =
    (showFieldErrors ? emailError : null) ??
    (invalidField === "email" ? t("tenant.team.errors.email") : null);
  const nameFieldError =
    (showFieldErrors ? nameError : null) ??
    (invalidField === "name" ? t("tenant.team.errors.displayName") : null);
  const roleFieldError =
    invalidField === "role" ? t("tenant.team.errors.role") : null;
  const expiryFieldError =
    (showFieldErrors ? expiryError : null) ??
    (invalidField === "expiry" ? expiryRange : null);
  const capabilities = ROLE_CAPABILITIES.filter(
    (capability) => capabilityLevel(memberRole, capability) === "full",
  ).map((capability) => {
    const label = t(`people.roles.can.${capability.id}`);
    return label.charAt(0).toLocaleLowerCase(locale) + label.slice(1);
  });
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    if (emailError || nameError || expiryError) {
      flushSync(() => setShowFieldErrors(true));
      (emailError
        ? emailInput
        : nameError
          ? nameInput
          : expiryInput
      ).current?.focus();
      return;
    }
    setShowFieldErrors(false);
    setSaving(true);
    setError(null);
    setInvalidField(null);
    const teams = offersTeams
      ? picks
          .filter((pick) => pick.teamId)
          .map((pick) => ({ team_id: pick.teamId, access: pickedAccess(pick) }))
      : [];
    try {
      const response = await fetch("/api/team/invitations", {
        method: "POST",
        headers: { ...mutationHeaders, "idempotency-key": idempotencyKey },
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          displayName: displayName.trim() || undefined,
          role: memberRole,
          expiresInDays: Number(expires),
          ...(teams.length ? { teams } : {}),
        }),
      });
      if (!response.ok) {
        const code = (
          (await response
            .clone()
            .json()
            .catch(() => ({}))) as { code?: unknown }
        ).code;
        const field =
          code === "INVITATION_EMAIL_INVALID"
            ? "email"
            : code === "INVITATION_DISPLAY_NAME_INVALID"
              ? "name"
              : code === "WORKSPACE_ROLE_INVALID"
                ? "role"
                : code === "INVITATION_EXPIRY_INVALID"
                  ? "expiry"
                  : code === "INVITATION_TEAMS_INVALID"
                    ? "teams"
                    : null;
        if (field) {
          flushSync(() => setInvalidField(field));
          ({
            email: emailInput,
            name: nameInput,
            role: roleInput,
            expiry: expiryInput,
            teams: teamsInput,
          })[field].current?.focus();
          return;
        }
        throw operatorLocalFailure(await apiError(response));
      }
      await complete();
    } catch (inviteError) {
      setError(
        operatorFailureMessage(inviteError, t("tenant.team.errors.schedule")),
      );
    } finally {
      setSaving(false);
    }
  };
  return (
    <ModalDialog
      close={closeGuard.requestClose}
      className="modal-backdrop"
      aria-labelledby="invite-member-title"
    >
      <form
        className="modal team-dialog"
        data-unsaved={closeGuard.dirty || undefined}
        onChangeCapture={closeGuard.markDirty}
        noValidate
        onSubmit={submit}
      >
        <div className="modal-head">
          <div>
            <h2 id="invite-member-title">{t("tenant.team.invite.title")}</h2>
          </div>
          <button
            type="button"
            aria-label={t("tenant.team.invite.close")}
            onClick={closeGuard.requestClose}
          >
            ×
          </button>
        </div>
        <DirtyCloseConfirmation guard={closeGuard} />
        {error ? (
          <div
            id="invite-member-error"
            className="settings-feedback error"
            role="alert"
          >
            <span aria-hidden="true">!</span>
            <p>{error}</p>
            <ReauthenticateLink error={error} returnTo="/app?view=team" />
          </div>
        ) : null}
        <label htmlFor="invite-email">
          <span id="invite-email-label">
            {t("tenant.team.invite.email")}{" "}
            <small aria-hidden="true">{t("common.forms.required")}</small>
          </span>
          <input
            ref={emailInput}
            id="invite-email"
            data-modal-initial-focus
            dir="ltr"
            type="email"
            required
            aria-labelledby="invite-email-label"
            aria-invalid={Boolean(emailFieldError) || undefined}
            aria-describedby={
              emailFieldError ? "invite-email-error" : undefined
            }
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              if (invalidField === "email") setInvalidField(null);
            }}
            placeholder={t("tenant.team.invite.emailPlaceholder")}
          />
          {emailFieldError ? (
            <small id="invite-email-error" className="field-error">
              {emailFieldError}
            </small>
          ) : null}
        </label>
        <label htmlFor="invite-name">
          <span>
            {t("tenant.team.invite.name")}{" "}
            <small>{t("tenant.team.optional")}</small>
          </span>
          <input
            ref={nameInput}
            id="invite-name"
            value={displayName}
            maxLength={INVITATION_DISPLAY_NAME_MAX_LENGTH}
            aria-invalid={Boolean(nameFieldError) || undefined}
            aria-describedby={nameFieldError ? "invite-name-error" : undefined}
            onChange={(event) => {
              setDisplayName(event.target.value);
              if (invalidField === "name") setInvalidField(null);
            }}
          />
          {nameFieldError ? (
            <small id="invite-name-error" className="field-error">
              {nameFieldError}
            </small>
          ) : null}
        </label>
        <div className="team-dialog-grid">
          <label htmlFor="invite-role">
            {t("tenant.team.invite.role")}
            <select
              ref={roleInput}
              id="invite-role"
              aria-invalid={Boolean(roleFieldError) || undefined}
              aria-describedby={
                roleFieldError ? "invite-role-error" : undefined
              }
              value={memberRole}
              onChange={(event) => {
                setMemberRole(event.target.value as TeamMember["role"]);
                if (invalidField === "role") setInvalidField(null);
              }}
            >
              <RoleOptions role={role} />
            </select>
            {roleFieldError ? (
              <small id="invite-role-error" className="field-error">
                {roleFieldError}
              </small>
            ) : null}
          </label>
          <label htmlFor="invite-expiry">
            <span id="invite-expiry-label">
              {t("tenant.team.invite.expiry")}{" "}
              <small aria-hidden="true">{t("common.forms.required")}</small>
            </span>
            <input
              ref={expiryInput}
              id="invite-expiry"
              type="number"
              required
              min={INVITATION_EXPIRY_DAYS.min}
              max={INVITATION_EXPIRY_DAYS.max}
              step={1}
              aria-labelledby="invite-expiry-label"
              aria-invalid={Boolean(expiryFieldError) || undefined}
              aria-describedby={
                expiryFieldError ? "invite-expiry-error" : undefined
              }
              value={expires}
              onChange={(event) => {
                setExpires(event.target.value);
                if (invalidField === "expiry") setInvalidField(null);
              }}
            />
            {expiryFieldError ? (
              <small id="invite-expiry-error" className="field-error">
                {expiryFieldError}
              </small>
            ) : null}
          </label>
        </div>
        {capabilities.length ? (
          <p className={styles.roleHint} id="invite-role-hint">
            {capabilities.length === ROLE_CAPABILITIES.length
              ? t("people.roles.everything")
              : t("people.roles.summary", {
                  list: formatList(capabilities, locale),
                })}
          </p>
        ) : null}
        {offersTeams ? (
          <InviteTeams
            invalid={invalidField === "teams"}
            onChange={(next) => {
              setPicks(next);
              if (invalidField === "teams") setInvalidField(null);
            }}
            picks={picks}
            selectRef={teamsInput}
            teams={choices?.teams}
          />
        ) : null}
        <div className="modal-actions">
          <button
            type="button"
            className="button secondary"
            onClick={closeGuard.requestClose}
          >
            {t("tenant.team.actions.cancel")}
          </button>
          <button className="button primary" disabled={saving}>
            {t(
              saving
                ? "tenant.team.actions.scheduling"
                : "tenant.team.invite.send",
            )}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
