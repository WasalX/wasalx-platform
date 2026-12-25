"use client";

import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  parseProductRelease,
  RELEASE_LIMITS,
  RELEASE_NOTE_KINDS,
  type OperatorRelease,
  type ReleaseNoteKind,
  type ReleaseProblem,
} from "../../packages/core/src/product-release.ts";
import { formatDateTime, formatNumber } from "../../lib/i18n/format.ts";
import { platformRequest } from "../../lib/platform-client";
import { EmptyNote, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { InlineConfirmation } from "../ModalDialog";
import { NativeDateField, ScrollRegion } from "../tenant-ui";
import styles from "./PlatformConsole.module.css";
import tools from "./OperatorTools.module.css";

type Page<T> = { items: T[]; nextCursor: string | null };
type WorkspaceVersion = {
  tenantId: string;
  name: string;
  helpDesk: string | null;
  addOn: string | null;
};
type VersionsPage = Page<WorkspaceVersion> & { revision: string | null };
type NoteDraft = { key: string; kind: ReleaseNoteKind; en: string; ar: string };
type Draft = {
  id: string;
  version: number | null;
  live: boolean;
  number: string;
  releasedOn: string;
  en: string;
  ar: string;
  notes: NoteDraft[];
};
type Action = "publish" | "withdraw" | "delete";

const emptyNote = (): NoteDraft => ({
  key: crypto.randomUUID(),
  kind: "NEW",
  en: "",
  ar: "",
});
const emptyDraft = (): Draft => ({
  id: crypto.randomUUID(),
  version: null,
  live: false,
  number: "",
  releasedOn: "",
  en: "",
  ar: "",
  notes: [emptyNote()],
});
const draftOf = (release: OperatorRelease): Draft => ({
  id: release.id,
  version: release.version,
  live: release.state === "PUBLISHED",
  number: release.number,
  releasedOn: release.releasedOn,
  en: release.title.en,
  ar: release.title.ar,
  notes: release.notes.map((note) => ({ key: crypto.randomUUID(), ...note })),
});
const statusOf = (failure: unknown) =>
  failure && typeof failure === "object" && "status" in failure
    ? Number(failure.status)
    : 0;

/** Where operators write the notes that every workspace reads, and see which versions are installed. */
export function ReleaseManagement({
  operator,
  canManage,
  active,
}: {
  operator: { csrfToken: string };
  canManage: boolean;
  active: boolean;
}) {
  const { locale, t } = useI18n();
  const [releases, setReleases] = useState<Page<OperatorRelease>>();
  const [versions, setVersions] = useState<VersionsPage>();
  const [failed, setFailed] = useState({ releases: false, versions: false });
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [problem, setProblem] = useState<ReleaseProblem>();
  const [confirming, setConfirming] = useState<{
    id: string;
    action: Action;
  }>();
  const [feedback, setFeedback] = useState<{ text: string; alert: boolean }>();

  async function loadReleases(more = false) {
    try {
      const cursor =
        more && releases?.nextCursor ? `?cursor=${releases.nextCursor}` : "";
      const page = await platformRequest<Page<OperatorRelease>>(
        operator,
        `releases${cursor}`,
      );
      setReleases({
        ...page,
        items: more ? [...(releases?.items ?? []), ...page.items] : page.items,
      });
      setFailed((current) => ({ ...current, releases: false }));
    } catch {
      setFailed((current) => ({ ...current, releases: true }));
    }
  }
  async function loadVersions(more = false) {
    try {
      const cursor =
        more && versions?.nextCursor ? `?cursor=${versions.nextCursor}` : "";
      const page = await platformRequest<VersionsPage>(
        operator,
        `releases/workspaces${cursor}`,
      );
      setVersions({
        ...page,
        items: more ? [...(versions?.items ?? []), ...page.items] : page.items,
      });
      setFailed((current) => ({ ...current, versions: false }));
    } catch {
      setFailed((current) => ({ ...current, versions: true }));
    }
  }
  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  }
  // Both lists load the first time an operator opens this place, not on every console visit.
  const opened = useRef(false);
  const loadFirst = useEffectEvent(() => {
    opened.current = true;
    void run(() => Promise.all([loadReleases(), loadVersions()]));
  });
  useEffect(() => {
    if (!active || opened.current) return;
    let current = true;
    queueMicrotask(() => {
      if (current) loadFirst();
    });
    return () => {
      current = false;
    };
  }, [active]);

  // The button that opened the form is disabled or gone, so its first field takes the focus.
  const firstField = useRef<HTMLInputElement>(null);
  const draftId = draft?.id;
  useEffect(() => {
    if (draftId) firstField.current?.focus();
  }, [draftId]);

  async function change(path: string, method: "PUT" | "POST", body: unknown) {
    setFeedback(undefined);
    let accepted = false;
    await run(async () => {
      try {
        await platformRequest(operator, path, { method, body });
        accepted = true;
        setFeedback({ text: t("operator.releases.saved"), alert: false });
      } catch (failure) {
        const conflict = [404, 409].includes(statusOf(failure));
        setFeedback({
          text: t(
            conflict
              ? "operator.releases.conflict"
              : "operator.releases.failed",
          ),
          alert: true,
        });
        if (!conflict) return;
      }
      await loadReleases();
    });
    return accepted;
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const parsed = parseProductRelease({
      number: draft.number.trim(),
      releasedOn: draft.releasedOn,
      title: { en: draft.en, ar: draft.ar },
      notes: draft.notes,
    });
    if ("problem" in parsed) {
      setProblem(parsed.problem);
      return;
    }
    setProblem(undefined);
    if (
      await change(`releases/${draft.id}`, "PUT", {
        ...parsed.release,
        expectedVersion: draft.version,
      })
    )
      setDraft(undefined);
  }

  async function act(release: OperatorRelease, action: Action) {
    await change(`releases/${release.id}/${action}`, "POST", {
      expectedVersion: release.version,
    });
    setConfirming(undefined);
  }

  const edit = (next: Draft) => {
    setDraft(next);
    setProblem(undefined);
    setFeedback(undefined);
  };
  const setNote = (key: string, value: Partial<NoteDraft>) =>
    setDraft(
      (current) =>
        current && {
          ...current,
          notes: current.notes.map((note) =>
            note.key === key ? { ...note, ...value } : note,
          ),
        },
    );

  const form = draft ? (
    <form
      noValidate
      className={styles.formGrid}
      onSubmit={save}
      aria-label={t(
        draft.version === null
          ? "operator.releases.new"
          : "operator.releases.edit",
      )}
    >
      {draft.live ? (
        <p className={`${styles.wide} ${tools.help}`}>
          {t("operator.releases.savesLive")}
        </p>
      ) : null}
      <label>
        {t("operator.releases.number")}
        <input
          ref={firstField}
          dir="ltr"
          required
          disabled={busy}
          maxLength={14}
          value={draft.number}
          onChange={(event) =>
            setDraft({ ...draft, number: event.target.value })
          }
        />
      </label>
      <NativeDateField
        type="date"
        label={t("operator.releases.date")}
        required
        disabled={busy}
        value={draft.releasedOn}
        onChange={(event) =>
          setDraft({ ...draft, releasedOn: event.currentTarget.value })
        }
      />
      <label>
        {t("operator.releases.titleEn")}
        <input
          dir="ltr"
          lang="en"
          required
          disabled={busy}
          maxLength={RELEASE_LIMITS.title}
          value={draft.en}
          onChange={(event) => setDraft({ ...draft, en: event.target.value })}
        />
      </label>
      <label>
        {t("operator.releases.titleAr")}
        <input
          dir="rtl"
          lang="ar"
          required
          disabled={busy}
          maxLength={RELEASE_LIMITS.title}
          value={draft.ar}
          onChange={(event) => setDraft({ ...draft, ar: event.target.value })}
        />
      </label>
      {draft.notes.map((note, index) => {
        const number = formatNumber(index + 1, locale);
        return (
          <fieldset
            key={note.key}
            disabled={busy}
            className={`${styles.wide} ${tools.note}`}
          >
            <legend>{t("operator.releases.note", { number })}</legend>
            <div className={tools.noteHead}>
              <label>
                {t("operator.releases.kind")}
                <select
                  value={note.kind}
                  onChange={(event) =>
                    setNote(note.key, {
                      kind: event.target.value as ReleaseNoteKind,
                    })
                  }
                >
                  {RELEASE_NOTE_KINDS.map((kind) => (
                    <option key={kind} value={kind}>
                      {t(`operator.releases.kind.${kind}`)}
                    </option>
                  ))}
                </select>
              </label>
              {draft.notes.length > 1 ? (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  aria-label={t("operator.releases.removeNote", { number })}
                  title={t("operator.releases.removeNote", { number })}
                  onClick={() =>
                    setDraft({
                      ...draft,
                      notes: draft.notes.filter(({ key }) => key !== note.key),
                    })
                  }
                >
                  <MarketingIcon name="trash" />
                </button>
              ) : null}
            </div>
            <label>
              {t("operator.releases.textEn")}
              <textarea
                dir="ltr"
                lang="en"
                required
                rows={2}
                maxLength={RELEASE_LIMITS.note}
                value={note.en}
                onChange={(event) =>
                  setNote(note.key, {
                    en: event.target.value.replace(/\s*\n\s*/gu, " "),
                  })
                }
              />
            </label>
            <label>
              {t("operator.releases.textAr")}
              <textarea
                dir="rtl"
                lang="ar"
                required
                rows={2}
                maxLength={RELEASE_LIMITS.note}
                value={note.ar}
                onChange={(event) =>
                  setNote(note.key, {
                    ar: event.target.value.replace(/\s*\n\s*/gu, " "),
                  })
                }
              />
            </label>
          </fieldset>
        );
      })}
      {problem ? (
        <p role="alert" className={`${styles.wide} field-error`}>
          {t(`operator.releases.problem.${problem}`)}
        </p>
      ) : null}
      <div className={`${styles.wide} ${tools.formActions}`}>
        <button
          type="button"
          className={styles.secondaryButton}
          disabled={busy || draft.notes.length >= RELEASE_LIMITS.notes}
          onClick={() =>
            setDraft({ ...draft, notes: [...draft.notes, emptyNote()] })
          }
        >
          <MarketingIcon name="plus" />
          {t("operator.releases.addNote")}
        </button>
        <span>
          <button
            type="button"
            className={styles.secondaryButton}
            disabled={busy}
            onClick={() => setDraft(undefined)}
          >
            {t("platform.actions.cancel")}
          </button>
          <button
            type="submit"
            className={styles.primaryButton}
            disabled={busy}
          >
            {t(
              draft.live
                ? "operator.releases.save"
                : "operator.releases.saveDraft",
            )}
          </button>
        </span>
      </div>
    </form>
  ) : null;

  return (
    <>
      {feedback ? (
        <div
          className={styles.feedback}
          role={feedback.alert ? "alert" : "status"}
        >
          {feedback.text}
        </div>
      ) : null}
      <section className={styles.panel} aria-labelledby="release-notes-title">
        <div className={styles.panelHeader}>
          <div>
            <h2 id="release-notes-title">{t("operator.releases.notes")}</h2>
            <p>{t("operator.releases.help")}</p>
          </div>
          {canManage ? (
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busy || Boolean(draft)}
              onClick={() => edit(emptyDraft())}
            >
              <MarketingIcon name="plus" />
              {t("operator.releases.new")}
            </button>
          ) : null}
        </div>
        {draft && draft.version === null ? form : null}
        {!releases && busy ? (
          <p className={tools.loading} role="status">
            {t("operator.releases.loading")}
          </p>
        ) : null}
        <div className={`${tools.list} ${tools.inset}`}>
          {releases?.items.map((release) => {
            const number = release.number;
            const published = release.state === "PUBLISHED";
            const toggle: Action = published ? "withdraw" : "publish";
            if (draft?.id === release.id)
              return <div key={release.id}>{form}</div>;
            if (confirming?.id === release.id) {
              const { action } = confirming;
              return (
                <article key={release.id}>
                  <InlineConfirmation
                    className={tools.confirm}
                    busy={busy}
                    cancel={() => setConfirming(undefined)}
                    aria-label={t(`operator.releases.${action}Label`, {
                      number,
                    })}
                  >
                    <p>
                      {t(`operator.releases.${action}Question`, { number })}
                    </p>
                    <button
                      type="button"
                      data-inline-confirm-initial-focus
                      className={styles.secondaryButton}
                      disabled={busy}
                      onClick={() => setConfirming(undefined)}
                    >
                      {t("platform.actions.cancel")}
                    </button>
                    <button
                      type="button"
                      className={
                        action === "delete"
                          ? styles.dangerButton
                          : styles.primaryButton
                      }
                      disabled={busy}
                      onClick={() => void act(release, action)}
                    >
                      {t(`operator.releases.${action}`)}
                    </button>
                  </InlineConfirmation>
                </article>
              );
            }
            return (
              <article key={release.id}>
                <span className={tools.text}>
                  <b>
                    <bdi dir="ltr">{number}</bdi> ·{" "}
                    <bdi>{release.title[locale]}</bdi>
                  </b>
                  <small>
                    <time dateTime={release.releasedOn}>
                      {formatDateTime(
                        `${release.releasedOn}T00:00:00Z`,
                        locale,
                        { dateStyle: "medium", timeZone: "UTC" },
                      )}
                    </time>
                  </small>
                </span>
                <span className={tools.end}>
                  <Tag filled hue={published ? "teal" : "gray"}>
                    {t(`operator.releases.state.${release.state}`)}
                  </Tag>
                  {canManage ? (
                    <>
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        disabled={busy || Boolean(draft)}
                        aria-label={t("operator.releases.editLabel", {
                          number,
                        })}
                        onClick={() => edit(draftOf(release))}
                      >
                        {t("operator.releases.edit")}
                      </button>
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        disabled={busy || Boolean(draft)}
                        aria-label={t(`operator.releases.${toggle}Label`, {
                          number,
                        })}
                        onClick={() =>
                          setConfirming({ id: release.id, action: toggle })
                        }
                      >
                        {t(`operator.releases.${toggle}`)}
                      </button>
                      {published ? null : (
                        <button
                          type="button"
                          className={`${styles.secondaryButton} ${styles.dangerAction}`}
                          disabled={busy || Boolean(draft)}
                          aria-label={t("operator.releases.deleteLabel", {
                            number,
                          })}
                          onClick={() =>
                            setConfirming({ id: release.id, action: "delete" })
                          }
                        >
                          {t("operator.releases.delete")}
                        </button>
                      )}
                    </>
                  ) : null}
                </span>
              </article>
            );
          })}
        </div>
        {releases && !releases.items.length && !draft ? (
          <EmptyNote icon="bell" title={t("operator.releases.empty")} />
        ) : null}
        {failed.releases ? (
          <Retry
            text={t("operator.releases.loadFailed")}
            busy={busy}
            retry={() => void run(() => loadReleases())}
          />
        ) : null}
        {!failed.releases && releases?.nextCursor ? (
          <div className={styles.pagination}>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={busy}
              onClick={() => void run(() => loadReleases(true))}
            >
              {t("operator.releases.more")}
            </button>
          </div>
        ) : null}
      </section>

      <section
        className={styles.panel}
        aria-labelledby="installed-versions-title"
      >
        <div className={styles.panelHeader}>
          <div>
            <h2 id="installed-versions-title">
              {t("operator.versions.title")}
            </h2>
            {versions ? (
              <p>
                {t("operator.versions.build")}:{" "}
                {versions.revision ? (
                  <code dir="ltr">{versions.revision.slice(0, 12)}</code>
                ) : (
                  t("operator.versions.buildUnknown")
                )}
              </p>
            ) : null}
          </div>
        </div>
        {!versions && busy ? (
          <p className={tools.loading} role="status">
            {t("operator.releases.loading")}
          </p>
        ) : null}
        {versions?.items.length ? (
          <ScrollRegion
            className={styles.tableScroll}
            aria-label={t("operator.versions.title")}
          >
            <table>
              <thead>
                <tr>
                  <th scope="col">{t("operator.versions.workspace")}</th>
                  <th scope="col">{t("operator.versions.helpDesk")}</th>
                  <th scope="col">{t("operator.versions.addOn")}</th>
                </tr>
              </thead>
              <tbody>
                {versions.items.map((row) => (
                  <tr key={row.tenantId}>
                    <td>
                      <bdi>{row.name}</bdi>
                    </td>
                    <td>
                      <span className={tools.cellLabel}>
                        {t("operator.versions.helpDesk")}{" "}
                      </span>
                      {row.helpDesk ? (
                        <bdi dir="ltr">{row.helpDesk}</bdi>
                      ) : (
                        t("operator.versions.buildUnknown")
                      )}
                    </td>
                    <td>
                      <span className={tools.cellLabel}>
                        {t("operator.versions.addOn")}{" "}
                      </span>
                      {row.addOn ? (
                        <bdi dir="ltr">{row.addOn}</bdi>
                      ) : (
                        t("operator.versions.buildUnknown")
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
        ) : null}
        {versions && !versions.items.length ? (
          <EmptyNote icon="box" title={t("operator.versions.empty")} />
        ) : null}
        {failed.versions ? (
          <Retry
            text={t("operator.versions.loadFailed")}
            busy={busy}
            retry={() => void run(() => loadVersions())}
          />
        ) : null}
        {!failed.versions && versions?.nextCursor ? (
          <div className={styles.pagination}>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={busy}
              onClick={() => void run(() => loadVersions(true))}
            >
              {t("operator.releases.more")}
            </button>
          </div>
        ) : null}
      </section>
    </>
  );
}

function Retry({
  text,
  busy,
  retry,
}: {
  text: string;
  busy: boolean;
  retry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.pagination} role="alert">
      <span>{text}</span>
      <button
        type="button"
        className={styles.secondaryButton}
        disabled={busy}
        onClick={retry}
      >
        {t("platform.error.retry")}
      </button>
    </div>
  );
}
