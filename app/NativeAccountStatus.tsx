"use client";
import type { NativeAccountObservation } from "../lib/control-plane-data";
import { nativeAccountObservationState } from "../lib/native-account-observation";
import { formatDateTime } from "../lib/i18n/format";
import { useI18n } from "./I18nProvider";

// A badge paired with this note takes the same tone (DESIGN.md Status badge); verified access keeps the badge's own tone.
export const nativeAccountTone: Record<
  NativeAccountObservation["state"],
  "warning" | "danger" | undefined
> = {
  VERIFIED: undefined,
  UNVERIFIED: "warning",
  DRIFT: "danger",
  UNAVAILABLE: "danger",
};

export function nativeAccountStatusState(
  observation?: NativeAccountObservation,
  expected?: { revision: string | number; nativeUserId: string | null },
  unavailable = false,
) {
  return unavailable
    ? "UNAVAILABLE"
    : nativeAccountObservationState(observation, expected);
}

export function NativeAccountStatus({
  observation,
  expected,
  unavailable = false,
}: {
  observation?: NativeAccountObservation;
  expected?: { revision: string | number; nativeUserId: string | null };
  unavailable?: boolean;
}) {
  const { locale, t } = useI18n();
  const state = nativeAccountStatusState(observation, expected, unavailable);
  const tone = nativeAccountTone[state];
  return (
    <small
      className={tone ? `${tone}-text` : "team-protected"}
      data-native-observation={state}
    >
      <span>
        {tone ? <span aria-hidden="true">! </span> : null}
        {t(`tenant.workspaceAccess.observation.${state}`)}
      </span>
      {(state === "VERIFIED" || state === "DRIFT") && observation?.checkedAt ? (
        <>
          <br />
          <time dateTime={observation.checkedAt}>
            {t("tenant.workspaceAccess.observation.checked", {
              time: formatDateTime(observation.checkedAt, locale),
            })}
          </time>
        </>
      ) : null}
    </small>
  );
}
