import type { Pool } from "pg";
import type { MessagingAdapterRegistry } from "../../../packages/connectors/src/messaging-adapter-registry.js";
import { settleAll } from "./settle.js";
import type { DueTenantWork, DurableSchedulerStore, DurableWorkType } from "./durable-scheduler.js";

type DueRow = { tenant_id: string; work_type: string };
type MetaScan = { nextCursor: string | null; examined: number; ready: Array<{tenantId:string;eventId:string}> };
const uuid=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export class DurableSchedulerRepository implements DurableSchedulerStore {
  private metaCursor: string | null = null;
  private scanTail: Promise<void> = Promise.resolve();
  private readonly discoverCanonical: boolean;

  // Pass the same binding-scoped factory as the outbox. Discovery has no
  // binding or credentials and must never retain or invoke the factory.
  constructor(private readonly pool: Pool, canonicalRegistry?: (...args: never[]) => Promise<MessagingAdapterRegistry>) {
    this.discoverCanonical = typeof canonicalRegistry === "function";
  }

  dueWork(limit = 200): Promise<DueTenantWork[]> {
    // Serialize the existing process-owned cursor, including direct callers.
    const result=this.scanTail.then(()=>this.readDueWork(limit));
    this.scanTail=result.then(()=>undefined,()=>undefined);
    return result;
  }

  private async readDueWork(limit:number):Promise<DueTenantWork[]> {
    // Only ordinary discovery depends on queuing group syncs first.
    const [result,scanned,webhooks,canonical]=await settleAll([
      this.pool.query("SELECT app.queue_due_group_syncs($1)", [limit])
        .then(()=>this.pool.query<DueRow>("SELECT tenant_id,work_type FROM app.list_due_worker_tenants($1)",[limit])),
      this.pool.query<{page:unknown}>("SELECT app.scan_meta_direct_transition_work($1,$2) AS page",[Math.min(limit,32),this.metaCursor]),
      this.pool.query<{tenant_id:string}>("SELECT tenant_id FROM app.list_due_webhook_tenants($1)",[limit]),
      this.discoverCanonical
        ? this.pool.query<{tenant_id:string}>("SELECT tenant_id FROM app.list_due_canonical_delivery_tenants($1)", [limit])
        : undefined,
    ] as const);
    const page=parseScan(scanned.rows[0]?.page);
    const work:DueTenantWork[]=result.rows.map(row=>({tenantId:row.tenant_id,workType:workType(row.work_type)}));
    work.push(...webhooks.rows.map(row=>({tenantId:row.tenant_id,workType:"webhook" as const})));
    const deliveries=new Map<string,DueTenantWork>();
    if (canonical?.rows.length || page.ready.length) {
      for (const item of work) {
        if (item.workType === "delivery" && !deliveries.has(item.tenantId)) deliveries.set(item.tenantId, item);
      }
    }
    const deliveryFor = (tenantId: string) => {
      let item = deliveries.get(tenantId);
      if (!item) {
        item = { tenantId, workType: "delivery" };
        work.push(item);
        deliveries.set(tenantId, item);
      }
      return item;
    };
    for (const row of canonical?.rows ?? []) deliveryFor(row.tenant_id);
    for(const ready of page.ready){
      const item = deliveryFor(ready.tenantId);
      item.metaTransitionEventIds=[...new Set([...(item.metaTransitionEventIds??[]),ready.eventId])];
    }
    // Advance only after the complete page and ordinary discovery succeeded.
    // A queue failure/deduplicated wake does not remove DB work: wrap reexamines it.
    this.metaCursor=page.nextCursor;
    return work;
  }
}

function parseScan(value:unknown):MetaScan {
  if(!value||typeof value!=="object")throw new Error("Invalid Meta transition scan");
  const input=value as Partial<MetaScan>;
  if(typeof input.examined!=="number"||!Number.isSafeInteger(input.examined)||input.examined<0||input.examined>32
    || !(input.nextCursor===null||typeof input.nextCursor==="string"&&uuid.test(input.nextCursor))
    || !Array.isArray(input.ready)||input.ready.length>input.examined)throw new Error("Invalid Meta transition scan");
  for(const row of input.ready)if(!row||typeof row.tenantId!=="string"||!uuid.test(row.tenantId)
    ||typeof row.eventId!=="string"||!uuid.test(row.eventId))throw new Error("Invalid Meta transition scan");
  if(input.examined===0&&input.nextCursor!==null||input.examined>0&&input.nextCursor===null)throw new Error("Invalid Meta transition scan");
  return input as MetaScan;
}
function workType(value:string):DurableWorkType {
  if(value==="delivery"||value==="inbound"||value==="connection"||value==="privacy"||value==="routing")return value;
  throw new Error("Database returned an unsupported durable work type");
}
