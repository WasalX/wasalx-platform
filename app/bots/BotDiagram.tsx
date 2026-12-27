"use client";

import type { CSSProperties, ReactNode } from "react";
import { formatNumber } from "../../lib/i18n/format";
import type { BotFlowDefinition } from "../../packages/core/src/bot-flow";
import { IconTile } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { botDiagram, type DiagramCard } from "./bot-diagram";
import { STEP_LOOK, nodeDescription, nodeTitle } from "./editor/flow-model";
import { isolate, type SupportTeam } from "./shared";
import { ScrollRegion } from "../tenant-ui";
import styles from "./BotDiagram.module.css";

/** Measures in pixels at the default text size; the page scales them with the text. */
const CARD = { width: 232, height: 78, across: 256, down: 116 };
const EDGE = 28;

/** The way a conversation can go: cards joined by lines, and an indented list on a phone. */
export function BotDiagram({
  definition,
  onOpen,
  supportTeams,
}: {
  definition: BotFlowDefinition;
  /** Opens one step for editing. */
  onOpen?: (nodeId: string) => void;
  supportTeams: SupportTeam[];
}) {
  const { locale, t } = useI18n();
  const { cards, columns, rows } = botDiagram(definition);
  const width = EDGE * 2 + columns * CARD.across - (CARD.across - CARD.width);
  // The first row says when the bot starts.
  const height = EDGE * 2 + rows * CARD.down + CARD.height;
  const centre = (column: number) =>
    EDGE + column * CARD.across + CARD.width / 2;
  const top = (row: number) => EDGE + row * CARD.down;
  const start = cards[0];
  const place = (column: number, row: number) =>
    ({
      "--x": `${(centre(column) - CARD.width / 2) / 16}rem`,
      "--y": `${top(row) / 16}rem`,
    }) as CSSProperties;
  const line = (from: number, to: number, row: number) => {
    const begin = top(row) + CARD.height;
    const end = top(row + 1) - 2;
    const middle = begin + (CARD.down - CARD.height) / 2;
    return from === to
      ? `M${from} ${begin}V${end}`
      : `M${from} ${begin}V${middle}H${to}V${end}`;
  };
  const stepName = (index: number) =>
    t("ticketEvent.stepLabel", {
      number: formatNumber(index + 1, locale),
      type: nodeTitle(definition.nodes[index]!.type, t),
    });
  const depths = new Map<DiagramCard, number>();
  for (const card of cards)
    depths.set(
      card,
      card.parent
        ? Math.min(
            3,
            depths.get(card.parent)! +
              // A straight run stays at one level; only a branch moves in.
              (card.parent.children.length > 1 ? 1 : 0),
          )
        : 0,
    );

  return (
    <ScrollRegion
      aria-label={t("botList.steps.diagram")}
      className={styles.wall}
    >
      <div
        className={styles.board}
        style={
          { "--width": width / 16, "--height": height / 16 } as CSSProperties
        }
      >
        <svg
          aria-hidden="true"
          className={styles.lines}
          viewBox={`0 0 ${width} ${height}`}
        >
          {start ? (
            <path d={line(centre(start.column), centre(start.column), 0)} />
          ) : null}
          {cards.map((card) =>
            card.parent ? (
              <path
                d={line(
                  centre(card.parent.column),
                  centre(card.column),
                  card.row,
                )}
                key={card.key}
              />
            ) : null,
          )}
          {cards.map((card) =>
            card.parent || card === start ? (
              <path
                className={styles.arrow}
                d={`M${centre(card.column) - 4} ${top(card.row + 1) - 7}l4 5 4-5`}
                key={card.key}
              />
            ) : null,
          )}
        </svg>
        {start ? (
          <div className={styles.entry} style={place(start.column, 0)}>
            <IconTile hue="coral" icon="message" />
            <span className={styles.text}>
              <b>{t("botList.steps.customerWrites")}</b>
              <small>{t("botList.steps.anyPrivateChat")}</small>
            </span>
          </div>
        ) : null}
        <ol className="bot-steps">
          {cards.map((card) => {
            const node = definition.nodes[card.target]!;
            const look = STEP_LOOK[node.type];
            const title = nodeTitle(node.type, t);
            const outcome =
              card.edge.kind === "success"
                ? t("bot.node.onSuccess")
                : card.edge.kind === "failure"
                  ? t("bot.node.onFailure")
                  : null;
            const pointing = card.index === null;
            const detail = pointing
              ? t("botList.steps.goesTo", {
                  step: isolate(stepName(card.target)),
                })
              : nodeDescription(
                  node,
                  locale,
                  t,
                  supportTeams,
                  definition.nodes,
                );
            const body: ReactNode = (
              <>
                <IconTile
                  hue={pointing ? "gray" : look.hue}
                  icon={pointing ? "route" : look.icon}
                />
                <span className={styles.text}>
                  <b>
                    {card.edge.kind === "choice" ? (
                      <bdi>{card.edge.label}</bdi>
                    ) : pointing ? (
                      (outcome ?? t("botList.steps.then"))
                    ) : (
                      title
                    )}
                  </b>
                  <small title={detail}>
                    {card.edge.kind === "choice" && !pointing ? (
                      <span className={styles.type}>{title}</span>
                    ) : null}
                    <bdi>{detail}</bdi>
                  </small>
                </span>
                {onOpen && !pointing ? (
                  <span aria-hidden="true" className={styles.chevron}>
                    <MarketingIcon name="chevronend" />
                  </span>
                ) : null}
              </>
            );
            return (
              <li
                data-start={card === start || undefined}
                key={card.key}
                style={
                  {
                    ...place(card.column, card.row + 1),
                    "--depth": depths.get(card),
                  } as CSSProperties
                }
              >
                {outcome && !pointing ? (
                  <span className={styles.outcome}>{outcome}</span>
                ) : null}
                {onOpen && !pointing ? (
                  <button
                    className={styles.card}
                    onClick={() => onOpen(node.id)}
                    type="button"
                  >
                    {body}
                  </button>
                ) : (
                  <div className={styles.card} data-pointing={pointing}>
                    {body}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </ScrollRegion>
  );
}
