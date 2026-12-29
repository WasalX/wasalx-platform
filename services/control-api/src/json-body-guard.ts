import type { FastifyAdapter } from "@nestjs/platform-fastify";

const JSON_MEDIA_TYPE = "application/json";

export function registerJsonBodyGuard(adapter: FastifyAdapter) {
  adapter.getInstance().addHook("preValidation", async (request, reply) => {
    const contentType = request.headers["content-type"];
    const mediaType =
      typeof contentType === "string"
        ? contentType.split(";", 1)[0].trim().toLowerCase()
        : "";
    if (
      (mediaType !== JSON_MEDIA_TYPE && !mediaType.endsWith("+json")) ||
      request.body === undefined
    )
      return;
    if (request.body !== null && typeof request.body === "object") return;
    reply.code(400).send({
      statusCode: 400,
      message: "JSON request body must be an object or array",
      error: "Bad Request",
    });
  });
}
