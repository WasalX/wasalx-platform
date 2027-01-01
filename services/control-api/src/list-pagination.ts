import { BadRequestException } from "@nestjs/common";
import { isUUID } from "class-validator";
import type { FastifyReply } from "fastify";
import {
  LIST_CURSOR_HEADER,
  MAX_LIST_PAGE_SIZE,
  parseListLimit,
  type ListPage,
} from "@wasalx/core/list-page";
export { takeListPage } from "@wasalx/core/list-page";

export type ListPageQuery = { cursor?: unknown; limit?: unknown };

export function listLimit(value: unknown) {
  const limit = parseListLimit(value);
  if (limit === null)
    throw new BadRequestException(
      "Page limit must be an integer from 1 to " + MAX_LIST_PAGE_SIZE,
    );
  return limit;
}

export function listCursor(value: unknown, format?: "loose") {
  if (value === undefined) return null;
  if (typeof value !== "string" || !isUUID(value, format))
    throw new BadRequestException("Page cursor is invalid");
  return value;
}

export function withListCursor<T>(
  reply: Pick<FastifyReply, "header"> | undefined,
  page: ListPage<T>,
) {
  if (page.next_cursor) reply?.header(LIST_CURSOR_HEADER, page.next_cursor);
  return page.items;
}
