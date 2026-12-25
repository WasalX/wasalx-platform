"use client";

import { useState, type ReactNode } from "react";
import { clientRoutingQueueWarnings } from "../../lib/client-routing-availability";
import { formatInitials, formatNumber } from "../../lib/i18n/format";
import type { ClientRoutingDefinition } from "../../packages/core/src/client-routing";
import { Avatar, hueFor, IconTile, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon, type IconName } from "../MarketingIcon";
import { WideTable } from "../tenant-ui";
import {
  breakAtSeparators,
  groupLabel,
  matcherKindLabel,
  ownerLabel,
  type RoutingCatalog,
  type Row,
} from "./shared";
import styles from "./customers.module.css";

type Customer = ClientRoutingDefinition["clients"][number];

const PAGE = 25;
const MATCHES = 4;
const matcherIcon: Record<Customer["matchers"][number]["kind"], IconName> = {
  DOMAIN: "email",
  EMAIL: "email",
  CLIENT_IDENTIFIER: "tag",
  WHATSAPP_GROUP: "people",
};

export function CustomerAvatar({ name }: { name: string }) {
  const { locale } = useI18n();
  return <Avatar initials={formatInitials(name, locale)} name={name} />;
}

export function RoutingQueueWarnings({
  definition,
  catalog,
}: {
  definition: ClientRoutingDefinition;
  catalog: RoutingCatalog;
}) {
  const { t } = useI18n();
  const warnings = clientRoutingQueueWarnings(definition, catalog.groups);
  if (!warnings.length) return null;
  return (
    <div className={styles.warning} role="status">
      <IconTile hue="amber" icon="alert" />
      <div>
        <b>{t("routing.availability.title")}</b>
        <ul>
          {warnings.map((queue) => (
            <li key={queue.id}>
              <bdi dir="auto">
                {queue.name ??
                  t("routing.availability.queue", { id: queue.id })}
              </bdi>
              {queue.reasons.map((reason) => (
                <span key={reason}>
                  {" · "}
                  {t(`routing.availability.${reason}`)}
                </span>
              ))}
            </li>
          ))}
        </ul>
        <p>{t("routing.availability.help")}</p>
      </div>
    </div>
  );
}

function Recognized({
  client,
  connections,
  sources,
}: {
  client: Customer;
  connections: Map<string, string>;
  sources: Map<string, string>;
}) {
  const { locale, t } = useI18n();
  const [all, setAll] = useState(false);
  const shown = all ? client.matchers : client.matchers.slice(0, MATCHES);
  const rest = client.matchers.length - shown.length;
  return (
    <ul className={styles.matches}>
      {shown.map((matcher, index) => (
        <li
          key={`${matcher.kind}-${matcher.value}-${index}`}
          title={sources.get(matcher.sourceId)}
        >
          <span className="sr-only">{matcherKindLabel(matcher.kind, t)}</span>
          <Tag icon={matcherIcon[matcher.kind]}>
            {matcher.kind === "WHATSAPP_GROUP" ? (
              t("routing.clients.whatsappConnection", {
                connection:
                  connections.get(matcher.connectionId ?? "") ??
                  t("routing.clients.unknownConnection"),
              })
            ) : (
              <code dir="ltr">
                {breakAtSeparators(
                  `${matcher.namespace ? `${matcher.namespace}:` : ""}${matcher.value}`,
                )}
              </code>
            )}
          </Tag>
        </li>
      ))}
      {rest > 0 ? (
        <li>
          <button
            className={styles.more}
            onClick={() => setAll(true)}
            type="button"
          >
            {t("customers.showMore", { count: formatNumber(rest, locale) })}
          </button>
        </li>
      ) : null}
    </ul>
  );
}

function TeamCell({
  catalog,
  catalogLoading,
  groupId,
  ownerId,
}: {
  catalog: RoutingCatalog;
  catalogLoading: boolean;
  groupId: string | undefined;
  ownerId: string | undefined;
}) {
  const { t } = useI18n();
  if (!groupId)
    return <span className="muted">{t("routing.clients.notConfigured")}</span>;
  // A team is only unavailable once the list of teams has been read.
  if (catalogLoading) return <span className="muted">…</span>;
  const team = groupLabel(catalog, groupId, t);
  return (
    <>
      <Tag hue={hueFor(team)}>{team}</Tag>
      {ownerId ? (
        <small>
          <bdi>{ownerLabel(catalog, ownerId, t)}</bdi>
        </small>
      ) : null}
    </>
  );
}

export function CustomerList({
  definition,
  connections,
  catalog,
  catalogLoading,
  edit,
}: {
  definition: ClientRoutingDefinition;
  connections: Row[];
  catalog: RoutingCatalog;
  catalogLoading: boolean;
  /** Opens one customer in the editor; absent for people who can only read. */
  edit: ((id: string) => void) | null;
}) {
  const { clients, fallback, sources } = definition;
  const { locale, t } = useI18n();
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE);
  const sourceNames = new Map(
    sources.map((source) => [source.id, source.name]),
  );
  const connectionNames = new Map(
    connections.map((connection) => [
      String(connection.id),
      String(connection.name),
    ]),
  );
  const normalizedQuery = query.trim().toLocaleLowerCase(locale);
  const matching = clients.filter(
    (client) =>
      !normalizedQuery ||
      [
        client.id,
        client.name,
        groupLabel(catalog, client.zammadGroupId, t),
        client.ownerId && ownerLabel(catalog, client.ownerId, t),
        client.escalationGroupId &&
          groupLabel(catalog, client.escalationGroupId, t),
        client.escalationOwnerId &&
          ownerLabel(catalog, client.escalationOwnerId, t),
        ...client.matchers.flatMap((matcher) => [
          matcherKindLabel(matcher.kind, t),
          matcher.value,
          matcher.namespace,
          connectionNames.get(matcher.connectionId ?? ""),
        ]),
      ].some((value) =>
        String(value ?? "")
          .toLocaleLowerCase(locale)
          .includes(normalizedQuery),
      ),
  );
  const visible = matching.slice(0, shown);
  const columns = {
    matches: t("routing.clients.matches"),
    route: t("routing.clients.route"),
    escalation: t("routing.clients.escalation"),
  };
  const row = (
    key: string,
    opens: boolean,
    name: ReactNode,
    matches: ReactNode,
    route: ReactNode,
    escalation: ReactNode,
  ) => (
    <tr key={key}>
      <th scope="row">
        <span className={styles.customer}>
          {name}
          {opens ? <MarketingIcon name="chevronend" /> : null}
        </span>
      </th>
      <td data-label={columns.matches}>{matches}</td>
      <td data-label={columns.route}>{route}</td>
      <td data-label={columns.escalation}>{escalation}</td>
    </tr>
  );
  return (
    <>
      {clients.length ? (
        <input
          aria-label={t("routing.clients.searchLabel")}
          className={styles.search}
          id="routing-client-search"
          onChange={(event) => {
            setQuery(event.target.value);
            setShown(PAGE);
          }}
          placeholder={t("routing.clients.searchPlaceholder")}
          type="search"
          value={query}
        />
      ) : null}
      {matching.length || !normalizedQuery ? (
        <WideTable label={t("routing.clients.tableLabel")}>
          <table
            className={`stacked-table routing-table ${styles.table}`}
            data-compact={edit ? "true" : undefined}
          >
            <thead>
              <tr>
                <th>{t("routing.clients.client")}</th>
                <th>{columns.matches}</th>
                <th>{columns.route}</th>
                <th>{columns.escalation}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((client) =>
                row(
                  client.id,
                  edit !== null,
                  <>
                    <CustomerAvatar name={client.name} />
                    {edit ? (
                      <button onClick={() => edit(client.id)} type="button">
                        <bdi>{client.name}</bdi>
                      </button>
                    ) : (
                      <b>
                        <bdi>{client.name}</bdi>
                      </b>
                    )}
                  </>,
                  <Recognized
                    client={client}
                    connections={connectionNames}
                    sources={sourceNames}
                  />,
                  <TeamCell
                    catalog={catalog}
                    catalogLoading={catalogLoading}
                    groupId={client.zammadGroupId}
                    ownerId={client.ownerId}
                  />,
                  <TeamCell
                    catalog={catalog}
                    catalogLoading={catalogLoading}
                    groupId={client.escalationGroupId}
                    ownerId={client.escalationOwnerId}
                  />,
                ),
              )}
              {normalizedQuery
                ? null
                : row(
                    "\u0000everyone",
                    false,
                    <>
                      <IconTile filled icon="user" />
                      <b>{t("customers.everyone")}</b>
                    </>,
                    <span className="muted">{t("customers.noMatch")}</span>,
                    <TeamCell
                      catalog={catalog}
                      catalogLoading={catalogLoading}
                      groupId={fallback.zammadGroupId}
                      ownerId={fallback.ownerId}
                    />,
                    <span className="muted">
                      {t("routing.clients.notConfigured")}
                    </span>,
                  )}
            </tbody>
          </table>
        </WideTable>
      ) : (
        <p className={styles.note} role="status">
          {t("routing.clients.noMatchTitle")}
        </p>
      )}
      {matching.length > shown ? (
        <button
          className={styles.more}
          onClick={() => setShown((current) => current + PAGE)}
          type="button"
        >
          {t("customers.showMore", {
            count: formatNumber(matching.length - shown, locale),
          })}
        </button>
      ) : null}
    </>
  );
}
