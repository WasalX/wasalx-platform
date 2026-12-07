import type { MessageDictionary } from "../../translate.ts";

export const englishInvitationMessages = {
  "invitation.accept.title": "Accept invitation",
  "invitation.accept.preparing": "Preparing your invitation",
  "invitation.accept.preparingDetail":
    "Sign in with the verified email address that received your invitation.",
  "invitation.accept.invalid": "This invitation link is incomplete",
  "invitation.accept.invalidDetail":
    "Open the full link in your invitation email. If it still does not work, ask your workspace administrator for a new invitation.",
  "invitation.accept.unavailable": "We can’t open the invitation right now",
  "invitation.accept.unavailableDetail":
    "Your invitation has not been used. Wait a moment, then reopen the link from your email.",
  "invitation.accept.verifying": "Verifying the link…",
  "invitation.accept.retry": "Try again",
  "invitation.accept.signInInstead": "Sign in instead",
  "invitation.accept.securityNote": "Invitation links are single-use.",
  "invitation.result.metadataTitle": "Invitation status",
  "invitation.result.accepted.title": "You have joined the workspace",
  "invitation.result.accepted.detail":
    "Your verified identity is now linked to this WasalX workspace. The invitation cannot be used again.",
  "invitation.result.accepted.action": "Continue to workspace",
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
  "invitation.result.acceptedPending.title": "You joined the workspace",
  "invitation.result.acceptedPending.detail":
    "Your access is ready, but this browser session could not be completed. Sign in normally to continue.",
  "invitation.result.acceptedPending.action": "Sign in",
  "invitation.result.failed.title": "We couldn’t complete the invitation",
  "invitation.result.failed.detail":
    "Reopen the original invitation link to try again. Signing in normally won’t complete this invitation.",
  "invitation.result.failed.action": "Back to WasalX",
  "invitation.result.singleUse": "Invitation links are single-use.",
} as const satisfies MessageDictionary;
