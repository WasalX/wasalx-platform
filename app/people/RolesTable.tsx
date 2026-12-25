"use client";
import { tenantRoles } from "../../lib/tenant-permissions.ts";
import { Card } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import {
  capabilityLevel,
  ROLE_CAPABILITIES,
  type CapabilityLevel,
} from "./role-capabilities.ts";
import styles from "./People.module.css";

function Level({ level }: { level: CapabilityLevel }) {
  const { t } = useI18n();
  if (level === "view")
    return <span className={styles.viewOnly}>{t("people.roles.view")}</span>;
  return (
    <span className={level === "full" ? styles.allowed : styles.viewOnly}>
      {level === "full" ? (
        <MarketingIcon name="check" />
      ) : (
        <span aria-hidden="true">–</span>
      )}
      <span className="sr-only">
        {t(level === "full" ? "people.roles.yes" : "people.roles.no")}
      </span>
    </span>
  );
}

export function RolesTable() {
  const { t } = useI18n();
  return (
    <section aria-labelledby="people-roles-title" className={styles.subview}>
      <h2 className={styles.subviewTitle} id="people-roles-title">
        {t("people.roles.title")}
      </h2>
      <Card as="div" className={styles.rolesWide} flush>
        <table className={styles.roles}>
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">{t("people.roles.capability")}</span>
              </th>
              {tenantRoles.map((role) => (
                <th key={role} scope="col">
                  {t(`tenant.role.${role}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROLE_CAPABILITIES.map((capability) => (
              <tr key={capability.id}>
                <th scope="row">{t(`people.roles.can.${capability.id}`)}</th>
                {tenantRoles.map((role) => (
                  <td key={role}>
                    <Level level={capabilityLevel(role, capability)} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <div className={styles.rolesNarrow}>
        {tenantRoles.map((role) => (
          <Card aria-labelledby={`people-role-${role}`} key={role}>
            <h3 className={styles.cardTitle} id={`people-role-${role}`}>
              {t(`tenant.role.${role}`)}
            </h3>
            <dl className={styles.facts}>
              {ROLE_CAPABILITIES.map((capability) => (
                <div key={capability.id}>
                  <dt>{t(`people.roles.can.${capability.id}`)}</dt>
                  <dd>
                    <Level level={capabilityLevel(role, capability)} />
                  </dd>
                </div>
              ))}
            </dl>
          </Card>
        ))}
      </div>
    </section>
  );
}
