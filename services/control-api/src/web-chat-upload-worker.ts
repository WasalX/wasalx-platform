import {
  HttpException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from "@nestjs/common";
import {
  MediaUploadAdmission,
  WEB_CHAT_UPLOAD,
  type WebChatUpload,
} from "@wasalx/core/media";
import type { TenantDrainService } from "./tenant-drain.service.js";

const admission = new MediaUploadAdmission(2, 1);
const busy = () => new HttpException("Too many uploads in progress", 429);
const unavailable = () => new ServiceUnavailableException("Upload unavailable");

// Send only committed reservations. The caller must resolve the grant again
// under the live visitor lock before acknowledging it, including on replay.
export async function sendWebChatUpload(
  drain: Pick<TenantDrainService, "issueWebChatUploadToken">,
  { tenantId, id, bytes }: WebChatUpload,
): Promise<void> {
  if (
    typeof tenantId !== "string" ||
    typeof id !== "string" ||
    !WEB_CHAT_UPLOAD.uuid.test(tenantId) ||
    !WEB_CHAT_UPLOAD.uuid.test(id) ||
    !(bytes instanceof Uint8Array) ||
    !bytes.byteLength ||
    bytes.byteLength > WEB_CHAT_UPLOAD.maximumBytes
  )
    throw new UnprocessableEntityException("Invalid upload");

  const release = admission.tryAcquire(tenantId);
  if (!release) throw busy();
  let status: number;
  try {
    const base = new URL(process.env.CONNECTOR_WORKER_INTERNAL_URL ?? "");
    if (
      !["http:", "https:"].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.pathname !== "/" ||
      base.search ||
      base.hash
    )
      throw unavailable();
    const token = await drain.issueWebChatUploadToken(
      tenantId,
      id,
      bytes.byteLength,
    );
    const response = await fetch(new URL(WEB_CHAT_UPLOAD.path + id, base), {
      method: "PUT",
      redirect: "error",
      signal: AbortSignal.timeout(WEB_CHAT_UPLOAD.lifetimeSeconds * 1000),
      headers: {
        authorization: `Bearer ${token}`,
        "x-tenant-id": tenantId,
        "content-type": "application/octet-stream",
        "content-length": String(bytes.byteLength),
      },
      body: Uint8Array.from(bytes).buffer,
    });
    status = response.status;
    await response.body?.cancel();
  } catch {
    throw unavailable();
  } finally {
    release();
  }
  if (status === 429) throw busy();
  if (status === 422) throw new UnprocessableEntityException("Upload rejected");
  if (status !== 204) throw unavailable();
}
