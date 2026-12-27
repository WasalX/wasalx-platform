import { RequiresFeature } from "./feature.guard.js";
import { Body, Controller, Get, Headers, Param, Post, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { withListCursor, type ListPageQuery } from "./list-pagination.js";
import { BotFlowsService } from "./bot-flows.service.js";
import { Requires } from "./permission.guard.js";
import type { AuthenticatedRequest } from "./types.js";

@Controller("v1/bot-flows")
export class BotFlowsController {
  constructor(private readonly flows: BotFlowsService) {}

  @Get()
  @Requires("bot:read")
  async list(@Req() request: AuthenticatedRequest, @Query() query: ListPageQuery = {}, @Res({ passthrough: true }) reply?: FastifyReply) {
    return withListCursor(reply, await this.flows.list(request.principal, query));
  }

  @Get("ticket-events")
  @Requires("bot:read")
  ticketEvents(@Req() request:AuthenticatedRequest){return this.flows.ticketEventConfiguration(request.principal)}

  @Post("ticket-events")
  @Requires("bot:write")
  bindTicketEvent(@Req() request:AuthenticatedRequest,@Headers("idempotency-key") key:string,@Body() body:unknown){
    return this.flows.bindTicketEvent(request.principal,key,String(request.id),body);
  }

  @Get("catalog")
  @Requires("bot:read")
  flowCatalog(@Req() request:AuthenticatedRequest,@Query("cursor") cursor?:unknown,@Query("limit") limit?:string){return this.flows.flowCatalog(request.principal,{cursor,limit})}

  @Get("actions")
  @Requires("bot:read")
  async listActions(@Req() request: AuthenticatedRequest, @Query() query: ListPageQuery = {}, @Res({ passthrough: true }) reply?: FastifyReply) {
    return withListCursor(reply, await this.flows.listActions(request.principal, query));
  }

  @Get("actions/catalog")
  @Requires("bot:read")
  actionCatalog(@Req() request:AuthenticatedRequest,@Query("cursor") cursor?:unknown,@Query("limit") limit?:string){return this.flows.actionCatalog(request.principal,{cursor,limit})}

  @Get("assignments")
  @Requires("bot:read")
  async listAssignments(@Req() request: AuthenticatedRequest, @Query() query: ListPageQuery = {}, @Res({ passthrough: true }) reply?: FastifyReply) {
    return withListCursor(reply, await this.flows.listAssignments(request.principal, query));
  }

  @Get("media-assets")
  @Requires("bot:read")
  async listMediaAssets(
    @Req() request: AuthenticatedRequest,
    @Query() query: ListPageQuery & { id?: string | string[] } = {},
    @Res({ passthrough: true }) reply?: FastifyReply,
  ) {
    const ids = query.id === undefined ? [] : Array.isArray(query.id) ? query.id : [query.id];
    return withListCursor(reply, await this.flows.listMediaAssets(request.principal, ids, query));
  }

  @Post("media-assets")
  @Requires("bot:write")
  createMediaAsset(@Req() request:AuthenticatedRequest,@Headers("idempotency-key") key:string,@Body() body:unknown){return this.flows.createMediaAsset(request.principal,key,String(request.id),body)}

  @Get("conversations")
  @Requires("bot:read")
  async listConversations(
    @Req() request: AuthenticatedRequest,
    @Query("cursor") cursor?: unknown,
    @Query("limit") limit?: string,
    @Res({ passthrough: true }) reply?: FastifyReply,
  ) {
    const page = await this.flows.listConversations(request.principal, { cursor, limit });
    return limit === undefined ? withListCursor(reply, page) : page;
  }

  @Get("conversations/:id/events")
  @Requires("bot:read")
  listConversationEvents(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Query("cursor") cursor?: unknown,
    @Query("limit") limit?: string,
  ) {
    return this.flows.listConversationEvents(request.principal, id, { cursor, limit });
  }

  @Get("routing")
  @Requires("bot:read")
  async listRouting(@Req() request: AuthenticatedRequest, @Query() query: ListPageQuery = {}, @Res({ passthrough: true }) reply?: FastifyReply) {
    return withListCursor(reply, await this.flows.listRouting(request.principal, query));
  }

  @Get("routing/catalog")
  @Requires("bot:read")
  routingCatalog(@Req() request:AuthenticatedRequest,@Query("cursor") cursor?:unknown,@Query("limit") limit?:string){return this.flows.routingCatalog(request.principal,{cursor,limit})}

  @Get("routing/capabilities")
  @Requires("bot:read")
  routingCapabilities(@Req() request:AuthenticatedRequest){return this.flows.routingCapabilities(request.principal)}

  @Get("routing/sources")
  @Requires("bot:read")
  listRoutingSources(@Req() request:AuthenticatedRequest){return this.flows.listRoutingSources(request.principal)}

  @Get("routing/integrations")
  @Requires("bot:read")
  async listRoutingIntegrations(@Req() request: AuthenticatedRequest, @Query() query: ListPageQuery = {}, @Res({ passthrough: true }) reply?: FastifyReply) {
    return withListCursor(reply, await this.flows.listRoutingIntegrations(request.principal, query));
  }

  @Get("routing/:id")
  @Requires("bot:read")
  routingDetail(@Req() request:AuthenticatedRequest,@Param("id") id:string){return this.flows.routingDetail(request.principal,id)}

  @Post("routing/integrations/notion/start")
  @RequiresFeature("routing.customer")
  @Requires("bot:write")
  startNotionRoutingOAuth(@Req() request:AuthenticatedRequest,@Body() body:unknown){return this.flows.startNotionRoutingOAuth(request.principal,String(request.id),body)}

  @Post("routing/integrations/notion/callback")
  @RequiresFeature("routing.customer")
  @Requires("bot:write")
  completeNotionRoutingOAuth(@Req() request:AuthenticatedRequest,@Body() body:unknown){return this.flows.completeNotionRoutingOAuth(request.principal,String(request.id),body)}

  @Post("routing/integrations/notion/abort")
  @Requires("bot:write")
  abortNotionRoutingOAuth(@Req() request:AuthenticatedRequest,@Body() body:unknown){return this.flows.abortNotionRoutingOAuth(request.principal,String(request.id),body)}

  @Post("routing/integrations/credential")
  @RequiresFeature("routing.customer")
  @Requires("bot:write")
  storeRoutingCredential(@Req() request:AuthenticatedRequest,@Headers("idempotency-key") key:string,@Body() body:unknown){
    return this.flows.storeRoutingCredential(request.principal,key,String(request.id),body);
  }

  @Post("routing/integrations/:id/test")
  @RequiresFeature("routing.customer")
  @Requires("bot:write")
  testRoutingCredential(@Req() request:AuthenticatedRequest,@Param("id") id:string,@Headers("idempotency-key") key:string,@Body() body:unknown){
    return this.flows.testRoutingCredential(request.principal,id,key,String(request.id),body);
  }

  @Get("routing/:versionId/qualifications")
  @Requires("bot:read")
  async listRoutingQualifications(@Req() request: AuthenticatedRequest, @Param("versionId") versionId: string, @Query() query: ListPageQuery = {}, @Res({ passthrough: true }) reply?: FastifyReply) {
    return withListCursor(reply, await this.flows.listRoutingQualifications(request.principal, versionId, query));
  }

  @Post("routing/:versionId/sources/:sourceId/qualify")
  @RequiresFeature("routing.customer")
  @Requires("bot:write")
  qualifyRoutingSource(@Req() request:AuthenticatedRequest,@Param("versionId") versionId:string,@Param("sourceId") sourceId:string,@Headers("idempotency-key") key:string,@Body() body:unknown){
    return this.flows.qualifyRoutingSource(request.principal,versionId,sourceId,key,String(request.id),body);
  }

  @Post("routing/sources/:id/sync")
  @RequiresFeature("routing.customer")
  @Requires("bot:write")
  syncRoutingSource(@Req() request:AuthenticatedRequest,@Param("id") id:string,@Headers("idempotency-key") key:string,@Body() body:unknown){
    return this.flows.syncRoutingSource(request.principal,id,key,String(request.id),body);
  }

  @Post("routing")
  @RequiresFeature("routing.customer")
  @Requires("bot:write")
  createRouting(@Req() request:AuthenticatedRequest,@Headers("idempotency-key") key:string,@Body() body:unknown){
    return this.flows.createRouting(request.principal,key,String(request.id),body);
  }

  @Post("routing/simulate")
  @Requires("bot:read")
  simulateRouting(@Req() request:AuthenticatedRequest,@Body() body:unknown){return this.flows.simulateRouting(request.principal,body)}

  @Post("routing/:id/activate")
  @RequiresFeature("routing.customer")
  @Requires("bot:write")
  activateRouting(@Req() request:AuthenticatedRequest,@Param("id") id:string,@Headers("idempotency-key") key:string,@Body() body:unknown){
    return this.flows.activateRouting(request.principal,id,key,String(request.id),body);
  }

  @Post("actions")
  @RequiresFeature("automation.plugin-actions")
  @Requires("bot:write")
  saveAction(@Req() request: AuthenticatedRequest, @Headers("idempotency-key") key:string, @Body() body: unknown) {
    return this.flows.saveAction(request.principal, key, String(request.id), body);
  }

  @Post("actions/credential")
  @RequiresFeature("automation.plugin-actions")
  @Requires("bot:write")
  storeActionCredential(@Req() request: AuthenticatedRequest, @Headers("idempotency-key") key:string, @Body() body: unknown) {
    return this.flows.storeActionCredential(request.principal, key, String(request.id), body);
  }

  @Get("actions/:actionKey/revisions")
  @Requires("bot:read")
  async listActionRevisions(
    @Req() request: AuthenticatedRequest,
    @Param("actionKey") actionKey: string,
    @Query() query: ListPageQuery = {},
    @Res({ passthrough: true }) reply?: FastifyReply,
  ) {
    return withListCursor(reply, await this.flows.listActionRevisions(request.principal, actionKey, query));
  }

  @Get("actions/:actionKey")
  @Requires("bot:read")
  actionDetail(@Req() request:AuthenticatedRequest,@Param("actionKey") actionKey:string){return this.flows.actionDetail(request.principal,actionKey)}

  @Post("actions/:actionKey/revisions/:revision/restore")
  @RequiresFeature("automation.plugin-actions")
  @Requires("bot:write")
  restoreActionRevision(@Req() request:AuthenticatedRequest,@Param("actionKey") actionKey:string,@Param("revision") revision:string,@Headers("idempotency-key") key:string,@Body() body:unknown){
    return this.flows.restoreActionRevision(request.principal,actionKey,revision,key,String(request.id),body);
  }

  @Post("actions/:actionKey/qualifications")
  @RequiresFeature("automation.plugin-actions")
  @Requires("bot:write")
  qualifyAction(@Req() request:AuthenticatedRequest,@Param("actionKey") actionKey:string,@Headers("idempotency-key") key:string,@Body() body:unknown){
    return this.flows.qualifyAction(request.principal,actionKey,key,String(request.id),body);
  }

  @Get("actions/:actionKey/qualifications/:qualificationId")
  @Requires("bot:read")
  getActionQualification(@Req() request:AuthenticatedRequest,@Param("actionKey") actionKey:string,@Param("qualificationId") qualificationId:string){
    return this.flows.getActionQualification(request.principal,actionKey,qualificationId);
  }

  @Post()
  @Requires("bot:write")
  create(@Req() request: AuthenticatedRequest, @Headers("idempotency-key") key: string, @Body() body: unknown) {
    return this.flows.create(request.principal, key, String(request.id), body);
  }

  @Get(":id")
  @Requires("bot:read")
  flowDetail(@Req() request:AuthenticatedRequest,@Param("id") id:string){return this.flows.flowDetail(request.principal,id)}

  @Post(":id/clone")
  @Requires("bot:write")
  clone(@Req() request: AuthenticatedRequest, @Param("id") id: string, @Headers("idempotency-key") key: string, @Body() body: unknown) {
    return this.flows.clone(request.principal, id, key, String(request.id), body);
  }

  @Post(":id/activate")
  @Requires("bot:write")
  activate(@Req() request: AuthenticatedRequest, @Param("id") id: string, @Headers("idempotency-key") key: string, @Body() body: unknown) {
    return this.flows.activate(request.principal, id, key, String(request.id), body);
  }

  @Post("assignments")
  @Requires("bot:write")
  assign(@Req() request: AuthenticatedRequest, @Headers("idempotency-key") key: string, @Body() body: unknown) {
    return this.flows.assign(request.principal, key, String(request.id), body);
  }

  @Post("assignments/:id/state")
  @Requires("bot:write")
  setAssignmentState(@Req() request: AuthenticatedRequest, @Param("id") id: string, @Headers("idempotency-key") key: string, @Body() body: unknown) {
    return this.flows.setAssignmentState(request.principal, id, key, String(request.id), body);
  }

  @Post("assignments/:id/attribution")
  @Requires("bot:write")
  setAssignmentAttribution(@Req() request: AuthenticatedRequest, @Param("id") id: string, @Headers("idempotency-key") key: string, @Body() body: unknown) {
    return this.flows.setAssignmentAttribution(request.principal, id, key, String(request.id), body);
  }

  @Post("conversations/:id/command")
  @Requires("bot:operate")
  commandConversation(@Req() request:AuthenticatedRequest,@Param("id") id:string,@Headers("idempotency-key") key:string,@Body() body:unknown){
    return this.flows.commandConversation(request.principal,id,key,String(request.id),body);
  }
}
