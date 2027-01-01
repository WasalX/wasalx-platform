import {
  metaSocialModes,
  metaSocialScopes,
  type MetaSocialMode as SocialMode,
} from "@wasalx/core/meta-social-setup";
export type { SocialMode };

// Credential-bearing endpoints are pinned here. Tenant configuration cannot redirect credentials.
export const igCode = "https://api.instagram.com/oauth/access_token";
export const igGraph = "https://graph.instagram.com";
export const pageGraph = "https://graph.facebook.com";

const messages = "messages,messaging_postbacks";
type Mode = { identity: SocialMode; scopes: string; fields: string };
export function protocol({ provider, authMode }: SocialMode): Mode | undefined {
  return modes.find(
    ({ identity: m }) => m.provider === provider && m.authMode === authMode,
  );
}
const modes: Mode[] = [
  {
    identity: metaSocialModes.direct,
    scopes: metaSocialScopes.direct,
    fields: messages + ",messaging_seen,comments",
  },
  {
    identity: metaSocialModes.linked,
    scopes: metaSocialScopes.linked,
    // Instagram-only topics are selected separately in the app dashboard.
    fields: messages,
  },
  {
    identity: metaSocialModes.messenger,
    scopes: metaSocialScopes.messenger,
    fields: messages + ",message_deliveries,message_reads",
  },
];
