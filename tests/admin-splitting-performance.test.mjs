import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

test("ConnectionDetail splits ConnectNumber and defers unvisited Meta tabs", async () => {
  const source = await read("app/ConnectionDetail.tsx");
  assert.doesNotMatch(
    source,
    /^\s*import\s+[\s\S]*?\bfrom\s+["']\.\/ConnectNumber["']/mu,
    "ConnectionDetail must not statically import ConnectNumber",
  );
  for (const mod of [
    "./ConnectNumber",
    "./MetaSignup",
    "./MetaNumberRelease",
    "./MetaTemplatePreparation",
    "./MessageTemplates",
    "./MetaLegacyMigration",
    "./MetaCoexistence",
    "./MetaBillingDiagnostics",
    "./MetaCostUsage",
    "./MetaCustomerPaymentPolicy",
    "./MetaRouting",
    "./MetaSavedAccessActivation",
  ]) {
    assert.ok(
      source.includes(`import("${mod}")`),
      `ConnectionDetail lazily imports ${mod}`,
    );
  }
  assert.match(source, /const tabVisited = \(target: NumberTab\)/u);
  assert.match(source, /official && tabVisited\("templates"\)/u);
  assert.match(
    source,
    /official && canReadCosts && !sessionExpired && tabVisited\("costs"\)/u,
  );
  assert.match(
    source,
    /accountVisited && !sessionExpired \? <MetaLegacyMigration/u,
  );
});

test("Connections defers search filtering and memoizes NumberCard", async () => {
  const source = await read("app/Connections.tsx");
  assert.match(source, /\buseDeferredValue\b/u);
  assert.match(source, /const groupsByConnection = useMemo\(/u);
  assert.match(source, /const NumberCard = memo\(function NumberCard\(/u);
});

test("BotAutomation and bots sub-views strictly lazy-load heavy editors, tabs, and @xyflow/react", async () => {
  const [automation, flowEditor, toolCatalog, botChats, botList, canvas] =
    await Promise.all([
      read("app/BotAutomation.tsx"),
      read("app/bots/editor/FlowEditor.tsx"),
      read("app/bots/ToolCatalog.tsx"),
      read("app/bots/BotChats.tsx"),
      read("app/bots/BotList.tsx"),
      read("app/WorkflowCanvas.tsx"),
    ]);

  assert.doesNotMatch(
    automation,
    /@xyflow\/react|WorkflowCanvas|StepForm|ToolForm/u,
    "BotAutomation initial chunk never references @xyflow/react or editor forms",
  );
  for (const mod of [
    "./bots/editor/FlowEditor",
    "./bots/editor/FlowSimulator",
    "./bots/BotChats",
    "./bots/BotDialogs",
    "./bots/BotNumbers",
    "./bots/BotSteps",
    "./bots/BotVersions",
    "./TicketEventWorkflows",
    "./NativeRoutingSync",
    "./bots/ToolCatalog",
  ]) {
    assert.ok(
      automation.includes(`import("${mod}")`),
      `BotAutomation lazily imports ${mod}`,
    );
  }
  assert.match(
    automation,
    /ticketEventsVisited \|\| shownTab === "ticket-events"/u,
  );
  assert.match(
    automation,
    /<div className="bot-automation" dir=\{direction\}>/u,
  );

  for (const mod of [
    "../../WorkflowCanvas",
    "./FlowOutline",
    "./FlowSettings",
    "./FlowSimulator",
    "./StepForm",
    "./StepPicker",
  ]) {
    assert.ok(
      flowEditor.includes(`import("${mod}")`),
      `FlowEditor lazily imports ${mod}`,
    );
  }
  assert.ok(
    toolCatalog.includes('import("./ToolForm")'),
    "ToolCatalog lazily imports ToolForm",
  );
  assert.ok(
    botChats.includes('import("../MetaRouting")'),
    "BotChats lazily imports MetaThreadControl",
  );
  assert.match(botChats, /const BotChatRow = memo\(function BotChatRow\(/u);
  assert.match(botChats, /IntersectionObserver/u);
  assert.match(botList, /const BotListRow = memo\(function BotListRow\(/u);
  assert.match(botList, /const activeNumberCounts = useMemo\(/u);

  assert.match(canvas, /const StepEdgeLine = memo\(function StepEdgeLine\(/u);
  assert.match(canvas, /const PRO_OPTIONS =/u);
  assert.match(canvas, /const ariaLabels = useMemo</u);
  assert.match(canvas, /const handleNodeClick = useCallback\(/u);
});

test("Rules, ClientRouting, and Privacy code-split heavy editors and memoize lists", async () => {
  const [rules, routing, privacy] = await Promise.all([
    read("app/Rules.tsx"),
    read("app/ClientRouting.tsx"),
    read("app/settings/Privacy.tsx"),
  ]);

  for (const mod of ["./RuleEditor", "./RuleVersions", "./RuleOrder"]) {
    assert.ok(
      rules.includes(`import("${mod}")`),
      `Rules lazily imports ${mod}`,
    );
  }
  assert.match(rules, /const RuleRow = memo\(function RuleRow\(/u);

  assert.doesNotMatch(
    routing,
    /^\s*import\s+[\s\S]*?\bfrom\s+["']\.\/customers\/CustomerEditor["']/mu,
    "ClientRouting must not statically import CustomerEditor",
  );
  for (const mod of [
    "./customers/CustomerEditor",
    "./customers/CustomerTest",
    "./customers/SourceList",
    "./NativeRoutingSync",
    "./customers/ConnectedDataServices",
  ]) {
    assert.ok(
      routing.includes(`import("${mod}")`),
      `ClientRouting lazily imports ${mod}`,
    );
  }

  assert.match(
    privacy,
    /const PrivacyRequestRow = memo\(function PrivacyRequestRow\(/u,
  );
  assert.match(
    privacy,
    /const PrivacyHoldRow = memo\(function PrivacyHoldRow\(/u,
  );
  assert.match(privacy, /const scopeNames = useMemo</u);
  assert.match(privacy, /const policyBlockers = useMemo\(/u);
});

test("PlatformConsole and PlatformBilling lazy-load heavy tabs, parallelize fetches, and memoize rows", async () => {
  const [consoleSource, billingSource, settingsSource, releasesSource] =
    await Promise.all([
      read("app/platform/PlatformConsole.tsx"),
      read("app/platform/PlatformBilling.tsx"),
      read("app/platform/PlatformSettings.tsx"),
      read("app/platform/ReleaseManagement.tsx"),
    ]);

  for (const mod of [
    "./PlatformAudit",
    "./MetaDeletionReview",
    "./MetaTransitionOperator",
    "./OwnerInvitation",
    "./PlatformSettings",
    "./ReleaseManagement",
    "./MetaCostManagement",
    "./OperatorRoles",
    "./SendingStop",
    "./PlatformBilling",
    "./WorkspaceClosing",
  ]) {
    assert.ok(
      consoleSource.includes(`import("${mod}")`),
      `PlatformConsole lazily imports ${mod}`,
    );
  }
  assert.match(consoleSource, /openedPlaces\.has\("releases"\)/u);
  assert.match(consoleSource, /openedPlaces\.has\("reviews"\)/u);
  assert.match(consoleSource, /openedPlaces\.has\("costs"\)/u);
  assert.match(consoleSource, /const TenantRow = memo\(function TenantRow\(/u);
  assert.match(consoleSource, /speculativeOverview/u);
  assert.doesNotMatch(consoleSource, />\s*Zammad\s*</u);

  assert.ok(
    billingSource.includes('import("./PlatformZatca")'),
    "PlatformBilling lazily imports PlatformZatca",
  );
  assert.match(
    settingsSource,
    /const FeatureWorkspaceRow = memo\(function FeatureWorkspaceRow\(/u,
  );
  assert.match(
    releasesSource,
    /const WorkspaceVersionRow = memo\(function WorkspaceVersionRow\(/u,
  );
});

test("no split module imports next/* runtime helpers (Storybook isolation)", async () => {
  const files = [
    "app/ConnectionDetail.tsx",
    "app/Connections.tsx",
    "app/BotAutomation.tsx",
    "app/WorkflowCanvas.tsx",
    "app/bots/editor/FlowEditor.tsx",
    "app/bots/BotChats.tsx",
    "app/bots/BotList.tsx",
    "app/bots/BotVersions.tsx",
    "app/bots/ToolCatalog.tsx",
    "app/Rules.tsx",
    "app/RuleEditor.tsx",
    "app/ClientRouting.tsx",
    "app/settings/Privacy.tsx",
    "app/platform/PlatformConsole.tsx",
    "app/platform/PlatformBilling.tsx",
    "app/platform/PlatformSettings.tsx",
    "app/platform/ReleaseManagement.tsx",
  ];
  for (const file of files) {
    const source = await read(file);
    assert.doesNotMatch(
      source,
      /from\s+["']next(?:\/|["'])/u,
      `${file} must not import next/* so Storybook builds stay isolated`,
    );
  }
});
