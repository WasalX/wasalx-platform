"use client";
import { Fragment } from "react";
import { formatList } from "../../lib/i18n/format.ts";
import {
  can,
  tenantRoles,
  type Permission,
} from "../../lib/tenant-permissions.ts";
import { Card } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { PageActions } from "../PageActions";
import { permissionsByArea } from "./permission-areas.ts";
import styles from "./People.module.css";

function Allowed({ yes }: { yes: boolean }) {
  const { t } = useI18n();
  return (
    <span className={yes ? styles.allowed : styles.viewOnly}>
      {yes ? <MarketingIcon name="check" /> : <span aria-hidden="true">–</span>}
      <span className="sr-only">
        {t(yes ? "people.roles.yes" : "people.roles.no")}
      </span>
    </span>
  );
}

/** What each role can do, read from the same list the server checks. Roles are fixed, so nothing is edited here. */
export function RolesTable({
  onChangeRole,
}: {
  /** Opens People; absent for somebody who cannot change a role there. */
  onChangeRole?: () => void;
}) {
  const { locale, t } = useI18n();
  const areas = permissionsByArea();
  const who = (permission: Permission) => {
    const roles = tenantRoles.filter((role) => can(role, permission));
    return roles.length === tenantRoles.length
      ? t("people.roles.everyone")
      : formatList(
          roles.map((role) => t(`tenant.role.${role}`)),
          locale,
        );
  };
  return (
    <div className={styles.subview}>
      {onChangeRole ? (
        <PageActions>
          <Button onClick={onChangeRole}>{t("people.roles.change")}</Button>
        </PageActions>
      ) : null}
      <Card as="div" className={styles.rolesWide} flush>
        <table className={styles.roles}>
          <caption className="sr-only">{t("shell.settings.roles")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("people.roles.capability")}</th>
              {tenantRoles.map((role) => (
                <th key={role} scope="col">
                  {t(`tenant.role.${role}`)}
                </th>
              ))}
            </tr>
          </thead>
          {areas.map(({ area, permissions }) => (
            <tbody key={area}>
              <tr className={styles.rolesArea}>
                <th colSpan={tenantRoles.length + 1} scope="rowgroup">
                  {t(`people.roles.area.${area}`)}
                </th>
              </tr>
              {permissions.map((permission) => (
                <tr key={permission}>
                  <th scope="row">{t(`people.roles.may.${permission}`)}</th>
                  {tenantRoles.map((role) => (
                    <td key={role}>
                      <Allowed yes={can(role, permission)} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </Card>
      {/* Five columns do not fit on a phone, so each line names its roles instead. */}
      <div className={styles.rolesNarrow}>
        {areas.map(({ area, permissions }) => (
          <Card aria-labelledby={`roles-area-${area}`} key={area}>
            <h2 className={styles.cardTitle} id={`roles-area-${area}`}>
              {t(`people.roles.area.${area}`)}
            </h2>
            <dl className={styles.rolesList}>
              {permissions.map((permission) => (
                <Fragment key={permission}>
                  <dt>{t(`people.roles.may.${permission}`)}</dt>
                  <dd>{who(permission)}</dd>
                </Fragment>
              ))}
            </dl>
          </Card>
        ))}
      </div>
    </div>
  );
}
