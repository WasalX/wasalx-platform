"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatInitials, formatNumber } from "../../lib/i18n/format";
import { Avatar, hueFor, IconButton, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import type { Group, GroupParticipant, GroupTicket } from "./group-types";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import { useCaseState } from "./use-case-state";
import styles from "./GroupDetails.module.css";

const PEOPLE_SHOWN = 6;

export type GroupDetailsProps = {
  name: string;
  /** Number that carries the group and the team that follows it; left out when unknown. */
  number: string | null;
  team: string | null;
  /** Owner, tags and note; left out when the server does not keep them. */
  about?: Group["details"];
  /** Null while the list is loading, "failed" when it could not be loaded. */
  people: readonly GroupParticipant[] | "failed" | null;
  peopleCount: number | null;
  cases: readonly GroupTicket[];
  moreCases: boolean;
  busy: boolean;
  canWrite: boolean;
  execute: WorkspaceExecutor;
  recoveryScope: string;
  onCaseChanged: () => void;
  /** Desktop shows a column; smaller screens open it over the chat. */
  overlay: boolean;
  onLoadCases: () => void;
  onOpenCase: (number: string) => void;
  onOpenMessage: (messageId: string) => void;
  /** Given only to people who may set up groups. */
  onSetUp?: () => void;
  onClose: () => void;
};

export function GroupDetails(props: GroupDetailsProps) {
  const { t } = useI18n();
  if (!props.overlay)
    return (
      <aside className={styles.column} aria-label={t("groupChat.details")}>
        <DetailsBody {...props} />
      </aside>
    );
  return (
    <ModalDialog
      className={styles.overlay}
      aria-label={t("groupChat.details")}
      close={props.onClose}
    >
      <header className={styles.bar}>
        <IconButton
          className={styles.back}
          icon="chevronstart"
          label={t("groupChat.detailsBack")}
          onClick={props.onClose}
          data-modal-initial-focus
        />
        <h2>{t("groupChat.details")}</h2>
        <IconButton
          className={styles.close}
          icon="close"
          label={t("groupChat.detailsClose")}
          onClick={props.onClose}
        />
      </header>
      <DetailsBody {...props} />
    </ModalDialog>
  );
}

function DetailsBody({
  name,
  number,
  team,
  about,
  people,
  peopleCount,
  cases,
  moreCases,
  busy,
  canWrite,
  execute,
  recoveryScope,
  onCaseChanged,
  onLoadCases,
  onOpenCase,
  onOpenMessage,
  onSetUp,
}: GroupDetailsProps) {
  const { t, locale } = useI18n();
  const caseState = useCaseState({
    execute,
    onChanged: onCaseChanged,
    recoveryScope,
  });
  const [allPeople, setAllPeople] = useState(false);
  const firstExtra = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (allPeople) firstExtra.current?.focus();
  }, [allPeople]);
  const open = cases.filter((item) => item.state_category === "OPEN");
  const ordered = [
    ...open,
    ...cases.filter((item) => item.state_category !== "OPEN"),
  ];
  const known = Array.isArray(people) ? (people as GroupParticipant[]) : [];
  const shown = allPeople ? known : known.slice(0, PEOPLE_SHOWN);
  return (
    <div className={styles.body}>
      <div className={styles.identity}>
        <Avatar
          badge="people"
          initials={formatInitials(name, locale)}
          name={name}
          size="large"
        />
        <h3>
          <bdi dir="auto">{name}</bdi>
        </h3>
        {open.length || about?.tags.length ? (
          <div className={styles.tags}>
            {open.length ? (
              <Tag icon="cases" hue="sky">
                {t(
                  open.length === 1 && !moreCases
                    ? "groupChat.openCases.one"
                    : "groupChat.openCases",
                  {
                    count: `${formatNumber(open.length, locale)}${moreCases ? "+" : ""}`,
                  },
                )}
              </Tag>
            ) : null}
            {about?.tags.map((tag) => (
              <Tag hue={hueFor(tag)} key={tag}>
                {tag}
              </Tag>
            ))}
          </div>
        ) : null}
      </div>
      {team || number || about?.owner ? (
        <dl className={styles.facts}>
          {about?.owner ? (
            <Fact label={t("groupChat.owner")}>{about.owner}</Fact>
          ) : null}
          {team ? <Fact label={t("groupChat.team")}>{team}</Fact> : null}
          {number ? <Fact label={t("groupChat.number")}>{number}</Fact> : null}
        </dl>
      ) : null}
      {about?.note ? (
        <section className={styles.section}>
          <h3>{t("groupChat.note")}</h3>
          <p className={styles.note} dir="auto">
            {about.note}
          </p>
        </section>
      ) : null}
      <section className={`${styles.section} wx-group-related`}>
        <h3>{t("groupChat.cases")}</h3>
        {caseState.notice ? (
          <div className={styles.notice} role="alert">
            <p>{t(`groupChat.caseState.${caseState.notice}`)}</p>
            {caseState.notice === "unknown" && canWrite ? (
              <button
                type="button"
                className="wx-button wx-button-secondary"
                disabled={caseState.busy}
                onClick={caseState.check}
              >
                {t("groupChat.caseState.check")}
              </button>
            ) : null}
          </div>
        ) : null}
        {ordered.length ? (
          <ul className={styles.cases}>
            {ordered.map((item) => (
              <li key={item.ticket_number} data-case={item.ticket_number}>
                <div className={styles.caseTop}>
                  <button
                    type="button"
                    className={styles.caseNumber}
                    onClick={() => onOpenCase(item.ticket_number)}
                  >
                    <bdi dir="ltr">#{item.ticket_number}</bdi>
                  </button>
                  <Tag
                    filled
                    hue={item.state_category === "OPEN" ? "sky" : "gray"}
                  >
                    {t(`groups.ticketStatus.${item.state_category}`)}
                  </Tag>
                </div>
                <div className={styles.caseLine}>
                  {item.links[0] ? (
                    <button
                      type="button"
                      className={styles.caseTitle}
                      disabled={busy}
                      title={t("groupChat.showMessage")}
                      onClick={() => onOpenMessage(item.links[0]!.message_id)}
                    >
                      <bdi dir="auto">{item.title}</bdi>
                      <span className={styles.hidden}>
                        {" "}
                        {t("groupChat.showMessage")}{" "}
                        <bdi dir="ltr">#{item.ticket_number}</bdi>
                      </span>
                    </button>
                  ) : (
                    <p>
                      <bdi dir="auto">{item.title}</bdi>
                    </p>
                  )}
                  {canWrite ? (
                    <button
                      type="button"
                      className={styles.link}
                      disabled={busy || caseState.blocked}
                      onClick={() =>
                        caseState.change(
                          item.ticket_number,
                          item.state_category === "OPEN",
                        )
                      }
                    >
                      {t(
                        item.state_category === "OPEN"
                          ? "details.closeCase"
                          : "details.reopen",
                      )}
                      <span className={styles.hidden}>
                        {" "}
                        <bdi dir="ltr">#{item.ticket_number}</bdi>
                      </span>
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.quiet}>{t("groups.noTickets")}</p>
        )}
        {moreCases ? (
          <button
            type="button"
            className={styles.link}
            disabled={busy}
            onClick={onLoadCases}
          >
            {t("groups.moreTickets")}
          </button>
        ) : null}
      </section>
      <section className={styles.section}>
        <h3>
          {t("groupChat.people")}
          {peopleCount !== null ? (
            <span> {formatNumber(peopleCount, locale)}</span>
          ) : null}
        </h3>
        {people === null ? (
          <p className={styles.quiet}>{t("groups.loading")}</p>
        ) : people === "failed" ? (
          <p className={styles.quiet}>{t("groupChat.peopleFailed")}</p>
        ) : shown.length ? (
          <ul className={styles.people}>
            {shown.map((person, index) => (
              <li
                key={`${person.id}:${person.name}`}
                tabIndex={index === PEOPLE_SHOWN ? -1 : undefined}
                ref={index === PEOPLE_SHOWN ? firstExtra : undefined}
              >
                <Avatar
                  initials={formatInitials(person.name, locale)}
                  name={person.name}
                  size="small"
                />
                <span>
                  <bdi dir="auto">{person.name}</bdi>
                  {person.phone && person.phone !== person.name ? (
                    <small>
                      <bdi dir="ltr">{person.phone}</bdi>
                    </small>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.quiet}>{t("groups.noParticipants")}</p>
        )}
        {!allPeople && known.length > PEOPLE_SHOWN ? (
          <button
            type="button"
            className={styles.link}
            onClick={() => setAllPeople(true)}
          >
            {t("groupChat.allPeople")}
          </button>
        ) : null}
      </section>
      {onSetUp ? (
        <button
          type="button"
          className="wx-button wx-button-secondary"
          onClick={onSetUp}
        >
          {t("groupChat.setUp")}
        </button>
      ) : null}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <bdi dir="auto">{children}</bdi>
      </dd>
    </div>
  );
}
