import { z } from "zod";

export const mailboxOAuthLifetimeSeconds = 5 * 60;
export const mailboxProvider = z.enum(["google_workspace", "microsoft_365"]);
export type MailboxProvider = z.infer<typeof mailboxProvider>;
const context = z
  .string()
  .max(1024)
  .regex(/^[A-Za-z0-9_-]+\.\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);

export const mailboxOAuthStart = z.strictObject({
  provider: mailboxProvider,
  mailboxId: z.string().regex(/^[1-9][0-9]{0,15}$/u),
});

export const mailboxOAuthRedirect = z.strictObject({
  url: z.string().max(4096),
  context,
});

// Missing code and denial both consume a valid attempt. No free-form provider errors.
export const mailboxOAuthComplete = z.strictObject({
  provider: mailboxProvider,
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  context,
  iss: z.string().max(256).optional(),
  code: z.string().max(8192).optional(),
  denied: z.literal(true).optional(),
});

export function mailboxAuthorizationEndpoint(
  provider: MailboxProvider,
  directoryId: string,
) {
  return provider === "google_workspace"
    ? "https://accounts.google.com/o/oauth2/v2/auth"
    : `https://login.microsoftonline.com/${directoryId}/oauth2/v2.0/authorize`;
}

export function mailboxCallbackUrl(
  base: string | undefined,
  provider: MailboxProvider,
) {
  if (!base) return null;
  const { origin, protocol } = new URL(base);
  if (protocol !== "https:" || (base !== origin && base !== origin + "/"))
    return null;
  return `${origin}/api/mailbox-oauth/${provider}/callback`;
}
