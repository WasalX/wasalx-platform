import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";

/** Maps the error codes raised by operator database functions, without exposing their text. */
export function platformDatabaseError(error: unknown): never {
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  if (["23505", "40001", "55000"].includes(code)) {
    throw new ConflictException(
      "The current state does not allow this change. Refresh and try again.",
    );
  }
  if (code === "22023") throw new BadRequestException("The request is invalid");
  if (code === "42501")
    throw new ForbiddenException(
      "The operator role does not allow this change",
    );
  if (code === "P0002")
    throw new NotFoundException("The requested record was not found");
  throw new ServiceUnavailableException(
    "Platform operations are temporarily unavailable",
  );
}
