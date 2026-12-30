"use client";

import { useEffect, useState } from "react";
import { Card, Tag } from "./design-system/kit";
import { useI18n } from "./I18nProvider";
import styles from "./WorkspaceHealth.module.css";

type TenantHealth = {
  status?: string;
  connections?: { total?: number; working?: number; action_required?: number };
  deliveries?: {
    success_rate?: number | null;
    queue_age_seconds?: number;
    attention?: number;
  };
  inbox?: { queue_age_seconds?: number };
  zammad?: { state?: string | null; stale?: boolean };
};

export function WorkspaceHealth({ initial }: { initial?: TenantHealth }) {
  const { t } = useI18n();
  const [health, setHealth] = useState<TenantHealth | undefined>(initial);
  const [platform, setPlatform] = useState<string>("unknown");
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      fetch("/api/health", {
        cache: "no-store",
        signal: controller.signal,
      }).then((response) => response.json() as Promise<{ status?: string }>),
      fetch("/api/tenant-health", {
        cache: "no-store",
        signal: controller.signal,
      }).then((response) => response.json() as Promise<TenantHealth>),
    ])
      .then(([platformHealth, tenantHealth]) => {
        if (!controller.signal.aborted) {
          setPlatform(platformHealth.status ?? "unknown");
          setHealth(tenantHealth);
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  const state =
    health?.status === "operational" && platform !== "failed"
      ? "operational"
      : "degraded";
  return (
    <Card
      as="section"
      className={styles.panel}
      aria-labelledby="workspace-health-title"
    >
      <header>
        <h2 id="workspace-health-title">{t("operator.workspace.health")}</h2>
        <Tag filled hue={state === "operational" ? "teal" : "amber"}>
          {state === "operational" ? t("platform.states.healthy") : t("operator.workspace.attention")}
        </Tag>
      </header>
      <dl>
        <div>
          <dt>{t("platform.support.connections")}</dt>
          <dd>
            {health?.connections?.working == null ||
            health?.connections?.total == null
              ? "—"
              : `${health.connections.working}/${health.connections.total}`}
          </dd>
        </div>
        <div>
          <dt>{t("platform.support.deliveries")}</dt>
          <dd>
            {health?.deliveries?.success_rate == null
              ? "—"
              : `${health.deliveries.success_rate}%`}
          </dd>
        </div>
        <div>
          <dt>{t("platform.support.deliveries")}</dt>
          <dd>
            {health?.deliveries?.queue_age_seconds == null
              ? "—"
              : `${health.deliveries.queue_age_seconds}s`}
          </dd>
        </div>
        <div>
          <dt>{t("platform.support.inboundEvents")}</dt>
          <dd>
            {health?.inbox?.queue_age_seconds == null
              ? "—"
              : `${health.inbox.queue_age_seconds}s`}
          </dd>
        </div>
        <div>
          <dt>{t("operator.versions.helpDesk")}</dt>
          <dd>{health?.zammad?.state ?? "—"}</dd>
        </div>
      </dl>
    </Card>
  );
}
