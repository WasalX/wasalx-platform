"use client";

import { useReducer, useSyncExternalStore } from "react";
import { can, type TenantRole } from "../../../lib/tenant-permissions.ts";
import { Segmented } from "../../design-system/kit";
import { useI18n } from "../../I18nProvider";
import {
  readUrlEnumParam,
  readWindowSearch,
  syncUrlViewParams,
} from "../../url-view-state";
import { ApiKeys } from "./ApiKeys";
import { ApiReference } from "./ApiReference";
import { Webhooks } from "./Webhooks";
import setup from "../ConversationSetup.module.css";

const AREAS = ["keys", "webhooks", "reference"] as const;
type Area = (typeof AREAS)[number];
const areaInAddress = () =>
  readUrlEnumParam(readWindowSearch(), "filter", AREAS, "keys");
const firstArea = (): Area => "keys";
const subscribe = (changed: () => void) => {
  window.addEventListener("popstate", changed);
  return () => window.removeEventListener("popstate", changed);
};

export function Developer({
  mutationHeaders,
  role,
}: {
  mutationHeaders: Record<string, string>;
  role: TenantRole;
}) {
  const { t } = useI18n();
  const area = useSyncExternalStore(subscribe, areaInAddress, firstArea);
  // The address holds the choice; writing it does not announce itself.
  const [, readAddress] = useReducer((count: number) => count + 1, 0);
  const manage = can(role, "developer:write");
  return (
    <div className={setup.screen}>
      <Segmented
        label={t("shell.settings.developer")}
        onChange={(next) => {
          syncUrlViewParams(
            { filter: next === "keys" ? null : next },
            "settings",
            "push",
          );
          readAddress();
        }}
        options={AREAS.map((value) => ({
          label: t(`developer.area.${value}`),
          value,
        }))}
        value={area}
      />
      {area === "keys" ? (
        <ApiKeys
          manage={manage}
          mutationHeaders={mutationHeaders}
          role={role}
        />
      ) : area === "webhooks" ? (
        <Webhooks manage={manage} mutationHeaders={mutationHeaders} />
      ) : (
        <ApiReference />
      )}
    </div>
  );
}
