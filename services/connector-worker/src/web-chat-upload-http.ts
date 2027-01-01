import type { IncomingMessage, ServerResponse } from "node:http";
import { recordAuthorizationAnomaly } from "@wasalx/observability";
import {
  MediaValidationError,
  WEB_CHAT_UPLOAD,
  type MediaUploadAdmission,
  type WebChatUpload,
} from "../../../packages/core/src/media.js";
import {
  ServiceAuthenticationError,
  verifyServiceJwt,
} from "../../../packages/core/src/service-auth.js";
import {
  MediaUploadBodyError,
  MediaUploadReadTimeoutError,
  readRequestBytes,
} from "./media-upload-body.js";

export async function handleWebChatUpload(
  request: IncomingMessage,
  response: ServerResponse,
  secret: string,
  admission: MediaUploadAdmission,
  store?: (input: WebChatUpload) => Promise<void>,
) {
  // An early refusal can leave an unread, untrusted body on the socket.
  function reject(status: number) {
    response
      .writeHead(status, {
        "cache-control": "no-store",
        connection: "close",
        ...(status === 405 ? { allow: "PUT" } : {}),
        ...(status === 429 ? { "retry-after": "2" } : {}),
      })
      .end(() => request.destroy());
  }

  if (request.method !== "PUT") return reject(405);
  const id = request.url?.slice(WEB_CHAT_UPLOAD.path.length) ?? "";
  const tenantId = request.headers["x-tenant-id"];
  const token = request.headers.authorization?.match(/^Bearer (\S+)$/u)?.[1];
  try {
    if (
      !token ||
      typeof tenantId !== "string" ||
      !WEB_CHAT_UPLOAD.uuid.test(tenantId) ||
      !WEB_CHAT_UPLOAD.uuid.test(id)
    )
      throw new ServiceAuthenticationError();
    const claims = await verifyServiceJwt(token, secret, {
      issuer: "wasalx-control",
      audience: "wasalx-connector-worker",
      scope: WEB_CHAT_UPLOAD.scope,
      tenantId,
    });
    if (
      claims.sub !== WEB_CHAT_UPLOAD.subject ||
      claims.scope !== WEB_CHAT_UPLOAD.scope ||
      claims.instance_id !== id ||
      claims.exp - claims.iat > WEB_CHAT_UPLOAD.lifetimeSeconds ||
      !("byte_size" in claims) ||
      typeof claims.byte_size !== "number" ||
      !Number.isSafeInteger(claims.byte_size)
    )
      throw new ServiceAuthenticationError();
    if (!store) return reject(503);
    if (
      request.headers["content-type"] !== "application/octet-stream" ||
      request.headers["content-length"] !== String(claims.byte_size) ||
      request.headers["transfer-encoding"] !== undefined ||
      request.headers["content-encoding"] !== undefined
    )
      return reject(400);

    const release = admission.tryAcquire(tenantId);
    if (!release) return reject(429);
    try {
      const bytes = await readRequestBytes(
        request,
        WEB_CHAT_UPLOAD.maximumBytes,
        30_000,
      );
      await store({ tenantId, id, bytes });
      response.writeHead(204, { "cache-control": "no-store" }).end();
    } finally {
      release();
    }
  } catch (error) {
    if (error instanceof ServiceAuthenticationError) {
      recordAuthorizationAnomaly("service_api", "web_chat_upload_rejected");
      return reject(401);
    }
    if (error instanceof MediaUploadReadTimeoutError) return reject(408);
    if (error instanceof MediaUploadBodyError) return reject(400);
    if (error instanceof MediaValidationError && !error.retryable)
      return reject(422);
    return reject(503);
  }
}
