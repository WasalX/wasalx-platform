"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  platformFailureStatus,
  platformRequest,
} from "../../lib/platform-client";
import { useI18n } from "../I18nProvider";
import type { WorkspaceClosure } from "./platform-types";

type Operator = { csrfToken: string };
export type WorkspaceClosing = ReturnType<typeof useWorkspaceClosing>;

/** The closing of one open workspace. Each read is audited, so it is read on opening and after a change. */
export function useWorkspaceClosing(
  operator: Operator,
  tenantId: string | undefined,
  changed: () => Promise<void>,
) {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<{
    tenantId: string;
    closure?: WorkspaceClosure | null;
  }>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const request = useRef<{ body: string; key: string } | null>(null);
  const { csrfToken } = operator;

  const load = useCallback(
    async (id: string, signal?: AbortSignal) => {
      try {
        const { closure } = await platformRequest<{
          closure: WorkspaceClosure | null;
        }>({ csrfToken }, `tenants/${id}/closure`, { signal });
        if (!signal?.aborted) setLoaded({ tenantId: id, closure });
      } catch {
        if (!signal?.aborted) setLoaded({ tenantId: id });
      }
    },
    [csrfToken],
  );

  useEffect(() => {
    if (!tenantId) return;
    const controller = new AbortController();
    void Promise.resolve().then(() => {
      setFeedback(undefined);
      return load(tenantId, controller.signal);
    });
    return () => controller.abort();
  }, [load, tenantId]);

  async function send(
    action: "" | "/cancel" | "/retry",
    body: Record<string, unknown>,
  ) {
    if (!tenantId || busy) return false;
    const text = JSON.stringify([tenantId, action, body]);
    // An unanswered request is repeated under its first key, so it can never close twice.
    if (request.current?.body !== text)
      request.current = { body: text, key: crypto.randomUUID() };
    setBusy(true);
    setFeedback(undefined);
    try {
      const { closure } = await platformRequest<{ closure: WorkspaceClosure }>(
        operator,
        `tenants/${tenantId}/closure${action}`,
        {
          method: "POST",
          body,
          idempotencyKey: request.current.key,
        },
      );
      request.current = null;
      setLoaded({
        tenantId,
        closure: closure.state === "CANCELLED" ? null : closure,
      });
      setFeedback(
        t(
          action === "/cancel"
            ? "operator.closing.cancelled"
            : action === "/retry"
              ? "operator.closing.retried"
              : "operator.closing.started",
        ),
      );
      await changed().catch(() => undefined);
      return true;
    } catch (failure) {
      const status = platformFailureStatus(failure);
      if (status && status < 500) request.current = null;
      setFeedback(
        t(
          status === 409
            ? "platform.feedback.conflict"
            : status === 400
              ? "operator.closing.rejected"
              : "platform.feedback.failed",
        ),
      );
      if (status === 409) await load(tenantId);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const current =
    tenantId && loaded?.tenantId === tenantId ? loaded : undefined;
  return {
    closure: current?.closure,
    unavailable: Boolean(current) && current?.closure === undefined,
    reload: () => {
      if (tenantId) void load(tenantId);
    },
    busy,
    feedback,
    clearFeedback: () => setFeedback(undefined),
    send,
  };
}
