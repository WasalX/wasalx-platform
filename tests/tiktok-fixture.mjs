import { createHmac } from "node:crypto";
import { createTikTokRuntime } from "../services/connector-worker/dist/packages/connectors/src/tiktok/runtime.js";

export const syntheticGrant = {
  accessToken: "synthetic-access",
  appSecret: "synthetic-signing",
  scope:
    "message.list.read,user.account.type,message.list.manage,message.list.send",
};

export function tikTokFixture(target, now) {
  function event(content = {}, outer = {}) {
    return JSON.stringify(
      {
        client_key: target.appId,
        user_openid: target.businessId,
        event: "im_receive_msg",
        create_time: Math.floor(now / 1000),
        content: JSON.stringify({
          message_id: "m1",
          timestamp: now - 1000,
          conversation_id: "room+1=",
          from_user: { id: "peer", role: "personal_account" },
          to_user: { id: target.businessId, role: "business_account" },
          unique_identifier: "peer",
          type: "text",
          text: { body: "مرحبا" },
          ...content,
        }),
        ...outer,
      },
      null,
      2,
    );
  }
  function sign(raw, t = Math.floor(now / 1000)) {
    const mac = createHmac("sha256", syntheticGrant.appSecret)
      .update(String(t))
      .update(".")
      .update(raw)
      .digest("hex");
    return new Headers({ "tiktok-signature": `t=${t},s=${mac}` });
  }

  function evidence() {
    const proof = () => ({
      binding: { ...target },
      verifiedAtMs: now - 1000,
      expiresAtMs: now + 30000,
    });
    return {
      approval: {
        ...proof(),
        value: { businessMessagingApproved: true, privacyReviewPassed: true },
      },
      region: {
        ...proof(),
        value: { signupRegion: "REST_OF_WORLD", ownerOver18: true },
      },
      route: {
        ...proof(),
        level: "APP",
        eventType: "DIRECT_MESSAGE",
        owned: true,
        active: true,
      },
      grant: {
        ...proof(),
        active: true,
        kind: "DELEGATED",
        tokenExpiresAtMs: now + 60000,
        value: {
          ...syntheticGrant,
          hasAdvancedAccess: true,
        },
      },
    };
  }

  function verified(inbound, overrides = {}, options = {}) {
    const runtime = createTikTokRuntime(target, evidence(), {
      now: () => now,
      reserveReply: async () => null,
      ...options,
    });
    const bytes = Buffer.from(
      event({
        message_id: inbound.sourceId,
        timestamp: inbound.sentAtMs,
        conversation_id: inbound.conversationId,
        text: { body: "hello" },
        scene_type: 0,
        message_tag: { source: "APP" },
        ...overrides,
      }),
    );
    return runtime.verifyInbound(bytes, sign(bytes)).replyEvent;
  }
  return { event, sign, evidence, verified };
}
