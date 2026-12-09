import type { MessageDictionary } from "../../translate.ts";

export const englishCaseMessages = {
  "cases.errors.load": "Case links could not be loaded.",
  "cases.errors.detach": "The current case link could not be ended.",
  "cases.errors.request": "Request failed ({status})",
  "cases.summary.label": "Case links summary",
  "cases.summary.active": "Current links",
  "cases.summary.activeHelp": "One current case for each group and reference",
  "cases.summary.resolved": "Resolved",
  "cases.summary.resolvedHelp":
    "Reopens when the next matching message arrives",
  "cases.summary.history": "Past links",
  "cases.summary.historyHelp": "Ended links remain available in history",
  "cases.title": "Linked support cases",
  "cases.description":
    "See which group references are linked to support cases. Message content is not shown.",
  "cases.refresh": "Refresh",
  "cases.target.showing": "Showing the link for support case {ticket}.",
  "cases.target.missing":
    "No link was found for support case {ticket} in this workspace.",
  "cases.search.label": "Search linked cases",
  "cases.search.placeholder": "Search reference, ticket, or group",
  "cases.filter.label": "Filter by state",
  "cases.filter.all": "All states",
  "cases.filter.open": "Open",
  "cases.filter.resolved": "Resolved",
  "cases.filter.detached": "Ended links",
  "cases.count": "{visible} of {total}",
  "cases.unavailable": "Case links unavailable",
  "cases.tryAgain": "Try again",
  "cases.loading": "Loading case links",
  "cases.loadOlder": "Load older cases",
  "cases.loadingOlder": "Loading older cases…",
  "cases.table.reference": "Reference",
  "cases.table.ticket": "Support case",
  "cases.table.group": "Group",
  "cases.table.generation": "Link order",
  "cases.table.state": "State",
  "cases.table.updated": "Updated",
  "cases.table.actions": "Actions",
  "cases.generation": "Link {generation}",
  "cases.generation.prior": "Linked to an earlier case",
  "cases.generation.replacement": "A newer case is linked",
  "cases.generation.original": "First linked case",
  "cases.updated.detached": "Link ended {time}",
  "cases.updated.synced": "Case link up to date",
  "cases.action.start": "Prepare next case…",
  "cases.action.open": "Open support case {ticket} in the agent workspace",
  "cases.action.startFor":
    "Prepare the next case for {reference}, currently linked to support case {ticket}",
  "cases.action.history": "Past link",
  "cases.action.readOnly": "Read only",
  "cases.empty.filteredTitle": "No matching links",
  "cases.empty.filteredBody": "Adjust the search or state filter.",
  "cases.empty.title": "No support cases are linked yet",
  "cases.empty.body":
    "The first matching group message will create and link a support case.",
  "cases.dialog.title": "Prepare the next case?",
  "cases.dialog.description":
    "End the current link between {reference} and support case {ticket}. That case stays in history. The next matching message creates a new support case.",
  "cases.dialog.guardrail":
    "This does not close or delete the existing support case.",
  "cases.dialog.reauthHelp":
    "Recent sign-in is required. If your privileged session expired, WasalX will ask you to authenticate again.",
  "cases.dialog.reauthenticate": "Reauthenticate",
  "cases.dialog.cancel": "Cancel",
  "cases.dialog.starting": "Preparing…",
  "cases.dialog.confirm": "End current link",
  "cases.state.open": "Open",
  "cases.state.resolved": "Resolved",
  "cases.state.detached": "Ended",
  "cases.state.unknown": "Status unavailable",
  "cases.time.unknown": "Unknown",
  "inbox.title": "Inbox",
  "inbox.workspace": "Conversation workspace",
  "inbox.conversations": "Customer conversations",
  "inbox.groupConversations": "Group conversations",
  "inbox.description":
    "Read requests, reply, and keep every conversation with its team.",
  "inbox.search": "Search conversations",
  "inbox.filter": "Status",
  "inbox.open": "Open",
  "inbox.closed": "Closed",
  "inbox.all": "All conversations",
  "inbox.loading": "Loading conversations...",
  "inbox.failed":
    "The conversation workspace could not be loaded. Check your connection and try again.",
  "inbox.accessDenied":
    "Conversation access is unavailable. Ask your workspace owner to check your team access.",
  "inbox.accessDeniedOwner":
    "Conversation access is not ready for your account yet. Review your access settings, then try again.",
  "inbox.serviceUnavailable":
    "The case workspace is unavailable right now. Try again later.",
  "inbox.conflict":
    "This conversation changed. Reload it before saving your changes.",
  "inbox.empty": "No conversations here",
  "inbox.emptyBody":
    "Try another search or status. New requests appear here when they reach your team.",
  "inbox.customer": "Customer",
  "inbox.unassigned": "Unassigned",
  "inbox.channel.whatsapp": "WhatsApp",
  "inbox.channel.email": "Email",
  "inbox.channel.other": "Conversation",
  "inbox.more": "Load more conversations",
  "inbox.back": "Back to conversations",
  "inbox.owner": "Assigned to",
  "inbox.state": "Status",
  "inbox.save": "Save changes",
  "inbox.history": "Conversation history",
  "inbox.older": "Load earlier messages",
  "inbox.note": "Internal note",
  "inbox.reply": "Reply to customer",
  "inbox.teamReply": "Team reply",
  "inbox.customerMessage": "Customer message",
  "inbox.systemMessage": "System message",
  "inbox.messageKind": "Message type",
  "inbox.noteHelp": "Only your team can see this note.",
  "inbox.replyHelp":
    "Your reply follows the delivery channel for this conversation.",
  "inbox.addNote": "Add note",
  "inbox.send": "Send reply",
  "inbox.saving": "Saving...",
  "inbox.replyUnavailable":
    "Customer replies are unavailable for this conversation. You can still add an internal note.",
  "inbox.readOnly":
    "You can read this conversation but not change it. A {owner} or {admin} can give you the {access} permission for its support team in {team}.",
  "inbox.choose": "Choose a conversation",
  "inbox.chooseBody":
    "Customer messages, team replies and internal notes stay together here.",
  "inbox.unavailable":
    "This conversation is unavailable or outside your current team access.",
  "inbox.saved": "Saved. Delivery continues in the background.",
  "inbox.unknown":
    "The result has not been confirmed. Check the submission before sending another message.",
  "inbox.checkSubmission": "Check submission",
  "inbox.reload": "Reload conversations",
  "inbox.savedRefreshFailed":
    "Saved. The latest conversation could not be loaded. Reload to see the update.",
  "inbox.notApplied": "Nothing was submitted. Your draft is ready to send.",
  "inbox.currentState": "Current status",
  "inbox.download": "Download {filename}",
  "inbox.downloadFailed":
    "The attachment could not be downloaded. Check your access and try again.",
  "groups.title": "Groups",
  "groups.loading": "Loading…",
  "groups.scope": "Show groups",
  "groups.scope.MY": "My groups",
  "groups.scope.TEAM": "Team groups",
  "groups.scope.UNASSIGNED": "Unassigned",
  "groups.scope.ALL": "All accessible groups",
  "groups.empty":
    "No groups in this view. Choose another view or ask your workspace owner to check your access.",
  "groups.emptyOwner":
    "No groups in this view. Choose another view or review group access settings.",
  "groups.unread": "{count} unread",
  "groups.moreGroups": "Load more groups",
  "groups.back": "Back to groups",
  "groups.choose":
    "Choose a group to read its messages and follow up with your team.",
  "groups.unavailable":
    "This group is unavailable or outside your current access.",
  "groups.whatsapp": "WhatsApp group",
  "groups.history": "Group history",
  "groups.older": "Load earlier messages",
  "groups.noMessages": "No messages to show yet.",
  "groups.latest": "Return to latest messages",
  "groups.newMessages": "{count} new messages — show latest",
  "groups.yourTeam": "Your team",
  "groups.participant": "Participant",
  "groups.revoked": "This message was removed.",
  "groups.edited": "Edited",
  "groups.emptyText": "Message content is unavailable.",
  "groups.quoteReply": "Reply to this message",
  "groups.cancelQuote": "Cancel quoted reply",
  "groups.quoteUnavailable":
    "The quoted message is unavailable in this history view.",
  "groups.message": "Group message",
  "groups.senderTeam": "Sending as your connected team account to this group.",
  "groups.send": "Send to group",
  "groups.saving": "Saving…",
  "groups.accepted": "Saved. Delivery continues in the background.",
  "groups.ticketSaved": "Ticket #{number} saved.",
  "groups.unknown":
    "The result has not been confirmed. Check the submission before making another change in this group.",
  "groups.checkSubmission": "Check submission",
  "groups.pending":
    "The submission is still being checked. No new message was sent.",
  "groups.admitted":
    "The submission is durably queued. Delivery has not been confirmed.",
  "groups.cancelIfUnadmitted": "Check and stop if it has not started",
  "groups.cancelTicketIfUnadmitted":
    "Check and stop if the ticket action has not started",
  "groups.finishTicketLink": "Finish the existing ticket link",
  "groups.partialLink":
    "The ticket was saved but its message link is incomplete. Finish the existing link without creating another ticket.",
  "groups.ticketLinkComplete":
    "The ticket and its original-message link are confirmed.",
  "groups.notApplied":
    "Nothing was submitted. Review your message before sending. Drafts from before a reload are not restored.",
  "groups.failed":
    "The action could not be completed. Check your connection and try again.",
  "groups.conflict":
    "This group changed. Reload and review the latest message before trying again.",
  "groups.denied":
    "Group access is unavailable. Ask your workspace owner to check your access.",
  "groups.deniedOwner":
    "Group access is not ready for your account yet. Review your access settings, then try again.",
  "groups.serviceUnavailable":
    "Group conversations are unavailable right now. Try again later.",
  "groups.stale":
    "The latest messages could not be loaded. Displayed content may be out of date. Reload to reconnect.",
  "groups.reload": "Reload groups",
  "groups.storageUnavailable":
    "Submission recovery is unavailable in this browser. Restore browser storage before sending or changing tickets.",
  "groups.recoveryLimit":
    "There are too many unconfirmed submissions. Resolve existing submissions before making another change.",
  "groups.noTranscript":
    "No captions or transcript are available for this customer attachment.",
  "groups.recordingTooLarge":
    "The recording exceeded this connection’s audio limit and was discarded. Record a shorter message.",
  "groups.sendUnavailable":
    "Sending is unavailable for this group. You can still read messages and accessible tickets.",
  "groups.readOnly": "You can read this group. Changes require team access.",
  "groups.draftHelp":
    "Drafts stay while you switch groups and tickets. Reloading or leaving the workspace clears unsent content.",
  "attachments.choose": "Attach files",
  "attachments.none": "No files attached",
  "groups.attachment": "Attachment",
  "groups.loadMedia": "Load {filename}",
  "groups.download": "Download {filename}",
  "groups.imageAttachment": "Customer image attachment",
  "groups.audioAttachment": "Customer audio attachment",
  "groups.videoAttachment": "Customer video attachment",
  "groups.mediaFailed":
    "The attachment could not be loaded. Check your access and try again.",
  "groups.fileRejected":
    "These files exceed this connection’s supported types, sizes or file count. Choose smaller supported files.",
  "groups.uploadFailed":
    "The files could not be attached. Check your connection and try again.",
  "groups.removeAttachment": "Remove {filename}",
  "groups.recordVoice": "Record voice message",
  "groups.stopVoice": "Stop and attach recording",
  "groups.discardVoice": "Discard recording",
  "groups.recording":
    "Recording. Stops after one minute. Stop to review the attachment before sending.",
  "groups.voiceUnavailable":
    "Voice recording is unavailable in this browser. You can attach a supported audio file instead.",
  "groups.voiceFailed":
    "Recording could not be completed. Check microphone permission and try again.",
  "groups.mention": "Mention a participant",
  "groups.participants": "Participants to mention",
  "groups.findParticipant": "Find a participant",
  "groups.noParticipants": "No participants found.",
  "groups.participantsFailed":
    "Participants could not be loaded. Try again before adding a mention.",
  "groups.removeMention": "Remove mention for {name}",
  "groups.relatedTickets": "Related tickets",
  "groups.ticketStatus": "Ticket status",
  "groups.ticketStatus.OPEN": "Open",
  "groups.ticketStatus.CLOSED": "Closed",
  "groups.ticketStatus.ALL": "All",
  "groups.noTickets": "No related tickets in this view.",
  "groups.moreTickets": "Load more tickets",
  "groups.unassigned": "Unassigned",
  "inbox.sourceUnavailable":
    "The source message is unavailable. Your access may have changed. Reload and try again.",
  "groups.sourceMessage": "Show source message",
  "groups.createTicket": "Create ticket from message",
  "groups.linkTicket": "Link message to ticket",
  "groups.ticketTitle": "Ticket title",
  "groups.ticketTeam": "Responsible team",
  "groups.chooseTeam": "Choose a team",
  "groups.ticketNumber": "Ticket number",
  "groups.save": "Save",
  "groups.cancel": "Cancel",
  "groups.react": "Reaction",
  "groups.chooseReaction": "Choose a reaction",
  "groups.reactionLike": "Thumbs up",
  "groups.reactionThanks": "Heart",
  "groups.removeReaction": "Remove your reaction",
  "groups.reactionCurrent": "Your reaction: {emoji}",
  "groups.reactionState": "Reaction: {state}",
  "groups.delivery.QUEUED": "Queued",
  "groups.delivery.CLAIMED": "Preparing delivery",
  "groups.delivery.SENDING": "Sending",
  "groups.delivery.SENT": "Sent",
  "groups.delivery.DELIVERED": "Delivered",
  "groups.delivery.READ": "Read",
  "groups.delivery.FAILED_RETRYABLE": "Delivery will retry",
  "groups.delivery.FAILED_TERMINAL": "Delivery failed",
  "groups.delivery.OUTCOME_UNKNOWN": "Delivery unconfirmed",
  "groups.delivery.BLOCKED": "Delivery paused",
  "groups.deliveryHeld":
    "Delivery is waiting for the connection or delivery policy. Do not resend this message.",
  "teamsAdmin.title": "Support teams",
  "teamsAdmin.body": "Manage ticket teams and each accepted member’s access.",
  "teamsAdmin.createTeam": "Create team",
  "teamsAdmin.edit": "Edit team",
  "teamsAdmin.name": "Team name",
  "teamsAdmin.note": "Description",
  "teamsAdmin.status": "Status",
  "teamsAdmin.active": "Active",
  "teamsAdmin.archived": "Archived",
  "teamsAdmin.save": "Save team",
  "teamsAdmin.saved": "Saved. Reloaded from the workspace.",
  "teamsAdmin.access": "Member access",
  "teamsAdmin.inherited":
    "Direct grants are editable here. Access inherited from roles is preserved.",
  "teamsAdmin.effective": "Effective access",
  "teamsAdmin.none": "No access",
  "teamsAdmin.full": "Full access",
  "teamsAdmin.read": "Read tickets",
  "teamsAdmin.create": "Create tickets",
  "teamsAdmin.change": "Change tickets",
  "teamsAdmin.overview": "View overview",
  "teamsAdmin.saveAccess": "Save access",
  "teamsAdmin.failed":
    "Could not load or save this team. Check your access and reload.",
  "teamsAdmin.unknown":
    "The result is unconfirmed. Check it before making another change.",
  "teamsAdmin.check": "Check change",
  "teamsAdmin.cancelMissing": "Stop the change if it has not started",
  "teamsAdmin.cancelled": "The change was stopped before it was applied.",
  "teamsAdmin.storage":
    "Recovery storage is unavailable. Enable session storage before saving.",
  "teamsAdmin.discard": "Discard unsaved team changes?",
  "teamsAdmin.loading": "Loading teams…",
  "teamsAdmin.listFailed":
    "Could not load support teams. Try again to see your teams.",
  "teamsAdmin.empty":
    "No support teams yet. Create a team to organize ticket work.",
  "teamsAdmin.more": "Load more teams",
  "teamsAdmin.choose": "Choose a team to review its settings and access.",
  "teamsAdmin.moreMembers": "Load more members",
  "teamsAdmin.corruptRecovery":
    "Recovery identifiers could not be read. Saving is blocked; keep this session and ask an administrator to reconcile the original change.",
  "ticketExtras.newTicket": "New ticket",
  "ticketExtras.team": "Responsible team",
  "ticketExtras.chooseTeam": "Choose a team",
  "ticketExtras.findCustomer":
    "Find a customer by name or email (at least 2 characters)",
  "ticketExtras.customer": "Customer",
  "ticketExtras.existingCustomer": "Existing customer",
  "ticketExtras.firstContact": "First contact",
  "ticketExtras.customerEmail": "Customer email",
  "ticketExtras.customerName": "Customer name (optional)",
  "ticketExtras.chooseCustomer": "Choose an existing customer",
  "ticketExtras.subject": "Subject",
  "ticketExtras.messageKind": "Message type",
  "ticketExtras.internalNote": "Internal note",
  "ticketExtras.emailCustomer": "Email to customer",
  "ticketExtras.emailRecipient":
    "This message will be emailed to {email} using this team’s configured address.",
  "ticketExtras.owner": "Assigned to",
  "ticketExtras.unassigned": "Unassigned",
  "ticketExtras.state": "Status",
  "ticketExtras.chooseState": "Choose a status",
  "ticketExtras.open": "Open",
  "ticketExtras.closed": "Closed",
  "ticketExtras.message": "Message",
  "ticketExtras.loading": "Loading…",
  "ticketExtras.optionsFailed":
    "Ticket options could not be loaded. Check your connection and try again.",
  "ticketExtras.createUnavailable":
    "Your current team access does not allow new tickets.",
  "ticketExtras.createUnknown":
    "The result has not been confirmed. Check the existing submission before creating another ticket.",
  "ticketExtras.cancel": "Cancel",
  "ticketExtras.closeDraft": "Close draft",
  "ticketExtras.keepDraft": "Keep draft open",
  "ticketExtras.closeDraftHelp":
    "Closing clears this unsent draft. Attached files will expire if they are not used.",
  "ticketExtras.closeUnknownHelp":
    "Closing clears this draft but does not stop an unconfirmed submission. Its submission reference stays available in the inbox for checking.",
  "ticketExtras.createNoteTicket": "Create ticket with note",
  "ticketExtras.createEmailTicket": "Create ticket and email customer",
  "ticketExtras.attachmentsUnavailable":
    "Attachments are unavailable for this action.",
  "ticketExtras.bytes": "bytes",
  "ticketExtras.removeFile": "Remove {filename}",
  "ticketExtras.attachmentFailed":
    "The attachment could not be changed. Earlier attached files are preserved. Check your connection and try again.",
  "ticketExtras.filesRejected":
    "These files exceed the supported file types, sizes or count. Choose supported files within this team’s limits.",
  "ticketExtras.staging": "Updating attachments…",
  "ticketExtras.removeBeforeTeamChange":
    "Remove attached files before changing the responsible team.",
  "ticketExtras.articleProgress": "Showing {shown} of {total} characters.",
  "ticketExtras.readMore": "Read more of this message",
  "ticketExtras.articleFailed":
    "The rest of this message could not be loaded. Reload the conversation if it changed, then try again.",
  "ticketExtras.storageUnavailable":
    "Submission recovery is unavailable. Restore browser storage before making changes.",
  "ticketExtras.cancelUnstarted": "Check and stop if it has not started",
  "ticketExtras.created":
    "Ticket saved. Email delivery continues in the background when selected.",
  "ticketExtras.preview": "Preview reply",
  "ticketExtras.previewFailed":
    "The reply preview could not be loaded. Check the conversation and try again.",
  "ticketExtras.previewRecipient": "Recipient:",
  "ticketExtras.handover":
    "A team handoff is required before this reply can be sent.",
  "ticketExtras.channel.internal_note":
    "Internal note — only your team can see it",
  "ticketExtras.channel.email": "Email",
  "ticketExtras.channel.whatsapp": "WhatsApp",
  "ticketExtras.channel.other": "Conversation",
  "ticketExtras.routing.INTERNAL_ONLY": "This note stays with your team.",
  "ticketExtras.routing.EMAIL":
    "The configured team email address will be used.",
  "ticketExtras.routing.WHATSAPP":
    "The connected WhatsApp channel will be used.",
  "ticketExtras.routing.HANDOVER_REQUIRED":
    "Resolve the handoff before sending.",
  "ticketExtras.routing.UNAVAILABLE": "Reply routing is unavailable.",
  "mailboxes.title": "Customer email",
  "mailboxes.body":
    "Connect customer mailboxes to your teams. Staff notification settings stay separate.",
  "mailboxes.create": "Add mailbox",
  "mailboxes.edit": "Configure mailbox",
  "mailboxes.address": "Email address",
  "mailboxes.name": "Sender name",
  "mailboxes.team": "Receiving team",
  "mailboxes.chooseTeam": "Choose a team",
  "mailboxes.inbound": "Receiving · IMAP",
  "mailboxes.outbound": "Sending · SMTP",
  "mailboxes.host": "Server hostname",
  "mailboxes.port": "Port",
  "mailboxes.security": "Connection security",
  "mailboxes.user": "Username",
  "mailboxes.folder": "Mailbox folder",
  "mailboxes.password": "Password",
  "mailboxes.passwordHelp":
    "Write only. Leave blank to keep the saved password. Passwords are never shown again.",
  "mailboxes.saveDraft": "Save paused configuration",
  "mailboxes.saved":
    "Saved. The authoritative mailbox state has been reloaded.",
  "mailboxes.active": "Active",
  "mailboxes.paused": "Paused",
  "mailboxes.pause": "Pause mailbox",
  "mailboxes.activate": "Activate mailbox",
  "mailboxes.verify": "Send verification email",
  "mailboxes.verifyHelp":
    "Sends one WasalX test message to this mailbox and checks its arrival. Another test may arrive if a previous result was unconfirmed.",
  "mailboxes.pauseHelp":
    "Pause before editing. Pausing stops future mailbox intake; messages already queued may still complete.",
  "mailboxes.recheck": "Check previous verification",
  "mailboxes.signature": "Team email signature",
  "mailboxes.signatureHelp":
    "Applies to every email account on this team. A copy is saved without changing other teams’ signatures. Leave blank to remove this team’s signature. Replace the example signature before activation.",
  "mailboxes.replaceFormatting":
    "Replace existing formatting and inline images with this plain-text signature.",
  "mailboxes.saveSignature": "Save team signature",
  "mailboxes.failed":
    "Customer mailboxes could not be loaded or changed. Try again, or sign in again if this continues.",
  "mailboxes.unknown":
    "The result is unconfirmed. Check the original change before trying again.",
  "mailboxes.check": "Check change",
  "mailboxes.cancelMissing": "Stop the change if it has not started",
  "mailboxes.cancelled": "The change was stopped before application.",
  "mailboxes.storage":
    "Recovery storage is unavailable. Enable session storage before saving.",
  "mailboxes.corruptRecovery":
    "Recovery identifiers could not be read. Saving is blocked; keep this session for administrator reconciliation.",
  "mailboxes.discard": "Discard unsaved mailbox changes?",
  "mailboxes.loading": "Loading mailboxes…",
  "mailboxes.empty": "No customer mailboxes connected yet.",
  "mailboxes.teamsFailed":
    "Support teams could not be loaded, so new mailboxes cannot be assigned yet.",
  "mailboxes.more": "Load more mailboxes",
  "mailboxes.setupRequired":
    "Mailbox setup requires approved mail server access in this deployment. Existing mailbox status and pause remain available.",
  "mailboxes.verification.NOT_VERIFIED": "Not verified",
  "mailboxes.verification.RUNNING": "Checking delivery",
  "mailboxes.verification.VERIFIED": "Verified for saved settings",
  "mailboxes.verification.FAILED": "Verification failed",
  "mailboxes.verification.UNKNOWN": "Verification unconfirmed",
  "mailboxes.verifiedAt": "Completed",
  "mailboxes.currentTeam": "Current support team",
  "mailboxes.templateReview":
    "An administrator must review the notification templates before email can be activated.",
  "inbox.email.sent":
    "Sent to the mail server. Delivery to the recipient is not confirmed.",
  "inbox.email.unconfirmed":
    "Email delivery is unconfirmed. Check its status before sending another copy.",
  "inbox.email.attemptsEnded":
    "Automatic delivery attempts have ended. Delivery is unconfirmed; check before sending another copy.",
  "inbox.email.recipientUnconfirmed":
    "The recipient’s email delivery status could not be confirmed. Check the address before replying.",
  "inbox.email.invalidAddress":
    "This customer’s email address was recently reported as invalid. Confirm the address before replying.",
  "inbox.email.recipientFailure":
    "Email to this customer recently encountered a delivery problem. Confirm the address before replying.",
  "serviceAccess.title": "WasalX automation access",
  "serviceAccess.initialize": "Initialize WasalX access",
  "serviceAccess.initializeHelp":
    "Staff synchronization is enabled. Review the initial connection for your owner account to finish access setup.",
  "serviceAccess.initializeDetail":
    "Initialize dedicated WasalX automation access and connect your existing owner account. This requires the staff synchronization you already approved. No team automation permissions are granted and no earlier account is retired.",
  "serviceAccess.body":
    "Review the access used by WasalX automations. Staff access is managed separately above.",
  "serviceAccess.failed":
    "Access could not be checked or changed. Reload and review your authorization.",
  "serviceAccess.unknown":
    "This change is unconfirmed. Check the original change before making another.",
  "serviceAccess.storage":
    "Recovery storage is unavailable. Keep this session open and restore storage before continuing.",
  "serviceAccess.corrupt":
    "Recovery information could not be read. Changes are blocked; keep this session for administrator reconciliation.",
  "serviceAccess.check": "Check change",
  "serviceAccess.cancelMissing": "Stop if the change has not started",
  "serviceAccess.ready": "WasalX access is ready",
  "serviceAccess.phase.UNCONFIGURED": "Setup has not started",
  "serviceAccess.phase.PREPARED": "Prepared for owner review",
  "serviceAccess.phase.BOUND": "Access is connected; check the remaining setup",
  "serviceAccess.phase.COMPLETE": "Access setup completed",
  "serviceAccess.fresh":
    "Enable staff synchronization above, then wait for the owner's access to be confirmed. Reload to check progress.",
  "serviceAccess.legacy":
    "Moving from an earlier setup requires separate owner reviews. Earlier staff access is never removed automatically.",
  "serviceAccess.legacyMember": "Earlier service account",
  "serviceAccess.prepare": "Prepare access setup",
  "serviceAccess.bind": "Connect reviewed access",
  "serviceAccess.complete": "Retire earlier service access",
  "serviceAccess.removeLegacyFirst":
    "Remove the earlier service account from staff access above before retiring it here. Reload after removal is confirmed.",
  "serviceAccess.granted": "Automation access enabled for this team",
  "serviceAccess.notGranted":
    "Automation access has not been granted to this team",
  "serviceAccess.reviewGrant": "Review automation access",
  "serviceAccess.teamUnavailable":
    "This team's automation access has not been loaded. Load more access entries or reload before making changes.",
  "serviceAccess.chooseTeam":
    "Select a support team below to review its automation access. New teams start without automation access.",
  "serviceAccess.more": "Load more team access",
  "serviceAccess.grantDetail":
    "This permission lets WasalX automations read, create and update tickets and view the team's overview. Enable it only for teams you approve.",
  "serviceAccess.completeDetail":
    "Retire only the earlier service access confirmed by this setup. Its staff membership must already be removed. This action does not remove staff for you.",
  "serviceAccess.bindDetail":
    "Connect the access prepared for this setup. Team automation permissions remain the explicit grants you reviewed.",
  "serviceAccess.prepareDetail":
    "Prepare this workspace's service access for review. This does not grant automation access to any team or remove earlier access.",
  "serviceAccess.fullTeamAccess":
    "Allow full team access for WasalX automations",
  "serviceAccess.confirm":
    "I reviewed this change and approve it as the workspace owner.",
  "serviceAccess.apply": "Apply reviewed change",
  "serviceAccess.applyingGrant": "Applying automation access change…",
} as const satisfies MessageDictionary;
