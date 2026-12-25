import type { MessageDictionary } from "../../translate.ts";

export const englishInvitationMessages = {
  "invitation.accept.title": "Accept invitation",
  "invitation.accept.preparing": "Opening your invitation",
  "invitation.accept.preparingDetail":
    "Sign in with the email address that received it.",
  "invitation.accept.invalid": "This invitation link is incomplete",
  "invitation.accept.invalidDetail":
    "Open the full link in your invitation email. If it still does not work, ask your workspace administrator for a new invitation.",
  "invitation.accept.unavailable": "We can’t open the invitation right now",
  "invitation.accept.unavailableDetail":
    "Your invitation has not been used. Wait a moment, then reopen the link from your email.",
  "invitation.accept.retry": "Try again",
  "invitation.accept.signInInstead": "Sign in instead",
  "invitation.account.title": "Join {workspace}",
  "invitation.account.detail":
    "Create your WasalX sign-in to accept the invitation.",
  "invitation.account.email": "Email",
  "invitation.account.firstName": "First name",
  "invitation.account.lastName": "Last name",
  "invitation.account.nameError":
    "Enter a name of up to 60 characters, without symbols.",
  "invitation.account.password": "Password",
  "invitation.account.passwordHelp":
    "At least 12 characters, with upper and lower case letters, a number and a symbol.",
  "invitation.account.passwordError":
    "Use at least 12 characters, with upper and lower case letters, a number and a symbol. It can’t be your email.",
  "invitation.account.showPassword": "Show password",
  "invitation.account.next":
    "Next, sign in with this password and set up two-step sign-in. Have an authenticator app ready.",
  "invitation.account.submit": "Create account",
  "invitation.account.submitting": "Creating account…",
  "invitation.account.failed":
    "We couldn’t create your account. Your invitation is still valid. Try again in a moment.",
  "invitation.result.metadataTitle": "Invitation status",
  "invitation.result.expired.title":
    "This invitation has expired or was already used",
  "invitation.result.expired.detail":
    "Already joined? Sign in. Otherwise, ask your workspace administrator for a fresh invitation.",
  "invitation.result.expired.action": "Sign in",
  "invitation.result.mismatch.title": "Use the account that was invited",
  "invitation.result.mismatch.detail":
    "Reopen the invitation and sign in with the verified email address that received it.",
  "invitation.result.mismatch.action": "Back to WasalX",
  "invitation.result.unverified.title": "Verify your email first",
  "invitation.result.unverified.detail":
    "Verify your address with your sign-in provider, then reopen the invitation link.",
  "invitation.result.unverified.action": "Back to WasalX",
  "invitation.result.conflict.title": "Your access needs a review",
  "invitation.result.conflict.detail":
    "Your membership has not changed. Ask your workspace administrator to review your existing access.",
  "invitation.result.conflict.action": "Sign in",
  "invitation.result.failed.title": "We couldn’t complete the invitation",
  "invitation.result.failed.detail":
    "Reopen the original invitation link to try again. Signing in normally won’t complete this invitation.",
  "invitation.result.failed.action": "Back to WasalX",
} as const satisfies MessageDictionary;
