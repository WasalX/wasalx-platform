import { protocol } from "../../services/control-api/dist/meta-social-oauth.config.js";

export const instagramId = "17840000000000001";
export const pageId = "23456789123456701";
export const other = "23456789123456702";
export const marker = "synthetic-private-detail";

export function graph(context) {
  const scopes = protocol(context).scopes.split(",");
  const me = { id: "987654321", user_id: instagramId };
  if (context.authMode === "INSTAGRAM_LOGIN")
    return [
      { access_token: marker, permissions: scopes, user_id: me.id },
      { access_token: marker, token_type: "bearer", expires_in: 3600 },
      me,
      me,
      { data: [] },
      { success: true },
    ];
  const proof = { is_valid: true, app_id: context.appId, expires_at: 0 };
  const page = {
    id: pageId,
    instagram_business_account: { id: instagramId },
  };
  const pageProof = {
    data: {
      ...proof,
      type: "PAGE",
      profile_id: pageId,
      scopes: scopes.slice(1),
    },
  };
  return [
    { access_token: marker },
    { access_token: marker },
    { data: { ...proof, type: "USER", scopes } },
    {
      data: [
        { id: other },
        { ...page, tasks: ["MESSAGING", "MODERATE"], access_token: marker },
      ],
    },
    pageProof,
    page,
    pageProof,
    page,
    { data: [] },
    { success: true },
  ];
}
