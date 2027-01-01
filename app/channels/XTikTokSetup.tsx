"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  CAPABILITY_ICONS,
  channelText,
  type ChannelSetup,
} from "../../lib/channels-catalog";
import { formatDateTime, formatNumber } from "../../lib/i18n/format";
import { arabicXTikTokSetup } from "../../lib/i18n/messages/ar/x-tiktok-setup";
import { englishXTikTokSetup } from "../../lib/i18n/messages/en/x-tiktok-setup";
import { interpolateMessage } from "../../lib/i18n/translate";
import { uiErrorMessage } from "../../lib/ui-error";
import { MessagingStageReceipt } from "../../packages/core/src/messaging-providers";
import { EditorField, EditorForm } from "../EditorForm";
import { focusResult, usePreserveSectionFocus } from "../ModalDialog";
import { useI18n } from "../I18nProvider";
import { SectionHead, Tag } from "../design-system/kit";
import { Button, StatusBadge } from "../design-system/primitives";
import {
  createXTikTokStage,
  currentAccess,
  nameLimit,
  stageInput,
  tiktokReasons,
  writeFailure,
  xReasons,
  type XTikTokAccess,
  type XTikTokSetupProps,
} from "./x-tiktok-setup";
import styles from "./XTikTokSetup.module.css";

export type {
  XTikTokAccess,
  XTikTokSetupProps,
  XTikTokStageInput,
} from "./x-tiktok-setup";

function useLabels() {
  const { locale } = useI18n();
  return locale === "ar" ? arabicXTikTokSetup : englishXTikTokSetup;
}

type Health = Extract<XTikTokAccess, { phase: "verified" | "blocked" }>;

function Diagnostics({ access }: { access: Health }) {
  const m = useLabels();
  const { locale } = useI18n();
  const label = channelText[locale];
  const caps = access.phase === "verified" ? access.capabilities : null;
  const rate = access.provider === "x" ? access.rate : undefined;
  const reset = rate?.["x-rate-limit-reset"];
  const time = reset && formatDateTime(reset * 1000, locale);
  function metric(template: string, count?: number) {
    return (
      count != null && (
        <span>
          {interpolateMessage(template, { count: formatNumber(count, locale) })}
        </span>
      )
    );
  }
  return (
    <>
      {caps && (
        <div className={styles.tags}>
          {(
            ["text", "direct", "media", "templates", "interactive"] as const
          ).map((key) => {
            const enabled =
              key === "interactive" ? caps.choices !== "NONE" : caps[key];
            return (
              enabled && (
                <Tag key={key} icon={CAPABILITY_ICONS[key]}>
                  {label(`channels.catalog.capability.${key}`)}
                </Tag>
              )
            );
          })}
          {caps.publicComments && <Tag icon="at">{m.mentions}</Tag>}
          {caps.publicCommentReplies && <Tag icon="send">{m.replies}</Tag>}
        </div>
      )}
      {access.phase === "blocked" ? (
        <span>
          {
            m[
              access.provider === "x"
                ? xReasons[access.reason]
                : tiktokReasons[access.reason]
            ]
          }
        </span>
      ) : (
        <div className={styles.facts}>
          <span>{access.provider === "x" ? m.metered : m.eligible}</span>
          {caps?.userInitiatedOnly && <span>{m.customerFirst}</span>}
        </div>
      )}
      {rate && (
        <div className={styles.facts}>
          {metric(m.remaining, rate["x-rate-limit-remaining"])}
          {metric(m.limit, rate["x-rate-limit-limit"])}
          {metric(m.delay, rate["retry-after"])}
          {!!time && <span>{interpolateMessage(m.reset, { time })}</span>}
        </div>
      )}
    </>
  );
}

/** Create once per server authority revision, outside the collapsible editor. */
export function createXTikTokRenderer(
  authority: ChannelSetup["authority"],
  mutationHeaders: Record<string, string>,
): ChannelSetup["render"] {
  const session = createXTikTokStage(authority, mutationHeaders);
  return function renderXTikTok(context) {
    return session?.matches(context) ? (
      <CatalogSetup
        key={JSON.stringify(session.binding)}
        session={session}
        context={context}
      />
    ) : null;
  };
}

function CatalogSetup({
  session,
  context,
}: {
  session: NonNullable<ReturnType<typeof createXTikTokStage>>;
  context: Parameters<ChannelSetup["render"]>[0];
}) {
  const [state, setState] = useState(session.read);
  useLayoutEffect(() => session.mount(context, setState), [session, context]);
  const { workspaceKey, provider } = session.binding;
  return (
    <XTikTokSetup
      workspaceKey={workspaceKey}
      provider={provider}
      access={{
        ...session.binding,
        phase: state === "saving" ? "available" : state,
      }}
      staging={state === "saving"}
      onStage={session.stage}
    />
  );
}

export function XTikTokSetup(props: XTikTokSetupProps) {
  const access = currentAccess(props);
  const shell = useRef<HTMLElement>(null);
  const heading = useId();
  usePreserveSectionFocus(shell);
  // A new authority snapshot drops drafts, locks and late async completions.
  const key = JSON.stringify([
    props.workspaceKey,
    props.provider,
    access?.revision,
    access?.phase,
  ]);
  return (
    <section ref={shell} className={styles.setup} aria-labelledby={heading}>
      <Setup key={key} {...props} snapshot={access} heading={heading} />
    </section>
  );
}

type Result = ReturnType<typeof writeFailure> | "pending";
function Setup({
  provider,
  access,
  snapshot,
  heading,
  staging,
  onStage,
  onAuthorize,
  onRefresh,
}: XTikTokSetupProps & {
  snapshot: XTikTokAccess | null;
  heading: string;
}) {
  const m = useLabels();
  const { t, locale } = useI18n();
  const feedback = useRef<HTMLDivElement>(null);
  const locked = useRef(false);
  const [working, setWorking] = useState(false);
  const busy = working || staging === true;
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [result, setResult] = useState<Result>();
  const [name, setName] = useState("");
  const retryable =
    result === "VALIDATION_ERROR" ||
    result === "PLAN_LIMIT_REACHED" ||
    result === "RATE_LIMITED";
  const phase =
    (!retryable && result) ||
    snapshot?.phase ||
    (access == null ? "preview" : "stale");
  const stage = phase === "available" && typeof onStage === "function";
  const authorize = phase === "authorize" && typeof onAuthorize === "function";
  const refresh =
    phase !== "preview" &&
    !stage &&
    !authorize &&
    typeof onRefresh === "function";
  const label = channelText[locale](
    provider === "x"
      ? "channels.type.X"
      : "channels.catalog.entry.tiktokBusiness",
  );
  const max = nameLimit == null ? undefined : formatNumber(nameLimit, locale);
  const input = stageInput(provider, name);
  const problem =
    !name.trim() || name !== name.trim()
      ? null
      : nameLimit != null && name.length > nameLimit && max
        ? t("tenant.setup.fieldErrors.nameTooLong", { max })
        : !input
          ? m.invalidName
          : null;
  const needsHelp =
    phase === "mfa" || phase === "stale" || phase === "uncertain";
  const badge = needsHelp || refreshFailed ? "blocked" : phase;
  const tone =
    badge === "verified"
      ? "success"
      : badge === "preview" || badge === "available"
        ? "neutral"
        : "warning";

  useLayoutEffect(() => {
    if (result) focusResult(feedback.current);
  }, [result]);

  async function submit() {
    if (busy || locked.current || !(stage || authorize) || (stage && !input))
      return;
    locked.current = true;
    setWorking(true);
    try {
      if (stage && input) {
        const response = await onStage(input);
        setResult(
          MessagingStageReceipt.safeParse(response).success
            ? "pending"
            : "uncertain",
        );
      } else if (authorize) {
        await onAuthorize();
        setResult("pending");
      }
    } catch (error) {
      const failure = writeFailure(error);
      setResult(failure);
      locked.current =
        failure === "mfa" || failure === "stale" || failure === "uncertain";
    } finally {
      setWorking(false);
    }
  }

  async function check() {
    if (busy || !refresh) return;
    setWorking(true);
    try {
      await onRefresh();
      setRefreshFailed(false);
    } catch (error) {
      const failure = writeFailure(error);
      if (failure === "stale" || failure === "mfa") {
        setRefreshFailed(false);
        setResult(failure);
      } else setRefreshFailed(true);
    } finally {
      setWorking(false);
    }
  }

  return (
    <>
      <div
        role="status"
        aria-atomic="true"
        ref={feedback}
        tabIndex={-1}
        className={styles.status}
      >
        <SectionHead
          id={heading}
          title={label}
          action={<StatusBadge tone={tone}>{m[badge]}</StatusBadge>}
        />
        {needsHelp && <span>{m[phase]}</span>}
        {phase === "pending" && (
          <span>{provider === "x" ? m.checkX : m.approval}</span>
        )}
        {phase === "authorize" && !authorize && <span>{m.grant}</span>}
        {phase === "available" && !stage && (
          <span>{uiErrorMessage(locale, "FORBIDDEN")}</span>
        )}
        {!needsHelp &&
          !refreshFailed &&
          (snapshot?.phase === "verified" || snapshot?.phase === "blocked") && (
            <Diagnostics access={snapshot} />
          )}
        {retryable && (
          <span className="field-error">{uiErrorMessage(locale, result)}</span>
        )}
        {refreshFailed && (
          <span className="field-error">{m.refreshFailed}</span>
        )}
      </div>
      {stage && (
        <EditorForm
          autoComplete="off"
          aria-labelledby={heading}
          onSubmit={submit}
        >
          <EditorField
            label={m.name}
            problem={problem}
            help={max ? t("tenant.setup.name.help", { max }) : undefined}
          >
            <input
              required
              dir="auto"
              readOnly={busy}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                if (retryable) setResult(undefined);
              }}
            />
          </EditorField>
          <div className="wx-card-actions">
            <Button type="submit" variant="primary" loading={busy}>
              {m.submit}
            </Button>
          </div>
        </EditorForm>
      )}
      {(authorize || refresh) && (
        <div className="wx-card-actions">
          <Button
            loading={busy}
            variant={authorize ? "primary" : "secondary"}
            onClick={authorize ? submit : check}
          >
            {authorize ? m.signIn : m.refresh}
          </Button>
        </div>
      )}
    </>
  );
}
