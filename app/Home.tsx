"use client";

import {
  Fragment,
  lazy,
  memo,
  Suspense,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useI18n, useRelativeClock } from "./I18nProvider";
import { MarketingIcon, type IconName } from "./MarketingIcon";
import { prefetchTenantView } from "./view-prefetch";
import {
  Avatar,
  Card,
  EmptyNote,
  hueFor,
  IconTile,
  Row,
  SectionHead,
  Tag,
} from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { formatInitials, formatNumber } from "../lib/i18n/format.ts";
import { connectionIsReady } from "../lib/connection-readiness.ts";
import {
  withinTarget,
  type WaitingConversation,
  type WaitingPerson,
  type WaitingSummary,
} from "../lib/reports-contract";
import {
  attentionItems,
  attentionTotal,
  hasSentDeliveries,
  shortWait,
  type AttentionItem,
  type DashboardData,
  type NavigationTarget,
} from "./dashboard-data";
import { AvailabilityRow } from "./AvailabilityRow";
import { useHelpDeskNotChecked } from "./HelpDeskCheck";
import { useHomeNumbers, type HomeNumbers } from "./home-numbers";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import { isOpaqueIdentifier, RelativeTime, type RecordRow } from "./tenant-ui";
import styles from "./Home.module.css";
import type { WorkspaceHealthState } from "./shell-waiting";
import { PlatformNoticeBanner } from "./PlatformNoticeBanner";
const WorkspaceHealth = lazy(async () => ({
  default: (await import("./WorkspaceHealth")).WorkspaceHealth,
}));
import { activationChecklist } from "../lib/activation-checklist";

/** A customer who waits longer than this is marked red. */
const LONG_WAIT_SECONDS = 15 * 60;
const NEEDS_SHOWN = 3;

type Navigate = (view: string, target?: NavigationTarget) => void;
type HomeProps = {
  data: DashboardData;
  navigate: Navigate;
  onConnect?: () => void;
  canConfigure: boolean;
  canReadCases: boolean;
  canReadReview: boolean;
  canManageTeam: boolean;
  csrfToken?: string;
  /** Absent for people who cannot answer conversations. */
  availability?: WorkspaceExecutor;
};

type HomeOverviewProps = HomeProps & {
  /** Reads live numbers. Leave out where the workspace has none, such as the private demo. */
  execute?: WorkspaceExecutor;
  workspaceHealth?: WorkspaceHealthState;
};

function areHomeOverviewPropsEqual(
  prev: HomeOverviewProps,
  next: HomeOverviewProps,
) {
  // `onConnect` is passed inline as `canConfigure ? () => setConnectionModal(true) : undefined`
  // from WasalXApp; comparing presence avoids re-rendering HomeOverview on unrelated shell ticks.
  return (
    Object.is(prev.execute, next.execute) &&
    Object.is(prev.data, next.data) &&
    Object.is(prev.navigate, next.navigate) &&
    Boolean(prev.onConnect) === Boolean(next.onConnect) &&
    prev.canConfigure === next.canConfigure &&
    prev.canReadCases === next.canReadCases &&
    prev.canReadReview === next.canReadReview &&
    prev.canManageTeam === next.canManageTeam &&
    prev.csrfToken === next.csrfToken &&
    prev.workspaceHealth === next.workspaceHealth &&
    Object.is(prev.availability, next.availability)
  );
}

export const HomeOverview = memo(function HomeOverview({
  execute,
  workspaceHealth = "working",
  ...props
}: HomeOverviewProps) {
  const { reload, ...numbers } = useHomeNumbers(
    props.canReadCases && workspaceHealth === "working" ? execute : undefined,
    props.canReadCases && props.canReadReview,
    workspaceHealth,
  );
  return <HomeScreen {...props} numbers={numbers} onReload={reload} />;
}, areHomeOverviewPropsEqual);

export const HomeScreen = memo(function HomeScreen({
  availability,
  canConfigure,
  canManageTeam,
  canReadCases,
  canReadReview,
  data,
  navigate,
  numbers,
  onConnect,
  onReload,
  csrfToken,
}: HomeProps & { numbers: HomeNumbers; onReload: () => void }) {
  const { t, locale } = useI18n();
  const items = useMemo(() => {
    const items = attentionItems(data, {
      canConfigure,
      canManageTeam,
      canReadReview,
      locale,
      t,
    });
    return items;
  }, [canConfigure, canManageTeam, canReadReview, data, locale, t]);
  const noNumbers = data.connections.length === 0;
  // People who answer but do not oversee others see their next conversations instead of the teams.
  const agent = canReadCases && !canReadReview;
  const supervisor = canReadCases && canReadReview && !canManageTeam;
  const { waiting } = numbers;
  // Lists come in above the problems for these people, so the problems wait for them.
  const settling = (agent || supervisor) && numbers.state === "loading";
  const idle =
    waiting?.totals.open === 0 && waiting.totals.answered_today === 0;
  // A group number does nothing until its first group is on. Official numbers need no group.
  const noGroups =
    idle &&
    !hasSentDeliveries(data) &&
    !data.groups.some((group) => Boolean(group.enabled)) &&
    data.connections.every((row) => row.provider === "WAHA");
  const setup =
    canConfigure && onConnect && (noNumbers || noGroups) ? onConnect : null;
  // A new workspace shows its steps, not a row of zeros.
  const quiet = setup !== null && (!waiting || idle);
  const unassigned =
    supervisor && waiting?.longest.some((row) => row.owner === null) ? (
      <Conversations
        assign
        navigate={navigate}
        rows={waiting.longest.filter((row) => row.owner === null)}
        title={t("home.unassigned")}
      />
    ) : null;

  return (
    <div className={canReadCases && !agent ? styles.home : styles.narrow}>
      <PlatformNoticeBanner csrfToken={csrfToken} />
      {canReadCases ? null : (
        <div className={styles.notice}>
          <MarketingIcon name="info" />
          <p>
            <b>{t("home.auditor.title")}</b>
            {t("home.auditor.detail")}
          </p>
        </div>
      )}
      <Suspense fallback={null}>
        <WorkspaceHealth />
      </Suspense>
      {setup ? (
        <Setup
          first={quiet && items.length === 0}
          navigate={navigate}
          number={data.connections[0]}
          onConnect={setup}
        />
      ) : null}
      {quiet ? null : waiting && agent ? (
        <AgentFigures mine={numbers.mine} waiting={waiting} />
      ) : waiting ? (
        <Figures numbers={numbers} supervisor={supervisor} waiting={waiting} />
      ) : numbers.state === "loading" ? (
        <div className={styles.loading} role="status">
          <span className="sr-only">{t("home.loading")}</span>
        </div>
      ) : (
        <>
          {numbers.state === "failed" ? (
            <Card className={styles.failed}>
              <p role="status">{t("home.unavailable")}</p>
              <Button onClick={onReload}>{t("home.tryAgain")}</Button>
            </Card>
          ) : null}
          {noNumbers ? (
            <Card flush>
              <EmptyNote icon="phone" title={t("home.noNumbers")} />
            </Card>
          ) : (
            <Tiles
              tiles={[
                {
                  id: "numbers",
                  label: t("home.numbersWorking"),
                  value: formatNumber(
                    data.connections.filter(connectionIsReady).length,
                    locale,
                  ),
                  unit: t("home.answeredOf", {
                    count: formatNumber(data.connections.length, locale),
                  }),
                },
                {
                  id: "groups",
                  label: t("home.groupsOn"),
                  value: formatNumber(
                    data.groups.filter((group) => Boolean(group.enabled))
                      .length,
                    locale,
                  ),
                },
              ]}
            />
          )}
        </>
      )}
      {agent && waiting ? (
        <Conversations
          action={
            <Button
              onClick={() => navigate("inbox")}
              onFocus={() => prefetchTenantView("inbox")}
              onMouseEnter={() => prefetchTenantView("inbox")}
              onTouchStart={() => prefetchTenantView("inbox")}
              variant="primary"
            >
              {t("home.openInbox")}
            </Button>
          }
          navigate={navigate}
          rows={waiting.longest}
          title={t("home.next")}
        />
      ) : null}
      {unassigned}
      {settling || items.length === 0 ? null : (
        <Needs items={items} navigate={navigate} />
      )}
      {settling ? null : (
        <Clear
          health={data.health}
          nothing={items.length === 0 && !agent && !setup && !noNumbers}
        />
      )}
      {supervisor && !quiet && waiting?.people?.length ? (
        <People
          people={waiting.people}
          total={waiting.people_total ?? waiting.people.length}
        />
      ) : !agent && !quiet && waiting && waiting.teams.length > 0 ? (
        <Teams waiting={waiting} />
      ) : null}
      {agent && availability && !settling ? (
        <Card as="div" className={styles.availability}>
          <AvailabilityRow execute={availability} />
        </Card>
      ) : null}
      {!canReadCases && data.audit.length > 0 ? (
        <AuditPreview navigate={navigate} rows={data.audit.slice(0, 4)} />
      ) : null}
    </div>
  );
});

/** All is well only while the help desk was checked recently. */
function Clear({
  health,
  nothing,
}: {
  health: DashboardData["health"];
  nothing: boolean;
}) {
  const { t } = useI18n();
  const notChecked = useHelpDeskNotChecked(health);
  if (!notChecked && !nothing) return null;
  return (
    <p className={styles.clear}>
      <Tag
        filled
        hue={notChecked ? "gray" : "teal"}
        icon={notChecked ? "clock" : "check"}
      >
        {notChecked ?? t("home.needsNothing")}
      </Tag>
    </p>
  );
}

type Tile = {
  id: string;
  label: string;
  value: ReactNode;
  unit?: string;
  late?: boolean;
  share?: number;
};

function Tiles({ hero = false, tiles }: { hero?: boolean; tiles: Tile[] }) {
  return (
    <Card as="div" className={hero ? styles.wideOnly : undefined} flush>
      <dl className={styles.tiles} data-lead={tiles[0]?.share !== undefined}>
        {tiles.map((tile) => (
          <div key={tile.id}>
            <dt>{tile.label}</dt>
            <dd data-late={tile.late || undefined}>
              <b>{tile.value}</b>
              {tile.unit ? <span> {tile.unit}</span> : null}
              {tile.share === undefined ? null : <Bar share={tile.share} />}
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function Bar({ share }: { share: number }) {
  return (
    <span aria-hidden="true" className={styles.bar}>
      <span
        style={{ inlineSize: `${Math.min(100, Math.round(share * 100))}%` }}
      />
    </span>
  );
}

const waitSeconds = (since: string, now: number) =>
  Math.max(0, (now - Date.parse(since)) / 1_000);

/** "22 min": the figure stands out, its unit does not. */
function figure(text: string) {
  return text
    .split(/(\p{N}+)/u)
    .filter((part) => part.trim())
    .map((part, index) => (
      <Fragment key={part}>
        {index ? " " : null}
        {/\p{N}/u.test(part) ? part : <small>{part.trim()}</small>}
      </Fragment>
    ));
}

/** What waits for a person who answers, what they hold and what their teams answered today. */
function AgentFigures({
  mine,
  waiting: { totals },
}: {
  mine: number | null;
  waiting: WaitingSummary;
}) {
  const { t, locale } = useI18n();
  const tiles: Tile[] = [
    {
      id: "waiting",
      label: t("home.waitingForYou"),
      value: formatNumber(totals.waiting, locale),
    },
    {
      id: "answered",
      label: t("home.answered"),
      value: formatNumber(totals.answered_today, locale),
    },
  ];
  if (mine !== null)
    tiles.splice(1, 0, {
      id: "mine",
      label: t("home.mine"),
      value: formatNumber(mine, locale),
    });
  return <Tiles tiles={tiles} />;
}

function Figures({
  numbers: { today, week },
  supervisor,
  waiting,
}: {
  numbers: HomeNumbers;
  supervisor: boolean;
  waiting: WaitingSummary;
}) {
  const { t, locale } = useI18n();
  const now = useRelativeClock();
  const count = (value: number) => formatNumber(value, locale);
  const since = waiting.teams
    .map((team) => team.longest_wait_since)
    .concat(waiting.longest.map((row) => row.waiting_since))
    .filter((value): value is string => value !== null)
    .sort((left, right) => Date.parse(left) - Date.parse(right))[0];
  const longest = since ? waitSeconds(since, now) : null;
  const all = today && today.conversations > 0 ? today : null;
  const share = all ? all.answered / all.conversations : undefined;
  const within = supervisor && today ? withinTarget(today) : null;
  const reply = week?.first_reply_median_seconds;
  const tiles: Tile[] = [
    {
      id: "answered",
      label: t("home.answered"),
      value: count(all ? all.answered : waiting.totals.answered_today),
      unit: all
        ? t("home.answeredOf", { count: count(all.conversations) })
        : undefined,
      share,
    },
    {
      id: "waiting",
      label: t("home.waiting"),
      value: count(waiting.totals.waiting),
      unit:
        waiting.totals.waiting === 1
          ? t("home.waitingUnit.one")
          : t("home.waitingUnit"),
    },
  ];
  if (waiting.totals.waiting === 0 || longest !== null)
    tiles.push({
      id: "longest",
      label: t("home.longest"),
      value:
        longest === null
          ? t("home.nobody")
          : figure(shortWait(longest, locale)),
      late: longest !== null && longest >= LONG_WAIT_SECONDS,
    });
  // A supervisor follows the reply target; without one, the usual first reply stays.
  if (within !== null)
    tiles.push({
      id: "within",
      label: t("home.withinTarget"),
      value: formatNumber(within / 100, locale, { style: "percent" }),
    });
  else if (reply !== null && reply !== undefined)
    tiles.push({
      id: "reply",
      label: t("home.firstReply"),
      value: figure(shortWait(reply, locale)),
    });
  // The short phone card has no room for the target, so its figures stay as tiles.
  const short = within === null ? all : null;
  return (
    <>
      <Tiles hero={short !== null} tiles={tiles} />
      {short ? (
        <Card as="div" className={styles.phoneOnly}>
          <p>
            <b>
              {t("home.phoneAnswered", {
                answered: count(short.answered),
                count: count(short.conversations),
              })}
            </b>
            <span>
              {t("home.phoneWaiting", { count: count(waiting.totals.waiting) })}
            </span>
          </p>
          <Bar share={short.answered / short.conversations} />
        </Card>
      ) : null}
    </>
  );
}

function Needs({
  items,
  navigate,
}: {
  items: AttentionItem[];
  navigate: Navigate;
}) {
  const { t, locale } = useI18n();
  const [all, setAll] = useState(false);
  const id = useId();
  const total = attentionTotal(items);
  return (
    <section aria-labelledby={`${id}-title`} className={styles.section}>
      <SectionHead
        action={
          items.length > NEEDS_SHOWN ? (
            <button
              aria-controls={`${id}-list`}
              aria-expanded={all}
              className={styles.link}
              onClick={() => setAll((value) => !value)}
              type="button"
            >
              {all
                ? t("home.seeLess")
                : t("home.seeAll", { count: formatNumber(total, locale) })}
            </button>
          ) : null
        }
        id={`${id}-title`}
        title={t("home.needs")}
      />
      <ul className={styles.needs} id={`${id}-list`}>
        {items.slice(0, all ? undefined : NEEDS_SHOWN).map((item, index) => (
          <li key={item.id}>
            <IconTile filled hue={item.hue} icon={item.icon} />
            <span>
              <b id={`${id}-${item.id}`}>{item.title}</b>
              <small>{item.detail}</small>
            </span>
            {item.action ? (
              <Button
                aria-describedby={`${id}-${item.id}`}
                onClick={() => navigate(item.action!.view, item.action!.target)}
                onFocus={() =>
                  prefetchTenantView(
                    item.action!.view,
                    item.action!.target?.tab,
                  )
                }
                onMouseEnter={() =>
                  prefetchTenantView(
                    item.action!.view,
                    item.action!.target?.tab,
                  )
                }
                onTouchStart={() =>
                  prefetchTenantView(
                    item.action!.view,
                    item.action!.target?.tab,
                  )
                }
                variant={index === 0 ? "primary" : "secondary"}
              >
                <span className={styles.wideAction}>{item.action.label}</span>
                <span className={styles.phoneAction}>
                  {item.action.label === t("home.need.reconnect")
                    ? item.action.label
                    : t("home.need.open")}
                </span>
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function WaitTag({
  children,
  seconds,
}: {
  children: ReactNode;
  seconds: number;
}) {
  return (
    <Tag
      filled
      hue={seconds >= LONG_WAIT_SECONDS ? "coral" : "amber"}
      icon="clock"
    >
      {children}
    </Tag>
  );
}

function Teams({ waiting }: { waiting: WaitingSummary }) {
  const { t, locale } = useI18n();
  const now = useRelativeClock();
  const id = useId();
  const most = Math.max(1, ...waiting.teams.map((team) => team.open));
  return (
    <section aria-labelledby={id} className={styles.section}>
      <SectionHead id={id} title={t("home.teams")} />
      <Card as="div" flush>
        <ul className={styles.teams}>
          {waiting.teams.map((team) => {
            const seconds = team.longest_wait_since
              ? waitSeconds(team.longest_wait_since, now)
              : 0;
            const time = shortWait(seconds, locale);
            return (
              <li key={team.id}>
                <b>
                  <i aria-hidden="true" data-hue={hueFor(team.name)} />
                  <bdi>{team.name}</bdi>
                </b>
                <Bar share={team.open / most} />
                <span className={styles.open}>
                  {t("home.teamOpen", {
                    count: formatNumber(team.open, locale),
                  })}
                </span>
                <span className={styles.state}>
                  {team.waiting > 0 ? (
                    <WaitTag seconds={seconds}>
                      <span className={styles.wideText}>
                        {t("home.teamWaiting", {
                          count: formatNumber(team.waiting, locale),
                          time,
                        })}
                      </span>
                      <span className={styles.phoneText}>{time}</span>
                    </WaitTag>
                  ) : (
                    <span className={styles.answered}>
                      <MarketingIcon name="check" />
                      <span className={styles.wideText}>
                        {t("home.teamClear")}
                      </span>
                      <span className={styles.phoneText}>
                        {t("home.teamClearShort")}
                      </span>
                    </span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      </Card>
    </section>
  );
}

/** Says that a list holds only the first of its records. */
function Shown({ count, total }: { count: number; total: number }) {
  const { t, locale } = useI18n();
  return total > count ? (
    <p className={styles.shown}>
      {t("home.shown", {
        shown: formatNumber(count, locale),
        count: formatNumber(total, locale),
      })}
    </p>
  ) : null;
}

/** Who can take a conversation, and how many each one has open. */
function People({ people, total }: { people: WaitingPerson[]; total: number }) {
  const { t, locale } = useI18n();
  const id = useId();
  return (
    <Card aria-labelledby={id} flush>
      <div className={styles.cardHead}>
        <SectionHead id={id} title={t("home.people")} />
      </div>
      {people.map((person) => (
        <Row
          detail={t("home.teamOpen", {
            count: formatNumber(person.open, locale),
          })}
          end={
            person.available ? (
              <span className={styles.answered}>
                <MarketingIcon name="check" />
                {t("home.available")}
              </span>
            ) : (
              <Tag>{t("home.away")}</Tag>
            )
          }
          key={person.id}
          lead={
            <Avatar
              initials={formatInitials(person.name, locale)}
              name={person.name}
            />
          }
          title={<bdi>{person.name}</bdi>}
        />
      ))}
      <Shown count={people.length} total={total} />
    </Card>
  );
}

type ConversationRow = Pick<
  WaitingConversation,
  "id" | "kind" | "name" | "team"
> & {
  /** A group chat has none. */
  ticket_number: string | null;
  waiting_since: string | null;
};

/** Conversations, each opens in the Inbox. */
function Conversations({
  action,
  assign = false,
  navigate,
  rows,
  title,
}: {
  action?: ReactNode;
  assign?: boolean;
  navigate: Navigate;
  rows: ConversationRow[];
  title: string;
}) {
  const { t, locale } = useI18n();
  const now = useRelativeClock();
  const id = useId();
  return (
    <Card aria-labelledby={id} flush>
      <div className={styles.cardHead}>
        <SectionHead action={action} id={id} title={title} />
      </div>
      {rows.length ? (
        rows.map((row) => {
          const seconds = row.waiting_since
            ? waitSeconds(row.waiting_since, now)
            : null;
          const number = row.ticket_number?.replace(/^#/u, "");
          const open = () =>
            navigate(
              "inbox",
              row.ticket_number
                ? { ticket: row.ticket_number }
                : { workspace: "groups", group: row.id },
            );
          return (
            <Row
              detail={
                <>
                  {row.team ? <bdi>{row.team}</bdi> : null}
                  {row.team && number ? " · " : null}
                  {number ? <bdi dir="ltr">#{number}</bdi> : null}
                </>
              }
              end={
                <>
                  {seconds === null ? null : (
                    <WaitTag seconds={seconds}>
                      {shortWait(seconds, locale)}
                    </WaitTag>
                  )}
                  {assign ? (
                    <Button
                      aria-label={`${t("home.assign")}: ${row.name}`}
                      onClick={open}
                    >
                      {t("home.assign")}
                    </Button>
                  ) : (
                    <span aria-hidden="true" className={styles.chevron}>
                      <MarketingIcon name="chevronend" />
                    </span>
                  )}
                </>
              }
              key={`${row.kind}:${row.id}`}
              lead={
                <Avatar
                  badge={
                    row.kind === "group"
                      ? "people"
                      : row.kind === "email"
                        ? "email"
                        : undefined
                  }
                  initials={formatInitials(row.name, locale)}
                  name={row.name}
                />
              }
              onOpen={assign ? undefined : open}
              title={<bdi>{row.name}</bdi>}
            />
          );
        })
      ) : (
        <EmptyNote icon="check" title={t("home.nextNothing")} />
      )}
    </Card>
  );
}

function Setup({
  first,
  navigate,
  number,
  onConnect,
}: {
  /** Nothing else is on the screen yet, so the steps stand alone. */
  first: boolean;
  navigate: Navigate;
  number?: RecordRow;
  onConnect: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const current = number ? 1 : 0;
  const steps: {
    key: string;
    icon: IconName;
    title: string;
    detail: ReactNode;
    action?: ReactNode;
  }[] = [
    {
      key: "connect",
      icon: "phone",
      title: t("home.setup.connect"),
      detail: number ? (
        <bdi>{String(number.name)}</bdi>
      ) : (
        t("home.setup.connectDetail")
      ),
      action: number ? null : (
        <Button onClick={onConnect} variant="primary">
          {t("home.setup.connectAction")}
        </Button>
      ),
    },
    {
      key: "choose",
      icon: "people",
      title: t("home.setup.choose"),
      detail: t("home.setup.chooseDetail"),
      action: number ? (
        <Button
          onClick={() => navigate("groups")}
          onFocus={() => prefetchTenantView("groups")}
          onMouseEnter={() => prefetchTenantView("groups")}
          onTouchStart={() => prefetchTenantView("groups")}
          variant="primary"
        >
          {t("home.setup.chooseAction")}
        </Button>
      ) : null,
    },
    {
      key: "test",
      icon: "send",
      title: t("home.setup.test"),
      detail: t("home.setup.testDetail"),
    },
    ...activationChecklist.map(({ key, icon, view, tab }) => {
      const warm = () => prefetchTenantView(view, tab);
      return {
        key,
        icon,
        title: t(`home.setup.${key}`),
        detail: t(`home.setup.${key}Detail`),
        action: (
          <Button
            onClick={() => navigate(view, tab ? { tab } : undefined)}
            onFocus={warm}
            onMouseEnter={warm}
            onTouchStart={warm}
          >
            {t(`home.setup.${key}Action`)}
          </Button>
        ),
      };
    }),
  ];
  return (
    <section
      aria-labelledby={id}
      className={styles.setup}
      data-first-steps={first || undefined}
    >
      <header>
        <span aria-hidden="true">W</span>
        <h2 id={id}>{t("home.setup.title")}</h2>
        {number ? <p>{t("home.setup.left")}</p> : null}
      </header>
      <ol>
        {steps.map((step, index) => {
          const done = index < current;
          return (
            <li data-current={index === current || undefined} key={step.key}>
              <IconTile
                filled={index <= current}
                hue={done ? "teal" : index === current ? "violet" : "gray"}
                icon={done ? "check" : step.icon}
              />
              <span>
                <b>{step.title}</b>
                <small>{step.detail}</small>
              </span>
              {done ? (
                <span className={styles.answered}>
                  <MarketingIcon name="check" />
                  {t("home.setup.done")}
                </span>
              ) : (
                step.action
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function AuditPreview({
  navigate,
  rows,
}: {
  navigate: Navigate;
  rows: RecordRow[];
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const area = (action: unknown) => {
    switch (String(action ?? "").split(/[._]/u, 1)[0]) {
      case "connection":
      case "waha":
      case "meta":
        return t("home.audit.connection");
      case "group":
        return t("home.audit.group");
      case "rule":
        return t("home.audit.rule");
      case "client":
      case "routing":
        return t("home.audit.routing");
      case "team":
      case "invitation":
        return t("home.audit.team");
      case "settings":
        return t("home.audit.settings");
      case "privacy":
        return t("home.audit.privacy");
      case "support":
        return t("home.audit.support");
      case "case":
        return t("home.audit.case");
      case "delivery":
      case "review":
        return t("home.audit.message");
      case "bot":
      case "conversation":
        return t("home.audit.bot");
      case "audit":
        return t("home.audit.title");
      default:
        return t("home.audit.workspace");
    }
  };
  const person = (row: RecordRow) => {
    const type = String(row.actor_type ?? "");
    const name = String(row.actor_display_name ?? row.actor ?? "").trim();
    if (type === "USER" && name && !isOpaqueIdentifier(name)) return name;
    return ["USER", "WORKSPACE_USER", "WORKSPACE_AGENT"].includes(type)
      ? t("home.audit.someone")
      : "WasalX";
  };
  return (
    <Card aria-labelledby={id} flush>
      <div className={styles.cardHead}>
        <SectionHead
          action={
            <Button
              onClick={() => navigate("audit")}
              onFocus={() => prefetchTenantView("audit")}
              onMouseEnter={() => prefetchTenantView("audit")}
              onTouchStart={() => prefetchTenantView("audit")}
            >
              {t("home.audit.open")}
            </Button>
          }
          id={id}
          title={t("home.audit.title")}
        />
      </div>
      {rows.map((row) => {
        const name = person(row);
        return (
          <Row
            detail={area(row.action)}
            end={
              <span className={styles.time}>
                <RelativeTime pastOnly value={row.created_at} />
              </span>
            }
            key={String(row.id)}
            lead={
              <Avatar initials={formatInitials(name, locale)} name={name} />
            }
            title={<bdi>{name}</bdi>}
          />
        );
      })}
    </Card>
  );
}
