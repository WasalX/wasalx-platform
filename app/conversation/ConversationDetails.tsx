"use client";

import { useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { formatDateTime, formatInitials } from "../../lib/i18n/format";
import type { InboxDetail } from "../../lib/inbox-contract";
import { Avatar, IconButton } from "../design-system/kit";
import { useI18n, useRelativeClock } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { ModalDialog } from "../ModalDialog";
import type { ConversationDetailsProps } from "./contracts";
import { FieldEditor } from "./FieldEditor";
import { InlineSelect } from "./InlineSelect";
import { TagEditor } from "./TagEditor";
import styles from "./ConversationDetails.module.css";

/** The help desk account that stands for "no owner". */
const NOBODY = "1";
const WINDOW_NOTICE_MS = 3 * 60 * 60_000;

function useMedia(query: string) {
  return useSyncExternalStore(
    (changed) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    },
    () => window.matchMedia(query).matches,
    () => query.includes("min-width"),
  );
}

/** A column beside the conversation, an overlay on tablets and a full screen on phones. */
export function ConversationDetails(props: ConversationDetailsProps) {
  const { t } = useI18n();
  const beside = useMedia("(min-width: 1200px)");
  const phone = useMedia("(max-width: 760px)");
  const body = <DetailsBody key={props.detail.id} {...props} />;
  if (beside)
    return (
      <aside aria-label={t("details.title")} className={styles.panel}>
        {body}
      </aside>
    );
  return (
    <ModalDialog
      aria-label={t("details.title")}
      className={styles.overlay}
      close={props.onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      {phone ? (
        <header className={styles.phoneHead}>
          <IconButton
            className={styles.back}
            icon="chevronstart"
            label={t("details.back")}
            onClick={props.onClose}
          />
          <h2>{t("details.title")}</h2>
        </header>
      ) : null}
      <div className={styles.panel}>
        {phone ? null : (
          <IconButton
            className={styles.close}
            icon="close"
            label={t("details.close")}
            onClick={props.onClose}
          />
        )}
        {body}
      </div>
    </ModalDialog>
  );
}

function DetailsBody({
  busy,
  canWrite,
  currentOwnerId,
  detail,
  execute,
  onChanged,
  onOwnerChange,
  onStateChange,
  onTeamChange,
  recoveryScope,
}: ConversationDetailsProps) {
  const { locale, t } = useI18n();
  const canEdit = canWrite && detail.can_update;
  const name = detail.customer || detail.title;
  const through =
    detail.connection_name ||
    (detail.channel === "email" ? t("details.email") : null);
  const ownerName = (id: string, label: string, away = false) => {
    const known = id === currentOwnerId ? t("details.you") : label;
    return away ? t("details.away", { name: known }) : known;
  };
  const current = detail.owners.find((owner) => owner.id === detail.owner_id);
  const owned = detail.owner_id !== NOBODY && Boolean(detail.owner_id);
  const owner = owned
    ? ownerName(
        detail.owner_id,
        detail.owner || current?.name || t("details.unknownOwner"),
        current?.available === false,
      )
    : t("details.nobody");
  return (
    <>
      <div className={styles.person}>
        <Avatar
          initials={formatInitials(name, locale)}
          name={name}
          size="large"
        />
        <strong>
          <bdi>{name}</bdi>
        </strong>
        {detail.customer_phone ? (
          <Contact
            copy={t("details.copyPhone")}
            value={detail.customer_phone}
          />
        ) : null}
        {detail.customer_email ? (
          <Contact
            copy={t("details.copyEmail")}
            value={detail.customer_email}
          />
        ) : null}
      </div>
      {detail.tags ? (
        <TagEditor
          canEdit={canEdit}
          disabled={busy}
          execute={execute}
          onChanged={onChanged}
          recoveryScope={recoveryScope}
          tags={detail.tags}
          ticketId={detail.id}
          updatedAt={detail.updated_at}
        />
      ) : null}
      <div className={`${styles.rows} ${styles.divided}`}>
        <Choice
          disabled={busy}
          label={t("details.owner")}
          lead={
            owned ? (
              <Avatar
                initials={formatInitials(detail.owner || owner, locale)}
                name={detail.owner || owner}
                size="small"
              />
            ) : null
          }
          onChange={canEdit ? onOwnerChange : undefined}
          options={[
            { value: NOBODY, label: t("details.nobody") },
            // A colleague who left the team keeps the conversation until someone changes it.
            ...(owned && !current
              ? [{ value: detail.owner_id, label: owner }]
              : []),
            ...detail.owners
              .filter((item) => item.id !== NOBODY)
              .map((item) => ({
                value: item.id,
                label: ownerName(item.id, item.name, item.available === false),
              })),
          ]}
          text={owner}
          value={owned ? detail.owner_id : NOBODY}
        />
        <Choice
          disabled={busy}
          label={t("details.team")}
          onChange={canEdit ? onTeamChange : undefined}
          options={[
            ...(detail.teams.some((team) => team.id === detail.team_id)
              ? []
              : [{ value: detail.team_id, label: detail.team }]),
            ...detail.teams.map((team) => ({
              value: team.id,
              label: team.name,
            })),
          ]}
          text={detail.team}
          value={detail.team_id}
        />
        {through ? (
          <div className={styles.row}>
            <span>{t("details.through")}</span>
            <b>
              <bdi>{through}</bdi>
            </b>
          </div>
        ) : null}
        <ReplyWindow expiresAt={detail.window_expires_at} />
      </div>
      <FieldEditor
        canEdit={canEdit}
        disabled={busy}
        execute={execute}
        onChanged={onChanged}
        recoveryScope={recoveryScope}
        ticketId={detail.id}
      />
      <CaseCard
        busy={busy}
        canEdit={canEdit}
        detail={detail}
        onStateChange={onStateChange}
      />
    </>
  );
}

function Contact({ copy, value }: { copy: string; value: string }) {
  const { t } = useI18n();
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  return (
    <div className={styles.contact}>
      <bdi dir="ltr">{value}</bdi>
      <IconButton
        icon={result === "copied" ? "check" : "copy"}
        label={copy}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setResult("copied");
          } catch {
            setResult("failed");
          }
        }}
      />
      <span
        className={result === "failed" ? styles.copyFailed : "sr-only"}
        role="status"
      >
        {result === "copied"
          ? t("details.copied")
          : result === "failed"
            ? t("details.copyFailed")
            : null}
      </span>
    </div>
  );
}

/** Read-only without onChange. */
function Choice({
  label,
  lead,
  onChange,
  text,
  ...select
}: {
  disabled: boolean;
  label: string;
  lead?: ReactNode;
  onChange?: (value: string) => void;
  options: readonly { value: string; label: string }[];
  text: string;
  value: string;
}) {
  const id = useId();
  return (
    <div className={styles.row}>
      {onChange ? <label htmlFor={id}>{label}</label> : <span>{label}</span>}
      <span className={styles.value}>
        {lead}
        {onChange ? (
          <InlineSelect {...select} id={id} onChange={onChange} />
        ) : (
          <b>
            <bdi>{text}</bdi>
          </b>
        )}
      </span>
    </div>
  );
}

/** Official numbers accept free replies for a limited time after the customer writes. */
function ReplyWindow({ expiresAt }: { expiresAt?: string | null }) {
  const { locale, t } = useI18n();
  const now = useRelativeClock();
  if (!expiresAt) return null;
  const left = Date.parse(expiresAt) - now;
  if (!(left > 0 && left <= WINDOW_NOTICE_MS)) return null;
  return (
    <p className={styles.window}>
      <MarketingIcon name="clock" />
      {t("details.replyBy", {
        time: formatDateTime(expiresAt, locale, { timeStyle: "short" }),
      })}
    </p>
  );
}

function CaseCard({
  busy,
  canEdit,
  detail,
  onStateChange,
}: {
  busy: boolean;
  canEdit: boolean;
  detail: InboxDetail;
  onStateChange: (stateId: string) => void;
}) {
  const { t } = useI18n();
  const stateName = (name: string) => {
    switch (name) {
      case "new":
        return t("details.state.new");
      case "open":
        return t("details.state.open");
      case "pending reminder":
        return t("details.state.pendingReminder");
      case "pending close":
        return t("details.state.pendingClose");
      case "closed":
        return t("details.state.closed");
      case "merged":
        return t("details.state.merged");
      default:
        return name;
    }
  };
  const current = detail.states.find((state) => state.name === detail.state);
  const others = detail.states.filter(
    (state) => state.closed !== detail.closed,
  );
  const next =
    others.find(
      (state) => state.name === (detail.closed ? "open" : "closed"),
    ) ?? others[0];
  return (
    <section aria-label={t("details.case")} className={styles.case}>
      <h3>{t("details.case")}</h3>
      <div>
        <div className={styles.caseLine}>
          <b>
            <bdi dir="ltr">#{detail.number}</bdi>
          </b>
          <span
            className={styles.state}
            data-hue={detail.closed ? "gray" : "sky"}
          >
            {canEdit ? (
              <InlineSelect
                disabled={busy}
                label={t("details.status")}
                onChange={onStateChange}
                options={[
                  ...(current
                    ? []
                    : [{ value: "", label: stateName(detail.state) }]),
                  ...detail.states.map((state) => ({
                    value: state.id,
                    label: stateName(state.name),
                  })),
                ]}
                value={current?.id ?? ""}
              />
            ) : (
              stateName(detail.state)
            )}
          </span>
        </div>
        <div className={styles.caseLine}>
          <bdi>{detail.title}</bdi>
          {canEdit && next ? (
            <button
              disabled={busy}
              onClick={() => onStateChange(next.id)}
              type="button"
            >
              {detail.closed ? t("details.reopen") : t("details.closeCase")}
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
