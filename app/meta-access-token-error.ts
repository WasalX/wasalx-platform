import { formatNumber } from "../lib/i18n/format.ts";
import {
  META_ACCESS_TOKEN_LENGTH,
  metaAccessTokenProblem,
} from "../packages/core/src/operator-field-rules.ts";
import type { TenantTranslator } from "./tenant-ui";

// One catalogue sentence per answer of the control API's own token rule, for Connect number and token replacement.
export function metaAccessTokenError(
  token: string,
  t: TenantTranslator,
  locale: Parameters<typeof formatNumber>[1],
) {
  const problem = metaAccessTokenProblem(token);
  return problem === "required"
    ? t("tenant.setup.fieldErrors.tokenRequired")
    : problem === "short"
      ? t("tenant.setup.fieldErrors.tokenShort")
      : problem === "long"
        ? t("common.forms.tooLong", {
            max: formatNumber(META_ACCESS_TOKEN_LENGTH.max, locale),
          })
        : problem === "control"
          ? t("common.forms.controlCharacters")
          : null;
}
