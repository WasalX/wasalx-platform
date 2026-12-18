import type { MessageDictionary } from "../../translate.ts";

/** Costs, statements and reviews in the operators' console. */
export const englishOperatorToolsMessages = {
  "operatorTools.prices.add": "Add prices",
  "operatorTools.prices.empty": "No prices for this account yet.",
  "operatorTools.prices.name": "{market}, {period}",
  "operatorTools.prices.markets": "Markets: {count}",
  "operatorTools.state.draft": "Draft",
  "operatorTools.state.inUse": "In use",
  "operatorTools.state.replaced": "Replaced",
  "operatorTools.statements.add": "Add statement",
  "operatorTools.statements.publish": "Publish",
  "operatorTools.review": "Review",
  "operatorTools.view": "View",
  "operatorTools.actionFor": "{action}: {name}",
  "operatorTools.deletion.request": "Request {code}",
  "operatorTools.deletion.received": "Received {date}",
  "operatorTools.deletion.reviewFor": "Review: {name}",
  "operatorTools.deletion.find": "Find by confirmation code",
  "operatorTools.deletion.fileRequired": "Choose an evidence file.",
  "operatorTools.deletion.state.SCOPE_REVIEW_REQUIRED": "To review",
  "operatorTools.deletion.state.NEEDS_INFORMATION": "Needs information",
  "operatorTools.deletion.state.HELD": "On hold",
  "operatorTools.deletion.state.REFUSED": "Declined",
} as const satisfies MessageDictionary;
