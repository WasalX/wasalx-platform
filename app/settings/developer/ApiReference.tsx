"use client";

import { formatNumber } from "../../../lib/i18n/format.ts";
import {
  API_DEFAULT_PAGE_SIZE,
  API_MAX_PAGE_SIZE,
  API_OPERATIONS,
  API_VERSION,
  API_WRITE_OPERATIONS,
  WEBHOOK_EVENT_TYPES,
} from "../../../packages/core/src/developer-api.ts";
import { Card, SectionHead, Tag } from "../../design-system/kit";
import { useI18n } from "../../I18nProvider";
import { CopyButton } from "./developer-ui";
import setup from "../ConversationSetup.module.css";
import styles from "./Developer.module.css";

const ERRORS = ["400", "401", "403", "429", "5xx"] as const;
const VERIFY = `import { createHmac, timingSafeEqual } from "node:crypto";

function isFromWasalX(secret, headers, rawBody) {
  const id = headers["webhook-id"];
  const time = headers["webhook-timestamp"];
  if (Math.abs(Date.now() / 1000 - Number(time)) > 300) return false;
  const key = Buffer.from(secret.replace("whsec_", ""), "base64");
  const expected = createHmac("sha256", key)
    .update(\`\${id}.\${time}.\${rawBody}\`)
    .digest();
  return headers["webhook-signature"].split(" ").some((part) => {
    const given = Buffer.from(part.replace("v1,", ""), "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}`;

const typeName = (field: (typeof API_OPERATIONS)[number]["fields"][number]) =>
  [String("format" in field ? field.format : field.type)]
    .concat("nullable" in field ? "null" : [])
    .join(" | ");

function Code({ value }: { value: string }) {
  return (
    <div className={styles.example}>
      <pre className={styles.code} dir="ltr">
        {value}
      </pre>
      <div className={setup.actions}>
        <CopyButton value={value} />
      </div>
    </div>
  );
}

/** Drawn from the same list the service and the OpenAPI file use. */
export function ApiReference() {
  const { locale, t } = useI18n();
  // Only the browser opens this tab, so the address is always known.
  const { origin } = window.location;
  return (
    <div className={styles.reference}>
      <Card aria-labelledby="api-start">
        <SectionHead
          action={
            <a
              className={`wx-button ${styles.download}`}
              download
              href="/api/v1/openapi.json"
            >
              {t("developer.api.openapi")}
            </a>
          }
          id="api-start"
          title={t("developer.api.start")}
        />
        <p className={styles.text}>
          {t("developer.api.startBody")}{" "}
          {t("developer.api.version", { version: API_VERSION })}
        </p>
        <Code
          value={`curl "${origin}${API_OPERATIONS[0].path}" \\\n  -H "Authorization: Bearer YOUR_API_KEY"`}
        />
        <p className={styles.text}>
          {t("developer.api.paging", {
            limit: formatNumber(API_DEFAULT_PAGE_SIZE, locale),
            maximum: formatNumber(API_MAX_PAGE_SIZE, locale),
          })}
        </p>
      </Card>
      <Card aria-labelledby="api-requests">
        <SectionHead id="api-requests" title={t("developer.api.requests")} />
        {API_OPERATIONS.map((operation) => (
          <details className={styles.operation} key={operation.id}>
            <summary>
              <span>{t(`developer.api.operation.${operation.id}`)}</span>
              <code dir="ltr">GET {operation.path}</code>
            </summary>
            <p className={styles.permission}>
              {t("developer.api.permission")}{" "}
              <Tag icon="key">{operation.scope}</Tag>
            </p>
            <div
              aria-label={t("developer.api.fields")}
              className={styles.tableWrap}
              role="region"
              tabIndex={0}
            >
              <table className={styles.table} dir="ltr">
                <thead>
                  <tr>
                    <th scope="col">{t("developer.api.field")}</th>
                    <th scope="col">{t("developer.api.type")}</th>
                    <th scope="col">{t("developer.api.values")}</th>
                  </tr>
                </thead>
                <tbody>
                  {operation.fields.map((field) => (
                    <tr key={field.name}>
                      <th scope="row">
                        <code>{field.name}</code>
                      </th>
                      <td>
                        <code>{typeName(field)}</code>
                      </td>
                      <td>
                        <code>
                          {"values" in field ? field.values.join(", ") : ""}
                        </code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        ))}
      </Card>
      <Card aria-labelledby="api-writes">
        <SectionHead id="api-writes" title={t("developer.api.writes")} />
        {API_WRITE_OPERATIONS.map((operation) => (
          <details className={styles.operation} key={operation.id}>
            <summary>
              <span>{t(`developer.api.operation.${operation.id}`)}</span>
              <code dir="ltr">
                {operation.method.toUpperCase()} {operation.path}
              </code>
            </summary>
            <p className={styles.permission}>
              {t("developer.api.permission")}{" "}
              <Tag icon="key">{operation.scope}</Tag>
            </p>
            <p className={styles.text}>{t("developer.api.idempotency")}</p>
          </details>
        ))}
      </Card>
      <Card aria-labelledby="api-webhooks">
        <SectionHead id="api-webhooks" title={t("developer.api.webhooks")} />
        <p className={styles.text}>{t("developer.api.webhooksBody")}</p>
        <ul className={styles.events}>
          {WEBHOOK_EVENT_TYPES.map((type) => (
            <li key={type}>
              <span>{t(`developer.event.${type}`)}</span>
              <code dir="ltr">{type}</code>
            </li>
          ))}
        </ul>
        <h3 className={styles.subhead}>{t("developer.api.verify")}</h3>
        <p className={styles.text}>{t("developer.api.verifyBody")}</p>
        <Code value={VERIFY} />
      </Card>
      <Card aria-labelledby="api-errors">
        <SectionHead id="api-errors" title={t("developer.api.errors")} />
        <dl className={styles.errors}>
          {ERRORS.map((status) => (
            <div key={status}>
              <dt>
                <code dir="ltr">{status}</code>
              </dt>
              <dd>{t(`developer.api.error.${status}`)}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </div>
  );
}
