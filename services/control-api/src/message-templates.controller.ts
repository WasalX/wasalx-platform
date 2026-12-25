import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import { MessageTemplatesService } from "./message-templates.service.js";
import { Requires } from "./permission.guard.js";
import type { ListPageQuery } from "./list-pagination.js";
import type { AuthenticatedRequest } from "./types.js";

@Controller("v1/message-templates")
export class MessageTemplatesController {
  constructor(private readonly templates: MessageTemplatesService) {}

  @Get()
  @Requires("connection:read")
  @Header("Cache-Control", "private, no-store")
  list(@Req() request: AuthenticatedRequest, @Query() query: ListPageQuery) {
    return this.templates.list(request, query);
  }

  @Post()
  @Requires("connection:write")
  create(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.templates.create(request, body);
  }

  @Put(":id")
  @Requires("connection:write")
  update(
    @Req() request: AuthenticatedRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return this.templates.update(request, id, body);
  }

  @Delete(":id")
  @Requires("connection:write")
  remove(
    @Req() request: AuthenticatedRequest,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    return this.templates.remove(request, id);
  }

  @Post(":id/submit")
  @HttpCode(HttpStatus.OK)
  @Requires("connection:write")
  submit(
    @Req() request: AuthenticatedRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return this.templates.submit(request, id, body);
  }

  @Post(":id/check")
  @HttpCode(HttpStatus.OK)
  @Requires("connection:write")
  check(
    @Req() request: AuthenticatedRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return this.templates.check(request, id, body);
  }
}
