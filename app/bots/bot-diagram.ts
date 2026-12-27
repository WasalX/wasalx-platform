import type { BotFlowDefinition } from "../../packages/core/src/bot-flow";

/** What leads to a card: an answer the customer picks, or how an action ended. */
type Edge =
  | { kind: "next" }
  | { kind: "choice"; label: string }
  | { kind: "success" }
  | { kind: "failure" }
  | { kind: "entry" };
export type DiagramCard = {
  key: string;
  /** Index of the step, or null when the card only points at a step drawn elsewhere. */
  index: number | null;
  /** The step a pointing card leads to. */
  target: number;
  edge: Edge;
  parent: DiagramCard | null;
  children: DiagramCard[];
  /** Column (may be a half) and row. */
  column: number;
  row: number;
};

/** Draws every step once, under the first step that leads to it; a second way there becomes a pointing card. */
export function botDiagram(definition: BotFlowDefinition) {
  const places = new Map(
    definition.nodes.map((node, index) => [node.id, index]),
  );
  const drawn = new Set<string>();
  const cards: DiagramCard[] = [];
  const add = (id: string, edge: Edge, parent: DiagramCard | null) => {
    const target = places.get(id);
    if (target === undefined) return null;
    const first = !drawn.has(id);
    drawn.add(id);
    const card: DiagramCard = {
      key: first
        ? id
        : `${parent?.key ?? ""}>${edge.kind === "choice" ? edge.label : edge.kind}>${id}`,
      index: first ? target : null,
      target,
      edge,
      parent,
      children: [],
      column: 0,
      row: parent ? parent.row + 1 : 0,
    };
    parent?.children.push(card);
    cards.push(card);
    return first ? card : null;
  };
  const roots: DiagramCard[] = [];
  const grow = (id: string) => {
    const root = add(id, { kind: "entry" }, null);
    if (!root) return;
    roots.push(root);
    // Breadth first, so a step stands as near to the start as it can.
    const waiting = [root];
    for (let card = waiting.shift(); card; card = waiting.shift()) {
      const node = definition.nodes[card.target]!;
      const edges: [string, Edge][] =
        node.type === "choice"
          ? node.options.map((option) => [
              option.next,
              { kind: "choice", label: option.label },
            ])
          : node.type === "action"
            ? [
                [node.onSuccess, { kind: "success" }],
                [node.onFailure, { kind: "failure" }],
              ]
            : "next" in node
              ? [[node.next, { kind: "next" }]]
              : [];
      for (const [next, edge] of edges) {
        const child = add(next, edge, card);
        if (child) waiting.push(child);
      }
    }
  };
  grow(definition.start);
  // Steps that only a word, the main menu or a handover leads to stand beside the first conversation.
  for (const node of definition.nodes) if (!drawn.has(node.id)) grow(node.id);

  let columns = 0;
  const place = (card: DiagramCard) => {
    if (!card.children.length) {
      card.column = columns++;
      return;
    }
    card.children.forEach(place);
    card.column = (card.children[0]!.column + card.children.at(-1)!.column) / 2;
  };
  roots.forEach(place);
  const ordered: DiagramCard[] = [];
  const list = (card: DiagramCard) => {
    ordered.push(card);
    card.children.forEach(list);
  };
  roots.forEach(list);
  return {
    cards: ordered,
    columns,
    rows: Math.max(0, ...ordered.map((card) => card.row)) + 1,
  };
}
