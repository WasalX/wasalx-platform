const tenantRoles = [
  "tenant_owner",
  "tenant_admin",
  "supervisor",
  "agent",
  "auditor",
];
const nonOwners = tenantRoles.slice(1);
const administrators = tenantRoles.slice(0, 2);
const inboxRoles = tenantRoles.slice(1, 4);
const locales = ["en", "ar"];
const phoneAndDesktop = ["desktop", "mobile-390"];
const tablet = ["tablet-820"];
const everyViewport = [...phoneAndDesktop, ...tablet];

function application(
  inputs,
  roles,
  projects = phoneAndDesktop,
  languages = locales,
) {
  return { suite: "application", inputs, roles, projects, locales: languages };
}

function platform(inputs, projects = phoneAndDesktop) {
  return { suite: "platform", inputs, roles: ["platform"], projects, locales };
}

// The rows describe the existing Playwright registrations. Paths are anchored
// at the repository root, and include API and service boundaries where known.
export const criticalJourneys = {
  J01: application(
    /^(?:app\/(?:auth\/|api\/workspaces\/)|lib\/[^/]*(?:session|request-auth)|tests\/e2e\/slice-three-access\.fixture)/u,
    nonOwners,
  ),
  J02: { suite: "identity", executions: 4 },
  J03: { suite: "identity", executions: 4 },
  J04: application(
    /^(?:app\/(?:Privacy|api\/privacy\/)|services\/[^/]+\/src\/privacy|tests\/e2e\/privacy-settings\.fixture)/u,
    ["tenant_owner"],
  ),
  J05: application(
    /^(?:app\/(?:Privacy|api\/privacy\/)|services\/[^/]+\/src\/privacy|tests\/e2e\/privacy-settings\.fixture)/u,
    administrators,
  ),
  J06: application(
    /^(?:app\/(?:Audit|api\/audit\/)|services\/control-api\/src\/audit|tests\/e2e\/audit-workspace\.fixture)/u,
    tenantRoles,
    everyViewport,
  ),
  J07: application(
    /^(?:app\/(?:Inbox|api\/(?:auth|inbox)\/)|lib\/inbox|tests\/e2e\/slice-one-inbox\.fixture)/u,
    inboxRoles,
  ),
  J08: application(
    /^(?:app\/(?:Inbox|api\/inbox\/)|lib\/(?:inbox|media-upload)|tests\/e2e\/slice-one-inbox\.fixture)/u,
    inboxRoles,
    everyViewport,
  ),
  J09: application(
    /^(?:app\/(?:Bot|Automation|api\/bot-flows\/)|packages\/zammad\/|services\/connector-worker\/src\/bot-action|tests\/e2e\/handoff-retry\.fixture)/u,
    tenantRoles,
  ),
  J10: application(
    /^(?:app\/(?:Deliveries|Delivery|api\/deliveries\/)|services\/[^/]+\/src\/deliver|tests\/e2e\/slice-four\.fixture)/u,
    ["supervisor"],
  ),
  J11: platform(
    /^(?:app\/(?:privacy\/meta-deletion\/|api\/meta-deletion\/)|services\/control-api\/src\/meta-deletion|tests\/e2e\/meta-deletion-operator\.spec)/u,
    everyViewport,
  ),
  J12: application(
    /^(?:app\/(?:Group|api\/(?:groups|group-workspace)\/)|services\/control-api\/src\/group-|tests\/e2e\/group-invite\.fixture)/u,
    ["tenant_admin"],
  ),
  J13: platform(
    /^(?:app\/(?:api\/(?:platform-console|support-access)\/|platform\/)|services\/control-api\/src\/support-access|tests\/e2e\/platform-operations\.spec)/u,
  ),
  J14: application(
    /^(?:app\/(?:Team|api\/(?:team|invitations)\/)|services\/control-api\/src\/invitation)/u,
    ["tenant_owner"],
    ["desktop"],
    ["en"],
  ),
  J15: platform(
    /^(?:app\/(?:api\/platform-console\/|platform\/)|services\/(?:tenant-provisioner|workspace-provider)\/|tests\/e2e\/platform-operations\.spec)/u,
  ),
  J16: platform(
    /^(?:app\/(?:api\/platform-console\/|platform\/)|services\/control-api\/src\/waha-worker|tests\/e2e\/platform-operations\.spec)/u,
    everyViewport,
  ),
  J17: application(
    /^(?:app\/(?:Connection|api\/connections\/)|packages\/connectors\/src\/waha|tests\/e2e\/connection-recovery\.fixture)/u,
    administrators,
    tablet,
  ),
  J18: application(
    /^(?:app\/(?:Connection|MetaSignup|api\/connections\/)|services\/control-api\/src\/meta-signup|tests\/e2e\/connection-recovery\.fixture)/u,
    administrators,
    tablet,
  ),
  J19: application(
    /^(?:app\/(?:Connection|MetaAccount|api\/connections\/)|services\/[^/]+\/src\/meta-account-transition|tests\/e2e\/meta-account-transition-execution\.spec)/u,
    tenantRoles,
  ),
  J20: platform(
    /^(?:app\/(?:api\/platform-console\/|platform\/)|services\/[^/]+\/src\/meta-account-transition|tests\/e2e\/meta-transition-operator\.spec)/u,
    everyViewport,
  ),
  J21: application(
    /^(?:app\/(?:MetaCost|api\/meta-costs\/)|packages\/core\/src\/meta-cost|services\/control-api\/src\/meta-cost|tests\/e2e\/meta-cost(?:-captures\.fixture|\.spec))/u,
    tenantRoles,
  ),
  J22: application(
    /^(?:app\/(?:ClientRouting|api\/client-routing\/)|services\/connector-worker\/src\/routing-sync|tests\/e2e\/slice-one\.fixture)/u,
    ["tenant_admin"],
    everyViewport,
  ),
  J23: application(
    /^(?:app\/(?:TicketWorkflow|api\/bot-flows\/)|packages\/core\/src\/ticket-event|tests\/e2e\/slice-one-admin-access\.fixture)/u,
    ["tenant_admin"],
  ),
  J24: application(
    /^(?:app\/(?:Rule|api\/rule-sets\/)|services\/control-api\/src\/rule-governance|tests\/e2e\/slice-four-tablet\.fixture)/u,
    ["tenant_admin"],
    tablet,
  ),
  J25: application(
    /^(?:app\/(?:Connection|ClientRouting|api\/client-routing\/)|services\/control-api\/src\/routing-connectors|tests\/e2e\/slice-four\.fixture)/u,
    ["tenant_admin"],
  ),
};

export function browserShards(journeys) {
  const shards = new Map();
  for (const id of journeys) {
    const {
      suite,
      roles,
      projects,
      locales: languages,
      executions,
    } = criticalJourneys[id];
    if (suite === "identity") {
      shards.set(id, {
        suite,
        role: "identity",
        project: id,
        locale: "en-ar",
        journeys: [id],
        executions,
      });
      continue;
    }
    for (const locale of languages) {
      for (const role of roles) {
        for (const project of projects) {
          const key = [suite, locale, role, project].join("/");
          if (!shards.has(key))
            shards.set(key, { suite, locale, role, project, journeys: [] });
          shards.get(key).journeys.push(id);
        }
      }
    }
  }
  // Separate the largest role/viewport groups so fixtures and cases fit the job cap.
  const maxJourneys = 5;
  return [...shards.values()].flatMap(({ journeys: tags, ...shard }) => {
    const batches = [];
    for (let index = 0; index < tags.length; index += maxJourneys) {
      const batch = tags.slice(index, index + maxJourneys);
      batches.push({ ...shard, journeys: batch, executions: batch.length });
    }
    return batches;
  });
}
