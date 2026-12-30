import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const holdKey = (scopeType, scopeValue) =>
  sha256(`${scopeType}\0${scopeValue}`);

/** Proves messaging redaction uses the canonical privacy hold key contract. */
export async function verifyOmnichannelMessagingPrivacy(adminUrl, appUrl) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  const userId = randomUUID();
  const otherUserId = randomUUID();
  const channelTypeId = randomUUID();
  const adapterId = randomUUID();
  const connectionId = randomUUID();
  const revisionId = randomUUID();
  const conversationId = randomUUID();
  const addressId = randomUUID();
  const messageId = randomUUID();
  const jobId = randomUUID();
  const holdId = randomUUID();
  const leaseId = randomUUID();
  const addressValue = "+15550100001";
  await Promise.all([admin.connect(), app.connect()]);
  try {
    await admin.query(
      `INSERT INTO tenants(id,name,slug,state)
       VALUES ($1,'Synthetic messaging privacy tenant',$2,'ACTIVE')`,
      [tenantId, `synthetic-messaging-privacy-${tenantId}`],
    );
    await admin.query(
      `INSERT INTO users(id,oidc_subject,email,display_name)
       VALUES ($1,$2,$3,'Synthetic messaging privacy user')`,
      [
        userId,
        `synthetic-messaging-privacy-${userId}`,
        `synthetic-messaging-privacy-${userId}@example.invalid`,
      ],
    );
    await admin.query(
      `INSERT INTO tenant_memberships(tenant_id,user_id,role)
       VALUES ($1,$2,'agent')`,
      [tenantId, userId],
    );
    await admin.query(
      `INSERT INTO tenants(id,name,slug,state)
       VALUES ($1,'Synthetic other messaging tenant',$2,'ACTIVE')`,
      [otherTenantId, `synthetic-messaging-other-${otherTenantId}`],
    );
    await admin.query(
      `INSERT INTO users(id,oidc_subject,email,display_name)
       VALUES ($1,$2,$3,'Synthetic other messaging user')`,
      [
        otherUserId,
        `synthetic-messaging-other-${otherUserId}`,
        `synthetic-messaging-other-${otherUserId}@example.invalid`,
      ],
    );
    await admin.query(
      `INSERT INTO tenant_memberships(tenant_id,user_id,role)
       VALUES ($1,$2,'agent')`,
      [otherTenantId, otherUserId],
    );
    await admin.query(
      `INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name)
       VALUES ($1,$2,'SYNTHETIC','Synthetic messaging')`,
      [channelTypeId, tenantId],
    );
    await admin.query(
      `INSERT INTO messaging_provider_adapters(
         id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot
       ) VALUES ($1,$2,$3,'synthetic','Synthetic provider','{}'::jsonb)`,
      [adapterId, tenantId, channelTypeId],
    );
    await admin.query(
      `INSERT INTO messaging_connections(
         id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference
       ) VALUES ($1,$2,$3,$4,'Synthetic connection','secret://synthetic/messaging')`,
      [connectionId, tenantId, channelTypeId, adapterId],
    );
    await admin.query(
      `INSERT INTO messaging_connection_revisions(
         id,tenant_id,connection_id,revision_no,configuration,capability_snapshot,created_by
       ) VALUES ($1,$2,$3,1,'{}'::jsonb,'{}'::jsonb,$4)`,
      [revisionId, tenantId, connectionId, userId],
    );
    await assert.rejects(
      admin.query(
        `INSERT INTO messaging_connection_revisions(
           tenant_id,connection_id,revision_no,configuration,capability_snapshot,created_by
         ) VALUES ($1,$2,2,'{}'::jsonb,'{}'::jsonb,$3)`,
        [tenantId, connectionId, otherUserId],
      ),
      (error) => error?.code === "23503",
      "cross-tenant revision attribution is rejected by the composite membership foreign key",
    );
    await admin.query(
      `INSERT INTO messaging_conversations(
         id,tenant_id,connection_id,channel_type_id,external_conversation_id
       ) VALUES ($1,$2,$3,$4,'synthetic-conversation')`,
      [conversationId, tenantId, connectionId, channelTypeId],
    );
    await admin.query(
      `INSERT INTO messaging_participant_addresses(
         id,tenant_id,conversation_id,address_type,address_value,address_sha256
       ) VALUES ($1,$2,$3,'PHONE',$4,$5)`,
      [addressId, tenantId, conversationId, addressValue, sha256(addressValue)],
    );
    await admin.query(
      `INSERT INTO messaging_messages(
         id,tenant_id,conversation_id,external_message_id,direction,
         recipient_addresses,message_type,text_content,content,sent_at
       ) VALUES ($1,$2,$3,'synthetic-message','INBOUND','["+15550100001"]',
         'TEXT','retained message','{"body":"retained"}'::jsonb,clock_timestamp())`,
      [messageId, tenantId, conversationId],
    );
    await admin.query(
      `INSERT INTO privacy_legal_holds(
         id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by
       ) VALUES ($1,$2,'PARTICIPANT',$3,$4,'Synthetic messaging hold',$5)`,
      [
        holdId,
        tenantId,
        addressValue,
        holdKey("PARTICIPANT", addressValue),
        userId,
      ],
    );
    await admin.query(
      `INSERT INTO privacy_jobs(
         id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key,
         state,stage,attempts,lease_id,lease_expires_at,fencing_token
       ) VALUES ($1::uuid,$2::uuid,'DELETE','PARTICIPANT',$3,'DELETE_TICKETS',$1::text,
         'RUNNING','DISCOVER',1,$4,clock_timestamp()+interval '10 minutes',1)`,
      [jobId, tenantId, addressValue, leaseId],
    );
    await admin.query(
      `INSERT INTO privacy_job_targets(
         tenant_id,job_id,target_type,target_id,target_sha256,state
       ) VALUES ($1,$2,'MESSAGING_MESSAGE',$3,$4,'PENDING')`,
      [tenantId, jobId, messageId, sha256(messageId)],
    );
    await admin.query("UPDATE privacy_jobs SET stage='LOCAL' WHERE id=$1", [
      jobId,
    ]);
    await admin.query("SELECT set_config('app.tenant_id',$1,false)", [
      tenantId,
    ]);
    const held = await admin.query(
      `SELECT app.messaging_privacy_hold_active($1,'MESSAGING_MESSAGE',$2) AS active,
              scope_sha256=encode(digest(convert_to(scope_type,'UTF8')||decode('00','hex')||convert_to(scope_value,'UTF8'),'sha256'),'hex') AS canonical
         FROM privacy_legal_holds
        WHERE id=$3`,
      [tenantId, messageId, holdId],
    );
    assert.deepEqual(held.rows[0], { active: true, canonical: true });
    const crossTenantProbe = await admin.query(
      `SELECT app.messaging_privacy_hold_active($1,'MESSAGING_MESSAGE',$2) AS active`,
      [otherTenantId, messageId],
    );
    assert.equal(
      crossTenantProbe.rows[0].active,
      false,
      "cross-tenant legal-hold probing fails closed",
    );

    await app.query("BEGIN");
    await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
    await assert.rejects(
      app.query(
        `UPDATE messaging_messages
            SET text_content=NULL,content='{"redacted":true}'::jsonb,redacted_at=clock_timestamp()
          WHERE id=$1`,
        [messageId],
      ),
      (error) => error?.code === "55000",
      "a participant legal hold blocks admitted message redaction",
    );
    await app.query("ROLLBACK");
    assert.equal(
      (
        await admin.query(
          "SELECT text_content FROM messaging_messages WHERE id=$1",
          [messageId],
        )
      ).rows[0].text_content,
      "retained message",
    );

    await admin.query(
      "UPDATE privacy_legal_holds SET state='RELEASED',released_at=clock_timestamp(),released_by=$2 WHERE id=$1",
      [holdId, userId],
    );
    await app.query("BEGIN");
    await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
    await app.query(
      `UPDATE messaging_messages
          SET text_content=NULL,content='{"redacted":true}'::jsonb,redacted_at=clock_timestamp()
        WHERE id=$1`,
      [messageId],
    );
    await app.query("COMMIT");
    assert.deepEqual(
      (
        await admin.query(
          "SELECT text_content,content->>'redacted' AS redacted FROM messaging_messages WHERE id=$1",
          [messageId],
        )
      ).rows[0],
      { text_content: null, redacted: "true" },
      "message redaction succeeds after the hold is released",
    );
    return {
      canonicalHold: true,
      heldRedactionBlocked: true,
      releasedRedactionSucceeded: true,
    };
  } finally {
    await app.query("ROLLBACK").catch(() => {});
    await admin.query("SET session_replication_role = replica");
    await admin.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [tenantId, otherTenantId],
    ]);
    await Promise.all([admin.end(), app.end()]);
  }
}
