"use client";

import { useState } from "react";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { ModalDialog } from "../ModalDialog";
import { Button } from "../design-system/primitives";
import {
  Avatar,
  Card,
  EmptyNote,
  IconButton,
  SectionHead,
} from "../design-system/kit";
import { formatInitials } from "../../lib/i18n/format";
import {
  EXACT_ACCESS,
  hasAccess,
  hasSimpleAccess,
  inheritedAccess,
  setSimpleAccess,
  type Access,
  type SimpleAccess,
  type TeamDetail,
  type TeamMember,
} from "./access";
import { Switch } from "./AdminParts";
import styles from "./AdminPages.module.css";

const CHOICES: { choice: SimpleAccess; column: string; label: string }[] = [
  { choice: "read", column: "teams.canRead", label: "teams.readShort" },
  { choice: "reply", column: "teams.canReply", label: "teams.replyShort" },
  { choice: "full", column: "teamsAdmin.full", label: "teams.fullShort" },
];

export function TeamPeople({
  detail,
  disabled,
  grants,
  onChange,
  onMore,
}: {
  detail: TeamDetail;
  disabled: boolean;
  /** Unsaved choices by person. */
  grants: Record<string, Access[]>;
  onChange: (member: TeamMember, access: Access[]) => void;
  onMore: () => void;
}) {
  const { locale, t } = useI18n();
  const [adding, setAdding] = useState(false);
  const inTeam = (member: TeamMember) =>
    Boolean(
      grants[member.id] ||
      member.direct_access.length ||
      member.effective_access.length,
    );
  const people = detail.members.filter(inTeam);
  const others = detail.members.filter(
    (member) => !inTeam(member) && member.editable,
  );
  const more = detail.members_next_cursor ? (
    <Button className={styles.more} disabled={disabled} onClick={onMore}>
      {t("teamsAdmin.moreMembers")}
    </Button>
  ) : null;
  const identity = (member: TeamMember, detailText?: string) => (
    <span className={styles.who}>
      <Avatar
        initials={formatInitials(member.name, locale)}
        name={member.name}
      />
      <span>
        <b>
          <bdi>{member.name}</bdi>
        </b>
        {detailText ? <small>{detailText}</small> : null}
      </span>
    </span>
  );
  return (
    <Card aria-labelledby="team-grants-heading">
      <SectionHead
        action={
          detail.can_grant ? (
            <button
              className="wx-button"
              disabled={disabled}
              onClick={() => setAdding(true)}
              type="button"
            >
              <MarketingIcon name="plus" />
              <span>{t("teams.add")}</span>
            </button>
          ) : undefined
        }
        id="team-grants-heading"
        title={t("teamsAdmin.access")}
      />
      {people.length ? (
        <>
          <div aria-hidden="true" className={styles.head}>
            <span className={styles.who}>{t("teams.person")}</span>
            {CHOICES.map(({ choice, column }) => (
              <span className={styles.access} key={choice}>
                {t(column)}
              </span>
            ))}
            <span className={styles.end} />
          </div>
          <ul className={styles.list} role="list">
            {people.map((member) => (
              <Person
                disabled={disabled || !detail.can_grant || !member.editable}
                identity={identity(
                  member,
                  inheritedAccess(member).length
                    ? t("teams.fromRole")
                    : undefined,
                )}
                key={member.id}
                member={member}
                onChange={(access) => onChange(member, access)}
                value={grants[member.id] ?? member.direct_access}
              />
            ))}
          </ul>
        </>
      ) : (
        <EmptyNote icon="people" title={t("teams.noPeople")} />
      )}
      {more}
      {adding ? (
        <ModalDialog
          aria-labelledby="team-add-heading"
          className="modal-backdrop"
          close={() => setAdding(false)}
        >
          <div className="modal">
            <div className="modal-head">
              <h2 id="team-add-heading">{t("teams.addPeople")}</h2>
              <IconButton
                icon="close"
                label={t("teams.close")}
                onClick={() => setAdding(false)}
              />
            </div>
            {others.length ? (
              <ul className={styles.candidates} role="list">
                {others.map((member) => (
                  <li key={member.id}>
                    {identity(member, member.email)}
                    <Button
                      aria-label={t("teams.addPerson", { name: member.name })}
                      disabled={disabled}
                      onClick={() =>
                        onChange(member, setSimpleAccess([], "reply", true))
                      }
                    >
                      {t("teams.add")}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : detail.members_next_cursor ? null : (
              <div className={styles.dialogBody}>
                <p>{t("teams.everyoneAdded")}</p>
              </div>
            )}
            <div className="modal-actions">
              {more}
              <Button data-modal-cancel onClick={() => setAdding(false)}>
                {t("teams.done")}
              </Button>
            </div>
          </div>
        </ModalDialog>
      ) : null}
    </Card>
  );
}

function Person({
  disabled,
  identity,
  member,
  onChange,
  value,
}: {
  disabled: boolean;
  identity: React.ReactNode;
  member: TeamMember;
  onChange: (access: Access[]) => void;
  value: Access[];
}) {
  const { t } = useI18n();
  const [exact, setExact] = useState(false);
  const inherited = inheritedAccess(member);
  return (
    <li aria-label={member.name} className={styles.person}>
      <div className={styles.personLine}>
        {identity}
        {CHOICES.map(({ choice, label }) => {
          const fixed = hasSimpleAccess(inherited, choice);
          return (
            <span className={styles.access} key={choice}>
              <span aria-hidden="true" className={styles.accessLabel}>
                {t(label)}
              </span>
              <Switch
                checked={fixed || hasSimpleAccess(value, choice)}
                disabled={disabled || fixed}
                label={t("teams.accessFor", {
                  name: member.name,
                  access: t(label),
                })}
                onChange={(on) => onChange(setSimpleAccess(value, choice, on))}
              />
            </span>
          );
        })}
        <span className={styles.end}>
          <IconButton
            aria-expanded={exact}
            icon="dots"
            label={t("teams.exact", { name: member.name })}
            onClick={() => setExact(!exact)}
          />
        </span>
      </div>
      {exact ? (
        <fieldset
          aria-label={t("teams.exact", { name: member.name })}
          className={styles.exact}
          disabled={disabled || value.includes("full")}
        >
          <small>
            <bdi dir="ltr">{member.email}</bdi>
          </small>
          {EXACT_ACCESS.map((access) => {
            const fixed = inherited.includes(access);
            return (
              <label className={styles.check} key={access}>
                <input
                  checked={fixed || hasAccess(value, access)}
                  disabled={fixed}
                  onChange={(event) =>
                    onChange(
                      event.target.checked
                        ? [...value, access]
                        : value.filter((item) => item !== access),
                    )
                  }
                  type="checkbox"
                />
                {t(`teamsAdmin.${access}`)}
              </label>
            );
          })}
        </fieldset>
      ) : null}
    </li>
  );
}
