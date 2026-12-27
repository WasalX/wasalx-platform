import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { appendAudit } from "./audit.js";
import type { DatabaseService } from "./database.service.js";
import type { AuthenticatedRequest, Principal } from "./types.js";

// Notes for staff in a group chat. This file only knows the group_notes table: it must never
// write a message or a delivery, because a note must not reach WhatsApp.
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const NOTE_LIMIT = 4096;
const NOTES_PER_PAGE = 200;
const NOTE_COLUMNS =
  "note.id,note.author_name AS author,note.body AS text,note.created_at";

type GroupNote = {
  id: string;
  author: string;
  text: string;
  created_at: string | Date;
};
type Message = { id: string; provider_timestamp: string };
type MessagePage = { items: Message[]; next_cursor: string | null };

function noteInput(input: Record<string, unknown>) {
  const { group_id: groupId, request_token: id, text: value } = input;
  if (
    Object.keys(input).sort().join(",") !== "group_id,request_token,text" ||
    typeof groupId !== "string" ||
    !UUID.test(groupId) ||
    typeof id !== "string" ||
    !UUID.test(id) ||
    typeof value !== "string"
  )
    throw new BadRequestException("Note is invalid");
  const text = value.replace(/\r\n?/gu, "\n").trim();
  if (!text || [...text].length > NOTE_LIMIT || /[^\P{Cc}\t\n]/u.test(text))
    throw new BadRequestException("Note is invalid");
  return { groupId: groupId.toLowerCase(), id: id.toLowerCase(), text };
}

/** Adds a note. `checkAccess` asks the help desk, which knows who may open the group. */
export async function addGroupNote(
  database: DatabaseService,
  request: AuthenticatedRequest,
  input: Record<string, unknown>,
  checkAccess: (groupId: string) => Promise<unknown>,
) {
  const { groupId, id, text } = noteInput(input);
  const { tenantId, userId } = request.principal;
  await checkAccess(groupId);
  return database.withTenant(tenantId, async (client) => {
    const group = await client.query(
      `SELECT 1 FROM whatsapp_groups g
         JOIN tenant_settings tenant ON tenant.tenant_id=g.tenant_id
         JOIN group_workspace_settings workspace
           ON workspace.tenant_id=g.tenant_id AND workspace.whatsapp_group_id=g.id
        WHERE g.tenant_id=$1 AND g.id=$2 AND tenant.group_workspace_enabled AND workspace.capture_enabled
        FOR SHARE OF g,workspace`,
      [tenantId, groupId],
    );
    if (!group.rowCount)
      throw new NotFoundException("Group workspace was not found");
    // The lock keeps the person active until the note is saved.
    const author = (
      await client.query<{ name: string }>(
        `SELECT left(COALESCE(NULLIF(btrim(author.display_name),''),author.email),320) AS name
           FROM tenant_memberships membership JOIN users author ON author.id=membership.user_id
          WHERE membership.tenant_id=$1 AND membership.user_id=$2
            AND membership.state='ACTIVE' AND membership.role<>'auditor'
          FOR SHARE OF membership`,
        [tenantId, userId],
      )
    ).rows[0];
    if (!author)
      throw new ForbiddenException("Workspace access is unavailable");
    const added = (
      await client.query<GroupNote>(
        `INSERT INTO group_notes AS note (tenant_id,id,whatsapp_group_id,author_user_id,author_name,body)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,id) DO NOTHING RETURNING ${NOTE_COLUMNS}`,
        [tenantId, id, groupId, userId, author.name, text],
      )
    ).rows[0];
    if (added) {
      await appendAudit(client, request.principal, {
        action: "group_workspace.note_added",
        targetType: "whatsapp_group",
        targetId: groupId,
        requestId: String(request.id),
        newValue: { note_id: id },
      });
      return { note: added };
    }
    const existing = (
      await client.query<GroupNote>(
        `SELECT ${NOTE_COLUMNS} FROM group_notes note
          WHERE note.tenant_id=$1 AND note.id=$2 AND note.whatsapp_group_id=$3
            AND note.author_user_id=$4 AND note.body=$5`,
        [tenantId, id, groupId, userId, text],
      )
    ).rows[0];
    if (!existing)
      throw new ConflictException("This request was used for another note");
    return { note: existing };
  });
}

/**
 * Adds the notes written in the time a page of messages covers. The help desk answered with the
 * page, so this person may read the group. The messages, their order and their cursor stay the
 * same, so notes never shift a page. Only when a page covers more than 200 notes does it end
 * earlier, at a message, and the next page continues there.
 */
export async function withGroupNotes(
  database: DatabaseService,
  principal: Principal,
  operation: string,
  input: Record<string, unknown>,
  result: unknown,
) {
  if (operation !== "GROUP_MESSAGES" && operation !== "GROUP_CONTEXT")
    return result;
  const page = result as MessagePage;
  const { items } = page;
  // Both answers are newest first. A context shows ten later messages; fewer means it reaches the end.
  const target = items.findIndex((item) => item.id === input.message_id);
  const until =
    operation === "GROUP_CONTEXT" && target >= 10
      ? items[0]!.provider_timestamp
      : null;
  const notes = await database.rows<GroupNote>(
    principal.tenantId,
    `SELECT ${NOTE_COLUMNS} FROM group_notes note
       JOIN tenant_settings tenant ON tenant.tenant_id=note.tenant_id
       JOIN group_workspace_settings workspace
         ON workspace.tenant_id=note.tenant_id AND workspace.whatsapp_group_id=note.whatsapp_group_id
      WHERE note.tenant_id=$1 AND note.whatsapp_group_id=$2
        AND tenant.group_workspace_enabled AND workspace.capture_enabled
        AND note.created_at>=workspace.enabled_at
        AND ($3::timestamptz IS NULL OR note.created_at>=$3)
        AND ($4::timestamptz IS NULL OR note.created_at<$4)
        AND ($5::uuid IS NULL OR note.created_at<COALESCE(
          (SELECT provider_timestamp FROM normalized_messages WHERE tenant_id=$1 AND id=$5),
          (SELECT created_at FROM delivery_outbox WHERE tenant_id=$1 AND id=$5)))
      ORDER BY note.created_at DESC,note.id DESC LIMIT ${NOTES_PER_PAGE}`,
    [
      principal.tenantId,
      input.group_id,
      page.next_cursor ? (items.at(-1)?.provider_timestamp ?? null) : null,
      until,
      input.before ?? null,
    ],
  );
  if (operation === "GROUP_CONTEXT" || notes.length < NOTES_PER_PAGE)
    return { ...page, notes };
  const oldest = new Date(notes.at(-1)!.created_at).getTime();
  const kept = items.filter(
    (item, index) => !index || Date.parse(item.provider_timestamp) >= oldest,
  );
  return {
    ...page,
    items: kept,
    next_cursor:
      kept.length < items.length ? kept.at(-1)!.id : page.next_cursor,
    notes,
  };
}
