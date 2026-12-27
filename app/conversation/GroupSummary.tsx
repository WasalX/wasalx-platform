"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { formatInitials } from "../../lib/i18n/format";
import { Avatar, hueFor, Tag } from "../design-system/kit";
import {
  NOTE_LIMIT,
  useGroupAbout,
  useGroupOwners,
} from "../groups/GroupAbout";
import type { GroupAboutDetails } from "../groups/group-about";
import { useI18n } from "../I18nProvider";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import type { Group } from "./group-types";
import { InlineSelect } from "./InlineSelect";
import { TagField } from "./TagEditor";
import styles from "./GroupDetails.module.css";

type Editing = {
  mutationHeaders: Record<string, string>;
  onSaved: (details: GroupAboutDetails) => void;
};
export type GroupSummaryProps = {
  groupId: string;
  name: string;
  /** Number that carries the group and the team that follows it; left out when unknown. */
  number: string | null;
  team: string | null;
  /** Owner, tags and note; left out when the server does not keep them. */
  about?: Group["details"];
  /** Given only to people who may change the owner, tags and note. */
  edit?: Editing;
  execute: WorkspaceExecutor;
  /** Stands before the tags. */
  lead?: ReactNode;
};

/** Who the group is, who owns it and what the team should know. */
export function GroupSummary(props: GroupSummaryProps) {
  return props.edit && props.about ? (
    <EditableSummary {...props} edit={props.edit} />
  ) : (
    <ReadSummary {...props} />
  );
}

function ReadSummary({ about, lead, ...facts }: GroupSummaryProps) {
  const { t } = useI18n();
  return (
    <>
      <Identity name={facts.name}>
        {lead || about?.tags.length ? (
          <div className={styles.tags}>
            {lead}
            {about?.tags.map((tag) => (
              <Tag hue={hueFor(tag)} key={tag}>
                {tag}
              </Tag>
            ))}
          </div>
        ) : null}
      </Identity>
      <Facts
        {...facts}
        owner={about?.owner ? <bdi dir="auto">{about.owner}</bdi> : null}
      />
      {about?.note ? (
        <section className={styles.section}>
          <h3>{t("groupChat.note")}</h3>
          <p className={styles.note} dir="auto">
            {about.note}
          </p>
        </section>
      ) : null}
    </>
  );
}

/** Every change is saved at once, like the details of a conversation. */
function EditableSummary({
  about,
  edit,
  ...props
}: GroupSummaryProps & { edit: Editing }) {
  const { locale, t } = useI18n();
  const { execute, groupId, lead } = props;
  const [unavailable, setUnavailable] = useState(false);
  const editor = useGroupAbout(groupId, edit.mutationHeaders, edit.onSaved);
  const { dirty, error, form, receive, save, saving, update } = editor;
  const owners = useGroupOwners(editor.owner);
  // The group is read again when its details change, so an edit starts from the newest version.
  const seen = JSON.stringify(about);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/group-workspace/groups/${encodeURIComponent(groupId)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null)
      .then((group: unknown) => {
        if (controller.signal.aborted) return;
        const { details } = (group ?? {}) as { details?: GroupAboutDetails };
        setUnavailable(!details);
        receive(details);
      });
    return () => controller.abort();
  }, [groupId, receive, seen]);
  useEffect(() => {
    if (dirty && !saving && !error) void save();
  });
  if (unavailable && !form) return <ReadSummary {...props} about={about} />;

  // Until the group is read, the same places show what the Inbox already knows.
  const tags = form?.tags ?? about?.tags ?? [];
  const owner = form
    ? owners.find((person) => person.id === form.ownerUserId)?.name
    : about?.owner;
  return (
    <>
      <Identity name={props.name}>
        <TagField
          canEdit
          disabled={!form}
          execute={execute}
          lead={lead}
          onChange={(next) => update({ tags: next })}
          tags={tags}
        />
      </Identity>
      <Facts
        {...props}
        owner={
          <span className={styles.owner}>
            {owner ? (
              <Avatar
                initials={formatInitials(owner, locale)}
                name={owner}
                size="small"
              />
            ) : null}
            <InlineSelect
              disabled={!form}
              label={t("groupChat.owner")}
              onChange={(ownerUserId) => update({ ownerUserId })}
              options={
                form
                  ? [
                      { value: "", label: t("groupSetup.about.noOwner") },
                      ...owners.map((person) => ({
                        value: person.id,
                        label: person.self ? t("details.you") : person.name,
                      })),
                    ]
                  : [
                      {
                        value: "",
                        label: owner ?? t("groupSetup.about.noOwner"),
                      },
                    ]
              }
              value={form?.ownerUserId ?? ""}
            />
          </span>
        }
      />
      <section
        className={styles.section}
        data-unsaved={dirty ? "true" : undefined}
      >
        <NoteField
          disabled={!form}
          note={form?.note ?? about?.note ?? ""}
          onSave={(note) => update({ note })}
        />
        {error ? (
          <div className={styles.notice} role="alert">
            <p>{error}</p>
            <button
              className="wx-button wx-button-secondary"
              onClick={() => void save()}
              type="button"
            >
              {t("common.actions.save")}
            </button>
          </div>
        ) : null}
        <span className={styles.hidden} role="status">
          {editor.done && !dirty ? t("groupChat.saved") : null}
        </span>
      </section>
    </>
  );
}

/** Saves when the person leaves it. */
function NoteField({
  disabled,
  note,
  onSave,
}: {
  disabled: boolean;
  note: string;
  onSave: (note: string) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => {
    const element = field.current;
    // The first Escape saves the note. Listening on the field itself comes before the dialog around it.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      element?.blur();
    };
    element?.addEventListener("keydown", escape);
    return () => element?.removeEventListener("keydown", escape);
  }, []);
  return (
    <>
      <h3>
        <label htmlFor={id}>{t("groupSetup.about.note")}</label>
      </h3>
      <textarea
        className={styles.noteField}
        data-unsaved={draft === null ? undefined : "true"}
        dir="auto"
        disabled={disabled}
        id={id}
        maxLength={NOTE_LIMIT}
        onBlur={() => {
          if (draft === null) return;
          onSave(draft);
          setDraft(null);
        }}
        onChange={(event) => setDraft(event.target.value)}
        ref={field}
        rows={2}
        value={draft ?? note}
      />
    </>
  );
}

function Identity({ children, name }: { children: ReactNode; name: string }) {
  const { locale } = useI18n();
  return (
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
      {children}
    </div>
  );
}

function Facts({
  number,
  owner,
  team,
}: Pick<GroupSummaryProps, "number" | "team"> & { owner: ReactNode }) {
  const { t } = useI18n();
  return owner || team || number ? (
    <dl className={styles.facts}>
      {owner ? <Fact label={t("groupChat.owner")}>{owner}</Fact> : null}
      {team ? (
        <Fact label={t("groupChat.team")}>
          <bdi dir="auto">{team}</bdi>
        </Fact>
      ) : null}
      {number ? (
        <Fact label={t("groupChat.number")}>
          <bdi dir="auto">{number}</bdi>
        </Fact>
      ) : null}
    </dl>
  ) : null;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}
