import type { InboxUpload } from "../../lib/inbox-contract";

export type StagedFiles = {
  cache: string;
  files: InboxUpload[];
};

/** Stages one file for a reply or note. Rejects with the HTTP status. */
export async function stageFile(
  mutationHeaders: Record<string, string>,
  ticketId: string,
  cache: string,
  file: File,
): Promise<InboxUpload[]> {
  const headers = { ...mutationHeaders };
  delete headers["content-type"];
  delete headers["Content-Type"];
  const body = new FormData();
  body.set("operation", "TICKET_UPLOAD");
  body.set(
    "input",
    JSON.stringify({ ticket_id: ticketId, upload_cache_id: cache }),
  );
  body.set("file", file, file.name);
  const response = await fetch("/api/inbox/upload", {
    method: "POST",
    headers,
    body,
  });
  if (!response.ok)
    throw Object.assign(new Error("Upload failed"), {
      status: response.status,
    });
  const result = (await response.json()) as {
    items: Array<{
      id: string;
      filename: string;
      mime_type: string;
      size: number;
    }>;
  };
  return result.items.map((item) => ({
    id: item.id,
    name: item.filename,
    bytes: item.size,
    mime_type: item.mime_type,
  }));
}
