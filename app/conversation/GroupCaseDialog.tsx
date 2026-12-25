"use client";

import { useState, type FormEvent } from "react";
import { IconButton, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { ModalDialog } from "../ModalDialog";
import type { GroupTicket } from "./group-types";

const CASE_NUMBER = /^#?([1-9][0-9]{0,15})$/u;

// Arabic keyboards type Arabic digits; case numbers are stored in Latin ones.
const latinDigits = (value: string) =>
  value.replace(/[٠-٩۰-۹]/gu, (digit) => String(digit.codePointAt(0)! & 0xf));

export function matchingCases(cases: readonly GroupTicket[], query: string) {
  const wanted = latinDigits(query)
    .trim()
    .replace(/^#/u, "")
    .toLocaleLowerCase();
  const matches = wanted
    ? cases.filter(
        (item) =>
          item.ticket_number.includes(wanted) ||
          latinDigits(item.title).toLocaleLowerCase().includes(wanted),
      )
    : [...cases];
  return matches.sort(
    (a, b) =>
      Number(b.state_category === "OPEN") - Number(a.state_category === "OPEN"),
  );
}

/** A full case number that is not in the group yet can still be used. */
export function otherCaseNumber(cases: readonly GroupTicket[], query: string) {
  const number = CASE_NUMBER.exec(latinDigits(query).trim())?.[1] ?? null;
  return number && !cases.some((item) => item.ticket_number === number)
    ? number
    : null;
}

export type GroupCaseDialogProps = {
  mode: "create" | "link";
  cases: readonly GroupTicket[];
  moreCases: boolean;
  teams: readonly { id: string; name: string }[];
  initialTitle: string;
  busy: boolean;
  disabled: boolean;
  error: string | null;
  onLoadCases: () => void;
  onLink: (number: string) => void;
  onNew: () => void;
  onCreate: (title: string, teamId: string) => void;
  onClose: () => void;
};

export function GroupCaseDialog(props: GroupCaseDialogProps) {
  const { t } = useI18n();
  const create = props.mode === "create";
  return (
    <ModalDialog
      className="wx-group-modal"
      aria-labelledby="wx-group-ticket-title"
      close={() => {
        if (!props.busy) props.onClose();
      }}
      focusVersion={props.mode}
    >
      <header className="wx-group-modal-head">
        <h2 id="wx-group-ticket-title">
          {t(create ? "groups.createTicket" : "groups.linkTicket")}
        </h2>
        <IconButton
          icon="close"
          label={t("groups.cancel")}
          disabled={props.busy}
          onClick={props.onClose}
        />
      </header>
      {create ? <CreateCase {...props} /> : <LinkCase {...props} />}
      {props.error ? <p role="alert">{props.error}</p> : null}
    </ModalDialog>
  );
}

function LinkCase({
  cases,
  moreCases,
  busy,
  disabled,
  onLoadCases,
  onLink,
  onNew,
}: GroupCaseDialogProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const matches = matchingCases(cases, query);
  const other = otherCaseNumber(cases, query);
  const add = (number: string) => (
    <button
      type="button"
      className="wx-button wx-button-secondary"
      disabled={disabled}
      aria-label={t("groupChat.addToCase", { number })}
      onClick={() => onLink(number)}
    >
      {t("groupChat.add")}
    </button>
  );
  return (
    <>
      <div className="wx-group-search">
        <MarketingIcon name="search" />
        <input
          id="wx-group-ticket-number"
          type="search"
          aria-label={t("groups.ticketNumber")}
          placeholder={t("groups.ticketNumber")}
          maxLength={100}
          value={query}
          data-modal-initial-focus
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <ul className="wx-group-pick" aria-label={t("groupChat.cases")}>
        {matches.map((item) => (
          <li key={item.ticket_number}>
            <span>
              <b>
                <bdi dir="ltr">#{item.ticket_number}</bdi>
                {item.state_category === "CLOSED" ? (
                  <Tag filled>{t("groups.ticketStatus.CLOSED")}</Tag>
                ) : null}
              </b>
              <small>
                <bdi dir="auto">{item.title}</bdi>
              </small>
            </span>
            {add(item.ticket_number)}
          </li>
        ))}
        {other ? (
          <li>
            <span>
              <b>
                <bdi dir="ltr">#{other}</bdi>
              </b>
              <small>{t("groupChat.otherCase")}</small>
            </span>
            {add(other)}
          </li>
        ) : null}
      </ul>
      {!matches.length && !other ? (
        <p className="wx-group-meta">
          {t(query.trim() ? "groupChat.noCaseMatch" : "groups.noTickets")}
        </p>
      ) : null}
      {moreCases ? (
        <button
          type="button"
          className="wx-button"
          disabled={busy}
          onClick={onLoadCases}
        >
          {t("groups.moreTickets")}
        </button>
      ) : null}
      <button
        type="button"
        className="wx-button wx-button-secondary"
        disabled={disabled}
        onClick={onNew}
      >
        <MarketingIcon name="plus" />
        {t("groupChat.newCase")}
      </button>
    </>
  );
}

function CreateCase({
  teams,
  initialTitle,
  busy,
  disabled,
  onCreate,
  onClose,
}: GroupCaseDialogProps) {
  const { t } = useI18n();
  const [title, setTitle] = useState(initialTitle);
  const [team, setTeam] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!disabled && team && title.trim()) onCreate(title, team);
  };
  return (
    <form onSubmit={submit}>
      <label htmlFor="wx-group-ticket-subject">
        {t("groups.ticketTitle")}
        <input
          id="wx-group-ticket-subject"
          data-modal-initial-focus
          required
          maxLength={200}
          value={title}
          disabled={disabled}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <label htmlFor="wx-group-ticket-team">
        {t("groups.ticketTeam")}
        <select
          id="wx-group-ticket-team"
          required
          value={team}
          disabled={disabled}
          onChange={(event) => setTeam(event.target.value)}
        >
          <option value="">{t("groups.chooseTeam")}</option>
          {teams.map((item) => (
            <option value={item.id} key={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      <div className="wx-group-modal-actions">
        <button
          type="button"
          className="wx-button wx-button-secondary"
          disabled={busy}
          onClick={onClose}
        >
          {t("groups.cancel")}
        </button>
        <button
          className="wx-button wx-button-primary"
          disabled={disabled || !team || !title.trim()}
        >
          {t(busy ? "groups.saving" : "groups.createTicket")}
        </button>
      </div>
    </form>
  );
}
