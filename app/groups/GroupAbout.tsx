"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../../lib/operator-ui.ts";
import { TagField } from "../conversation/TagEditor";
import { useI18n } from "../I18nProvider";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import { apiError } from "../tenant-ui";
import {
  groupAboutForm,
  laterGroupAbout,
  mergeGroupAbout,
  sameGroupAbout,
  type GroupAboutDetails,
  type GroupAboutForm,
} from "./group-about";
import styles from "./GroupSetup.module.css";

export const NOTE_LIMIT = 500;
type GroupOwner = { id: string; name: string; self?: boolean };
type Saved = { details: GroupAboutDetails; form: GroupAboutForm };

/** The owner, tags and note of one group. Null details mean that this server does not keep them. */
export function useGroupAbout(
  groupId: string,
  mutationHeaders: Record<string, string>,
  onSaved?: (details: GroupAboutDetails) => void,
) {
  const { t } = useI18n();
  const [saved, setSaved] = useState<Saved | null>(null);
  const [changes, setChanges] = useState<Partial<GroupAboutForm>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const form = saved && { ...saved.form, ...changes };
  const dirty = Boolean(saved && form && !sameGroupAbout(saved.form, form));

  // A refresh never replaces a newer answer, and a change on screen stays based on what the person saw.
  const held = useRef(false);
  useEffect(() => {
    held.current = dirty || saving;
  }, [dirty, saving]);
  const receive = useCallback((details: GroupAboutDetails | undefined) => {
    if (!details || held.current) return;
    setChanges({});
    setSaved((current) =>
      current && current.details.version >= details.version
        ? current
        : { details, form: groupAboutForm(details) },
    );
  }, []);
  const update = (next: Partial<GroupAboutForm>) => {
    setChanges((current) => ({ ...current, ...next }));
    setError(null);
    setDone(false);
  };
  const save = async () => {
    if (!saved || !form || saving) return false;
    setSaving(true);
    setError(null);
    const path = `/api/group-workspace/groups/${encodeURIComponent(groupId)}`;
    try {
      const response = await fetch(`${path}/details`, {
        method: "PUT",
        headers: mutationHeaders,
        body: JSON.stringify({
          ownerUserId: form.ownerUserId || null,
          tags: form.tags,
          note: form.note,
          expectedVersion: saved.details.version,
        }),
      });
      if (response.status === 409) {
        const latest = await fetch(path, { cache: "no-store" });
        if (!latest.ok) throw operatorLocalFailure(await apiError(latest));
        const { details } = (await latest.json()) as {
          details: GroupAboutDetails;
        };
        const theirs = groupAboutForm(details);
        setSaved({ details, form: theirs });
        const { form: before } = saved;
        const left = mergeGroupAbout(before, form, theirs);
        setChanges((current) =>
          mergeGroupAbout(before, { ...before, ...current }, theirs),
        );
        onSaved?.(details);
        if (!sameGroupAbout(theirs, { ...theirs, ...left }))
          throw operatorLocalFailure(t("groupSetup.about.changed"));
        setDone(true);
        return true;
      }
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const details = (await response.json()) as GroupAboutDetails;
      setSaved({ details, form: groupAboutForm(details) });
      // What was changed while this was on its way still has to be saved.
      setChanges((current) => laterGroupAbout(form, current));
      setDone(true);
      onSaved?.(details);
      return true;
    } catch (failure) {
      setError(operatorFailureMessage(failure, t("groupSetup.about.failed")));
      return false;
    } finally {
      setSaving(false);
    }
  };
  return {
    dirty,
    done,
    error,
    form,
    owner: saved?.details.owner ?? null,
    receive,
    save,
    saving,
    update,
  };
}

/** Who can own a group: the active people, and the present owner even after they left. */
export function useGroupOwners(
  owner: GroupAboutDetails["owner"],
): GroupOwner[] {
  const [members, setMembers] = useState<GroupOwner[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/team", { cache: "no-store", signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((team) => {
        const { members: people } = (team ?? {}) as {
          members?: Record<string, unknown>[];
        };
        if (controller.signal.aborted || !Array.isArray(people)) return;
        setMembers(
          people
            .filter((member) => member.state === "ACTIVE")
            .map((member) => ({
              id: String(member.user_id),
              name: String(member.display_name),
              self: member.is_current_user === true,
            })),
        );
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  return owner && !members.some((member) => member.id === owner.id)
    ? [owner, ...members]
    : members;
}

export function GroupAboutFields({
  about,
  canEdit,
  execute,
}: {
  about: ReturnType<typeof useGroupAbout>;
  canEdit: boolean;
  execute: WorkspaceExecutor;
}) {
  const { t } = useI18n();
  const { form, owner, update } = about;
  const people = useGroupOwners(owner);
  if (!form) return null;
  return (
    <>
      <div className="group-config-grid">
        <label className="group-config-wide" htmlFor="group-owner">
          {t("groupSetup.about.owner")}
          <select
            id="group-owner"
            dir="auto"
            disabled={!canEdit}
            onChange={(event) => update({ ownerUserId: event.target.value })}
            value={form.ownerUserId}
          >
            <option value="">{t("groupSetup.about.noOwner")}</option>
            {people.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className={styles.aboutTags}>
        <span aria-hidden="true">{t("details.tags")}</span>
        <TagField
          canEdit={canEdit}
          disabled={!canEdit}
          execute={execute}
          onChange={(tags) => update({ tags })}
          tags={form.tags}
        />
      </div>
      <div className="group-config-grid">
        <label className="group-config-wide" htmlFor="group-note">
          {t("groupSetup.about.note")}
          <textarea
            id="group-note"
            dir="auto"
            disabled={!canEdit}
            maxLength={NOTE_LIMIT}
            onChange={(event) => update({ note: event.target.value })}
            rows={3}
            value={form.note}
          />
        </label>
      </div>
      {about.error ? (
        <p className={styles.aboutError} role="alert">
          {about.error}
        </p>
      ) : null}
    </>
  );
}
