// Protocol endpoints are pinned here. Tenant configuration cannot redirect credentials.
export const igCode = "https://api.instagram.com/oauth/access_token";
export const igGraph = "https://graph.instagram.com";
export const pageGraph = "https://graph.facebook.com";
export const igLogin = "https://www.instagram.com/oauth/authorize";
export const pageLogin = "https://www.facebook.com";

export type SocialMode =
  | { provider: "instagram"; authMode: "INSTAGRAM_LOGIN" | "PAGE_OAUTH" }
  | { provider: "messenger"; authMode: "PAGE_OAUTH" };

const pageScopes = "pages_show_list,pages_manage_metadata";
const messages = "messages,messaging_postbacks";
type Mode = { identity: SocialMode; scopes: string; fields: string };
export function protocol({ provider, authMode }: SocialMode): Mode | undefined {
  return modes.find(
    ({ identity: m }) => m.provider === provider && m.authMode === authMode,
  );
}
const modes: Mode[] = [
  {
    identity: { provider: "instagram", authMode: "INSTAGRAM_LOGIN" },
    scopes:
      "instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments",
    fields: messages + ",messaging_seen,comments",
  },
  {
    identity: { provider: "instagram", authMode: "PAGE_OAUTH" },
    scopes:
      pageScopes +
      ",pages_read_engagement,instagram_basic,instagram_manage_messages,instagram_manage_comments",
    // Instagram-only topics are selected separately in the app dashboard.
    fields: messages,
  },
  {
    identity: { provider: "messenger", authMode: "PAGE_OAUTH" },
    scopes: pageScopes + ",pages_messaging",
    fields: messages + ",message_deliveries,message_reads",
  },
];
