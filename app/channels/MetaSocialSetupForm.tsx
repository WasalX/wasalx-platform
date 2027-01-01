"use client";

import type {
  MetaSocialMode,
  MetaSocialSetupAvailability,
} from "@wasalx/core/meta-social-setup";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ChannelSetup } from "../../lib/channels-catalog";
import { formatNumber } from "../../lib/i18n/format";
import { arabicSocialSetup } from "../../lib/i18n/messages/ar/meta-social-setup";
import { englishSocialSetup } from "../../lib/i18n/messages/en/meta-social-setup";
import { isMetaSocialId } from "../../packages/core/src/meta-social-setup";
import { StageMessagingConnection } from "../../packages/core/src/messaging-providers";
import { EditorField, EditorForm } from "../EditorForm";
import { useI18n } from "../I18nProvider";
import { SectionHead } from "../design-system/kit";
import {
  Button,
  guardBusyButton,
  StatusBadge,
} from "../design-system/primitives";
import {
  createMetaSocialAttempt,
  type StartMetaSocialOAuth,
  type MetaSocialSnapshot,
} from "./meta-social-attempt";
import {
  availableModes,
  nameLimit,
  needsPage,
  setupInput,
  type MetaSocialSetupInput,
} from "./meta-social-form";
import styles from "./MetaSocialSetupForm.module.css";

export type { MetaSocialSetupInput, StartMetaSocialOAuth };

/** Keep this renderer stable across collapse and catalog reloads. Replace and
 * discard it when the session, authority revision, modes or handoff change. */
export function createMetaSocialRenderer(
  ...args: Parameters<typeof createMetaSocialAttempt>
): ChannelSetup["render"] {
  const session = createMetaSocialAttempt(...args);
  if (!session) return () => null;

  // Each factory owns a distinct editor type so replacing a renderer also
  // clears unsaved fields, even when the provider hasn't changed.
  const PortalSetup = (context: Parameters<ChannelSetup["render"]>[0]) => {
    const mount = useRef({ ...context });
    useLayoutEffect(() => {
      mount.current.onChanged = context.onChanged;
    }, [context.onChanged]);
    useLayoutEffect(() => session.mount(mount.current), []);
    const snapshot = useSyncExternalStore(
      session.subscribe,
      session.getSnapshot,
      session.getSnapshot,
    );
    if (!session.matches(context)) return null;
    return (
      <Setup
        modes={session.modes}
        snapshot={snapshot}
        onSubmit={(input) => session.submit(mount.current, input)}
      />
    );
  };

  return function render(context) {
    return session.matches(context) ? <PortalSetup {...context} /> : null;
  };
}

type Submit = (input: MetaSocialSetupInput) => Promise<void>;

export type MetaSocialSetupProps = {
  provider: MetaSocialMode["provider"];
  availability?: MetaSocialSetupAvailability;
  onSubmit?: Submit;
};

// Mount per workspace. The parent supplies authorized modes and owns the handoff.
export function MetaSocialSetupForm({
  provider,
  availability,
  onSubmit,
}: MetaSocialSetupProps) {
  const modes = availableModes(provider, availability);
  if (!modes.length || typeof onSubmit !== "function") return null;
  // Invalidate all fields and late completions when authorization changes.
  return (
    <Setup key={JSON.stringify(modes)} modes={modes} onSubmit={onSubmit} />
  );
}

function Setup({
  modes,
  onSubmit,
  snapshot,
}: {
  snapshot?: MetaSocialSnapshot;
  modes: MetaSocialMode[];
  onSubmit: Submit;
}) {
  const { locale, t } = useI18n();
  const labels = locale === "ar" ? arabicSocialSetup : englishSocialSetup;
  const heading = useId();
  const selection = snapshot?.input?.selection;
  const [mode, setMode] = useState(
    modes.find((item) => item.authMode === selection?.authMode) ?? modes[0],
  );
  const [name, setName] = useState(snapshot?.input?.name ?? "");
  const [accountId, setAccountId] = useState(selection?.accountId ?? "");
  const [pageId, setPageId] = useState(
    selection && "pageId" in selection ? selection.pageId : "",
  );
  const [status, setStatus] = useState<"idle" | "busy" | "failed" | "accepted">(
    "idle",
  );
  const locked = useRef(false);
  const phase = snapshot && snapshot.phase !== "idle" ? snapshot.phase : status;
  const busy = phase === "busy";
  const accepted = phase === "accepted";
  const uncertain = phase === "uncertain";
  const readOnly = busy || (!!snapshot && snapshot.phase !== "idle");
  const result = (
    <div role="status" aria-atomic="true">
      {uncertain && (
        <span className="field-error">
          {t("tenant.connection.accountPreview.recover")}
        </span>
      )}
      {(phase === "failed" || phase === "retry") && (
        <span className="field-error">{labels.failed}</span>
      )}
      {accepted && <StatusBadge tone="success">{labels.accepted}</StatusBadge>}
    </div>
  );
  // On reopening a terminal attempt there is no saved draft to redisplay.
  if (snapshot && !name && (accepted || uncertain)) return result;
  const instagram = mode.provider === "instagram";
  const max = nameLimit == null ? undefined : formatNumber(nameLimit, locale);
  const nameError = !name.trim()
    ? t("tenant.setup.fieldErrors.nameRequired")
    : max && nameLimit != null && name.length > nameLimit
      ? t("tenant.setup.fieldErrors.nameTooLong", { max })
      : name !== name.trim()
        ? t("automation.fields.trim")
        : !StageMessagingConnection.shape.name.safeParse(name).success
          ? labels.invalidName
          : null;

  function edit() {
    if (readOnly) return;
    locked.current = false;
    setStatus("idle");
  }

  async function submit() {
    if (locked.current || busy || accepted || uncertain) return;
    const input = setupInput(mode, name, accountId, pageId);
    if (!input) return;
    locked.current = true;
    setStatus("busy");
    try {
      await onSubmit(input);
      locked.current = !snapshot;
      setStatus(snapshot ? "idle" : "accepted");
    } catch {
      locked.current = false;
      setStatus("failed");
    }
  }

  function idField(
    label: string,
    value: string,
    setValue: (value: string) => void,
  ) {
    return (
      <EditorField
        label={label}
        problem={value && !isMetaSocialId(value) ? labels.invalidId : null}
      >
        <input
          required
          dir="ltr"
          inputMode="numeric"
          readOnly={readOnly}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
      </EditorField>
    );
  }

  return (
    <div className={styles.setup}>
      <SectionHead id={heading} title={labels[mode.provider]} />
      {modes.length > 1 ? (
        <label>
          {labels.method}
          <select
            value={mode.authMode}
            disabled={readOnly}
            onChange={(event) => {
              const next = modes.find(
                (option) => option.authMode === event.target.value,
              );
              if (!next || next === mode) return;
              edit();
              setMode(next);
              setAccountId("");
              setPageId("");
            }}
          >
            {modes.map(({ authMode }) => (
              <option value={authMode} key={authMode}>
                {labels[authMode]}
              </option>
            ))}
          </select>
        </label>
      ) : instagram ? (
        <span className={styles.method}>{labels[mode.authMode]}</span>
      ) : null}
      <EditorForm
        key={mode.authMode}
        autoComplete="off"
        aria-labelledby={heading}
        onChange={edit}
        onSubmit={submit}
      >
        <EditorField
          label={labels.name}
          problem={nameError}
          help={max ? t("tenant.setup.name.help", { max }) : undefined}
        >
          <input
            required
            dir="auto"
            readOnly={readOnly}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
        </EditorField>
        <div className={styles.ids}>
          {idField(
            instagram ? labels.account : labels.page,
            accountId,
            setAccountId,
          )}
          {needsPage(mode) && idField(labels.page, pageId, setPageId)}
        </div>
        <div className="wx-card-actions">
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            aria-disabled={accepted || uncertain}
            onClickCapture={guardBusyButton}
          >
            {labels.submit}
          </Button>
          {result}
        </div>
      </EditorForm>
    </div>
  );
}
