"use client";

import { useI18n } from "../I18nProvider";
import { Button } from "../design-system/primitives";
import { Card, SectionHead } from "../design-system/kit";
import type { MailboxRow } from "../../lib/mailbox-contract";
import { Field } from "../teams/AdminParts";
import styles from "../teams/AdminPages.module.css";

export type Signature = {
  team_id: string;
  version: string;
  body: string;
  requires_plain_replacement: boolean;
};

export function MailboxSignature({
  disabled,
  draft,
  onDraft,
  onOpen,
  onReplace,
  onSave,
  replace,
  rows,
  signature,
  teams,
}: {
  disabled: boolean;
  draft: string;
  onDraft: (body: string) => void;
  onOpen: (teamId: string) => void;
  onReplace: (replace: boolean) => void;
  onSave: (signature: Signature) => void;
  replace: boolean;
  rows: readonly MailboxRow[];
  signature: Signature | null;
  teams: readonly { id: string; name: string }[];
}) {
  const { t } = useI18n();
  const options = new Map(teams.map((team) => [team.id, team.name]));
  // An address can still belong to a team that is off or not listed yet.
  for (const row of rows)
    if (!options.has(row.config.team_id))
      options.set(
        row.config.team_id,
        row.team_name || t("mailboxes.currentTeam"),
      );
  if (signature && !options.has(signature.team_id))
    options.set(signature.team_id, t("mailboxes.currentTeam"));
  return (
    <Card aria-labelledby="mailbox-signature-heading">
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          if (signature) onSave(signature);
        }}
      >
        <SectionHead
          action={
            <Button
              aria-label={t("mailboxes.saveSignature")}
              disabled={
                disabled ||
                !signature ||
                signature.body === draft ||
                (signature.requires_plain_replacement && !replace)
              }
              type="submit"
            >
              {t("mailboxes.saveDraft")}
            </Button>
          }
          id="mailbox-signature-heading"
          title={t("mailboxes.signature")}
        />
        <Field label={t("emailSetup.signatureTeam")}>
          <select
            disabled={disabled}
            onChange={(event) => onOpen(event.target.value)}
            value={signature?.team_id ?? ""}
          >
            <option disabled value="">
              {t("mailboxes.chooseTeam")}
            </option>
            {[...options].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </Field>
        {signature ? (
          <Field label={t("mailboxes.signatureHelp")}>
            <textarea
              disabled={disabled}
              maxLength={4000}
              onChange={(event) => onDraft(event.target.value)}
              rows={4}
              value={draft}
            />
          </Field>
        ) : null}
        {signature?.requires_plain_replacement ? (
          <label className={styles.check}>
            <input
              checked={replace}
              disabled={disabled}
              onChange={(event) => onReplace(event.target.checked)}
              type="checkbox"
            />
            {t("mailboxes.replaceFormatting")}
          </label>
        ) : null}
      </form>
    </Card>
  );
}
