import type { MessageDictionary } from "../../translate.ts";

export const englishTenantMessages = {
  "tenant.metaNumberRelease.title": "Release this number",
  "tenant.metaNumberRelease.body":
    "Remove this disconnected connection’s number reservation so it can be connected again in this or another workspace.",
  "tenant.metaNumberRelease.loading": "Checking the number reservation…",
  "tenant.metaNumberRelease.review":
    "Release is checked when you confirm. Pending work must finish first.",
  "tenant.metaNumberRelease.disconnectPending":
    "Wait for the disconnect operation to finish, then refresh the saved status.",
  "tenant.metaNumberRelease.released":
    "Number released. To reconnect, create a new connection and provide its credentials.",
  "tenant.metaNumberRelease.audit":
    "WasalX records who released the number in the audit history. This connection and its history are retained.",
  "tenant.metaNumberRelease.action": "Release number",
  "tenant.metaNumberRelease.refresh": "Check saved status",
  "tenant.metaNumberRelease.confirmTitle": "Release this disconnected number?",
  "tenant.metaNumberRelease.confirmBody":
    "This removes the number reservation from this connection. A new connection will be required to use the number again, including in this workspace. Confirm only if you intend to reconnect it separately.",
  "tenant.metaNumberRelease.cancel": "Keep reservation",
  "tenant.metaNumberRelease.close": "Close and check later",
  "tenant.metaNumberRelease.releasing":
    "Releasing the number. Keep this window open…",
  "tenant.metaNumberRelease.retry": "Retry the same release request",
  "tenant.metaNumberRelease.storage":
    "This browser cannot safely retain the release request. Writes are paused. Check saved status; restore access to this tab’s session storage before trying a new release.",
  "tenant.metaNumberRelease.bindingChanged":
    "The saved request does not match the returned number or release details. Writes are paused. Check saved status and ask a workspace administrator to review the connection.",
  "tenant.metaNumberRelease.error.unavailable":
    "Saved status is unavailable. Check it again before releasing the number.",
  "tenant.metaNumberRelease.error.unknown":
    "The release outcome is not confirmed. Check saved status. Retrying uses the same saved request and does not create a new one.",
  "tenant.metaNumberRelease.error.reauthenticate":
    "Verify your identity again to release this number. Your release request is saved; it will not run automatically when you return.",
  "tenant.metaNumberRelease.error.forbidden":
    "Your current account cannot release this number. Ask a workspace owner or administrator to review access.",
  "tenant.metaNumberRelease.error.invalid":
    "The release details could not be accepted. Check saved status and review this connection before confirming again.",
  "tenant.metaNumberRelease.error.notFound":
    "This connection is no longer available to your account. Return to Connections and review your current workspace.",
  "tenant.metaNumberRelease.error.notReady":
    "The number or its pending work changed. Check saved status and wait for all work to finish before reviewing another release attempt.",
  "tenant.audit.action.metaNumberReleased": "released a disconnected number",
  "tenant.metaLegacy.title": "Move an existing number",
  "tenant.metaLegacy.description":
    "Review a prepared move to another Meta account.",
  "tenant.metaLegacy.open": "Review number move",
  "tenant.metaLegacy.hide": "Hide number review",
  "tenant.metaLegacy.boundary":
    "Live number transfer is currently unavailable. Preparing or authorizing a review does not move your number.",
  "tenant.metaLegacy.qualificationOnly":
    "This environment permits a rehearsal only. It does not enable live number transfers.",
  "tenant.metaLegacy.readOnly":
    "You can review the move. An owner or administrator is required to make changes.",
  "tenant.metaLegacy.loading": "Loading review…",
  "tenant.metaLegacy.refresh": "Refresh review",
  "tenant.metaLegacy.prepare": "Prepare move review",
  "tenant.metaLegacy.unavailable":
    "A new move review is not available. Complete template preparation and review the current prerequisites.",
  "tenant.metaLegacy.source": "Current connection",
  "tenant.metaLegacy.target": "Destination account",
  "tenant.metaLegacy.unnamed": "Unnamed account",
  "tenant.metaLegacy.expires": "Review valid until:",
  "tenant.metaLegacy.pending":
    "The original request is retained. Review or resolve it before another action; registration is never repeated.",
  "tenant.metaLegacy.resolve": "Resolve pending request",
  "tenant.metaLegacy.finishCancel": "Finish original cancellation",
  "tenant.metaLegacy.observe": "Read account status",
  "tenant.metaLegacy.reviewRegister": "Review registration",
  "tenant.metaLegacy.confirmRegister": "Confirm reviewed registration",
  "tenant.metaLegacy.reconcile": "Complete the paused move",
  "tenant.metaLegacy.cancel": "Cancel move review",
  "tenant.metaLegacy.back": "Back to review",
  "tenant.metaLegacy.confirmTitle": "Register this reviewed move?",
  "tenant.metaLegacy.confirmBody":
    "Confirm only this reviewed source and destination. An attempted request cannot be cancelled or sent again if its result is unknown.",
  "tenant.metaLegacy.impact.pause":
    "Registration pauses all {count} connections on the source account.",
  "tenant.metaLegacy.impact.history":
    "Original history is preserved, including {flows} flow versions and {templates} templates.",
  "tenant.metaLegacy.impact.paused":
    "The resulting connection remains paused. Messaging requires a separate activation review.",
  "tenant.metaLegacy.activation":
    "The move is recorded and the connection is paused. Use the connection’s existing activation controls after routing, access and funding checks pass.",
  "tenant.metaLegacy.payment.CUSTOMER":
    "Selected responsibility: customer handles Meta billing. This review does not verify payment.",
  "tenant.metaLegacy.payment.WASALX_MANAGED":
    "Selected responsibility: WasalX manages billing under a separately approved arrangement.",
  "tenant.metaLegacy.authorization.open": "Review destination access",
  "tenant.metaLegacy.authorization.hide": "Hide destination access",
  "tenant.metaLegacy.authorization.name": "Authorize number move",
  "tenant.metaLegacy.error.permission":
    "Your access or workspace changed. Return with the original account to review the retained request.",
  "tenant.metaLegacy.error.load":
    "The result could not be confirmed. Refresh; the original request remains retained.",
  "tenant.metaLegacy.error.storage":
    "This browser cannot safely retain the request. Changes are unavailable until browser storage works. After restoring storage, close and reopen this review without discarding a pending request.",
  "tenant.metaLegacy.error.unsupported":
    "Number move review is unavailable in this environment.",
  "tenant.metaLegacy.error.expired":
    "The reviewed registration is no longer current. Refresh the review before continuing.",
  "tenant.metaLegacy.notice.noEffect":
    "The original request was not admitted; it started no provider action.",
  "tenant.metaLegacy.notice.settled":
    "The original local request has a confirmed result. Review the separate registration outcome below.",
  "tenant.metaLegacy.notice.superseded":
    "A newer review superseded the cancellation. That request did not confirm cancellation.",
  "tenant.metaLegacy.state.REVIEW": "Move review available",
  "tenant.metaLegacy.state.PREREQUISITE_REQUIRED": "Requirements need review",
  "tenant.metaLegacy.state.AUTHORIZATION_REQUIRED":
    "Destination access required",
  "tenant.metaLegacy.state.READY": "Ready for reviewed registration",
  "tenant.metaLegacy.state.REGISTERING": "Registration is in progress",
  "tenant.metaLegacy.state.OUTCOME_UNKNOWN":
    "Original registration outcome unknown",
  "tenant.metaLegacy.state.READBACK_REQUIRED":
    "Current account status check required",
  "tenant.metaLegacy.state.RECONCILED_PAUSED":
    "Move completed; connection paused",
  "tenant.metaLegacy.state.CANCELLED": "Move review cancelled",
  "tenant.metaLegacy.state.HELD": "Move is held for review",
  "tenant.metaLegacy.outcome.ATTEMPTED":
    "The original registration was attempted. It cannot be repeated.",
  "tenant.metaLegacy.outcome.UNKNOWN":
    "The original registration outcome is unknown. Matching account state cannot settle or repeat it.",
  "tenant.metaLegacy.outcome.SUCCEEDED":
    "Original registration succeeded. Local completion and activation remain separate.",
  "tenant.metaLegacy.outcome.REJECTED":
    "Original registration was rejected. That registration slot cannot be reused.",
  "tenant.metaLegacy.reason.LEGACY_PROVIDER_CONTRACT_UNAVAILABLE":
    "Live provider transfer support is not available.",
  "tenant.metaLegacy.reason.CUSTOMER_TRANSFER_CONTRACT_UNAVAILABLE":
    "Customer-funded transfer requirements are not available.",
  "tenant.metaLegacy.reason.PHONE_MAPPING_UNAVAILABLE":
    "The required exact number mapping is not verified.",
  "tenant.metaLegacy.reason.CURRENT_PERMISSION_REQUIRED":
    "Current owner or administrator access is required.",
  "tenant.metaLegacy.reason.CURRENT_SCOPE_CHANGED":
    "The reviewed account scope changed.",
  "tenant.metaLegacy.reason.DESTINATION_AUTHORIZATION_REQUIRED":
    "Authorize access to the reviewed destination.",
  "tenant.metaLegacy.reason.DESTINATION_ACCESS_EXPIRED":
    "Destination access expired. Renew it without repeating registration.",
  "tenant.metaLegacy.reason.PAYMENT_REVIEW_REQUIRED":
    "Independent payment review is required.",
  "tenant.metaLegacy.reason.TEMPLATES_UNREADY":
    "Required templates are not ready.",
  "tenant.metaLegacy.reason.TEMPLATE_COPY_UNRESOLVED":
    "The original template copy remains unresolved.",
  "tenant.metaLegacy.reason.SOURCE_TWO_STEP_REVIEW_REQUIRED":
    "Source two-step verification needs review.",
  "tenant.metaLegacy.reason.ACTIVE_EFFECTS_PENDING":
    "Active account actions must settle first.",
  "tenant.metaLegacy.reason.PROVIDER_OUTCOME_UNRESOLVED":
    "The original provider outcome is unresolved.",
  "tenant.metaLegacy.reason.PROVIDER_READ_UNAVAILABLE":
    "Current provider status could not be read.",
  "tenant.metaLegacy.reason.REGISTRATION_REJECTED":
    "The original registration was rejected.",
  "tenant.metaLegacy.reason.PRIVACY_HELD":
    "Privacy review currently holds this move.",
  "tenant.metaSignup.legacy.title": "Authorize destination access",
  "tenant.metaSignup.legacy.body":
    "Select the exact reviewed destination for this number. This step does not register or move it.",
  "tenant.metaSignup.legacy.billing":
    "Access authorization does not change billing responsibility or approve funding.",
  "tenant.metaSignup.legacy.held":
    "New authorization actions are held. Retained status and cancellation remain available.",
  "tenant.metaSignup.legacy.choose": "Choose the reviewed destination",
  "tenant.metaSignup.legacy.prepare": "Prepare destination authorization",
  "tenant.metaSignup.legacy.select": "Verify selected destination access",
  "tenant.metaSignup.legacy.back": "Return to move review",
  "tenant.metaSignup.legacy.status.SELECTION_REQUIRED":
    "Select the exact reviewed destination.",
  "tenant.metaSignup.legacy.status.PROVISIONING":
    "Retaining destination access securely.",
  "tenant.metaSignup.legacy.status.COMPLETED":
    "Destination access verified. Registration remains a separate action.",
  "tenant.metaSignup.legacy.status.UNCONFIRMED":
    "The expected access result is not confirmed. Review its status.",
  "tenant.workspaceAccess.title": "Ticket workspace accounts",
  "tenant.workspaceAccess.body":
    "Link accepted members to their WasalX ticket accounts. Support team permissions control ticket visibility; WhatsApp group access is configured separately.",
  "tenant.workspaceAccess.onboarding":
    "Invitations do not create sign-in credentials. If a member has no sign-in account, the identity administrator must provision the invited email and the member must set up MFA before accepting. Use the existing invitation; do not invite them again.",
  "tenant.workspaceAccess.error":
    "Workspace access could not be verified. Reload to check the latest state. Resolve the identity or service prerequisite before requesting reconciliation.",
  "tenant.workspaceAccess.disabled":
    "Account linking is off. Existing ticket workspace accounts remain managed separately.",
  "tenant.workspaceAccess.enable": "Enable account linking",
  "tenant.workspaceAccess.enableDetail":
    "This enables linking for the accepted members below and future accepted invitations. Owners and administrators receive administrator and agent roles in the WasalX ticket workspace; supervisors and agents receive the agent role. Auditors receive no staff access to the ticket workspace. Later role changes, suspensions and removals apply to linked accounts and revoke their sessions. Support team permissions are preserved and must be reviewed in ticket settings. Existing email matches require explicit account adoption.",
  "tenant.workspaceAccess.former": "Former team member",
  "tenant.workspaceAccess.revoked":
    "Membership is inactive. Linked workspace access is denied; pending account and session changes still need confirmation. Unlinked accounts remain separately managed.",
  "tenant.workspaceAccess.review": "Review account link",
  "tenant.workspaceAccess.adoptDetail":
    "Confirm this existing account belongs to the same person. Linking binds it to their accepted sign-in identity and applies their workspace role. Existing team grants are preserved. A different bound identity or an ambiguous email prevents linking.",
  "tenant.workspaceAccess.account": "Existing ticket workspace account",
  "tenant.workspaceAccess.select": "Select an account",
  "tenant.workspaceAccess.prerequisite":
    "What identity or service prerequisite has been corrected?",
  "tenant.workspaceAccess.noSecrets":
    "Describe the change without passwords, tokens or private authentication details.",
  "tenant.workspaceAccess.confirm":
    "I have reviewed the person, role and existing access, and confirm this action.",
  "tenant.workspaceAccess.apply": "Apply reviewed action",
  "tenant.workspaceAccess.state.PENDING": "Account synchronization pending",
  "tenant.workspaceAccess.state.READY":
    "Last WasalX account change applied — current ticket access is checked separately",
  "tenant.workspaceAccess.state.ADOPTION_REQUIRED":
    "Existing account found — owner review required",
  "tenant.workspaceAccess.state.CONFLICT":
    "Identity conflict — resolve the existing binding before reconciling",
  "tenant.workspaceAccess.state.PROTECTED":
    "Protected privileged account — managed separately",
  "tenant.workspaceAccess.state.UNAVAILABLE":
    "Workspace synchronization unconfirmed — check service readiness",
  "tenant.workspaceAccess.enabled":
    "Account linking is on. Accepted members are synchronized automatically; this list updates as each account is checked.",
  "tenant.workspaceAccess.requested":
    "Account change requested. Synchronization runs automatically and the status below updates when it is confirmed.",
  "tenant.workspaceAccess.unavailable":
    "Account linking needs the managed ticket workspace service, which is not connected in this environment.",
  "tenant.workspaceAccess.ownerOnly":
    "Only a workspace owner can enable account linking.",
  "tenant.workspaceAccess.empty":
    "No accepted members are waiting for a ticket workspace account.",
  "tenant.workspaceAccess.noCandidates":
    "No existing ticket workspace account can be linked to this member. Check the account in the ticket workspace, then reload.",
  "tenant.workspaceAccess.loadMore": "Load more accounts",
  "tenant.workspaceAccess.loadMoreCandidates": "Load more candidate accounts",
  "tenant.metaTemplates.title": "Message templates",
  "tenant.metaTemplates.notice.superseded":
    "The earlier close request was superseded. Review the current preparation; it was not closed by that request.",
  "tenant.metaTemplates.finishCancel": "Finish the original close request",
  "tenant.metaTemplates.closeHelp":
    "Closing a settled preparation does not remove templates already copied. An unresolved original copy cannot be closed or repeated.",
  "tenant.metaTemplates.description":
    "Compare and prepare templates for another connected Meta account.",
  "tenant.metaTemplates.open": "Review templates",
  "tenant.metaTemplates.hide": "Hide template review",
  "tenant.metaTemplates.boundary":
    "Template preparation does not move your number or start messaging. Number transfer remains a separate review.",
  "tenant.metaTemplates.readOnly":
    "You can review template status. An owner or administrator is needed to make changes.",
  "tenant.metaTemplates.loading": "Loading templates…",
  "tenant.metaTemplates.refresh": "Refresh status",
  "tenant.metaTemplates.source": "Source connection",
  "tenant.metaTemplates.target": "Target connection",
  "tenant.metaTemplates.chooseTarget": "Choose a target connection",
  "tenant.metaTemplates.unnamed": "Unnamed connection",
  "tenant.metaTemplates.prepare": "Prepare comparison",
  "tenant.metaTemplates.noTargets":
    "No eligible target connections are available. Review account access before preparing templates.",
  "tenant.metaTemplates.unavailable":
    "A new preparation is not currently available for this connection.",
  "tenant.metaTemplates.pending":
    "The original request is retained. Review its status before continuing. Copy requests are never repeated.",
  "tenant.metaTemplates.resolve": "Resolve pending request",
  "tenant.metaTemplates.observed": "Last inventory check:",
  "tenant.metaTemplates.templates": "Templates to prepare",
  "tenant.metaTemplates.selectionHelp":
    "Select up to 500 eligible templates. Existing content and unavailable choices cannot be overwritten here.",
  "tenant.metaTemplates.noTemplates":
    "No templates are available in this observation.",
  "tenant.metaTemplates.observe": "Check inventories",
  "tenant.metaTemplates.reconcile": "Check readiness",
  "tenant.metaTemplates.reviewCopy": "Review selected templates",
  "tenant.metaTemplates.confirmCopy": "Copy selected templates",
  "tenant.metaTemplates.cancelPlan": "Close preparation",
  "tenant.metaTemplates.back": "Back to review",
  "tenant.metaTemplates.confirmTitle": "Copy these templates?",
  "tenant.metaTemplates.confirmBody":
    "This copies only the selected templates to the target account. Account changes may remain reserved until the original outcome is known.",
  "tenant.metaTemplates.error.permission":
    "Your access or workspace changed. Sign in with the original account and refresh to review the retained request.",
  "tenant.metaTemplates.error.load":
    "The current result could not be confirmed. Refresh status; any original request remains retained.",
  "tenant.metaTemplates.error.storage":
    "This browser could not retain the original request safely. Changes are unavailable; review browser storage before continuing.",
  "tenant.metaTemplates.error.unsupported":
    "Template preparation is unavailable in this environment.",
  "tenant.metaTemplates.error.expired":
    "This comparison expired. Refresh and check inventories before copying.",
  "tenant.metaTemplates.notice.noEffect":
    "The original request was not admitted. No provider action was started by that request.",
  "tenant.metaTemplates.notice.settled":
    "The original request has a confirmed result. Review the current template status below.",
  "tenant.metaTemplates.state.PENDING": "Inventory check pending",
  "tenant.metaTemplates.state.REVIEW": "Template comparison available",
  "tenant.metaTemplates.state.COPYING": "Template copy in progress",
  "tenant.metaTemplates.state.PARTIAL":
    "Only part of the selected batch was copied",
  "tenant.metaTemplates.state.OUTCOME_UNKNOWN":
    "Original copy outcome is unresolved",
  "tenant.metaTemplates.state.READY":
    "Templates are ready for a separate transfer review",
  "tenant.metaTemplates.state.HELD": "Template preparation needs review",
  "tenant.metaTemplates.state.CANCELLED": "Preparation closed",
  "tenant.metaTemplates.compatibility.EQUIVALENT":
    "Matching content already exists",
  "tenant.metaTemplates.compatibility.MISSING": "Not present on the target",
  "tenant.metaTemplates.compatibility.DIFFERENT":
    "Same name, different content",
  "tenant.metaTemplates.compatibility.UNSUPPORTED":
    "This template is not supported",
  "tenant.metaTemplates.compatibility.UNAVAILABLE":
    "Template details unavailable",
  "tenant.metaTemplates.copyOutcome.ATTEMPTED":
    "The original copy was attempted. Inventory reads cannot confirm its outcome.",
  "tenant.metaTemplates.copyOutcome.UNKNOWN":
    "The original copy outcome is unknown. It cannot be repeated or cleared by matching inventory.",
  "tenant.metaTemplates.copyOutcome.SUCCEEDED":
    "The original copy completed. Current template readiness is checked separately.",
  "tenant.metaTemplates.copyOutcome.REJECTED":
    "The original copy was rejected. Review its status before any separate preparation.",
  "tenant.metaTemplates.reason.CURRENT_PERMISSION_REQUIRED":
    "Current owner or administrator access is required.",
  "tenant.metaTemplates.reason.BINDING_CHANGED":
    "The connection changed. Review current account access.",
  "tenant.metaTemplates.reason.ACCOUNT_ACCESS_UNVERIFIED":
    "Account access has not been verified.",
  "tenant.metaTemplates.reason.SAME_BUSINESS_UNVERIFIED":
    "Both accounts have not been verified for this preparation.",
  "tenant.metaTemplates.reason.INVENTORY_INCOMPLETE":
    "The inventory is incomplete; copying is unavailable.",
  "tenant.metaTemplates.reason.DEPENDENCIES_CHANGED":
    "Required account details changed. Check inventories again.",
  "tenant.metaTemplates.reason.UNSUPPORTED_TEMPLATE":
    "Some templates cannot be prepared here.",
  "tenant.metaTemplates.reason.TARGET_CONTENT_CHANGED":
    "Target template content changed. Review the new comparison.",
  "tenant.metaTemplates.reason.TARGET_NOT_APPROVED":
    "The target templates are not approved for use.",
  "tenant.metaTemplates.reason.COPY_PARTIAL":
    "The original batch is only partially complete. Do not repeat it as a smaller batch.",
  "tenant.metaTemplates.reason.COPY_OUTCOME_UNRESOLVED":
    "The original copy outcome remains unresolved.",
  "tenant.metaTemplates.reason.SIGNED_TEMPLATE_CHANGE":
    "Meta reported a template change. A fresh complete inventory check is required.",
  "tenant.metaTemplates.reason.RUNTIME_UNQUALIFIED":
    "This environment is not ready to prepare templates.",
  "tenant.metaTemplates.reason.PROVIDER_READ_UNAVAILABLE":
    "Current template details could not be verified.",

  "tenant.metaSignup.addAccess.purposeLabel":
    "How would you like to connect this number?",
  "tenant.metaSignup.addAccess.purpose.NEW_NUMBER":
    "Set up a new Cloud API number or an eligible WhatsApp Business app number",
  "tenant.metaSignup.addAccess.purpose.ADD_ACCESS":
    "Add access to an existing Cloud API number",
  "tenant.metaSignup.addAccess.title": "Add access to an existing number",
  "tenant.metaSignup.addAccess.body":
    "Choose a registered Cloud API number you are authorized to manage. WasalX saves access and keeps the connection paused. This does not transfer the number or start messaging.",
  "tenant.metaSignup.addAccess.billing":
    "Customer-managed billing is selected. The existing account ownership, actual payer and payment method still require separate verification.",
  "tenant.metaSignup.addAccess.prepare": "Prepare access setup",
  "tenant.metaSignup.addAccess.choose":
    "Review the registered account and number",
  "tenant.metaSignup.addAccess.select": "Save access and keep paused",
  "tenant.metaSignup.addAccess.reviewExisting":
    "Review existing connection: {name}",
  "tenant.metaSignup.addAccess.next":
    "Review the saved connection. Routing and payment setup need separate review before activation. Saving access does not activate a workflow.",
  "tenant.metaSignup.addAccess.status.SELECTION_REQUIRED":
    "Access verified. Select the registered account and number to save.",
  "tenant.metaSignup.addAccess.status.PROVISIONING":
    "Saving access. The connection remains paused…",
  "tenant.metaSignup.addAccess.status.COMPLETED":
    "Access saved with the connection paused. Messaging, message updates and payment readiness have not been verified.",
  "tenant.metaSignup.addAccess.status.UNCONFIRMED":
    "Saved access has no confirmed paused outcome. Check the saved status before making another change.",
  "tenant.metaSignup.reason.META_SIGNUP_ADD_ACCESS_ACTIVATION_REQUIRED":
    "This connection is saved and paused. Review routing and payment setup separately before activation.",
  "tenant.metaSignup.reason.META_SIGNUP_ADD_ACCESS_STAGE_CHANGED":
    "This saved setup has changed. Review the current connection. Setup cannot continue or be cancelled in this state.",
  "tenant.connection.accountPreview.title": "Review account changes",
  "tenant.connection.accountPreview.body":
    "See which connections and workflows could be affected by a change in payment responsibility or billing currency.",
  "tenant.connection.accountPreview.boundary":
    "Preparing or refreshing this preview leaves the current provider, number and payment setup unchanged. Any available account-change actions appear separately below.",
  "tenant.connection.accountPreview.loading": "Loading the account preview…",
  "tenant.connection.accountPreview.empty":
    "Choose the setup you want to review.",
  "tenant.connection.accountPreview.enrollFirst":
    "Verify this connection and select its current payment responsibility before requesting an account preview.",
  "tenant.connection.accountPreview.state.PENDING": "Checking the account…",
  "tenant.connection.accountPreview.state.PREVIEW":
    "Review the observed account details before requesting a separate account change.",
  "tenant.connection.accountPreview.state.BLOCKED":
    "The preview is saved. The requirements below still need verification.",
  "tenant.connection.accountPreview.state.EXPIRED":
    "This preview has expired. Check the account again before relying on its details.",
  "tenant.connection.accountPreview.state.CANCELLED":
    "The preview is closed. Your current setup is unchanged.",
  "tenant.connection.accountPreview.current": "Current declared setup",
  "tenant.connection.accountPreview.requested": "Requested setup",
  "tenant.connection.accountPreview.actualPayer": "Actual payer",
  "tenant.connection.accountPreview.unknown": "Not verified",
  "tenant.connection.accountPreview.mode.CUSTOMER":
    "Customer handles Meta billing",
  "tenant.connection.accountPreview.mode.WASALX_MANAGED":
    "WasalX handles billing",
  "tenant.connection.accountPreview.mode.UNSELECTED":
    "Payment responsibility not selected",
  "tenant.connection.accountPreview.affected":
    "Connections included in this preview",
  "tenant.connection.accountPreview.unavailableConnection":
    "Connection no longer available",
  "tenant.connection.accountPreview.inventory.COMPLETE":
    "The account's phone list was read.",
  "tenant.connection.accountPreview.inventory.INCOMPLETE":
    "The account's complete phone list could not be verified.",
  "tenant.connection.accountPreview.inventory.UNAVAILABLE":
    "The account's phone list is unavailable.",
  "tenant.connection.accountPreview.externalCount":
    "Numbers outside this workspace's verified account bindings: {count}.",
  "tenant.connection.accountPreview.sourceTemplates":
    "Templates read from this account",
  "tenant.connection.accountPreview.affectedFlows":
    "Workflow versions using templates or forms",
  "tenant.connection.accountPreview.compatibilityNotAssessed":
    "Template and workflow compatibility still needs review.",
  "tenant.connection.accountPreview.prerequisites":
    "What still needs verification",
  "tenant.connection.accountPreview.snapshot":
    "These details describe the saved observation. An account change requires fresh checks and a separate confirmation before any provider action.",
  "tenant.connection.accountPreview.refresh": "Check account again",
  "tenant.connection.accountPreview.cancel": "Close preview",
  "tenant.connection.accountPreview.payer": "Who should handle Meta billing?",
  "tenant.connection.accountPreview.currency": "Requested billing currency",
  "tenant.connection.accountPreview.currencyHelp":
    "Enter a three-letter currency code, such as SAR or USD. Meta's availability for this account still needs verification.",
  "tenant.connection.accountPreview.prepare": "Prepare preview",
  "tenant.connection.accountPreview.recover":
    "Check the saved status before sending another request.",
  "tenant.connection.accountPreview.checkStatus": "Check saved status",
  "tenant.connection.accountPreview.reason.CURRENCY_UNKNOWN":
    "The account's current currency could not be read.",
  "tenant.connection.accountPreview.reason.SAME_CURRENCY_TRANSITION_UNSUPPORTED":
    "This currency-change path requires a different currency. A payer-only change needs a separate supported path.",
  "tenant.connection.accountPreview.reason.ACCOUNT_VARIANT_UNVERIFIED":
    "The account type has not been verified for this change.",
  "tenant.connection.accountPreview.reason.COEXISTENCE_UNSUPPORTED":
    "This currency-change path does not support numbers connected to the WhatsApp Business app.",
  "tenant.connection.accountPreview.reason.AUTHORIZED_AGENT_UNSUPPORTED":
    "This currency-change path does not support Authorized Agent accounts.",
  "tenant.connection.accountPreview.reason.ADMIN_AUTHORITY_UNVERIFIED":
    "The required Meta account administrator authority has not been verified.",
  "tenant.connection.accountPreview.reason.PROVIDER_VERSION_UNQUALIFIED":
    "The configured Meta API version still needs qualification for this change.",
  "tenant.connection.accountPreview.reason.PHONE_SCOPE_INCOMPLETE":
    "The full list of affected numbers needs verification.",
  "tenant.connection.accountPreview.reason.EXTERNAL_PHONE_IMPACT":
    "This account includes numbers outside the verified workspace connections. Their impact needs review.",
  "tenant.connection.accountPreview.reason.LOCAL_SCOPE_CHANGED":
    "One or more connection bindings changed. Refresh their verification and prepare a fresh preview.",
  "tenant.connection.accountPreview.reason.TEMPLATE_INVENTORY_INCOMPLETE":
    "Template availability and workflow compatibility have not been verified.",
  "tenant.connection.accountPreview.reason.MANAGED_ARRANGEMENT_UNAVAILABLE":
    "WasalX-managed billing is not yet available for this account.",
  "tenant.connection.accountPreview.reason.MANAGED_ARRANGEMENT_STALE":
    "The approved WasalX billing arrangement needs renewed verification.",
  "tenant.connection.accountPreview.reason.PROVIDER_READ_UNAVAILABLE":
    "Meta account details are currently unavailable.",
  "tenant.connection.accountPreview.reason.CURRENT_BINDING_CHANGED":
    "This connection's verified account or credentials are no longer current. Verify the connection before checking again.",
  "tenant.connection.paymentPolicy.storage":
    "Your pending payment request could not be retained safely in this tab. Restore browser storage and reopen this connection before continuing.",
  "tenant.connection.paymentPolicy.value.marketing": "Marketing",
  "tenant.connection.paymentPolicy.value.utility": "Utility",
  "tenant.connection.paymentPolicy.value.authentication": "Authentication",
  "tenant.connection.paymentPolicy.value.service": "Service",
  "tenant.connection.paymentPolicy.value.regular": "Regular",
  "tenant.connection.paymentPolicy.value.free_customer_service":
    "Free customer service",
  "tenant.connection.paymentPolicy.value.free_entry_point": "Free entry point",
  "tenant.connection.paymentPolicy.value.ORDINARY": "Standard",
  "tenant.connection.paymentPolicy.value.AUTHENTICATION_INTERNATIONAL":
    "International authentication",
  "tenant.connection.paymentPolicy.rates": "Customer rates (optional)",
  "tenant.connection.paymentPolicy.noRates":
    "Keep this request without rate acceptance",
  "tenant.connection.paymentPolicy.moreRates": "More available rates",
  "tenant.connection.paymentPolicy.firstRates": "First available rates",
  "tenant.connection.paymentPolicy.ratePeriod": "Effective period",
  "tenant.connection.paymentPolicy.precision": "Currency decimal places",
  "tenant.connection.paymentPolicy.periodRounding":
    "Rounding at the end of the account month",
  "tenant.connection.paymentPolicy.lineRounding": "Rounding for each message",
  "tenant.connection.paymentPolicy.deliveredUnit":
    "Each unit price applies to one delivered Cloud API message matching all listed conditions.",
  "tenant.connection.paymentPolicy.developmentRates":
    "These rates apply to development evidence only. They do not establish live funding.",
  "tenant.connection.paymentPolicy.rateTable": "Exact rates and conditions",
  "tenant.connection.paymentPolicy.acceptRates":
    "I have reviewed and accept these exact rates, period and payment terms.",
  "tenant.connection.paymentPolicy.yes": "Yes",
  "tenant.connection.paymentPolicy.no": "No",
  "tenant.connection.paymentPolicy.rate.category": "Category",
  "tenant.connection.paymentPolicy.rate.pricingType": "Pricing type",
  "tenant.connection.paymentPolicy.rate.billable": "Billable",
  "tenant.connection.paymentPolicy.rate.schedule": "Schedule",
  "tenant.connection.paymentPolicy.rate.market": "Market",
  "tenant.connection.paymentPolicy.rate.tier": "Tier",
  "tenant.connection.paymentPolicy.rate.unitPrice": "Unit price",
  "tenant.connection.paymentPolicy.managedChoice":
    "Approved managed payment option",
  "tenant.connection.paymentPolicy.chooseManaged": "Choose an approved option",
  "tenant.connection.paymentPolicy.partnerChoice":
    "Approved partner arrangement",
  "tenant.connection.paymentPolicy.ownChoice": "WasalX funding arrangement",
  "tenant.connection.paymentPolicy.reviewTerms": "Review payment terms",
  "tenant.connection.paymentPolicy.acceptTerms":
    "I have reviewed and accept these payment terms.",
  "tenant.connection.paymentPolicy.managedHeld":
    "Selecting this option records your request. Messaging stays on hold until funding is verified separately.",

  "tenant.connection.paymentPolicy.title": "Payment responsibility",
  "tenant.connection.paymentPolicy.body":
    "Declare who will arrange payment with Meta. A declaration does not verify the payer or a card.",
  "tenant.connection.paymentPolicy.customer":
    "Our organization will arrange payment directly with Meta.",
  "tenant.connection.paymentPolicy.select": "Save payment responsibility",
  "tenant.connection.paymentPolicy.managed":
    "No approved managed payment option is available for this account. It requires a separate funding arrangement.",
  "tenant.connection.paymentPolicy.ready":
    "Payment responsibility is recorded and current account access and funding verification permit sending.",
  "tenant.connection.paymentPolicy.held":
    "Responsibility is recorded. Sending is held until current access and payment setup are verified.",
  "tenant.connection.paymentPolicy.legacy":
    "No payment responsibility is recorded here. Existing unenrolled connections keep their current behavior.",
  "tenant.connection.payment.title": "Meta payment setup",
  "tenant.connection.payment.body":
    "Check whether Meta reports a payment method for this account. This check does not change your setup.",
  "tenant.connection.payment.check": "Check payment setup",
  "tenant.connection.payment.checking": "Checking payment setup…",
  "tenant.connection.payment.loading": "Loading the latest check…",
  "tenant.connection.payment.present":
    "Meta reports a payment method on this account.",
  "tenant.connection.payment.none":
    "Meta does not report a payment method on this account.",
  "tenant.connection.payment.unavailable":
    "The payment setup could not be checked. Try again when the connection is available.",
  "tenant.connection.payment.held":
    "The connection’s current access must be verified before payment setup can be checked.",
  "tenant.connection.payment.empty":
    "No payment setup check has been recorded yet.",
  "tenant.connection.payment.ownerReported":
    "Meta reports an account-owning business portfolio.",
  "tenant.connection.payment.checkedAt": "Last observation:",
  "tenant.connection.payment.limits":
    "This does not verify who pays, a payment card, or customer ownership. Manage payment settings in Meta.",
  "tenant.connection.payment.error":
    "The check could not be loaded or requested. Retry to read the latest status.",
  "tenant.metaRouting.title": "Meta app routing",
  "tenant.metaRouting.intro":
    "Review how this connection participates with other apps on Meta.",
  "tenant.metaRouting.loading": "Loading routing details…",
  "tenant.metaRouting.declarationUnknown":
    "The save result is unconfirmed. Refresh to check the declaration before changing it.",
  "tenant.metaRouting.readiness.OBSERVED_AWAITING_THREAD":
    "Routing setup reviewed; each conversation still needs its own current control.",
  "tenant.metaRouting.readiness.LEGACY_COMPATIBILITY":
    "Existing connection behavior is retained. External app control is not verified.",
  "tenant.metaRouting.readiness.PRIMARY_DELIVERY":
    "Replies are available after a verified incoming message. External app control is not granted.",
  "tenant.metaRouting.readiness.REVIEW_REQUIRED":
    "An operator must review the routing setup before external control is available.",
  "tenant.metaRouting.declared": "Participation requested.",
  "tenant.metaRouting.notDeclared": "Participation has not been requested.",
  "tenant.metaRouting.hold":
    "When external control is uncertain, WasalX holds affected actions. It does not take control automatically.",
  "tenant.metaRouting.review": "Setup review",
  "tenant.metaRouting.revoked": "Review withdrawn",
  "tenant.metaRouting.current": "Matches the current connection setup",
  "tenant.metaRouting.superseded": "Connection setup changed; review required",
  "tenant.metaRouting.observedAt": "Observed at",
  "tenant.metaRouting.provenance": "Evidence source",
  "tenant.metaRouting.mode.LIVE": "Provider observation",
  "tenant.metaRouting.mode.SIMULATED":
    "Simulated provider observation — not live evidence",
  "tenant.metaRouting.roles": "Configured app roles",
  "tenant.metaRouting.none": "Not available",
  "tenant.metaRouting.noReview": "No operator observation is available.",
  "tenant.metaRouting.proofBoundary":
    "This records declared participation and an operator observation. It is not a continuous Meta configuration check or account ownership and payment verification.",
  "tenant.metaRouting.declare": "Request routing participation",
  "tenant.metaRouting.refresh": "Refresh routing status",
  "tenant.metaRouting.inspect": "Meta app control",
  "tenant.metaRouting.threadTitle": "Meta conversation control",
  "tenant.metaRouting.close": "Close",
  "tenant.metaRouting.cancel": "Cancel",
  "tenant.metaRouting.noninterference":
    "These actions change external app control at Meta. Your WasalX bot mode, agent assignment and paused state stay separate.",
  "tenant.metaRouting.storageUnavailable":
    "This browser cannot preserve the action record. Sending is blocked; keep this window open and refresh status.",
  "tenant.metaRouting.outcomeHold":
    "An earlier action is unresolved. New actions are held. Refresh checks the original result and never sends it again.",
  "tenant.metaRouting.snapshot":
    "Available actions reflect the latest read. Permissions, control and connection status are checked again when you confirm.",
  "tenant.metaRouting.noActions": "No external control actions recorded.",
  "tenant.metaRouting.confirm": "Confirm: {action}",
  "tenant.metaRouting.effect":
    "This sends a control request to Meta for the displayed conversation. Confirm the action and destination before sending.",
  "tenant.metaRouting.target": "Destination app role",
  "tenant.metaRouting.defaultTarget": "Meta default destination",
  "tenant.metaRouting.chooseTarget": "Choose a destination",
  "tenant.metaRouting.confirmAction": "Send control request",
  "tenant.metaRouting.claim.OWN":
    "This app currently controls the conversation.",
  "tenant.metaRouting.claim.STANDBY": "Another app controls the conversation.",
  "tenant.metaRouting.claim.IDLE": "No active control claim is recorded.",
  "tenant.metaRouting.claim.UNKNOWN": "External control is unknown.",
  "tenant.metaRouting.claim.HELD": "External actions are held.",
  "tenant.metaRouting.claim.LEGACY_COMPATIBILITY":
    "Existing behavior is retained without a verified control claim.",
  "tenant.metaRouting.claim.PRIMARY_DELIVERY":
    "A verified incoming message permits replies within its customer window. External control is not granted.",
  "tenant.metaRouting.action.take": "Take control",
  "tenant.metaRouting.action.pass": "Pass control",
  "tenant.metaRouting.action.release": "Release control",
  "tenant.metaRouting.actionState.RUNNING": "In progress",
  "tenant.metaRouting.actionState.SUCCEEDED": "Request succeeded",
  "tenant.metaRouting.actionState.FAILED": "Request failed",
  "tenant.metaRouting.actionState.OUTCOME_UNKNOWN": "Result unconfirmed",
  "tenant.metaRouting.role.ai_agent": "AI agent",
  "tenant.metaRouting.role.ctwa": "Click-to-WhatsApp ads",
  "tenant.metaRouting.role.customer_service": "Customer service",
  "tenant.metaRouting.role.escalation": "Escalation",
  "tenant.metaRouting.role.marketing": "Marketing",
  "tenant.metaRouting.role.utility": "Utility",
  "cost.statement.title": "Published cost statements",
  "cost.statement.description":
    "Statements preserve the reviewed source and accepted tariff basis. They are separate from provisional estimates and do not confirm payment.",
  "cost.statement.export": "Export statement history",
  "cost.statement.empty": "No published statements in this period.",
  "cost.statement.history": "Published versions, including replaced statements",
  "cost.statement.period": "Statement period",
  "cost.statement.amount": "Statement amount",
  "cost.statement.superseded": "Replaced version",
  "cost.statement.current": "Current version",
  "cost.statement.details": "Statement details",
  "cost.statement.quantity": "Evidenced message quantity: {count}",
  "cost.statement.quantityUnknown": "Not established",
  "cost.statement.difference": "Difference from the provisional estimate",
  "cost.statement.estimate": "Provisional estimate at publication",
  "cost.statement.adjustments": "Published adjustments",
  "cost.statement.adjustmentAmount": "Credit or debit",
  "cost.statement.adjustmentTreatment": "Treatment in this statement",
  "cost.statement.treatment.INCLUDED_IN_REPLACEMENT":
    "Included in the replacement source total",
  "cost.statement.treatment.EXCLUDED_FROM_REPLACEMENT":
    "Applied separately to the source total",
  "cost.statement.noAdjustments": "No adjustments in this published version.",
  "cost.statement.upstreamEvidence":
    "References {count} upstream publications as supporting evidence; the customer amount follows accepted terms.",
  "cost.statement.published": "Published {date}",
  "cost.statement.closeDetails": "Close details",
  "cost.statement.purpose.UPSTREAM_CHARGE": "External provider statement",
  "cost.statement.purpose.CUSTOMER_CHARGE":
    "Accepted customer tariff statement",
  "cost.statement.coverage.ACCOUNT_PERIOD_SOURCE_CONFIRMED":
    "Account-period source verified; message allocation may be unknown",
  "cost.statement.coverage.SOURCE_CONFIRMED_ALLOCATION_UNKNOWN":
    "Source verified; message allocation unresolved",
  "cost.statement.coverage.MESSAGE_EFFECT_SOURCE_CONFIRMED":
    "Source linked to exact message effects",
  "cost.statement.coverage.HISTORICAL_MANAGED_TARIFF_CONFIRMED":
    "Derived from accepted terms and exact historical messages",
  "cost.statement.source.REFERENCED_UPSTREAM":
    "References verified external statements; no separate original file.",
  "cost.statement.source.RETAINED_RESTRICTED":
    "The original is retained with restricted operator access.",
  "cost.statement.source.PURGED":
    "The original was removed through the retention process.",
  "cost.statement.source.UNAVAILABLE":
    "The original is unavailable. Published history remains separately evidenced.",
  "cost.statement.manage": "Reconcile and publish statements",
  "cost.statement.manageHelp":
    "Reserve a normalized description, attach and review its exact original, then preview the complete basis before publishing. These actions do not move money.",
  "cost.statement.failed":
    "Statement evidence could not be loaded. Reload the current scope.",
  "cost.statement.invalidFile":
    "Use a valid JSON file, up to 512 KiB, that matches this account and exact period.",
  "cost.statement.transferDone":
    "The source request completed. Its persisted status is being refreshed.",
  "cost.statement.transferUnknown":
    "The original could not be verified or the response was lost. Reload its status; an unresolved upload needs positive terminal evidence before cleanup or publication.",
  "cost.statement.reload": "Reload statement evidence",
  "cost.statement.reserve": "Reserve statement description",
  "cost.statement.descriptionFile":
    "Normalized statement description (JSON file)",
  "cost.statement.sourceSummary":
    "Original messaging subtotal: {amount} · {count} normalized lines",
  "cost.statement.derivedHelp":
    "This version derives customer charges from the exact accepted tariff and references published external statements.",
  "cost.statement.retention": "Approved financial retention",
  "cost.statement.retentionHelp":
    "Import an approved policy bound to the current policy version and accepted account terms. Source retention must not exceed record retention.",
  "cost.statement.retentionFile": "Approved retention description (JSON file)",
  "cost.statement.retentionDays":
    "Original files: {source} days · Minimized records: {record} days",
  "cost.statement.approveRetention": "Record reviewed retention approval",
  "cost.statement.version": "Statement version",
  "cost.statement.choose": "Choose a saved version",
  "cost.statement.review": "Review the saved source",
  "cost.statement.original":
    "Exact original file, as received (PDF, CSV or JSON file)",
  "cost.statement.downloadOriginal": "Download verified original",
  "cost.statement.reviewFile": "Completed review worksheet (JSON file)",
  "cost.statement.reviewWorksheet": "Download review worksheet",
  "cost.statement.reviewBound":
    "The worksheet matches this saved version and current published basis.",
  "cost.statement.reviewStale":
    "The worksheet is for a different or changed version. Download a fresh worksheet.",
  "cost.statement.confirmReview":
    "I reviewed the exact source or accepted tariff basis, subject coverage and every earlier adjustment in the completed worksheet.",
  "cost.statement.recordReview": "Record completed review",
  "cost.statement.preview": "Preview reconciliation",
  "cost.statement.unresolved":
    "Unresolved assessments or traffic source: {count}",
  "cost.statement.publish": "Publish this reviewed statement",
  "cost.statement.recovery": "Source and privacy review",
  "cost.statement.recoveryHelp":
    "Use verified terminal storage evidence or a reviewed privacy disposition. A timeout, object lookup or delete alone cannot settle an unresolved upload. Complete the worksheet, record the decision, then retry the existing privacy request when applicable.",
  "cost.statement.recoveryFile": "Completed disposition worksheet (JSON file)",
  "cost.statement.recoveryWorksheet": "Download disposition worksheet",
  "cost.statement.recordDisposition": "Record verified storage disposition",
  "cost.statement.privacyReview": "Pending privacy review {count}",
  "cost.statement.recordPrivacyReview": "Record reviewed privacy decision",
  "cost.statement.state.SOURCE_PENDING": "Awaiting original",
  "cost.statement.state.SOURCE_READY": "Ready for review",
  "cost.statement.state.REVIEWED": "Reviewed",
  "cost.statement.state.PUBLISHED": "Published",
  "cost.statement.state.REJECTED": "Rejected",
  "cost.statement.state.EXPIRED": "Expired",
  "cost.statement.sourceState.NONE": "Uses referenced evidence",
  "cost.statement.sourceState.RESERVED": "Original upload available",
  "cost.statement.sourceState.UPLOADING":
    "Admitted upload awaiting its outcome",
  "cost.statement.sourceState.READY": "Verified original available",
  "cost.statement.sourceState.UNKNOWN": "Storage outcome unresolved",
  "cost.statement.sourceState.PURGE_PENDING": "Awaiting confirmed cleanup",
  "cost.statement.sourceState.PURGED": "Original removed",
  "cost.statement.sourceState.REJECTED": "Original rejected",
  "cost.statement.financeSourcesPurged": "Financial source files deleted",
  "cost.statement.financeSourcesRetained": "Financial source files retained",
  "cost.statement.financeRecordsPurged": "Financial records deleted",
  "cost.statement.financeRecordsRetained": "Financial records retained",
  "cost.statement.financePrivacyReview":
    "Financial evidence needs an authorized review before this request can continue. Contact your service administrator.",
  "cost.statement.financePrivacyRetained":
    "This request retained the financial evidence listed below under its approved retention policy. It does not confirm deletion of those files or records.",
  "cost.manage.title": "Rates and reassessment",
  "cost.manage.description":
    "Review the source and complete rate basis before saving a version. Activating a customer tariff requires its matching accepted terms. These actions update provisional cost evidence only.",
  "cost.manage.resolveFirst":
    "Reconcile the previous uncertain request before starting another action.",
  "cost.manage.saved":
    "The change was recorded. The current evidence is shown below.",
  "cost.manage.uncertain":
    "The response was lost. Reconcile the same request before making another change.",
  "cost.manage.failed":
    "The action was rejected or the evidence changed. Reload and review the current version.",
  "cost.manage.invalidFile":
    "Use a valid JSON file for this account, no larger than 64 KiB. Check its supported rate or evidence fields.",
  "cost.manage.reconcile": "Reconcile request",
  "cost.manage.tariff": "Preview a rate version",
  "cost.manage.rateFile": "Choose normalized rates JSON file",
  "cost.manage.noFile": "No file selected",
  "cost.manage.selectedFile": "Selected file:",
  "cost.manage.preview": "Review every rate before saving",
  "cost.manage.category": "Message category",
  "cost.manage.marketTier": "Market and tier",
  "cost.manage.price": "Exact unit price",
  "cost.manage.replaces": "Version to replace",
  "cost.manage.newPeriod": "New rate period",
  "cost.manage.version": "Version {count}",
  "cost.manage.source": "Source evidence fingerprint",
  "cost.manage.saveDraft": "Save reviewed draft",
  "cost.manage.versions": "Saved rate versions",
  "cost.manage.acceptance": "Accepted customer terms",
  "cost.manage.acceptanceRequired": "Matching acceptance required",
  "cost.manage.acceptanceVersion": "Acceptance {count}",
  "cost.manage.activate": "Activate reviewed version",
  "cost.manage.reassess": "Reassess messages",
  "cost.manage.reassessPages": "Reassessment pages",
  "cost.manage.reassessHelp":
    "Select up to 100 current assessments. Without a new evidence file, their existing reviewed selector facts are retained. Messages are never resent.",
  "cost.manage.selectorFile":
    "Choose replacement evidence JSON file (optional)",
  "cost.manage.message": "Message {count}",
  "cost.manage.narrowSelection":
    "Only the first 100 eligible messages are selectable. Choose a shorter period to review another set.",
  "cost.manage.reassessSelected": "Reassess {count} selected",
  "cost.manage.clearSelector":
    "Withdraw existing selector evidence for the selected messages",
  "cost.tariffState.DRAFT": "Draft",
  "cost.tariffState.ACTIVE": "Activated",
  "cost.category.marketing": "Marketing",
  "cost.category.utility": "Utility",
  "cost.category.authentication": "Authentication",
  "cost.category.service": "Service",
  "cost.schedule.ORDINARY": "Ordinary schedule",
  "cost.schedule.AUTHENTICATION_INTERNATIONAL": "International authentication",
  "cost.pricingType.regular": "Billable",
  "cost.pricingType.free_customer_service": "Free customer-service pricing",
  "cost.pricingType.free_entry_point": "Free entry-point pricing",
  "cost.manage.reviewVersion": "Review this version’s rates and source",
  "cost.title": "Meta usage and costs",
  "cost.description":
    "Amounts are provisional and remain separate by account, purpose, currency and traffic source. Unresolved messages are excluded from priced totals. Customer-paid estimates are external costs, not an amount due to WasalX.",
  "cost.account": "Messaging account",
  "cost.unattributed": "Unattributed history",
  "cost.accountFallback": "Messaging account {count}",
  "cost.from": "From (UTC)",
  "cost.to": "Until (UTC, exclusive)",
  "cost.export": "Export complete CSV",
  "cost.exporting": "Preparing export…",
  "cost.invalidPeriod": "Choose an ordered period of no more than 366 days.",
  "cost.failed":
    "Cost evidence could not be loaded or the complete result is too large. Try a shorter period.",
  "cost.retry": "Try again",
  "cost.loading": "Loading cost evidence…",
  "cost.coverage":
    "{delivered} delivered · {estimated} priced · {unresolved} unresolved · {free} reported free",
  "cost.partialPeriod": "Whole period needed",
  "cost.wholePeriod": "View whole rate period",
  "cost.tableCaption":
    "Current assessments. Later evidence can revise these estimates.",
  "cost.when": "Message time (UTC)",
  "cost.basis": "Cost basis",
  "cost.state": "Evidence",
  "cost.amount": "Provisional amount",
  "cost.pending": "Unpriced",
  "cost.empty": "No message cost evidence in this period.",
  "cost.pages": "Cost results pages",
  "cost.previous": "Previous",
  "cost.next": "Next",
  "cost.page": "Page {page} of {count}",
  "cost.purpose.UPSTREAM_REFERENCE": "Estimated external cost",
  "cost.purpose.CUSTOMER_TARIFF": "Customer tariff estimate",
  "cost.mode.LIVE": "Live traffic",
  "cost.mode.SIMULATED": "Simulated traffic",
  "cost.mode.UNKNOWN": "Traffic source unknown",
  "cost.rounding.LINE": "Rounded per message",
  "cost.rounding.PERIOD": "Rounded per period",
  "cost.state.UNATTRIBUTED": "Attribution unresolved",
  "cost.state.UNPRICED": "Not priced",
  "cost.state.ESTIMATED": "Provisional estimate",
  "cost.state.CONFLICTED": "Conflicting evidence",
  "cost.payer.UNVERIFIED": "Payer unverified",
  "cost.payer.APPROVED_SOLUTION_PARTNER": "Approved managed arrangement",
  "cost.payer.UNKNOWN": "Payer unknown",
  "cost.reason.NO_UNIQUE_SUCCESS": "Exact successful attempt is unresolved.",
  "cost.reason.MISSING_ADMISSION": "Final request evidence is missing.",
  "cost.reason.REDACTED_EVIDENCE": "Required evidence has been removed.",
  "cost.reason.CONFLICTING_EVIDENCE": "Historical attempt evidence conflicts.",
  "cost.reason.CONFLICTING_DELIVERY_TIME": "Delivery timestamps conflict.",
  "cost.reason.CONFLICTING_PRICING": "Provider pricing observations conflict.",
  "cost.reason.CUSTOMER_TARIFF_RATE":
    "Calculated from the accepted customer tariff.",
  "cost.reason.EVIDENCE_REDACTED": "Required evidence has been removed.",
  "cost.reason.CONFLICTING_SOURCE_CONTEXT":
    "The provider receipt does not match the recorded sending context.",
  "cost.reason.MISSING_HISTORICAL_SOURCE_CONTEXT":
    "Historical sending context is unavailable.",
  "cost.reason.MISSING_RECEIPT_SOURCE_CONTEXT":
    "The provider receipt is missing its sending context.",
  "cost.reason.MISSING_UPSTREAM_CURRENCY":
    "The provider billing currency has not been observed.",
  "cost.reason.UPSTREAM_CURRENCY_MISMATCH":
    "The reference rate uses a different billing currency.",
  "cost.reason.MISSING_ACCEPTED_TERMS": "Matching accepted terms are required.",
  "cost.reason.MISSING_DELIVERY_TIME":
    "An evidenced delivery time is required.",
  "cost.reason.MISSING_PRICING": "No pricing observation is available.",
  "cost.reason.MISSING_RATE": "No matching approved rate.",
  "cost.reason.MISSING_SELECTOR_EVIDENCE":
    "Market, schedule or tier evidence is required.",
  "cost.reason.MISSING_TARIFF": "An approved tariff is required.",
  "cost.reason.NO_HISTORICAL_ASSESSMENT":
    "Historical attribution has not been established.",
  "cost.reason.NOT_DELIVERED": "Delivery has not been established.",
  "cost.reason.PRICING_EVIDENCE_LIMIT":
    "Pricing history exceeds the supported review size.",
  "cost.reason.PROVISIONAL_RATE": "Uses a provisional reference rate.",
  "cost.reason.REPORTED_FREE": "Meta reports this supported message as free.",
  "cost.reason.SUPPORTED_PAID": "Awaiting complete rate evidence.",
  "cost.reason.UNAVAILABLE_PRICING":
    "The pricing observation could not be understood.",
  "cost.reason.UNKNOWN_EXECUTION_MODE":
    "The traffic source has not been verified.",
  "cost.reason.UNSUPPORTED_PRICING": "This pricing model is not supported.",
  "tenant.team.errors.numberFormat":
    "WhatsApp numbers: enter each number in international format, starting with + and the country code.",
  "tenant.team.errors.numberDuplicate":
    "WhatsApp numbers: remove repeated numbers, including differently formatted copies.",
  "tenant.deliveries.windowClosedGuidance":
    "The customer-service window has closed. Send an approved template from the existing conversation, or wait for the customer to message again. This message was not sent.",
  "tenant.deliveries.review.originalDelivery": "View original delivery",
  "tenant.deliveries.stopRetry.title": "Stop retrying",
  "tenant.deliveries.stopRetry.warning":
    "Permanently stop retrying this item. It remains failed and its history is preserved. Later queued messages may proceed. This does not confirm whether the message was sent.",
  "tenant.deliveries.stopRetry.pending": "Recording…",
  "tenant.deliveries.stopRetry.stopped": "Retry stopped",
  "tenant.navigation.overview": "Overview",
  "tenant.navigation.connections": "Connections",
  "tenant.navigation.connectionsNeedAction.zero": "Connections, {count} need action",
  "tenant.navigation.connectionsNeedAction.one": "Connections, {count} needs action",
  "tenant.navigation.connectionsNeedAction.two": "Connections, {count} need action",
  "tenant.navigation.connectionsNeedAction.few": "Connections, {count} need action",
  "tenant.navigation.connectionsNeedAction.many": "Connections, {count} need action",
  "tenant.navigation.connectionsNeedAction.other": "Connections, {count} need action",
  "tenant.navigation.groups": "Groups",
  "tenant.navigation.routing": "Client routing",
  "tenant.navigation.rules": "Rules",
  "tenant.navigation.automation": "Workflows",
  "tenant.navigation.plugins": "Plugins",
  "tenant.navigation.conversations": "Conversations",
  "tenant.navigation.cases": "Cases",
  "tenant.navigation.deliveries": "Deliveries",
  "tenant.navigation.reviews": "Review queue",
  "tenant.navigation.audit": "Audit",
  "tenant.navigation.settings": "Settings",
  "tenant.navigation.team": "Team & access",
  "tenant.navigation.support": "Support access",
  "tenant.navigation.privacy": "Privacy",
  "tenant.handoff.bot": "Bot active",
  "tenant.handoff.human": "Human handoff",
  "tenant.empty.title": "Nothing to show yet",
  "tenant.navigation.primary": "Primary navigation",
  "tenant.navigation.sections.operate": "Operate",
  "tenant.navigation.sections.channels": "Channels & Automation",
  "tenant.navigation.sections.workspace": "Workspace",
  "tenant.title.overview": "Operational overview",
  "tenant.description.overview":
    "Live signals across WhatsApp connections, support cases, and message delivery.",
  "tenant.title.connections": "Connections",
  "tenant.description.connections":
    "Manage numbers, linked sessions, and connection health.",
  "tenant.title.groups": "Managed groups",
  "tenant.description.groups":
    "Control which conversations create and update support cases.",
  "tenant.title.rules": "Identifier rules",
  "tenant.description.rules":
    "Turn operational references into consistent support cases.",
  "tenant.title.automation": "Workflows",
  "tenant.description.automation":
    "Configure direct WhatsApp journeys, external actions, human handoff, and delivery fallbacks.",
  "tenant.title.plugins": "Plugins",
  "tenant.description.plugins":
    "Configure reusable integrations and actions for every automation surface.",
  "tenant.title.routing": "Client routing",
  "tenant.description.routing":
    "Map customer identifiers to support teams, owners, and escalation paths.",
  "tenant.title.cases": "Cases",
  "tenant.description.cases":
    "See current and past links between group references and support cases.",
  "tenant.title.deliveries": "Message delivery",
  "tenant.description.deliveries":
    "Inspect every public reply and recover failed sends safely.",
  "tenant.title.team": "Team & access",
  "tenant.description.team":
    "Manage workspace roles, invitations, and access state.",
  "tenant.title.support": "Support access",
  "tenant.description.support":
    "Authorize short, audited platform-support sessions without exposing message content.",
  "tenant.title.audit": "Audit trail",
  "tenant.description.audit":
    "A durable history of material user and system actions.",
  "tenant.title.settings": "Workspace settings",
  "tenant.description.settings":
    "Security, retention, identity, and workspace preferences.",
  "tenant.accessibility.skipToContent": "Skip to main content",
  "tenant.accessibility.scrollTable": "Scrollable data table",
  "tenant.accessibility.scrollTableCue": "Scroll sideways to see more columns",
  "tenant.loading.workspace": "Loading workspace…",
  "tenant.loading.section": "Loading this section…",
  "tenant.boundary.error.heading": "Workspace temporarily unavailable",
  "tenant.accessDenied.heading": "Workspace access unavailable",
  "tenant.accessDenied.description":
    "Your account cannot access this workspace. Membership may have been suspended or removed. Contact a workspace administrator, or sign in with an account that has access.",
  "tenant.boundary.error.description":
    "WasalX could not load this workspace. No change was reported as successful. Try again, or sign in again if the issue continues.",
  "tenant.session.expiredTitle": "Your session has ended",
  "tenant.session.expiredBody":
    "Sign in again to continue. No workspace data remains visible on this screen.",
  "tenant.session.signIn": "Sign in again",
  "tenant.sidebar.pin": "Pin sidebar open",
  "tenant.sidebar.unpin": "Use automatic sidebar",
  "tenant.sidebar.openNavigation": "Menu",
  "tenant.sidebar.closeNavigation": "Close menu",
  "tenant.workspace.currentIsolated": "Current isolated workspace",
  "tenant.workspace.plan": "{plan} workspace",
  "tenant.workspace.planManaged": "Managed",
  "tenant.workspace.planStandard": "Standard",
  "tenant.workspace.isolated": "Isolated",
  "tenant.workspace.loadFailed":
    "Workspace switching is temporarily unavailable.",
  "tenant.workspace.loadMore": "Load more workspaces",
  "tenant.workspace.moreLoaded": "More workspaces loaded.",
  "tenant.workspace.noneAdded": "No new workspaces on this page.",
  "tenant.workspace.moreFailed": "Couldn’t load more workspaces. Try again.",
  "tenant.workspace.verifyingAccess": "Verifying current workspace access…",
  "tenant.workspace.verificationFailed":
    "Workspace access could not be verified. Previously loaded workspace data remains hidden.",
  "tenant.workspace.switch": "Switch workspace",
  "tenant.profile.signedIn": "Signed-in profile",
  "tenant.profile.signOut": "Sign out",
  "tenant.role.tenant_owner": "Tenant owner",
  "tenant.role.tenant_admin": "Tenant administrator",
  "tenant.role.supervisor": "Supervisor",
  "tenant.role.agent": "Agent",
  "tenant.role.auditor": "Auditor",
  "tenant.theme.switchLight": "Switch to light theme",
  "tenant.theme.switchDark": "Switch to dark theme",
  "tenant.environment.previewReadOnly": "Sample workspace · read only",
  "tenant.environment.live": "Live workspace",
  "tenant.environment.liveAttention": "Live workspace · attention",
  "tenant.environment.lastConfirmed": "Last confirmed information",
  "tenant.environment.previewOffline": "Sample workspace · no live operations",
  "tenant.preview.title": "Read-only sample workspace",
  "tenant.preview.body":
    "Live WhatsApp connections, support-case processing, and administrative changes are unavailable here. Sample information does not reflect live operations.",
  "tenant.connections.connect": "Connect number",
  "tenant.connections.messagingTitle": "Messaging connections",
  "tenant.connections.messagingHelp":
    "Manage the numbers that send and receive customer conversations.",
  "tenant.connections.search": "Search numbers or connection methods",
  "tenant.connections.filterMethod": "Filter connections by method",
  "tenant.connections.filterState": "Filter connections by state",
  "tenant.connections.allMethods": "All methods",
  "tenant.connections.allStates": "All states",
  "tenant.connections.connection": "Connection",
  "tenant.connections.method": "Method",
  "tenant.connections.state": "State",
  "tenant.connections.groups": "Groups",
  "tenant.connections.lastEvent": "Last event",
  "tenant.connections.officialWhatsApp": "Official WhatsApp",
  "tenant.connections.linkedDevice": "Linked device",
  "tenant.connections.officialConnection": "Official connection",
  "tenant.connections.linkedAccount": "Linked account",
  "tenant.connections.actionRequiredBody":
    "Administrator review is required before this connection can continue.",
  "tenant.connections.viewNamed": "View details: {name} connection",
  "tenant.connections.emptyTitle": "No connections found",
  "tenant.connections.emptyBody":
    "Try a different search or connect a new WhatsApp number.",
  "tenant.actions.viewAll": "View all",
  "tenant.actions.viewDetails": "View details",
  "tenant.actions.manage": "Manage",
  "tenant.actions.resolve": "Resolve",
  "tenant.actions.openTeamAccess": "Open Team & access",
  "tenant.actions.retrySameRequest": "Retry same request",
  "tenant.data.refreshFailed":
    "Refresh failed. The last confirmed information remains visible.",
  "tenant.notifications.title": "Operational notifications",
  "tenant.notifications.count": "{count} operational notifications",
  "tenant.notifications.countOne": "{count} operational notification",
  "tenant.notifications.needReview": "{count} items need review",
  "tenant.notifications.needReview.one": "{count} item needs review",
  "tenant.notifications.none": "Nothing needs attention",
  "tenant.notifications.dismiss": "Dismiss notification",
  "tenant.notifications.connectionAttention": "{name} needs attention",
  "tenant.notifications.connectionAttentionBody":
    "Review this connection before resuming operations.",
  "tenant.notifications.deliveryReview": "Delivery {reference} needs attention",
  "tenant.notifications.deliveryReviewBody":
    "Verify the delivery outcome before retrying.",
  "tenant.notifications.operatorReview": "Operator review required",
  "tenant.notifications.reviewQueueBody":
    "Open the review queue to inspect the evidence and choose the next action.",
  "tenant.notifications.reviewQueueUnavailable":
    "Review queue status unavailable",
  "tenant.notifications.reviewQueueUnavailableBody":
    "Open Deliveries and retry loading the review queue before declaring operations clear.",
  "tenant.notifications.caseAttentionBody":
    "Case operations may be delayed until workspace health recovers.",
  "tenant.notifications.allClear": "All clear",
  "tenant.notifications.allClearBody":
    "Connection and delivery incidents will appear here.",
  "tenant.overview.workingConnections": "Working connections",
  "tenant.overview.requireAction": "{count} require action",
  "tenant.overview.requireAction.one": "{count} requires action",
  "tenant.overview.noNumbersConnected": "No numbers connected",
  "tenant.overview.openConnections": "Open connections",
  "tenant.overview.healthy": "● Healthy",
  "tenant.overview.activeGroups": "Active groups",
  "tenant.overview.bindingsConfigured": "{count} bindings configured",
  "tenant.overview.deliverySuccess": "Delivery success",
  "tenant.overview.successfulCount": "{count} successful",
  "tenant.overview.retainedCount": "{count} retained",
  "tenant.overview.needsAttention": "Needs attention",
  "tenant.overview.deliveryWindow": "Current delivery window",
  "tenant.overview.deliveryWindowDescription":
    "Latest verified message-delivery activity",
  "tenant.overview.inProgressDeliveries": "In progress",
  "tenant.overview.oldestPendingDelivery": "Oldest pending delivery",
  "tenant.overview.totalRetained": "Total retained",
  "tenant.overview.currentWindow": "Current operational window",
  "tenant.overview.attention.title": "Items needing attention",
  "tenant.overview.attention.description":
    "Open an affected connection, delivery, or access setting to resolve it.",
  "tenant.overview.attention.viewConnection": "Inspect connection",
  "tenant.overview.attention.viewDelivery": "Inspect delivery",
  "tenant.overview.attention.openReviews": "Open review queue",
  "tenant.overview.attention.more": "{count} more items need attention",
  "tenant.overview.attention.more.one": "{count} more item needs attention",
  "tenant.overview.recentDeliveries": "Recent deliveries",
  "tenant.overview.recentDeliveriesDescription":
    "Latest public replies sent through WasalX",
  "tenant.overview.viewAllDeliveries": "View all deliveries",
  "tenant.health.title": "System health",
  "tenant.health.description": "Current service status",
  "tenant.health.coreOperational": "Core systems operational",
  "tenant.health.coreAttention": "Workspace needs attention",
  "tenant.health.allServicesReady": "All core services ready",
  "tenant.health.reviewSystemHealth": "Review connection and delivery health",
  "tenant.health.oldestPending": "Oldest pending {duration}",
  "tenant.health.caseAttention": "Case workspace needs attention",
  "tenant.health.incomingActivity": "Incoming activity",
  "tenant.health.oldestAcceptedMessage": "Oldest accepted message",
  "tenant.health.caseWorkspace": "Case workspace",
  "tenant.health.lastHealthy": "Last healthy",
  "tenant.health.noRecentUpdate": "No recent health update",
  "tenant.health.pendingDeliveries": "Pending deliveries",
  "tenant.health.whatsAppConnections": "WhatsApp connections",
  "tenant.health.requireRecovery": "{count} require recovery",
  "tenant.health.requireRecovery.one": "{count} requires recovery",
  "tenant.health.noConnectionIncidents": "No connection incidents",
  "tenant.health.noWorkingConnections": "No connection is working",
  "tenant.inbox.newTicketAccessRequired":
    "New tickets are unavailable until conversation access is ready.",
  "tenant.status.working": "Working",
  "tenant.status.needsAttention": "Needs attention",
  "tenant.status.actionRequired": "Action required",
  "tenant.status.successful": "Successful",
  "tenant.status.needsReview": "Needs attention",
  "tenant.status.sentDeliveredRead": "Sent, delivered, or read",
  "tenant.status.supervisorAction": "Supervisor action required",
  "tenant.status.pendingSendingRetrying": "Pending, sending, or retrying",
  "tenant.status.delivered": "Delivered",
  "tenant.status.read": "Read",
  "tenant.status.connecting": "Connecting",
  "tenant.status.degraded": "Degraded",
  "tenant.status.retrying": "Retrying",
  "tenant.status.unknown": "Status unavailable",
  "tenant.status.outcomeUnknown": "Outcome unconfirmed",
  "tenant.status.suspended": "Suspended",
  "tenant.status.sent": "Sent",
  "tenant.status.revoked": "Revoked",
  "tenant.status.paused": "Paused",
  "tenant.status.completed": "Completed",
  "tenant.status.approved": "Approved",
  "tenant.status.resolved": "Resolved",
  "tenant.status.accepted": "Accepted",
  "tenant.status.blocked": "Blocked",
  "tenant.status.expired": "Expired",
  "tenant.status.draft": "Draft",
  "tenant.status.inProgress": "In progress",
  "tenant.status.denied": "Denied",
  "tenant.status.discarded": "Discarded",
  "tenant.status.cancelled": "Cancelled",
  "tenant.status.released": "Released",
  "tenant.status.retired": "Retired",
  "tenant.status.open": "Open",
  "tenant.status.added": "Added",
  "tenant.status.changed": "Changed",
  "tenant.status.removed": "Removed",
  "tenant.status.unchanged": "Unchanged",
  "tenant.time.never": "Never",
  "tenant.time.invalid": "Invalid timestamp",
  "tenant.deliveries.retryScheduled": "Delivery scheduled for another attempt.",
  "tenant.deliveries.automaticRetry":
    "WasalX will retry automatically when it is safe to send.",
  "tenant.groups.activated": "Group automation activated.",
  "tenant.groups.paused": "Group automation paused.",
  "tenant.groups.saved": "Group configuration saved.",
  "tenant.group.connectionUnavailable": "Unavailable connection",
  "tenant.group.destinationConfigured": "Support team configured",
  "tenant.group.destinationNotConfigured": "Not configured",
  "tenant.rules.updated": "Rule governance updated.",
  "tenant.errors.connectionReview":
    "This connection needs administrator review before it can continue.",
  "tenant.errors.operationUnavailable":
    "The operation could not be completed. Review the current state and try again.",
  "tenant.errors.deliveryReview":
    "Verify this delivery outcome before scheduling another attempt.",
  "tenant.errors.routingCatalogUnavailable":
    "Support routing options are temporarily unavailable. The saved selection has not changed.",
  "tenant.errors.privacyReview":
    "This privacy request needs review before it can continue.",
  "tenant.settings.loading": "Loading workspace settings",
  "tenant.settings.sections.label": "Settings sections",
  "tenant.settings.sections.general": "General",
  "tenant.settings.sections.groupHistory": "Group history",
  "tenant.settings.sections.identity": "Identity & SSO",
  "tenant.settings.sections.security": "Security",
  "tenant.settings.sections.privacy": "Privacy & retention",
  "tenant.settings.sections.mailboxes": "Customer email",
  "tenant.settings.groupHistory.body":
    "Set the safe defaults applied when an operator enables history for a WhatsApp group.",
  "tenant.settings.groupHistory.enableBody":
    "Allow groups to opt in to an agent history workspace. No group is captured automatically.",
  "tenant.settings.groupHistory.enableTitle": "Allow group history",
  "tenant.settings.groupHistory.enableToggle": "Allow group history",
  "tenant.settings.groupHistory.errors.load":
    "Group history defaults could not be loaded.",
  "tenant.settings.groupHistory.errors.save":
    "Group history defaults could not be saved.",
  "tenant.settings.groupHistory.loading": "Loading group history defaults…",
  "tenant.settings.groupHistory.noBackfillBody":
    "Messages received before capture is enabled are not imported or presented as history.",
  "tenant.settings.groupHistory.noBackfillTitle":
    "History starts at enablement",
  "tenant.settings.groupHistory.ownerOnly":
    "Only the workspace owner can change these defaults.",
  "tenant.settings.groupHistory.retention": "Default retention in days",
  "tenant.settings.groupHistory.retentionHelp":
    "Individual groups may use a different bounded retention period.",
  "tenant.settings.groupHistory.saved": "Group history defaults saved.",
  "tenant.settings.groupHistory.title": "Group history defaults",
  "tenant.settings.groupHistory.unavailable":
    "Group history defaults are unavailable",
  "tenant.settings.groupHistory.visibility": "Default visibility",
  "tenant.settings.groupHistory.visibilityHelp":
    "Restricted is safest; group-level access can be granted to teams or members.",
  "tenant.settings.heading.general": "Workspace profile",
  "tenant.settings.heading.identity": "Identity policy",
  "tenant.settings.heading.security": "Session security",
  "tenant.settings.description.general":
    "Shared workspace identity and group disclosure defaults.",
  "tenant.settings.description.identity":
    "Non-secret metadata used to validate the workspace SSO policy.",
  "tenant.settings.description.security":
    "Guardrails for privileged access and member sessions.",
  "tenant.settings.readOnly.title": "Read-only policy view",
  "tenant.settings.readOnly.body":
    "Only a tenant owner can change workspace, SSO, or security policy.",
  "tenant.settings.general.name": "Workspace name",
  "tenant.settings.general.slug": "Workspace slug",
  "tenant.settings.general.slugPrefix": "wasalx.app/",
  "tenant.settings.general.accent": "Accent color",
  "tenant.settings.general.theme": "Default theme",
  "tenant.settings.general.themeSystem": "Follow system",
  "tenant.settings.general.themeDark": "Dark",
  "tenant.settings.general.themeLight": "Light",
  "tenant.settings.general.disclosureTitle": "Group disclosure",
  "tenant.settings.general.disclosureBody":
    "Tell participants when matched messages may become support cases. WasalX appends the current message once per managed group after a case acknowledgement succeeds.",
  "tenant.settings.general.disclosureToggle": "Toggle group disclosure",
  "tenant.settings.general.disclosureMessage": "Disclosure message",
  "tenant.settings.general.disclosureHelp":
    "{count} / {max} · Saving different text creates a new disclosure version, which is appended once per group to its next successful case acknowledgement. Activating a group alone never sends it.",
  "tenant.settings.identity.enforceTitle": "Request enforced workspace SSO",
  "tenant.settings.identity.enforceActive":
    "Active after verified identity deployment.",
  "tenant.settings.identity.enforcePending":
    "Remains pending until the identity provisioner applies and verifies the broker configuration.",
  "tenant.settings.identity.enforceToggle": "Request enforced SSO",
  "tenant.settings.identity.provider": "Provider name",
  "tenant.settings.identity.providerPlaceholder": "e.g. Microsoft Entra ID",
  "tenant.settings.identity.issuer": "HTTPS issuer URL",
  "tenant.settings.identity.issuerPlaceholder": "https://identity.example.com",
  "tenant.settings.identity.domains": "Verified email domains",
  "tenant.settings.identity.domainsPlaceholder":
    "example.com, operations.example.com",
  "tenant.settings.identity.domainsHelp":
    "Comma-separated exact domains. Client secrets and access tokens are never stored here.",
  "tenant.settings.identity.metadataTitle": "Metadata only",
  "tenant.settings.identity.metadataBody":
    "WasalX stores issuer and domain policy here. IdP client secrets remain in the managed secret store.",
  "tenant.settings.security.activeTitle": "Security policy active",
  "tenant.settings.security.pendingTitle":
    "Requested policy pending verification",
  "tenant.settings.security.verified": "Verified",
  "tenant.settings.security.enforced":
    "These values are enforced by the deployed identity/session layer.",
  "tenant.settings.security.pendingBody":
    "The values below are requested metadata and are not presented as enforced until provisioning evidence is recorded.",
  "tenant.settings.security.mfaRoles": "Requested MFA-required roles",
  "tenant.settings.security.sessionTimeout":
    "Requested session timeout · minutes",
  "tenant.settings.security.reauthTimeout":
    "Requested privileged reauthentication · minutes",
  "tenant.settings.security.supportApprovalTitle":
    "Tenant approval for support access",
  "tenant.settings.security.supportApprovalBody":
    "Platform operators must receive a time-limited tenant approval before support access.",
  "tenant.settings.security.supportApprovalToggle":
    "Toggle support access approval",
  "tenant.settings.validation.name":
    "Workspace name must contain at least two characters.",
  "tenant.settings.validation.slug":
    "Slug must use lowercase letters, numbers, and single hyphens.",
  "tenant.settings.validation.accent": "Accent must be a six-digit hex color.",
  "tenant.settings.validation.disclosure":
    "Disclosure message cannot be empty.",
  "tenant.settings.validation.sso":
    "An SSO enforcement request needs provider, issuer, and domain metadata.",
  "tenant.settings.validation.ownerMfa":
    "MFA must remain required for tenant owners.",
  "tenant.settings.validation.session":
    "Session timeout must be between 15 and 1,440 minutes.",
  "tenant.settings.validation.reauth":
    "Privileged reauthentication must be between 5 and 120 minutes.",
  "tenant.settings.validation.title": "Resolve before saving",
  "tenant.settings.notice.saved":
    "Workspace policy saved and recorded in the audit trail.",
  "tenant.settings.state.unsaved": "Unsaved changes",
  "tenant.settings.state.saved": "Saved",
  "tenant.settings.state.ownerRequired": "Owner access required to edit",
  "tenant.settings.confirmLeave":
    "You have unsaved changes. Leave this page and discard them?",
  "tenant.settings.errors.load": "Workspace settings could not be loaded.",
  "tenant.settings.errors.save": "Workspace settings could not be saved.",
  "tenant.settings.errors.unavailable": "Workspace settings unavailable",
  "tenant.settings.errors.empty": "WasalX did not return workspace settings.",
  "tenant.settings.actions.tryAgain": "Try again",
  "tenant.settings.actions.reload": "Reload current policy",
  "tenant.settings.actions.discard": "Discard",
  "tenant.settings.actions.saving": "Saving…",
  "tenant.settings.actions.save": "Save changes",
  "tenant.team.loading": "Loading team access",
  "tenant.team.readOnly": "Read only",
  "tenant.team.ownerOnly": "Owner only",
  "tenant.team.protected": "Protected",
  "tenant.team.you": "you",
  "tenant.team.optional": "(optional)",
  "tenant.team.summary.label": "Team access summary",
  "tenant.team.summary.active": "Active members",
  "tenant.team.summary.identities.zero": "{count} total identities",
  "tenant.team.summary.identities.one": "{count} total identity",
  "tenant.team.summary.identities.two": "{count} total identities",
  "tenant.team.summary.identities.few": "{count} total identities",
  "tenant.team.summary.identities.many": "{count} total identities",
  "tenant.team.summary.identities.other": "{count} total identities",
  "tenant.team.summary.pending": "Pending invitations",
  "tenant.team.summary.awaiting": "Awaiting acceptance",
  "tenant.team.summary.none": "No invitations waiting",
  "tenant.team.summary.yourRole": "Your role",
  "tenant.team.summary.management": "Access management enabled",
  "tenant.team.summary.readOnly": "Read-only access",
  "tenant.team.tabs.label": "Team & access sections",
  "tenant.team.tabs.members": "Members & invitations",
  "tenant.team.tabs.teams": "Support teams",
  "tenant.team.tabs.accounts": "Ticket accounts",
  "tenant.team.tabs.pendingBadge": "{count} pending",
  "tenant.team.tabs.attentionLabel": "needing attention",
  "tenant.team.tabs.moreCountLabel": "{count} or more loaded",
  "tenant.team.search.placeholder":
    "Search members or invitations by name, email, or role",
  "tenant.team.search.count": "{visible} of {total}",
  "tenant.team.search.clear": "Clear search",
  "tenant.team.search.noMembersTitle": "No matching members",
  "tenant.team.search.noMembersBody":
    "Try another name, email address, or role.",
  "tenant.team.search.noInvitationsTitle": "No matching invitations",
  "tenant.team.search.noInvitationsBody":
    "No invitations match the current search.",
  "tenant.team.members.title": "Workspace members",
  "tenant.team.members.body":
    "Signed-in members, roles, and current access state.",
  "tenant.team.columns.member": "Member",
  "tenant.team.columns.role": "Role",
  "tenant.team.columns.access": "Access",
  "tenant.team.columns.changed": "Changed",
  "tenant.team.columns.actions": "Actions",
  "tenant.team.invitations.title": "Invitations",
  "tenant.team.invitations.body":
    "Invitation links are single-use; delivery remains pending until the email service confirms it.",
  "tenant.team.invitations.emailState": "Email:",
  "tenant.team.invitations.deliveryInProgress":
    "Delivery is in progress. Wait for it to finish before changing this invitation.",
  "tenant.team.invitations.expires": "Expires",
  "tenant.team.invitations.emptyTitle": "No invitations",
  "tenant.team.invitations.emptyBody":
    "Invite a member when this workspace needs another operator.",
  "tenant.team.invitations.restrictedTitle":
    "Invitation details are restricted",
  "tenant.team.invitations.restrictedBody":
    "Owners and tenant administrators can view and manage pending invitations.",
  "tenant.team.notice.resent":
    "A new invitation for {email} is queued for delivery.",
  "tenant.team.notice.revoked": "Invitation for {email} was revoked.",
  "tenant.team.notice.scheduled":
    "Invitation scheduled. WasalX will show Sent only after delivery is confirmed.",
  "tenant.team.notice.updated": "{name}'s workspace access was updated.",
  "tenant.team.notice.removed": "{name} was removed from the workspace.",
  "tenant.team.errors.load": "Team access could not be loaded.",
  "tenant.team.errors.unavailable": "Team access unavailable",
  "tenant.team.errors.empty": "WasalX did not return team access.",
  "tenant.team.errors.resend": "Invitation resend failed.",
  "tenant.team.errors.revoke": "Invitation revocation failed.",
  "tenant.team.errors.delivery":
    "Invitation delivery needs administrator review.",
  "tenant.team.errors.deliveryUnknown":
    "Delivery may have succeeded. Check the destination mailbox before requesting another send.",
  "tenant.team.errors.schedule": "Invitation could not be scheduled.",
  "tenant.team.errors.email":
    "Invitation could not be scheduled. Check the email address and try again.",
  "tenant.team.errors.displayName":
    "Invitation could not be scheduled. Check the display name and try again.",
  "tenant.team.errors.role":
    "Invitation could not be scheduled. Check the workspace role and try again.",
  "tenant.team.errors.update": "Membership could not be updated.",
  "tenant.team.errors.remove": "Membership could not be removed.",
  "tenant.team.actions.tryAgain": "Try again",
  "tenant.team.actions.reload": "Reload",
  "tenant.team.actions.invite": "Invite member",
  "tenant.team.actions.manage": "Manage",
  "tenant.team.actions.scheduling": "Scheduling…",
  "tenant.team.actions.resend": "Resend",
  "tenant.team.actions.reviewResend": "Review resend…",
  "tenant.team.actions.sending": "Sending…",
  "tenant.team.actions.verifiedResend": "I checked — resend",
  "tenant.team.actions.revoking": "Revoking…",
  "tenant.team.actions.revoke": "Revoke",
  "tenant.team.resendConfirmation.title": "Verify before resending",
  "tenant.team.resendConfirmation.body":
    "The previous email may already be in the destination mailbox. Check it first; a resend can create a duplicate invitation email.",
  "tenant.team.resendConfirmation.type": "After checking, type",
  "tenant.team.resendConfirmation.token": "RESEND",
  "tenant.team.actions.cancel": "Cancel",
  "tenant.team.actions.saving": "Saving…",
  "tenant.team.invite.eyebrow": "WORKSPACE ACCESS",
  "tenant.team.invite.title": "Invite a team member",
  "tenant.team.invite.body":
    "Each invitation link can be used once and expires after the selected period.",
  "tenant.team.invite.close": "Close invitation",
  "tenant.team.invite.email": "Email address",
  "tenant.team.invite.emailPlaceholder": "operator@example.com",
  "tenant.team.invite.name": "Display name",
  "tenant.team.invite.role": "Workspace role",
  "tenant.team.invite.expiry": "Expires in days",
  "tenant.team.invite.fieldErrors.emailRequired": "Enter an email address.",
  "tenant.team.invite.fieldErrors.emailFormat":
    "Enter a full email address, like name@example.com.",
  "tenant.team.invite.fieldErrors.nameControl":
    "Remove tabs and other control characters from the display name.",
  "tenant.team.invite.fieldErrors.expiryRange":
    "Enter a whole number of days from {min} to {max}.",
  "tenant.team.invite.send": "Send invitation",
  "tenant.team.member.eyebrow": "ROLE & ACCESS",
  "tenant.team.member.title": "Manage",
  "tenant.team.member.close": "Close member access",
  "tenant.team.member.removeTitle": "Remove workspace access?",
  "tenant.team.member.removeBody":
    "This removes the membership immediately. The global identity and audit history remain intact.",
  "tenant.team.member.keep": "Keep member",
  "tenant.team.member.removing": "Removing…",
  "tenant.team.member.removeAccess": "Remove access",
  "tenant.team.member.state": "Access state",
  "tenant.rules.teamPolicy": "Messages from your team",
  "tenant.group.configuration.blockers.designatedBot":
    "Another bot is designated for this group. Pause its binding before activating this connection.",
  "tenant.rules.tester.sender": "Simulated sender",
  "tenant.rules.tester.sender.customer": "Customer",
  "tenant.rules.tester.sender.team": "Registered team member",
  "tenant.rules.tester.sender.unknown": "Unresolved identity",
  "tenant.rules.teamPolicy.include": "Include team messages",
  "tenant.rules.teamPolicy.exclude": "Exclude team messages",
  "tenant.rules.teamPolicy.help":
    "Manage team WhatsApp numbers in Team settings. This creation preview simulates a customer message.",
  "tenant.team.member.whatsapp": "WhatsApp numbers (optional)",
  "tenant.team.member.whatsappHelp":
    "Enter one international number per line, for example +12025550102. Group rules recognize all listed numbers as team messages. Remove a number to end its association; suspending access keeps the numbers.",
  "tenant.team.member.stateActive": "Active",
  "tenant.team.member.stateSuspended": "Suspended",
  "tenant.team.member.protection":
    "Owner and self-lockout protections are also enforced automatically by WasalX.",
  "tenant.team.member.remove": "Remove member",
  "tenant.team.member.save": "Save access",
  "tenant.setup.defaultName": "Operations line",
  "tenant.setup.ariaLabel": "Connect a WhatsApp number",
  "tenant.setup.eyebrow": "CONNECTION SETUP · {step}/{total}",
  "tenant.setup.steps.chooseTitle": "Connect a WhatsApp number",
  "tenant.setup.steps.reviewTitle": "Review the connection method",
  "tenant.setup.steps.readyTitle": "Review and start setup",
  "tenant.setup.steps.startedTitle": "Connection setup started",
  "tenant.setup.steps.chooseBody":
    "Choose the route that fits your operational groups.",
  "tenant.setup.steps.reviewBody":
    "Confirm the operational and account-risk boundaries.",
  "tenant.setup.steps.readyBody":
    "WasalX will record this connection and begin provider provisioning.",
  "tenant.setup.steps.startedBody":
    "The connection request is recorded and waiting for provisioning.",
  "tenant.setup.providers.linkedTitle": "Existing WhatsApp groups",
  "tenant.setup.providers.linkedBody":
    "Connect an existing WhatsApp account as a linked device.",
  "tenant.setup.providers.linkedMeta":
    "Available now · best for existing operations",
  "tenant.setup.providers.metaTitle": "Official WhatsApp API",
  "tenant.setup.providers.metaBody":
    "Connect a WhatsApp Business Platform number for one-to-one automation.",
  "tenant.setup.providers.metaMeta": "Official one-to-one messaging",
  "tenant.setup.mode.legend": "Connection mode",
  "tenant.setup.mode.recommendedSelect":
    "Select the recommended connection mode",
  "tenant.setup.mode.recommended": "Recommended",
  "tenant.setup.mode.default": "Default",
  "tenant.setup.mode.recommendedBody":
    "Best for new linked-device connections. Choose this unless WasalX support recommends compatibility mode.",
  "tenant.setup.mode.compatibilitySelect": "Select compatibility mode",
  "tenant.setup.mode.compatibility": "Compatibility",
  "tenant.setup.mode.compatibilityMeta": "Compatibility fallback",
  "tenant.setup.mode.compatibilityBody":
    "Use only when the recommended mode cannot support this number. WasalX will not switch modes automatically.",
  "tenant.setup.mode.fixed":
    "The selected mode is fixed for this connection. WasalX reserves compatible capacity and never changes a live connection automatically. Changing modes requires a new connection.",
  "tenant.setup.name.label": "Connection name",
  "tenant.setup.name.placeholder": "e.g. Riyadh operations line",
  "tenant.setup.name.help": "Use a name administrators will recognize later.",
  "tenant.setup.review.linkedTitle": "Linked-device connection",
  "tenant.setup.review.metaTitle": "Official Business Platform connection",
  "tenant.setup.review.linkedBody":
    "This method is not the Meta Cloud API. Use a dedicated operational number, avoid broadcasts, and keep the phone reachable during setup.",
  "tenant.setup.review.metaBody":
    "WasalX verifies the number and webhook before enabling official one-to-one messaging. Official groups remain unavailable unless this number later passes a separate live eligibility check.",
  "tenant.setup.review.accept":
    "I understand these constraints and accept the workspace policy.",
  "tenant.setup.review.metaGroupsAccept":
    "Optional: enable official Groups. I accept Meta’s eligibility requirements, invite-only membership and limit of 8 participants.",
  "tenant.connection.officialGroups.consentRequired":
    "Official Groups is not enabled. To request it, accept the optional Groups constraints below and select Refresh groups. Direct messaging does not require this.",
  "tenant.setup.meta.phoneId": "Phone-number ID",
  "tenant.setup.meta.phoneIdPlaceholder": "Meta phone-number ID",
  "tenant.setup.meta.wabaId": "WhatsApp Business Account ID",
  "tenant.setup.meta.wabaIdPlaceholder": "WABA ID",
  "tenant.setup.meta.token": "System-user access token",
  "tenant.setup.meta.tokenPlaceholder":
    "Token is stored directly in the private secret manager",
  "tenant.setup.meta.tokenHelp":
    "WasalX clears this field after each attempt and never writes the token to the application database or browser storage.",
  "tenant.setup.ready.requestedTitle": "Provisioning requested",
  "tenant.setup.ready.planTitle": "Review setup",
  "tenant.setup.ready.metaAccepted":
    "WasalX accepted the official one-to-one messaging request. Number and webhook verification is in progress. Official groups remain unavailable until this number passes a separate live eligibility check.",
  "tenant.setup.ready.linkedAccepted":
    "WasalX accepted the linked-device request. Setup continues securely, and the latest state is available in connection details.",
  "tenant.setup.ready.next":
    "Nothing has been submitted yet. Start setup when these details are correct.",
  "tenant.setup.ready.mode": "Connection mode",
  "tenant.setup.ready.official": "Official WhatsApp",
  "tenant.setup.ready.capacity": "Connection capacity",
  "tenant.setup.ready.capacityValue":
    "Compatible capacity reserved · no automatic fallback",
  "tenant.setup.ready.protection": "Request protection",
  "tenant.setup.ready.protectionValue": "Signed and replay protected",
  "tenant.setup.ready.status": "Setup status",
  "tenant.setup.errors.request":
    "The connection request could not be confirmed.",
  "tenant.setup.errors.title": "Setup request not confirmed",
  "tenant.setup.errors.retry":
    "Retrying is safe: WasalX will not create the same connection twice.",
  "tenant.setup.errors.reenterToken":
    "Go back and re-enter the token; WasalX cleared it after the attempt.",
  "tenant.setup.fieldErrors.nameRequired": "Enter a connection name.",
  "tenant.setup.fieldErrors.nameTooLong":
    "Shorten the name to {max} characters or fewer.",
  "tenant.setup.fieldErrors.nameControl":
    "Remove tabs, line breaks and other control characters from the name.",
  "tenant.setup.fieldErrors.acceptRequired":
    "Accept these constraints to continue.",
  "tenant.setup.fieldErrors.phoneIdRequired":
    "Enter the phone-number ID from Meta.",
  "tenant.setup.fieldErrors.wabaIdRequired":
    "Enter the WhatsApp Business Account ID from Meta.",
  "tenant.setup.fieldErrors.idDigits":
    "Use {min} to {max} digits, with no letters or spaces.",
  "tenant.setup.fieldErrors.tokenRequired":
    "Paste the system-user access token.",
  "tenant.setup.fieldErrors.tokenShort":
    "This token is too short. Paste the whole token.",
  "tenant.setup.actions.close": "Close connection setup",
  "tenant.setup.actions.cancel": "Cancel",
  "tenant.setup.actions.back": "Back",
  "tenant.setup.actions.continue": "Continue",
  "tenant.setup.actions.creating": "Creating…",
  "tenant.setup.actions.start": "Start setup",
  "tenant.setup.actions.view": "View connection",
  "tenant.privacy.action.cancel": "Cancel",
  "tenant.privacy.action.close": "Close",
  "tenant.privacy.action.createHold": "Create hold",
  "tenant.privacy.action.creating": "Creating…",
  "tenant.privacy.action.discard": "Discard",
  "tenant.privacy.action.download": "Download",
  "tenant.privacy.action.inspect": "Inspect",
  "tenant.privacy.action.keepHold": "Keep hold",
  "tenant.privacy.action.openExport": "Open export",
  "tenant.privacy.action.permanentDelete": "Permanently delete",
  "tenant.privacy.action.preparing": "Preparing…",
  "tenant.privacy.action.reauthenticate": "Reauthenticate",
  "tenant.privacy.action.release": "Release",
  "tenant.privacy.action.releaseHold": "Release hold",
  "tenant.privacy.action.releasing": "Releasing…",
  "tenant.privacy.action.reload": "Reload privacy data",
  "tenant.privacy.action.requestDeletion": "Request deletion",
  "tenant.privacy.action.requestExport": "Request export",
  "tenant.privacy.action.retry": "Retry",
  "tenant.privacy.action.retryRequest": "Retry request",
  "tenant.privacy.action.savePolicy": "Save policy",
  "tenant.privacy.action.saving": "Saving…",
  "tenant.privacy.action.scheduling": "Scheduling…",
  "tenant.privacy.action.submitting": "Submitting…",
  "tenant.privacy.common.characterCount": "{count} / {max}",
  "tenant.privacy.common.exactScope": "Exact scope value",
  "tenant.privacy.common.readOnly": "Read only",
  "tenant.privacy.common.restricted": "Restricted",
  "tenant.privacy.common.tryAgain": "Try again",
  "tenant.privacy.common.unavailable": "Unavailable",
  "tenant.privacy.demo.body":
    "Live privacy processing is unavailable in this read-only sample workspace.",
  "tenant.privacy.demo.content": "Content",
  "tenant.privacy.demo.destructive": "Destructive actions",
  "tenant.privacy.demo.destructiveBody":
    "Recent sign-in and explicit confirmation are required in production.",
  "tenant.privacy.demo.hidden": "Hidden by default",
  "tenant.privacy.demo.hiddenBody":
    "No message body or object key is exposed here.",
  "tenant.privacy.demo.liveOnly": "Live workspace only",
  "tenant.privacy.demo.liveOnlyBody":
    "Configured per isolated tenant workspace.",
  "tenant.privacy.demo.noOperations": "No live privacy operations",
  "tenant.privacy.demo.noOperationsBody":
    "Retention, legal holds, exports, deletion, and signed downloads are not connected. No live privacy records are loaded into this sample workspace.",
  "tenant.privacy.demo.readOnly": "Sample workspace · read only",
  "tenant.privacy.demo.title": "Privacy & retention",
  "tenant.privacy.detail.attempts": "Attempts",
  "tenant.privacy.detail.body":
    "Message bodies, storage paths, credentials, and signed URLs are intentionally excluded.",
  "tenant.privacy.detail.closeAria": "Close privacy request detail",
  "tenant.privacy.detail.created": "Created",
  "tenant.privacy.detail.eyebrow": "Request details",
  "tenant.privacy.detail.loading": "Loading request detail",
  "tenant.privacy.detail.noSummary":
    "No processing summary has been written yet.",
  "tenant.privacy.detail.scopeValue": "Scope value",
  "tenant.privacy.detail.stage": "Processing stage",
  "tenant.privacy.detail.state": "State",
  "tenant.privacy.detail.summary": "Bounded processing summary",
  "tenant.privacy.detail.title": "Privacy request detail",
  "tenant.privacy.detail.type": "Type",
  "tenant.privacy.detail.unavailable": "Request detail unavailable",
  "tenant.privacy.download.body":
    "Link lifetime: {seconds} seconds. The stored artifact expires independently under the tenant policy.",
  "tenant.privacy.download.previewVerified": "Sample link verified",
  "tenant.privacy.download.title": "Five-minute signed download ready",
  "tenant.privacy.error.createHold": "The legal hold could not be created.",
  "tenant.privacy.error.holdBlocksDeletion":
    "An active legal hold blocks this deletion. Release the hold in Legal holds, then request the deletion again.",
  "tenant.privacy.error.invalidDownload":
    "The signed-download response did not meet the five-minute security contract.",
  "tenant.privacy.error.load": "Privacy controls could not be loaded.",
  "tenant.privacy.error.loadDetail": "Request detail could not be loaded.",
  "tenant.privacy.error.missingPolicy":
    "WasalX did not return a retention policy.",
  "tenant.privacy.error.prepareDownload":
    "The export link could not be prepared.",
  "tenant.privacy.error.releaseHold": "The legal hold could not be released.",
  "tenant.privacy.error.retryRequest":
    "The privacy request could not be retried.",
  "tenant.privacy.error.savePolicy": "The retention policy could not be saved.",
  "tenant.privacy.error.submitRequest":
    "The privacy request could not be submitted.",
  "tenant.privacy.error.unavailable": "Privacy controls unavailable",
  "tenant.privacy.holdDialog.body":
    "A hold prevents matching deletion work from starting or completing.",
  "tenant.privacy.holdDialog.closeAria": "Close legal hold dialog",
  "tenant.privacy.holdDialog.expiryHelp": "Leave empty for manual release.",
  "tenant.privacy.holdDialog.eyebrow": "Evidence preservation",
  "tenant.privacy.holdDialog.optionalExpiry": "Optional expiry",
  "tenant.privacy.holdDialog.protectedScope": "Protected scope",
  "tenant.privacy.holdDialog.scopeHelp":
    "Stored within this tenant; auditors see only that a protected value exists.",
  "tenant.privacy.holdDialog.title": "Create a legal hold",
  "tenant.privacy.holds.body":
    "Deletion is blocked for protected tenant, support case, reference, participant, group, or support-user scopes.",
  "tenant.privacy.holds.emptyBody":
    "Create a hold before deletion begins when evidence must be preserved.",
  "tenant.privacy.holds.emptyTitle": "No legal holds",
  "tenant.privacy.holds.noExpiry": "No expiry",
  "tenant.privacy.holds.title": "Legal holds",
  "tenant.privacy.loading": "Loading privacy and retention controls",
  "tenant.rules.sample.default":
    "Please check shipment ١٢٣٤٥٦٧٨٩٠ and ABC7654321 — the customer is waiting.",
  "tenant.rules.sample.investigate": "Please investigate {example}",
  "tenant.rules.activeSet": "Active rule set",
  "tenant.rules.noActiveSet": "No active rule set",
  "tenant.rules.governedVersion": "Active version",
  "tenant.rules.noActiveSetBody":
    "Create and activate a governed version before assigning groups.",
  "tenant.rules.new": "New rule",
  "tenant.rules.versionShort": "v",
  "tenant.rules.matches": "matches",
  "tenant.rules.matches.one": "match",
  "tenant.rules.inspectNamed": "Inspect {name}",
  "tenant.rules.priorityHelp":
    "Rules run by priority. A message may match multiple unique references.",
  "tenant.rules.compareVersions": "Compare versions",
  "tenant.rules.tester.title": "Live tester",
  "tenant.rules.tester.body":
    "Test normalization and matching before activation.",
  "tenant.rules.tester.sampleLabel": "Sample WhatsApp message",
  "tenant.rules.tester.groupLabel": "Test for group",
  "tenant.rules.tester.defaultGroup": "Default group",
  "tenant.rules.tester.groupOptionWithMembers": "{name} · {members} members",
  "tenant.rules.tester.groupOptionDetailed":
    "{name} · {connection} · {members} members",
  "tenant.rules.tester.groupOptionDetailedUnknown":
    "{name} · {connection} · Members: —",
  "tenant.rules.tester.unknownConnection": "Connection unavailable",
  "tenant.rules.tester.loadMoreGroups": "Load more groups",
  "tenant.rules.tester.loadingGroups": "Loading groups…",
  "tenant.rules.tester.groupLoadFailed": "More groups could not be loaded.",
  "tenant.rules.tester.groupLimit":
    "This group accepts up to {limit} unique references per message.",
  "tenant.rules.tester.limitExceeded":
    "Would be held for review because it exceeds the group limit of {limit}.",
  "tenant.rules.tester.warning.OVERLAPPING_RULES":
    "Multiple rules overlap on the same reference.",
  "tenant.rules.tester.warning.BROAD_MATCH":
    "A rule is broad for this sample. Test more negative examples before activation.",
  "tenant.rules.tester.warning.TEAM_SENDER_EXCLUDED":
    "Team and unresolved senders are excluded by the selected rule policy.",
  "tenant.rules.tester.warning.MATCH_LIMIT_REACHED":
    "The bounded tester stopped early. Narrow the rule before activation.",
  "tenant.rules.tester.digitHelp":
    "Arabic-Indic digits are normalized automatically.",
  "tenant.rules.tester.noRules":
    "Create and activate a rule before testing a message.",
  "tenant.rules.tester.placeholder":
    "Run the sample to preview exact case correlations.",
  "tenant.rules.tester.references.zero": "No references matched",
  "tenant.rules.tester.references.one": "{count} reference matched",
  "tenant.rules.tester.references.many": "{count} references matched",
  "tenant.rules.tester.supportCases.zero":
    "Would not create or update a support case",
  "tenant.rules.tester.supportCases.one":
    "Would create or update {count} support case",
  "tenant.rules.tester.supportCases.many":
    "Would create or update {count} support cases",
  "tenant.rules.referencesMatched": "references matched",
  "tenant.rules.wouldCreateOrUpdate": "Would create or update",
  "tenant.rules.supportCases": "support cases",
  "tenant.rules.normalizedInput": "Normalized input",
  "tenant.rules.inspector.eyebrow": "Rule version",
  "tenant.rules.inspector.body":
    "Inspect the exact matcher shown in the active version.",
  "tenant.rules.inspector.close": "Close rule version",
  "tenant.rules.matcher": "Matcher",
  "tenant.rules.matcher.exact_length": "Exact number length",
  "tenant.rules.matcher.prefix_length": "Prefix and number length",
  "tenant.rules.matcher.starts_with": "Starts with",
  "tenant.rules.matcher.contains": "Contains",
  "tenant.rules.matcher.advanced": "Advanced expression",
  "tenant.rules.priority": "Priority",
  "tenant.rules.version": "Version",
  "tenant.rules.state": "State",
  "tenant.rules.state.draft": "Draft",
  "tenant.rules.state.active": "Active",
  "tenant.rules.state.retired": "Retired",
  "tenant.rules.expression": "Expression",
  "tenant.rules.condition": "Condition",
  "tenant.rules.inspector.notConfigured": "Not configured",
  "tenant.rules.advancedDetails": "Show advanced expression",
  "tenant.rules.governance.eyebrow": "Rule governance",
  "tenant.rules.governance.title": "Compare, activate, or roll back",
  "tenant.rules.governance.body":
    "Each change creates a new version; earlier versions stay unchanged. If someone else changed these rules first, your change stops so you can review it. Every action is recorded in the audit log.",
  "tenant.rules.governance.close": "Close rule governance",
  "tenant.rules.governance.loading": "Loading versions…",
  "tenant.rules.governance.history": "Version history",
  "tenant.rules.governance.historyBody":
    "Drafts can be activated; retired versions can be restored as a new version.",
  "tenant.rules.governance.loadOlder": "Load older versions",
  "tenant.rules.governance.loadingOlder": "Loading older versions…",
  "tenant.rules.rulesCountLabel": "rules",
  "tenant.rules.revision": "update",
  "tenant.rules.comparison.title": "Version comparison",
  "tenant.rules.comparison.body":
    "Only versions in the same rule family can be compared.",
  "tenant.rules.comparison.from": "From",
  "tenant.rules.comparison.to": "To",
  "tenant.rules.comparison.added": "Added",
  "tenant.rules.comparison.removed": "Removed",
  "tenant.rules.comparison.changed": "Changed",
  "tenant.rules.comparison.unchanged": "Unchanged",
  "tenant.rules.comparison.changedFields": "Changed fields for {name}",
  "tenant.rules.comparison.noMaterialChanges": "No material field changes",
  "tenant.rules.comparison.selectTwo": "Select two versions",
  "tenant.rules.comparison.readOnly":
    "Comparison is read-only and never changes active routing.",
  "tenant.rules.change.added": "Added",
  "tenant.rules.change.removed": "Removed",
  "tenant.rules.change.changed": "Changed",
  "tenant.rules.change.unchanged": "Unchanged",
  "tenant.rules.operation.activation": "Activation",
  "tenant.rules.operation.rollback": "Rollback",
  "tenant.rules.operation.activateTitle": "Activate version {version}?",
  "tenant.rules.operation.restoreTitle": "Restore version {version}?",
  "tenant.rules.operation.activateBody":
    "The current active version is retired and all assigned groups move together.",
  "tenant.rules.operation.restoreBody":
    "Historical content is copied into a new active version; the source remains unchanged.",
  "tenant.rules.operation.typeRollback": "Type",
  "tenant.rules.operation.rollbackConfirmation": "ROLLBACK",
  "tenant.rules.operation.typeRollbackSuffix":
    "to restore this historical version.",
  "tenant.rules.readiness.passed": "Readiness passed",
  "tenant.rules.readiness.blocked": "Activation is blocked",
  "tenant.rules.readiness.enabledRules": "enabled rules",
  "tenant.rules.readiness.examplesChecked": "saved examples checked",
  "tenant.rules.readiness.checking": "Checking readiness…",
  "tenant.rules.readiness.issue.noEnabledRules":
    "Enable at least one rule before activation.",
  "tenant.rules.readiness.issue.duplicateMatcher":
    "Two enabled rules use the same match. Make one distinct or disable it.",
  "tenant.rules.readiness.issue.noSavedExamples":
    "Add saved examples to this rule before activation.",
  "tenant.rules.readiness.issue.invalidSavedExample":
    "A saved example could not be checked. Review and save it again.",
  "tenant.rules.readiness.issue.savedExampleMismatch":
    "A saved example no longer produces its expected references. Update the rule or example.",
  "tenant.rules.readiness.issue.overlappingRules":
    "A saved example matches multiple rules. Make the rules distinct.",
  "tenant.rules.readiness.issue.broadMatch":
    "A rule may match more messages than intended. Review it before activation.",
  "tenant.rules.readiness.issue.matchLimitReached":
    "A saved example exceeds the match limit. Narrow the matching rules.",
  "tenant.rules.readiness.issue.unknown":
    "Readiness needs review. Refresh or edit the rules before activation.",
  "tenant.rules.empty.title": "No governed rule versions",
  "tenant.rules.empty.body": "Create a rule set to start its version history.",
  "tenant.rules.notice.activated": "Version {version} activated.",
  "tenant.rules.notice.cloned":
    "Draft version created. Review it before activation.",
  "tenant.rules.actions.clone": "New draft version",
  "tenant.rules.notice.restored":
    "Version {version} restored as a new active version.",
  "tenant.rules.errors.test": "The rule test could not be completed.",
  "tenant.rules.errors.versionsLoad": "Rule-set versions could not be loaded.",
  "tenant.rules.errors.compare": "The versions could not be compared.",
  "tenant.rules.errors.readiness": "Readiness could not be verified.",
  "tenant.rules.errors.operation":
    "The rule-set operation could not be confirmed.",
  "tenant.rules.errors.noReference":
    "The sample did not produce a reference. Adjust the expression or sample before saving.",
  "tenant.rules.errors.safeTest": "The safe rule test could not be completed.",
  "tenant.rules.errors.testBeforeSave":
    "Run a successful safe test with the current rule and sample before saving.",
  "tenant.rules.errors.save": "The rule could not be saved.",
  "tenant.rules.errors.actions": "Available actions could not be loaded.",
  "tenant.rules.command.title": "Group command",
  "tenant.rules.command.enable": "Run a configured action",
  "tenant.rules.command.enableBody":
    "Messages that begin with this slash command open or update a support case, run the selected plugin action, and reply in the group.",
  "tenant.rules.command.action": "Plugin action",
  "tenant.rules.command.selectAction": "Select an active action",
  "tenant.rules.command.getOnly":
    "Active actions that support group commands are shown.",
  "tenant.rules.command.noActions":
    "Create and activate a compatible plugin action first.",
  "tenant.rules.command.input": "Action input",
  "tenant.rules.command.inputBody":
    "Map action fields to message, match, or case variables.",
  "tenant.rules.command.inputKey": "Field key",
  "tenant.rules.command.inputValue": "Value or variable",
  "tenant.rules.command.inputValueExample": "{{message.argument}}",
  "tenant.rules.command.remove": "Remove",
  "tenant.rules.command.addInput": "+ Add input",
  "tenant.rules.command.successReply": "Success reply",
  "tenant.rules.command.successDefault":
    "Completed successfully. Case {{ticket.number}}.",
  "tenant.rules.command.failureReply": "Failure reply",
  "tenant.rules.command.failureDefault":
    "This command could not be completed. {{action.error}}",
  "tenant.rules.command.variables":
    "Available variables: {{message.text}}, {{message.argument}}, {{match.value}}, {{ticket.id}}, {{ticket.number}}, response fields, and {{action.error}} for failures.",
  "tenant.rules.modal.sampleDefault": "Shipment ١٢٣٤٥٦٧٨٩٠ needs attention",
  "tenant.rules.modal.candidateName": "Candidate rule",
  "tenant.rules.modal.creationValidation": "Creation validation",
  "tenant.rules.modal.eyebrow": "New rule",
  "tenant.rules.modal.title": "Create identifier rule",
  "tenant.rules.modal.body":
    "Every candidate must pass the same safe tester used before activation.",
  "tenant.rules.modal.close": "Close rule creation",
  "tenant.rules.modal.name": "Rule name",
  "tenant.rules.modal.namePlaceholder": "For example, return authorization",
  "tenant.rules.modal.matcherType": "Matcher type",
  "tenant.rules.modal.prefix": "Prefix",
  "tenant.rules.modal.prefixPlaceholder": "ABC",
  "tenant.rules.modal.digitLength": "Digit length",
  "tenant.rules.modal.safeExpression": "Safe expression",
  "tenant.rules.modal.literalPattern": "Literal pattern",
  "tenant.rules.modal.advancedPlaceholder": "[A-Z]{3}[0-9]{7}",
  "tenant.rules.modal.literalPlaceholder": "VIP-",
  "tenant.rules.modal.advancedHelp":
    "Lookbehind, backreferences, and empty-match expressions are rejected.",
  "tenant.rules.modal.literalHelp":
    "Matching is case-insensitive and evaluated consistently.",
  "tenant.rules.modal.representativeMessage": "Representative message",
  "tenant.rules.modal.generatedExpression": "Generated expression",
  "tenant.rules.modal.addPattern": "Add a pattern",
  "tenant.rules.modal.testPassed": "Safe test passed. Matched",
  "tenant.rules.modal.testRequired": "Safe test required",
  "tenant.rules.modal.testRequiredBody":
    "Saving remains locked whenever the rule or sample changes.",
  "tenant.rules.actions.testing": "Testing…",
  "tenant.rules.actions.runTest": "Run test",
  "tenant.rules.actions.close": "Close",
  "tenant.rules.actions.useInTester": "Use in live tester",
  "tenant.rules.actions.dismiss": "Dismiss",
  "tenant.rules.actions.refresh": "Refresh",
  "tenant.rules.actions.refreshing": "Refreshing…",
  "tenant.rules.actions.compare": "Compare",
  "tenant.rules.actions.comparing": "Comparing…",
  "tenant.rules.actions.activateEllipsis": "Activate…",
  "tenant.rules.actions.rollbackEllipsis": "Roll back…",
  "tenant.rules.actions.cancel": "Cancel",
  "tenant.rules.actions.recording": "Recording…",
  "tenant.rules.actions.activateVersion": "Activate version",
  "tenant.rules.actions.createRollback": "Create rollback version",
  "tenant.rules.actions.testingSafely": "Testing safely…",
  "tenant.rules.actions.runSafeTest": "Run safe test",
  "tenant.rules.actions.saving": "Saving…",
  "tenant.rules.actions.saveRule": "Save rule",
  "tenant.deliveries.table.case": "Case",
  "tenant.deliveries.table.group": "Destination",
  "tenant.deliveries.table.message": "Message",
  "tenant.deliveries.table.status": "Status",
  "tenant.deliveries.table.updated": "Updated",
  "tenant.deliveries.table.openCase": "Open case {reference}",
  "tenant.deliveries.table.noCase": "No support case",
  "tenant.deliveries.contentRedacted": "Message content redacted",
  "tenant.deliveries.terminalFailureHelp":
    "Permanent validation and connection failures are never resent automatically.",
  "tenant.deliveries.correctedReply": "Create a corrected support reply",
  "tenant.deliveries.resolveEarlierPart": "Resolve the earlier message part",
  "tenant.deliveries.hold.reasonLabel": "Why it is waiting",
  "tenant.deliveries.hold.reason.waiting_for_earlier_delivery":
    "Waiting for an earlier delivery",
  "tenant.deliveries.hold.inspectEarlier": "Inspect earlier delivery",
  "tenant.deliveries.hold.reason.waiting_for_inbound":
    "Waiting for the customer to message first",
  "tenant.deliveries.hold.reason.rate_limited":
    "Waiting for the connection to accept more messages",
  "tenant.deliveries.hold.reason.policy_paused":
    "Sending is paused by workspace policy",
  "tenant.deliveries.hold.reason.connection_not_ready":
    "Waiting for the connection to become ready",
  "tenant.deliveries.hold.reason.destination_unavailable":
    "Waiting for the destination to become available",
  "tenant.deliveries.hold.reason.waiting": "Waiting for a safe retry",
  "tenant.deliveries.hold.nextAttempt": "Next automatic check:",
  "tenant.deliveries.hold.expires": "Current hold ends:",
  "tenant.deliveries.workspaceLabel": "Delivery workspace",
  "tenant.deliveries.filterLabel": "Filter deliveries",
  "tenant.deliveries.messageDelivery": "Message delivery",
  "tenant.deliveries.empty.title": "No message deliveries yet",
  "tenant.deliveries.empty.body":
    "Messages sent through WasalX will appear here with their latest delivery state.",
  "tenant.deliveries.empty.filteredTitle": "No deliveries match this filter",
  "tenant.deliveries.empty.filteredBody":
    "Choose another filter to review the delivery queue.",
  "tenant.deliveries.operatorReview": "Operator review",
  "tenant.deliveries.filters.all": "All",
  "tenant.deliveries.filters.needsAttention": "Needs attention",
  "tenant.deliveries.filters.delivered": "Delivered",
  "tenant.deliveries.filters.queued": "Queued",
  "tenant.deliveries.preview.title": "Live controls unavailable",
  "tenant.deliveries.preview.body":
    "Detailed confirmations and resend controls are available only in a live workspace.",
  "tenant.deliveries.errors.reveal": "Message content could not be revealed.",
  "tenant.deliveries.errors.reviewQueue":
    "The operator review queue could not be loaded.",
  "tenant.deliveries.errors.details": "Delivery details could not be loaded.",
  "tenant.deliveries.errors.reviewDetails":
    "Review details could not be loaded.",
  "tenant.deliveries.errors.reviewAction":
    "The review action could not be confirmed.",
  "tenant.deliveries.errors.loadOlder": "Older deliveries could not be loaded.",
  "tenant.deliveries.loadOlder": "Load older deliveries",
  "tenant.deliveries.loadingOlder": "Loading older deliveries…",
  "tenant.deliveries.reveal.eyebrow": "Sensitive content",
  "tenant.deliveries.reveal.title": "Reveal this outbound message?",
  "tenant.deliveries.reveal.body":
    "The content is hidden by default. Revealing it is restricted to this screen and creates an audit event.",
  "tenant.deliveries.reveal.cancelLabel": "Cancel message reveal",
  "tenant.deliveries.reveal.investigationOnly":
    "Use only for an operational investigation",
  "tenant.deliveries.reveal.hideSoon":
    "Hide the content as soon as the delivery issue is understood.",
  "tenant.deliveries.retryUnknown.label": "Confirm unknown delivery retry",
  "tenant.deliveries.retryUnknown.eyebrow": "Duplicate-send safety",
  "tenant.deliveries.retryUnknown.title": "Verify before sending again",
  "tenant.deliveries.retryUnknown.body":
    "The connection may already have accepted this reply. Check the destination and retry only if the message is definitely absent.",
  "tenant.deliveries.retryUnknown.cancelLabel": "Cancel retry",
  "tenant.deliveries.retryUnknown.warning":
    "Retrying without checking can post the same agent response twice.",
  "tenant.deliveries.retryUnknown.type": "Type",
  "tenant.deliveries.retryUnknown.confirmation": "RETRY",
  "tenant.deliveries.retryUnknown.typeSuffix":
    "after verifying the destination.",
  "tenant.deliveries.retryUnknown.confirm": "I verified — retry",
  "tenant.deliveries.actions.hide": "Hide",
  "tenant.deliveries.actions.revealEllipsis": "Reveal…",
  "tenant.deliveries.actions.verifyRetry": "Verify and retry…",
  "tenant.deliveries.actions.retry": "Retry",
  "tenant.deliveries.actions.retrying": "Scheduling retry…",
  "tenant.deliveries.actions.reviewOutcome": "Review outcome",
  "tenant.deliveries.actions.inspect": "Inspect",
  "tenant.deliveries.actions.cancel": "Cancel",
  "tenant.deliveries.actions.revealing": "Revealing…",
  "tenant.deliveries.actions.revealAndAudit": "Reveal and record",
  "tenant.deliveries.actions.refresh": "Refresh",
  "tenant.deliveries.actions.refreshing": "Refreshing…",
  "tenant.deliveries.actions.reauthenticate": "Reauthenticate",
  "tenant.deliveries.review.loading": "Loading review details…",
  "tenant.deliveries.review.unavailable": "Review queue unavailable",
  "tenant.deliveries.review.title": "Manual review queue",
  "tenant.deliveries.review.body":
    "Rejected content is not retained here. Only bounded reason and routing metadata is shown.",
  "tenant.deliveries.review.reason": "Reason",
  "tenant.deliveries.review.context": "Context",
  "tenant.deliveries.review.source": "Source",
  "tenant.deliveries.review.created": "Created",
  "tenant.deliveries.review.action": "Action",
  "tenant.deliveries.review.workspace": "Workspace",
  "tenant.deliveries.review.methodUnavailable":
    "Connection method not recorded",
  "tenant.deliveries.review.review": "Review",
  "tenant.deliveries.review.emptyTitle": "Review queue is clear",
  "tenant.deliveries.review.emptyBody":
    "Messages and media requiring deterministic operator action will appear here.",
  "tenant.deliveries.review.reason.identifier_limit_exceeded":
    "Identifier limit exceeded",
  "tenant.deliveries.review.reason.media_malware_detected":
    "Unsafe file detected",
  "tenant.deliveries.review.reason.media_too_large": "Attachment is too large",
  "tenant.deliveries.review.reason.media_type_unsafe":
    "Attachment type is not allowed",
  "tenant.deliveries.review.reason.media_download_rejected":
    "Attachment could not be accepted",
  "tenant.deliveries.review.reason.outbound_media_rejected":
    "Outbound media rejected",
  "tenant.deliveries.review.reason.provider_delivery_failed":
    "Delivery needs review",
  "tenant.deliveries.review.reason.provider_outcome_unknown":
    "Delivery outcome unknown",
  "tenant.deliveries.review.reason.non_retryable_review":
    "Message needs review",
  "tenant.deliveries.review.reason.group_action_outcome_unknown":
    "External action outcome unknown",
  "tenant.deliveries.review.reason.unknown": "Needs operator review",
  "tenant.deliveries.review.summary.identifier_limit_exceeded":
    "The message contained more identifiers than this workspace permits.",
  "tenant.deliveries.review.summary.media_malware_detected":
    "The attachment was blocked by the workspace safety checks.",
  "tenant.deliveries.review.summary.media_too_large":
    "The attachment exceeds the configured size limit.",
  "tenant.deliveries.review.summary.media_type_unsafe":
    "This attachment type is not permitted in the workspace.",
  "tenant.deliveries.review.summary.media_download_rejected":
    "The attachment could not be retrieved and accepted safely.",
  "tenant.deliveries.review.summary.outbound_media_rejected":
    "The attachment did not pass the workspace safety checks.",
  "tenant.deliveries.review.summary.provider_delivery_failed":
    "The delivery could not complete and needs operator review.",
  "tenant.deliveries.review.summary.provider_outcome_unknown":
    "The delivery result could not be confirmed. Verify it before retrying.",
  "tenant.deliveries.review.summary.non_retryable_review":
    "The message could not continue automatically and needs operator review.",
  "tenant.deliveries.review.summary.group_action_outcome_unknown":
    "The external action result could not be confirmed. Verify it before retrying.",
  "tenant.deliveries.review.summary.unknown":
    "This item needs operator review. Technical details are hidden.",
  "tenant.deliveries.review.source.inbound": "Inbound",
  "tenant.deliveries.review.source.outbound": "Outbound",
  "tenant.deliveries.review.source.unknown": "Source unavailable",
  "tenant.deliveries.review.detailEyebrow": "Operator review",
  "tenant.deliveries.review.item": "Review item",
  "tenant.deliveries.review.detailBody":
    "Only bounded, non-sensitive evidence is available in this queue.",
  "tenant.deliveries.review.closeItem": "Close review item",
  "tenant.deliveries.review.loadingEvidence": "Loading review evidence…",
  "tenant.deliveries.review.itemUnavailable": "Review item unavailable",
  "tenant.deliveries.review.readOnly": "Read-only review",
  "tenant.deliveries.review.readOnlyBody":
    "Your role can inspect evidence but cannot resolve or reprocess it.",
  "tenant.deliveries.review.actionUnconfirmed": "Action not confirmed",
  "tenant.deliveries.review.safeEvidence": "Evidence",
  "tenant.deliveries.review.metadata.reference_count": "Reference count",
  "tenant.deliveries.review.metadata.configured_limit": "Configured limit",
  "tenant.deliveries.review.metadata.media_type": "Media type",
  "tenant.deliveries.review.metadata.media_size": "Media size",
  "tenant.deliveries.review.metadata.error_code": "Issue code",
  "tenant.deliveries.review.metadata.attempt_count": "Attempt count",
  "tenant.deliveries.review.metadata.retry_requires_confirmation":
    "Retry requires confirmation",
  "tenant.deliveries.review.metadata.action_key": "Action",
  "tenant.deliveries.review.metadata.yes": "Yes",
  "tenant.deliveries.review.metadata.no": "No",
  "tenant.deliveries.review.metadata.unavailable": "Unavailable",
  "tenant.deliveries.review.groupAction.title": "Resolve the external action",
  "tenant.deliveries.review.groupAction.body":
    "The request may already have completed. WasalX will not send it again unless you verify the external system and explicitly confirm a retry.",
  "tenant.deliveries.review.groupAction.alreadyCompleted":
    "I verified — record as completed",
  "tenant.deliveries.review.groupAction.confirmTitle":
    "Record this action as completed?",
  "tenant.deliveries.review.groupAction.confirmBody":
    "Confirm that you checked the external system and the action completed. This closes the review without repeating the action.",
  "tenant.deliveries.review.groupAction.recording": "Recording…",
  "tenant.deliveries.review.groupAction.retryEllipsis": "Retry action…",
  "tenant.deliveries.review.groupAction.retryLabel":
    "Confirm external action retry",
  "tenant.deliveries.review.groupAction.retryWarning":
    "Retry only after verifying that the action did not complete.",
  "tenant.deliveries.review.groupAction.type": "Type",
  "tenant.deliveries.review.groupAction.confirmRetry":
    "I verified — retry action",
  "tenant.deliveries.review.deliveryOutcome.title":
    "Resolve the delivery outcome",
  "tenant.deliveries.review.noFurther.title": "No further attempts…",
  "tenant.deliveries.review.noFurther.body":
    "The message may already have arrived. This keeps its outcome unknown, prevents another attempt, and allows later queued messages and conversation closure to proceed. It does not recall the message.",
  "tenant.deliveries.review.noFurther.confirm": "Confirm no further attempts",
  "tenant.deliveries.review.deliveryOutcome.body":
    "The message may already have been sent. Check the provider destination, then record it as sent or explicitly request one retry.",
  "tenant.deliveries.review.deliveryOutcome.sent":
    "I verified — record as sent",
  "tenant.deliveries.review.deliveryOutcome.confirmTitle":
    "Record this message as sent?",
  "tenant.deliveries.review.deliveryOutcome.confirmBody":
    "Confirm that you checked the destination and found this message. This closes the review without sending it again.",
  "tenant.deliveries.review.deliveryOutcome.recording": "Recording…",
  "tenant.deliveries.review.deliveryOutcome.retryEllipsis": "Retry delivery…",
  "tenant.deliveries.review.deliveryOutcome.retryLabel":
    "Confirm delivery retry",
  "tenant.deliveries.review.deliveryOutcome.retryWarning":
    "Retry only after verifying that the message was not sent.",
  "tenant.deliveries.review.deliveryOutcome.confirmRetry":
    "I verified — retry delivery",
  "tenant.deliveries.review.reprocessTitle": "Deterministic reprocess",
  "tenant.deliveries.review.reprocessBody":
    "Supply one corrected reference that exactly matches an active rule. Original rejected content is unavailable.",
  "tenant.deliveries.review.activeRule": "Active rule",
  "tenant.deliveries.review.selectRule": "Select a rule",
  "tenant.deliveries.review.correctedReference": "Corrected reference",
  "tenant.deliveries.review.referencePlaceholder": "For example, ABC1234567",
  "tenant.deliveries.review.queuing": "Queuing…",
  "tenant.deliveries.review.validateReprocess": "Validate and reprocess",
  "tenant.deliveries.review.closeTitle": "Close review",
  "tenant.deliveries.review.closeBody":
    "Resolve with a structured outcome, or discard after explicit confirmation.",
  "tenant.deliveries.review.resolution": "Resolution",
  "tenant.deliveries.review.closed.resolved": "Review resolved",
  "tenant.deliveries.review.closed.discarded": "Review dismissed",
  "tenant.deliveries.review.closed.summary":
    "This review is closed. Original reason: {reason}.",
  "tenant.deliveries.review.resolutionNoAction": "Reviewed · no action",
  "tenant.deliveries.review.resolutionCorrected": "Configuration corrected",
  "tenant.deliveries.review.resolutionExternal": "Handled externally",
  "tenant.deliveries.review.resolve": "Resolve",
  "tenant.deliveries.review.discardEllipsis": "Discard…",
  "tenant.deliveries.review.confirmDiscardLabel": "Confirm discard",
  "tenant.deliveries.review.confirmDiscardBody":
    "Discard closes this item without reprocessing. This cannot restore rejected content.",
  "tenant.deliveries.review.confirmDiscard": "Confirm discard",
  "tenant.deliveries.detail.eyebrow": "Delivery evidence",
  "tenant.deliveries.detail.title": "Delivery timeline",
  "tenant.deliveries.detail.body":
    "Delivery confirmations are recorded in order and cannot move a read message backward.",
  "tenant.deliveries.detail.close": "Close delivery details",
  "tenant.deliveries.detail.loading": "Loading delivery evidence…",
  "tenant.deliveries.detail.unavailable": "Delivery evidence unavailable",
  "tenant.deliveries.detail.currentState": "Current delivery state",
  "tenant.deliveries.detail.currentStateBody":
    "The confirmed state used for support replies and message delivery.",
  "tenant.deliveries.detail.channel": "Channel",
  "tenant.deliveries.detail.attempts": "Attempts",
  "tenant.deliveries.detail.receiptTimeline": "Confirmation timeline",
  "tenant.deliveries.detail.receiptTimelineBody":
    "Confirmation status, time, and whether it changed the delivery state.",
  "tenant.deliveries.detail.receipts": "confirmations",
  "tenant.deliveries.detail.receipts.one": "confirmation",
  "tenant.deliveries.detail.participantObserved": "Participant observed",
  "tenant.deliveries.detail.observedBody":
    "Observed for one group participant; the overall delivery state did not change.",
  "tenant.deliveries.detail.ignoredBody":
    "Recorded without moving the current state backward.",
  "tenant.deliveries.detail.appliedAs": "Applied as {state}",
  "tenant.deliveries.detail.applied.sent": "sent",
  "tenant.deliveries.detail.applied.delivered": "delivered",
  "tenant.deliveries.detail.applied.read": "read",
  "tenant.deliveries.detail.applied.failed_terminal": "failed",
  "tenant.deliveries.detail.applied.observed": "observed",
  "tenant.deliveries.detail.applied.ignored": "ignored",
  "tenant.deliveries.detail.noReceipts": "No delivery confirmations yet",
  "tenant.deliveries.detail.noReceiptsBody":
    "No delivery confirmations have been recorded yet.",
  "tenant.deliveries.detail.sendAttempts": "Send attempts",
  "tenant.deliveries.detail.sendAttemptsBody":
    "Each send attempt is recorded separately.",
  "tenant.deliveries.detail.attempt": "Attempt",
  "tenant.support.summaryLabel": "Support access summary",
  "tenant.support.pendingDecision": "Pending owner decision",
  "tenant.support.accessBlocked": "Access remains blocked",
  "tenant.support.noneWaiting": "No request is waiting",
  "tenant.support.activeSessions": "Active metadata sessions",
  "tenant.support.maxOneHour": "Maximum one hour per approval",
  "tenant.support.authorizedScope": "Authorized scope",
  "tenant.support.operationalMetadata": "Operational metadata",
  "tenant.support.noMessageContent": "Message content is never included",
  "tenant.support.boundaryTitle": "Protected support boundary",
  "tenant.support.boundaryBody":
    "A platform operator can request access only after recent multi-factor authentication. A tenant owner must approve every short session.",
  "tenant.support.metadataOnly": "Metadata only",
  "tenant.support.visibleTitle": "Visible after approval",
  "tenant.support.visibleConnections": "Connection health",
  "tenant.support.visibleDeliveries": "Delivery timing and states",
  "tenant.support.visibleRouting": "Routing settings and audit history",
  "tenant.support.neverVisibleTitle": "Never visible here",
  "tenant.support.neverMessages": "WhatsApp or support-case message bodies",
  "tenant.support.neverDetails":
    "Media, service details, or participant details",
  "tenant.support.neverCredentials": "Tokens or stored credentials",
  "tenant.support.originNote":
    "Support requests originate in the separately authenticated WasalX operator console. Tenant sessions cannot create their own support approval.",
  "tenant.support.requestsTitle": "Access requests",
  "tenant.support.requestsBody":
    "Every request, inspection, decision, expiry, and revocation is audited.",
  "tenant.support.loading": "Loading support requests…",
  "tenant.support.unavailable": "Support requests unavailable",
  "tenant.support.operator": "Operator",
  "tenant.support.reason": "Reason",
  "tenant.support.requested": "Requested",
  "tenant.support.status": "Status",
  "tenant.support.requestedAt": "Requested at",
  "tenant.support.action": "Action",
  "tenant.support.emptyTitle": "No support requests",
  "tenant.support.emptyBody":
    "Requests from verified platform operators will appear here for an owner decision.",
  "tenant.support.errors.load": "Support access could not be loaded.",
  "tenant.support.errors.decision":
    "The support decision could not be confirmed.",
  "tenant.support.actions.refresh": "Refresh",
  "tenant.support.actions.refreshing": "Refreshing…",
  "tenant.support.actions.retry": "Retry",
  "tenant.support.actions.review": "Review",
  "tenant.support.actions.reauthenticate": "Reauthenticate",
  "tenant.support.actions.denyEllipsis": "Deny…",
  "tenant.support.actions.approveEllipsis": "Approve metadata access…",
  "tenant.support.actions.revokeEllipsis": "Revoke access…",
  "tenant.support.actions.cancel": "Cancel",
  "tenant.support.actions.recording": "Recording…",
  "tenant.support.actions.approve": "Approve access",
  "tenant.support.actions.deny": "Deny request",
  "tenant.support.actions.revoke": "Revoke now",
  "tenant.support.drawer.eyebrow": "Platform support",
  "tenant.support.drawer.close": "Close support access",
  "tenant.support.drawer.readOnly": "Read-only access",
  "tenant.support.drawer.readOnlyBody":
    "Only an active tenant owner can approve, deny, or revoke platform support.",
  "tenant.support.drawer.decisionUnconfirmed": "Decision not confirmed",
  "tenant.support.drawer.investigation": "Requested investigation",
  "tenant.support.drawer.scope": "Scope",
  "tenant.support.scope.operational_metadata": "Operational metadata",
  "tenant.support.drawer.requestedDuration": "Requested duration",
  "tenant.support.drawer.requestExpires": "Request expires",
  "tenant.support.drawer.accessExpires": "Access expires",
  "tenant.support.drawer.evidenceTitle": "Metadata-only evidence",
  "tenant.support.drawer.evidenceBody":
    "This authorization exposes health and routing evidence, never message bodies or stored credentials.",
  "tenant.support.drawer.connectionHealth": "Connection health",
  "tenant.support.drawer.connectionHealthBody":
    "State and recent health updates",
  "tenant.support.drawer.deliveryHealth": "Delivery health",
  "tenant.support.drawer.deliveryHealthBody":
    "State, attempts, error summary, and delivery timing",
  "tenant.support.drawer.auditMetadata": "Audit metadata",
  "tenant.support.drawer.auditMetadataBody": "Actor, action, target, and time",
  "tenant.support.drawer.decisionReason": "Decision reason",
  "tenant.support.drawer.approveTitle": "Approve short metadata access?",
  "tenant.support.drawer.denyTitle": "Deny this request?",
  "tenant.support.drawer.revokeTitle": "Revoke access now?",
  "tenant.support.drawer.approveBody":
    "Access ends automatically and cannot exceed the operator's request.",
  "tenant.support.drawer.reasonBody":
    "Give a short reason. It is saved in the audit log and cannot be changed later.",
  "tenant.support.drawer.grantedMinutes": "Granted minutes",
  "tenant.support.drawer.reasonPlaceholder":
    "Why access is not needed or must end",
  "tenant.audit.appendOnly": "Audit log is append-only",
  "tenant.audit.retentionBody":
    "Events are retained according to your workspace policy.",
  "tenant.audit.actor.automation": "WasalX automation",
  "tenant.audit.actor.member": "WasalX member",
  "tenant.audit.actor.agent": "WasalX agent",
  "tenant.audit.actor.support": "WasalX support",
  "tenant.audit.action.groupTicketLinked": "linked a group to a support ticket",
  "tenant.audit.action.groupRead": "read group activity",
  "tenant.audit.action.groupMessageQueued": "queued a group message",
  "tenant.audit.action.groupReactionQueued": "queued a group reaction",
  "tenant.audit.action.groupReactionRemovalQueued":
    "queued removal of a group reaction",
  "tenant.audit.action.mailRoutePinned": "pinned an email route",
  "tenant.audit.action.mailRouteApplied": "applied an email route",
  "tenant.audit.action.mailRouteOverridden": "overrode an email route",
  "tenant.audit.action.workspaceDeliveryRetry":
    "requested a delivery retry from the workspace",
  "tenant.audit.search": "Search loaded audit activity",
  "tenant.audit.scope.label": "Audit activity scope",
  "tenant.audit.scope.relevant": "Relevant activity",
  "tenant.audit.scope.all": "All activity, including routine checks",
  "tenant.audit.filteredCount": "{count} events shown",
  "tenant.audit.filteredCount.one": "{count} event shown",
  "tenant.audit.noMatchesTitle": "No matching activity",
  "tenant.audit.noMatchesBody":
    "Try another person, action, or visible reference.",
  "tenant.audit.emptyTitle": "No activity recorded yet",
  "tenant.audit.emptyBody":
    "Configuration changes, access decisions and exports appear here as they happen.",
  "tenant.audit.loadOlder": "Load older activity",
  "tenant.audit.loadingOlder": "Loading older activity…",
  "tenant.audit.allLoaded": "All retained activity is loaded.",
  "tenant.audit.errors.loadOlder": "Older audit activity could not be loaded.",
  "tenant.audit.errors.refresh": "Audit activity could not be refreshed.",
  "tenant.audit.action.connectionReauthentication":
    "requested connection reauthentication",
  "tenant.audit.action.deliveryRetryScheduled": "scheduled a delivery retry",
  "tenant.audit.action.pluginActionTested": "tested a plugin action",
  "tenant.audit.action.pluginActionCreated": "created a plugin action",
  "tenant.audit.action.pluginActionUpdated": "updated a plugin action",
  "tenant.audit.action.pluginActionRestored":
    "restored a plugin action version",
  "tenant.audit.action.pluginCredentialPrepared":
    "prepared a plugin credential",
  "tenant.audit.category.plugin": "updated a plugin action",
  "tenant.audit.category.connection": "updated a WhatsApp connection",
  "tenant.audit.category.routing": "updated client routing",
  "tenant.audit.category.case": "updated a support case link",
  "tenant.audit.category.review": "updated an operator review",
  "tenant.audit.category.workspaceIntegration":
    "updated the support workspace integration",
  "tenant.audit.category.audit": "exported or reviewed audit activity",
  "tenant.audit.category.delivery": "updated message delivery",
  "tenant.audit.category.group": "updated group automation",
  "tenant.audit.category.rule": "updated identifier rules",
  "tenant.audit.category.bot": "updated one-to-one automation",
  "tenant.audit.category.privacy": "updated privacy processing",
  "tenant.audit.category.team": "updated team access",
  "tenant.audit.category.invitation": "updated an invitation",
  "tenant.audit.category.support": "updated support access",
  "tenant.audit.category.settings": "updated workspace settings",
  "tenant.audit.category.workspace": "recorded workspace activity",
  "tenant.audit.errors.export": "The audit export could not be created.",
  "tenant.audit.export.open": "Export CSV…",
  "tenant.audit.export.notice": "Audit CSV downloaded for {from} through {to}.",
  "tenant.audit.export.dismissLabel": "Dismiss export confirmation",
  "tenant.audit.export.eyebrow": "Audit export",
  "tenant.audit.export.title": "Download a redacted CSV",
  "tenant.audit.export.body":
    "Secret-like fields and message contents are removed. Spreadsheet formulas are neutralized before download.",
  "tenant.audit.export.close": "Close audit export",
  "tenant.audit.export.from": "From (UTC)",
  "tenant.audit.export.through": "Through (UTC)",
  "tenant.audit.export.maximumRows": "Maximum rows",
  "tenant.audit.export.audited": "Export is itself audited",
  "tenant.audit.export.auditedBody":
    "The selected date range, row count, actor, and redaction policy are appended to the audit trail.",
  "tenant.audit.export.preparing": "Preparing CSV…",
  "tenant.audit.export.download": "Download CSV",
  "tenant.audit.actions.dismiss": "Dismiss",
  "tenant.audit.actions.cancel": "Cancel",
  "tenant.privacy.notice.deleteSubmitted":
    "Deletion request submitted for protected processing.",
  "tenant.privacy.notice.downloadReady":
    "The export is ready to open from this secure session.",
  "tenant.privacy.notice.exportSubmitted":
    "Export request submitted for protected processing.",
  "tenant.privacy.notice.holdCreated":
    "Legal hold created and recorded in the audit trail.",
  "tenant.privacy.notice.holdReleased":
    "Legal hold released and recorded in the audit trail.",
  "tenant.privacy.notice.policySaved":
    "Retention policy saved and recorded in the audit trail.",
  "tenant.privacy.notice.requestRetried":
    "The privacy request was scheduled for another protected attempt.",
  "tenant.privacy.placeholder.caseUser": "Case or support-user reference",
  "tenant.privacy.placeholder.holdReason":
    "Record the evidence-preservation basis and responsible owner.",
  "tenant.privacy.placeholder.identifier": "Exact identifier",
  "tenant.privacy.policy.accessHelp":
    "Privacy actions remain blocked unless the connected support system confirms the required deletion controls.",
  "tenant.privacy.policy.accessMissing":
    "Support-system privacy controls need attention",
  "tenant.privacy.policy.accessReady":
    "Support-system privacy controls verified",
  "tenant.privacy.policy.auditorBody":
    "Auditors can review this policy and its evidence but cannot change it.",
  "tenant.privacy.policy.body":
    "Control retention, deletion readiness, and protected export lifetimes.",
  "tenant.privacy.policy.diagnosticHelp":
    "Short-lived unmatched diagnostics are removed after this period.",
  "tenant.privacy.policy.diagnosticHours":
    "Unmatched diagnostic retention · hours",
  "tenant.privacy.policy.exportHelp":
    "Completed exports expire automatically after this period.",
  "tenant.privacy.policy.exportHours": "Export lifetime · hours",
  "tenant.privacy.policy.exportLifetime": "Export lifetime",
  "tenant.privacy.policy.includeOpen": "Include open support cases",
  "tenant.privacy.policy.includeOpenAria":
    "Toggle retention processing for open support cases",
  "tenant.privacy.policy.includeOpenHelp":
    "Apply retention processing to open cases as well as resolved cases.",
  "tenant.privacy.policy.label": "Retention policy",
  "tenant.privacy.policy.lifecycle": "Policy state",
  "tenant.privacy.policy.lifecycleHelp":
    "Pausing stops scheduled cleanup without weakening legal holds.",
  "tenant.privacy.policy.mediaDays": "Media retention · days",
  "tenant.privacy.policy.mediaHelp":
    "Validated attachments are removed after this period when no hold applies.",
  "tenant.privacy.policy.mediaRetention": "Media retention",
  "tenant.privacy.policy.ownerOnly":
    "Only a tenant owner can change retention and deletion policy.",
  "tenant.privacy.policy.ownerRequired": " · Owner access required to edit",
  "tenant.privacy.policy.pausedCleanup": "Paused · scheduled cleanup stopped",
  "tenant.privacy.policy.readOnly": "Read-only policy view",
  "tenant.privacy.policy.resolvedDays": "Resolved-case retention · days",
  "tenant.privacy.policy.resolvedHelp":
    "Resolved support cases are eligible for cleanup after this period when no hold applies.",
  "tenant.privacy.policy.resolvedRetention": "Resolved-case retention",
  "tenant.privacy.policy.saved": "Saved",
  "tenant.privacy.policy.title": "Retention and deletion policy",
  "tenant.privacy.policy.unmatchedDiagnostics":
    "Unmatched diagnostic retention",
  "tenant.privacy.policy.unsaved": "Unsaved policy changes",
  "tenant.privacy.release.body":
    "Releasing a hold allows matching deletion work to proceed under the active policy.",
  "tenant.privacy.release.cancelAria": "Cancel legal hold release",
  "tenant.privacy.release.confirmOwner":
    "Confirm the evidence owner has approved release",
  "tenant.privacy.release.confirmOwnerBody":
    "Release is immediate, auditable, and does not restore data already deleted before the hold began.",
  "tenant.privacy.release.eyebrow": "EVIDENCE RELEASE",
  "tenant.privacy.release.title": "Release this legal hold?",
  "tenant.privacy.release.value": "Protected value",
  "tenant.privacy.request.delete": "Deletion",
  "tenant.privacy.request.export": "Export",
  "tenant.privacy.requestDialog.closeAria": "Close privacy request",
  "tenant.privacy.requestDialog.confirmationAria": "Type {phrase} to confirm",
  "tenant.privacy.requestDialog.deleteBody":
    "Permanently delete matching workspace data and documented support-case data.",
  "tenant.privacy.requestDialog.deleteEyebrow": "PERMANENT DELETION",
  "tenant.privacy.requestDialog.deleteTitle": "Request deletion",
  "tenant.privacy.requestDialog.exportBody":
    "Prepare a tenant-scoped encrypted export with clear case, message, and size limits.",
  "tenant.privacy.requestDialog.exportEyebrow": "BOUNDED DATA EXPORT",
  "tenant.privacy.requestDialog.exportLimits": "Export limits",
  "tenant.privacy.requestDialog.exportLimitsBody":
    "Maximum 250 support cases, 5,000 messages, and 50 MB. The export follows the configured lifetime; each signed link lasts no more than five minutes.",
  "tenant.privacy.requestDialog.exportTitle": "Request export",
  "tenant.privacy.requestDialog.irreversible": "This action cannot be undone",
  "tenant.privacy.requestDialog.irreversibleBody":
    "A recent sign-in within five minutes is required. Legal holds and unresolved delivery outcomes block deletion.",
  "tenant.privacy.requestDialog.scopeHelp":
    "The exact value is hidden from the ordinary audit view.",
  "tenant.privacy.requestDialog.typeToConfirm": "Type",
  "tenant.privacy.requests.body":
    "Track protected exports and deletion requests without exposing private content.",
  "tenant.privacy.requests.emptyBody":
    "Submitted export and deletion requests will appear here.",
  "tenant.privacy.requests.emptyTitle": "No privacy requests",
  "tenant.privacy.requests.expires": "Expires",
  "tenant.privacy.requests.title": "Privacy requests",
  "tenant.privacy.retry.authRequired":
    "Recent authentication is required again",
  "tenant.privacy.retry.authRequiredBody":
    "Legal holds and the five-minute authentication age are checked again before deletion is scheduled.",
  "tenant.privacy.retry.body":
    "The same durable request and target checkpoints are reused; no privacy target is guessed.",
  "tenant.privacy.retry.cancelAria": "Cancel privacy-request retry",
  "tenant.privacy.retry.deleteTitle": "Retry deletion request?",
  "tenant.privacy.retry.exportTitle": "Retry export request?",
  "tenant.privacy.retry.eyebrow": "RECOVERY",
  "tenant.privacy.retry.safeExport": "Protected export retry",
  "tenant.privacy.retry.safeExportBody":
    "A previous export is reused only after it is confirmed complete.",
  "tenant.privacy.scope.case": "Support case",
  "tenant.privacy.scope.group": "Managed group",
  "tenant.privacy.scope.groupHistory": "WhatsApp group history",
  "tenant.privacy.scope.participant": "Participant",
  "tenant.privacy.scope.reference": "Reference identifier",
  "tenant.privacy.recovery.unknown":
    "This submission is not confirmed yet. Check it before starting another request or hold.",
  "tenant.privacy.recovery.help":
    "Checking uses only the saved submission reference. Cancel only succeeds if the server confirms that nothing was admitted.",
  "tenant.privacy.recovery.check": "Check submission",
  "tenant.privacy.recovery.cancel": "Cancel unsubmitted action",
  "tenant.privacy.recovery.cancelled":
    "The server confirmed that no action was submitted. You can start again.",
  "tenant.privacy.recovery.storage":
    "The saved submission reference could not be read safely. Keep this session and reload before continuing.",
  "tenant.privacy.recovery.confirmed":
    "An earlier privacy submission was confirmed. Review the refreshed list for its current status.",
  "tenant.privacy.target.caseNumber": "Case number",
  "tenant.privacy.target.customerEmail": "Customer email",
  "tenant.privacy.target.caseHelp":
    "Enter the case number shown in the inbox, then check the case before continuing.",
  "tenant.privacy.target.customerHelp":
    "Enter the customer's exact email, then check the customer before continuing.",
  "tenant.privacy.target.checkCase": "Check case",
  "tenant.privacy.target.checkCustomer": "Check customer",
  "tenant.privacy.target.loading": "Checking target…",
  "tenant.privacy.target.selectedCase": "Selected case",
  "tenant.privacy.target.selectedCustomer": "Selected customer",
  "tenant.privacy.target.review": "Check this identity before continuing.",
  "tenant.privacy.target.failed":
    "The target could not be verified. Check the details and try again.",
  "tenant.privacy.target.notFound":
    "No accessible target matches these details.",
  "tenant.privacy.target.stale":
    "The target changed. Check it again before continuing.",
  "tenant.privacy.scope.tenant": "Entire tenant",
  "tenant.privacy.scope.user": "Customer",
  "tenant.privacy.stage.completed": "Completed",
  "tenant.privacy.stage.discovery": "Discovering matching data",
  "tenant.privacy.stage.pending": "Pending",
  "tenant.privacy.stage.writeArtifact": "Preparing protected export",
  "tenant.privacy.summary.activeHolds": "Active legal holds",
  "tenant.list.loadedRecords": "Among the records shown",
  "tenant.privacy.summary.aria": "Privacy and retention summary",
  "tenant.privacy.summary.byteSize": "Export size",
  "tenant.privacy.summary.messageCount": "Messages",
  "tenant.privacy.summary.needRecovery": "{count} need recovery",
  "tenant.privacy.summary.noActiveHold": "No active hold",
  "tenant.privacy.summary.noFailed": "No failed requests",
  "tenant.privacy.summary.requestsProgress": "Requests in progress",
  "tenant.privacy.summary.scopesProtected":
    "Protected scopes remain blocked from deletion",
  "tenant.privacy.summary.targetsDiscovered": "Targets discovered",
  "tenant.privacy.summary.ticketCount": "Support cases",
  "tenant.privacy.summary.versionReview": "Version {version} · next review",
  "tenant.privacy.table.actions": "Actions",
  "tenant.privacy.table.expiry": "Expiry",
  "tenant.privacy.table.exportFile": "Export file",
  "tenant.privacy.table.reason": "Reason",
  "tenant.privacy.table.request": "Request",
  "tenant.privacy.table.scope": "Scope",
  "tenant.privacy.table.status": "Status",
  "tenant.privacy.table.updated": "Updated",
  "tenant.privacy.validation.range": "{name} must be between {min} and {max}.",
  "tenant.privacy.validation.resolve": "Resolve before saving",
  "tenant.privacy.value.active": "Active",
  "tenant.privacy.value.paused": "Paused",
  "tenant.connection.actionReason": "Attention needed",
  "tenant.connection.authorization.body":
    "Complete the current WhatsApp authorization step for this connection.",
  "tenant.connection.authorization.completing":
    "Completing the secure authorization request…",
  "tenant.connection.authorization.failedTitle":
    "Authorization could not be completed",
  "tenant.connection.authorization.ownerRequired":
    "A workspace owner must complete this authorization step.",
  "tenant.connection.authorization.pairing.codeBody":
    "Enter this code in WhatsApp while it remains current. WasalX does not store it.",
  "tenant.connection.authorization.pairing.codeLabel": "Pairing code",
  "tenant.connection.authorization.pairing.invalidNumber":
    "Enter a valid international number, for example +9665XXXXXXXX.",
  "tenant.connection.authorization.pairing.issued": "Pairing code issued.",
  "tenant.connection.authorization.pairing.number": "WhatsApp number",
  "tenant.connection.authorization.pairing.numberExample": "+9665XXXXXXXX",
  "tenant.connection.authorization.pairing.request": "Request pairing code",
  "tenant.connection.authorization.pairing.useInstead":
    "Use a pairing code instead",
  "tenant.connection.authorization.passkey.accepted":
    "Passkey accepted. Waiting for WhatsApp to advance the connection.",
  "tenant.connection.authorization.passkey.advancedBody":
    "Use this only if the browser extension cannot complete the step. Verify that you are on WhatsApp Web before signing, and never paste scripts into another site.",
  "tenant.connection.authorization.passkey.advancedTitle":
    "Advanced authorization step",
  "tenant.connection.authorization.passkey.assertionLabel":
    "Signed passkey response",
  "tenant.connection.authorization.passkey.assertionPlaceholder":
    '{"id":"…","rawId":"…","type":"public-key","response":{…}}',
  "tenant.connection.authorization.passkey.challengeCopied":
    "Challenge copied. It is valid only while this authorization step remains active.",
  "tenant.connection.authorization.passkey.challengeLabel":
    "Current WhatsApp passkey challenge",
  "tenant.connection.authorization.passkey.confirmCode":
    "I confirmed this code",
  "tenant.connection.authorization.passkey.confirmationAccepted":
    "Passkey confirmation accepted. Waiting for WhatsApp to connect.",
  "tenant.connection.authorization.passkey.confirmationBody":
    "Verify this code in WhatsApp before confirming below.",
  "tenant.connection.authorization.passkey.confirmationCode":
    "Confirmation code",
  "tenant.connection.authorization.passkey.continueExtension":
    "Continue with browser extension",
  "tenant.connection.authorization.passkey.copyChallenge":
    "Copy current challenge",
  "tenant.connection.authorization.passkey.extensionBoundary":
    "The extension receives only the current challenge, opens WhatsApp Web for confirmation, and returns the signed response.",
  "tenant.connection.authorization.passkey.hideAdvanced":
    "Hide advanced manual option",
  "tenant.connection.authorization.passkey.installChromium":
    "Install for Chrome or Edge",
  "tenant.connection.authorization.passkey.installFirefox":
    "Install for Firefox",
  "tenant.connection.authorization.passkey.intro":
    "WhatsApp requires a signed passkey response. Use the official browser extension to complete it securely on WhatsApp Web.",
  "tenant.connection.authorization.passkey.openGuide":
    "Open the extension guide",
  "tenant.connection.authorization.passkey.refreshCode": "Refresh code",
  "tenant.connection.authorization.passkey.showAdvanced":
    "Show advanced manual option",
  "tenant.connection.authorization.passkey.showCode": "Show confirmation code",
  "tenant.connection.authorization.passkey.stepFetch":
    "Continue once to fetch the current challenge.",
  "tenant.connection.authorization.passkey.stepPaste":
    "Paste only the resulting signed assertion below.",
  "tenant.connection.authorization.passkey.stepSign":
    "Follow the official guide and sign the challenge on WhatsApp Web.",
  "tenant.connection.authorization.passkey.submitAssertion":
    "Submit signed assertion",
  "tenant.connection.authorization.qr.alt":
    "QR code for authorizing this WhatsApp connection",
  "tenant.connection.authorization.qr.checkNew": "Check for a new QR code",
  "tenant.connection.authorization.qr.currentLabel":
    "Current WhatsApp authorization QR code",
  "tenant.connection.authorization.qr.expiredAt":
    "This QR code expired at {time}. WasalX is checking for a new code.",
  "tenant.connection.authorization.qr.expiredTitle": "QR code expired",
  "tenant.connection.authorization.qr.expiredUnknown":
    "This QR code expired. WasalX is checking for a new code.",
  "tenant.connection.authorization.qr.expand": "Expand QR code",
  "tenant.connection.authorization.qr.issued": "Issued {time}",
  "tenant.connection.authorization.qr.lastValidPreserved":
    "{message} The last valid QR code remains visible until {expiresAt}.",
  "tenant.connection.authorization.qr.notReady":
    "A fresh QR code is not ready yet. WasalX will keep checking automatically.",
  "tenant.connection.authorization.qr.refresh": "Refresh QR code",
  "tenant.connection.authorization.qr.refreshed":
    "QR code refreshed. It expires at {expiresAt}.",
  "tenant.connection.authorization.qr.refreshing": "Refreshing QR code…",
  "tenant.connection.authorization.qr.reduce": "Reduce QR code",
  "tenant.connection.authorization.qr.restart": "Restart QR authorization",
  "tenant.connection.authorization.qr.scanBody":
    "Open WhatsApp on your phone, go to Linked devices, and scan this code.",
  "tenant.connection.authorization.qr.scanTitle": "Scan with WhatsApp",
  "tenant.connection.authorization.qr.sequence": "Code {current} of {total}",
  "tenant.connection.authorization.qr.show": "Show QR code",
  "tenant.connection.authorization.qr.until": "Valid until {time}",
  "tenant.connection.authorization.qr.validFor": "Valid for {duration}",
  "tenant.connection.authorization.refreshForAction":
    "Waiting for WhatsApp to report the next authorization step. This page updates automatically.",
  "tenant.connection.authorization.scan.acknowledged": "Scan acknowledged",
  "tenant.connection.authorization.scan.connected":
    "Scan acknowledged. WhatsApp is connected.",
  "tenant.connection.authorization.scan.connectedBody":
    "WhatsApp is connected. Acknowledge the completed scan to finish this setup step.",
  "tenant.connection.authorization.scan.connectedTitle": "Scan completed",
  "tenant.connection.authorization.scan.finished": "I finished scanning",
  "tenant.connection.authorization.scan.recorded":
    "The completed scan has been recorded.",
  "tenant.connection.authorization.scan.waiting":
    "Scan acknowledged. Waiting for WhatsApp to finish connecting.",
  "tenant.connection.authorization.signInRequired":
    "Sign in before requesting a new authorization code.",
  "tenant.connection.authorization.title": "WhatsApp authorization",
  "tenant.connection.authorization.unavailableForState":
    "Authorization is unavailable while the connection is {state}.",
  "tenant.connection.authorization.waitForLifecycle":
    "Wait for the current connection update to finish before authorizing.",
  "tenant.connection.closeDetails": "Close connection details",
  "tenant.connection.control": "Connection control",
  "tenant.connection.detailsLabel": "Connection details",
  "tenant.dialog.discard.title": "Discard unsaved changes?",
  "tenant.dialog.discard.body": "Your changes have not been saved.",
  "tenant.dialog.discard.keepEditing": "Keep editing",
  "tenant.dialog.discard.confirm": "Discard changes",
  "tenant.connection.disconnect.body":
    "Disconnecting stops message handling for this number and removes its active authorization.",
  "tenant.connection.disconnect.confirm": "Disconnect WhatsApp",
  "tenant.connection.disconnect.open": "Disconnect",
  "tenant.connection.disconnect.phrase": "DISCONNECT",
  "tenant.connection.disconnect.title": "Disconnect connection",
  "tenant.connection.disconnect.typePrefix": "Type",
  "tenant.connection.disconnect.typeSuffix": "to confirm.",
  "tenant.connection.dismiss": "Dismiss",
  "tenant.connection.duplicateDetails": "Duplicate connection details",
  "tenant.connection.errors.assertionInvalid":
    "The pasted assertion is invalid.",
  "tenant.connection.errors.challengeCopy":
    "The browser could not copy the challenge. Select it from the advanced field instead.",
  "tenant.connection.errors.confirmationLoad":
    "The confirmation code could not be loaded.",
  "tenant.connection.errors.confirmationSubmit":
    "The confirmation could not be submitted.",
  "tenant.connection.errors.lifecycle":
    "The connection request could not be confirmed.",
  "tenant.connection.errors.load": "Connection details could not be loaded.",
  "tenant.connection.errors.pairingRequest":
    "The pairing code could not be requested.",
  "tenant.connection.errors.passkeyOrigin":
    "WhatsApp returned an unsupported passkey destination.",
  "tenant.connection.errors.passkeyStep":
    "The passkey step could not be completed.",
  "tenant.connection.errors.passkeyExtensionUnavailable":
    "The secure browser extension is not available in this browser.",
  "tenant.connection.errors.passkeyExtensionNoResponse":
    "The secure browser extension is not installed or did not respond. Check the extension and try again.",
  "tenant.connection.errors.passkeySubmit":
    "The passkey response could not be submitted.",
  "tenant.connection.errors.qrLoad": "The QR code could not be loaded.",
  "tenant.connection.errors.scanAcknowledge":
    "The completed scan could not be recorded.",
  "tenant.connection.guidance.actionRequired.body":
    "Open the authorization section below and complete the requested WhatsApp step.",
  "tenant.connection.guidance.actionRequired.title": "Action required",
  "tenant.connection.guidance.metaActionRequired.body":
    "Open Meta access below to review or replace the System User access token, then restart the connection.",
  "tenant.connection.guidance.awaitingInbound.body":
    "WhatsApp is connected, but incoming messages are not verified for this connection yet. Send a test message to this number; this page will update automatically after WasalX successfully processes it.",
  "tenant.connection.guidance.awaitingInbound.title":
    "Verify incoming messages",
  "tenant.connection.guidance.metaRoutingRequired.title":
    "Meta routing setup required",
  "tenant.connection.guidance.metaRoutingRequired.body":
    "Finish Meta app routing below. A WasalX platform operator must verify the actual Meta settings before new messages can be processed. Receiving a webhook alone does not complete setup.",
  "tenant.connection.guidance.metaRoutingHeld.title": "Meta routing is held",
  "tenant.connection.guidance.metaRoutingHeld.body":
    "Review Meta app routing below with your WasalX platform operator. Resolve the current routing hold before sending another test message.",
  "tenant.connection.guidance.awaitingAuthorization.body":
    "Authorize this number in WhatsApp to finish connecting it.",
  "tenant.connection.guidance.awaitingAuthorization.title":
    "Authorization required",
  "tenant.connection.guidance.connecting.body":
    "WhatsApp is preparing this connection. WasalX will update this page automatically.",
  "tenant.connection.guidance.connecting.title": "Connecting to WhatsApp",
  "tenant.connection.guidance.degraded.body":
    "Message handling may be delayed. Review the latest operation and retry the available recovery action.",
  "tenant.connection.guidance.degraded.title": "Connection needs attention",
  "tenant.connection.guidance.duplicateDetected.body":
    "WasalX is removing only the extra linked connection. Your existing connection remains active.",
  "tenant.connection.guidance.duplicateDetected.title":
    "Duplicate connection detected",
  "tenant.connection.guidance.duplicateRemoved.body":
    "The extra linked connection was removed. Continue using the existing working connection for this WhatsApp account.",
  "tenant.connection.guidance.duplicateRemoved.title":
    "Duplicate connection removed",
  "tenant.connection.guidance.failed.body":
    "Review the latest operation, then start or restart the connection when ready.",
  "tenant.connection.guidance.failed.title": "Connection failed",
  "tenant.connection.guidance.paused.body":
    "Message handling is paused. Start the connection when you are ready to resume.",
  "tenant.connection.guidance.paused.title": "Connection paused",
  "tenant.connection.guidance.provisioning.body":
    "WasalX is preparing the secure WhatsApp connection. This usually takes a moment.",
  "tenant.connection.guidance.provisioning.title": "Preparing connection",
  "tenant.connection.guidance.revoked.body":
    "This connection's authorization was removed. Connect the number again to resume service.",
  "tenant.connection.guidance.revoked.title": "Connection disconnected",
  "tenant.connection.guidance.working.body":
    "WhatsApp is connected and ready to handle messages.",
  "tenant.connection.guidance.working.title": "Connected",
  "tenant.connection.guidance.verifying.body":
    "WasalX is waiting for current authorization, health, and message-route evidence before marking this connection ready.",
  "tenant.connection.guidance.verifying.title": "Verifying connection",
  "tenant.connections.inboundNotVerified": "Incoming messages not verified",
  "tenant.connection.health.authorization": "Authorization",
  "tenant.connection.health.lastVerification": "Last provider verification",
  "tenant.connection.health.lastVerificationPassed":
    "Last check passed; current access not verified",
  "tenant.connection.health.body":
    "Current connection health and recent activity for this workspace.",
  "tenant.connection.health.connectionTime": "Connection time",
  "tenant.connection.health.lastConnection": "Last WhatsApp update",
  "tenant.connection.health.lastHealth": "Last health check",
  "tenant.connection.health.managedGroups": "Managed groups",
  "tenant.connection.health.mode": "Connection mode",
  "tenant.connection.health.secureRoute": "Secure delivery",
  "tenant.connection.health.title": "Connection health",
  "tenant.connection.latestOperation.attempts": "Attempts",
  "tenant.connection.latestOperation.body":
    "The latest accepted connection update and its progress.",
  "tenant.connection.latestOperation.emptyBody":
    "A setup or recovery update will appear here after it is accepted.",
  "tenant.connection.latestOperation.emptyTitle":
    "No connection update recorded",
  "tenant.connection.latestOperation.operation": "Operation",
  "tenant.connection.latestOperation.requested": "Requested",
  "tenant.connection.latestOperation.title": "Latest operation",
  "tenant.connection.lifecycle.accepted": "{action} request accepted.",
  "tenant.connection.lifecycle.action.disconnect": "Disconnect",
  "tenant.connection.lifecycle.action.operation": "Connection update",
  "tenant.connection.lifecycle.action.pause": "Pause",
  "tenant.connection.lifecycle.action.restart": "Restart",
  "tenant.connection.lifecycle.action.start": "Start",
  "tenant.connection.lifecycle.action.sync": "Refresh groups",
  "tenant.connection.lifecycle.alreadyAccepted":
    "{action} request was already accepted.",
  "tenant.connection.lifecycle.automaticGroups":
    "Groups update automatically in the background. Manual refresh appears only after an automatic refresh fails.",
  "tenant.connection.lifecycle.body":
    "Start, pause, or restart this connection.",
  "tenant.connection.lifecycle.duplicateDisabled":
    "Recovery controls are disabled for this rejected duplicate. Use the existing working connection.",
  "tenant.connection.lifecycle.pending": "{action} is {state}.",
  "tenant.connection.lifecycle.readOnly":
    "Your workspace role can view connection state but cannot change it.",
  "tenant.connection.sendPolicy.title": "Group messaging",
  "tenant.connection.sendPolicy.body":
    "Control whether agents may start a group message when no customer has written recently.",
  "tenant.connection.sendPolicy.initiationTitle":
    "Allow agents to start group messages",
  "tenant.connection.sendPolicy.initiationBody":
    "Messages still follow workspace availability, pacing, rate limits, access rules, and audit logging.",
  "tenant.connection.sendPolicy.initiationToggle":
    "Allow agents to start group messages",
  "tenant.connection.sendPolicy.reason": "Reason for this change",
  "tenant.connection.sendPolicy.reasonHelp":
    "Recorded in the audit history for this workspace.",
  "tenant.connection.sendPolicy.loading":
    "Loading the current group messaging policy…",
  "tenant.connection.sendPolicy.saved": "Group messaging policy saved.",
  "tenant.connection.sendPolicy.readOnly":
    "Your workspace role can view this policy but cannot change it.",
  "tenant.connection.sendPolicy.unavailable":
    "The group messaging policy is unavailable for this connection.",
  "tenant.connection.sendPolicy.unavailableTitle":
    "Group messaging policy unavailable",
  "tenant.connection.sendPolicy.errors.load":
    "The group messaging policy could not be loaded.",
  "tenant.connection.sendPolicy.errors.save":
    "The group messaging policy could not be saved.",
  "tenant.connection.lifecycle.state.action_required": "awaiting action",
  "tenant.connection.lifecycle.state.awaiting_auth": "awaiting authorization",
  "tenant.connection.lifecycle.state.connecting": "connecting",
  "tenant.connection.lifecycle.state.degraded": "degraded",
  "tenant.connection.lifecycle.state.failed": "failed",
  "tenant.connection.lifecycle.state.failed_retryable": "waiting to retry",
  "tenant.connection.lifecycle.state.paused": "paused",
  "tenant.connection.lifecycle.state.provisioning": "preparing",
  "tenant.connection.lifecycle.state.queued": "waiting",
  "tenant.connection.lifecycle.state.revoked": "disconnected",
  "tenant.connection.lifecycle.state.running": "in progress",
  "tenant.connection.lifecycle.state.working": "connected",
  "tenant.connection.lifecycle.syncUnavailable":
    "Retry is available after an automatic group refresh fails.",
  "tenant.connection.next.connect": "Connect again",
  "tenant.connection.next.start": "Start connection",
  "tenant.connection.next.restart": "Restart connection",
  "tenant.connection.next.check": "Check status now",
  "tenant.connection.next.authorize": "Authorize this number",
  "tenant.connection.next.metaAccess": "Review Meta access",
  "tenant.connection.lifecycle.unavailableReason":
    "Some actions are unavailable while the connection is {state}.",
  "tenant.connection.lifecycle.title": "Lifecycle controls",
  "tenant.connection.loadingLatestState": "Loading latest state…",
  "tenant.connection.loadingState": "Loading connection state",
  "tenant.connection.loadingStateBody":
    "Checking authorization, health, and recent activity.",
  "tenant.connection.method.linkedDevice": "Linked device",
  "tenant.connection.method.official": "Official WhatsApp",
  "tenant.connection.mode.compatibility": "Compatibility",
  "tenant.connection.mode.recommended": "Standard",
  "tenant.connection.notReported": "Not reported",
  "tenant.connection.numberPending": "Number pending",
  "tenant.connection.metaCredential.body":
    "Replace an expired System User token without recreating this connection. New requests use the replacement immediately.",
  "tenant.connection.metaCredential.error":
    "The access token could not be replaced.",
  "tenant.connection.metaCredential.errorTitle":
    "Access token was not replaced",
  "tenant.connection.metaCredential.help":
    "Paste a current token from Meta. WasalX sends it directly to the private secret manager and never stores it in the application database or browser storage.",
  "tenant.connection.metaCredential.label": "System User access token",
  "tenant.connection.metaCredential.readOnly":
    "Only an owner or administrator can replace this token.",
  "tenant.connection.metaCredential.replace": "Replace access token",
  "tenant.connection.metaCredential.replacing": "Replacing access token…",
  "tenant.connection.metaCredential.success":
    "Access token replaced. New messaging and media requests use it immediately.",
  "tenant.connection.metaCredential.title": "Meta access",
  "tenant.connection.officialGroups.approvalRequired": "Approve each request",
  "tenant.connection.officialGroups.autoApprove": "Approve automatically",
  "tenant.connection.officialGroups.body":
    "Create an official WhatsApp group from this connection after eligibility is verified.",
  "tenant.connection.officialGroups.businessAccountRequired":
    "Requires an eligible WhatsApp business account",
  "tenant.connection.officialGroups.checkAgain": "Check again",
  "tenant.connection.officialGroups.constraintsLabel":
    "Official group requirements",
  "tenant.connection.officialGroups.create": "Create group",
  "tenant.connection.officialGroups.description": "Description",
  "tenant.connection.officialGroups.descriptionPlaceholder":
    "Optional context for participants",
  "tenant.connection.officialGroups.errors.create":
    "The official group request could not be submitted.",
  "tenant.connection.officialGroups.errors.eligibility":
    "Eligibility could not be verified.",
  "tenant.connection.officialGroups.existingAccepted":
    "This group request was already accepted.",
  "tenant.connection.officialGroups.inviteOnly":
    "Participants join by invitation",
  "tenant.connection.officialGroups.joinApproval": "Join requests",
  "tenant.connection.officialGroups.maxParticipants":
    "Up to {count} participants",
  "tenant.connection.officialGroups.newAccepted":
    "Group creation request accepted.",
  "tenant.connection.officialGroups.readOnly":
    "Your workspace role can review official group eligibility but cannot create groups.",
  "tenant.connection.officialGroups.recheck": "Recheck eligibility",
  "tenant.connection.officialGroups.requestFailedTitle":
    "Group request could not be submitted",
  "tenant.connection.officialGroups.requesting": "Requesting…",
  "tenant.connection.officialGroups.requirements":
    "Confirm the subject and join-request setting before creating the group.",
  "tenant.connection.officialGroups.subject": "Group subject",
  "tenant.connection.officialGroups.subjectRequired": "Enter a group subject.",
  "tenant.connection.officialGroups.subjectPlaceholder":
    "Customer support group",
  "tenant.connection.officialGroups.title": "Official WhatsApp groups",
  "tenant.connection.officialGroups.unavailableBody":
    "This connection is not currently eligible to create official groups.",
  "tenant.connection.officialGroups.unavailableTitle":
    "Official groups unavailable",
  "tenant.connection.officialGroups.unsupportedNumbers":
    "Some number types may not be supported",
  "tenant.connection.officialGroups.unverifiedBody":
    "{message} No group request can be sent until eligibility is confirmed.",
  "tenant.connection.officialGroups.unverifiedTitle":
    "Eligibility not verified",
  "tenant.connection.officialGroups.verifying":
    "Checking official group eligibility…",
  "tenant.connection.officialGroups.waitForConnection":
    "Connect this number before checking official group eligibility.",
  "tenant.connection.optional": "(optional)",
  "tenant.connection.protected": "Protected",
  "tenant.connection.reauthenticate": "Verify identity",
  "tenant.connection.refreshFailedStatePreserved":
    "{message} The last confirmed connection state remains visible.",
  "tenant.connection.refreshState": "Refresh state",
  "tenant.connection.requestFailedTitle": "The request could not be confirmed",
  "tenant.connection.retryRefresh": "Retry refresh",
  "tenant.connection.seconds": "{count} seconds",
  "tenant.connection.sessionExpiredStatePreserved":
    "Your session ended. The last confirmed connection state remains visible.",
  "tenant.connection.backToConnections": "Back to connections",
  "tenant.connection.notFoundTitle": "This connection can’t be found",
  "tenant.connection.notFoundBody":
    "It may have been removed, or it may belong to another workspace.",
  "tenant.connection.signInAgain": "Sign in again",
  "tenant.connection.unavailable": "Connection details are unavailable",
  "tenant.group.allConnections": "All connections",
  "tenant.group.automationNamed": "Automation for {name}",
  "tenant.group.bulk.actionsLabel": "Selected group actions",
  "tenant.group.bulk.activateBody":
    "Active groups can route new WhatsApp messages into your support workflow.",
  "tenant.group.bulk.activateSelected": "Activate selected",
  "tenant.group.bulk.activateSelectedOpen": "Activate",
  "tenant.group.bulk.activateTitle": "Activate {count} groups?",
  "tenant.group.bulk.activateTitle.one": "Activate {count} group?",
  "tenant.group.bulk.activated": "Activated {count} groups.",
  "tenant.group.bulk.activated.one": "Activated {count} group.",
  "tenant.group.bulk.cancelLabel": "Close group confirmation",
  "tenant.group.bulk.clear": "Clear selection",
  "tenant.group.bulk.dismissLabel": "Dismiss group update",
  "tenant.group.bulk.error": "The selected groups could not be updated.",
  "tenant.group.bulk.eyebrow": "Bulk group update",
  "tenant.group.bulk.more": "{count} more",
  "tenant.group.bulk.notReady":
    "One or more selected groups are not ready to activate.",
  "tenant.group.bulk.limit":
    "Select up to {count} groups per update. Deselect some groups to continue.",
  "tenant.group.bulk.partial": "Updated {succeeded}; {failed} failed.",
  "tenant.group.bulk.pauseBody":
    "Paused groups stop routing new messages until they are activated again.",
  "tenant.group.bulk.pauseSelected": "Pause selected",
  "tenant.group.bulk.pauseSelectedOpen": "Pause",
  "tenant.group.bulk.pauseTitle": "Pause {count} groups?",
  "tenant.group.bulk.pauseTitle.one": "Pause {count} group?",
  "tenant.group.bulk.paused": "Paused {count} groups.",
  "tenant.group.bulk.paused.one": "Paused {count} group.",
  "tenant.group.bulk.selected": "{count} selected",
  "tenant.group.bulk.selectionSummary": "{active} active · {paused} paused",
  "tenant.group.bulk.updating": "Updating…",
  "tenant.group.columns.actions": "Actions",
  "tenant.group.columns.active": "Active",
  "tenant.group.columns.destination": "Support destination",
  "tenant.group.columns.group": "WhatsApp group",
  "tenant.group.columns.lastMessage": "Last sync",
  "tenant.group.columns.members": "Members",
  "tenant.group.membersUnavailable": "Count not available from WhatsApp",
  "tenant.group.columns.rule": "Rule set",
  "tenant.group.configuration.blockers.acknowledgement":
    "Add an acknowledgement message.",
  "tenant.group.configuration.blockers.agentPrefix":
    "Add the label shown before agent replies.",
  "tenant.group.configuration.blockers.afterHoursDestinationUnavailable":
    "The selected after-hours support destination is unavailable.",
  "tenant.group.configuration.blockers.calendar":
    "Select a business-hours calendar.",
  "tenant.group.configuration.blockers.calendarUnavailable":
    "The selected business-hours calendar is unavailable.",
  "tenant.group.configuration.blockers.caseWorkspace":
    "The support workspace is not ready.",
  "tenant.group.configuration.blockers.connection":
    "The WhatsApp connection is not connected.",
  "tenant.group.configuration.blockers.configuration":
    "Complete the group configuration.",
  "tenant.group.configuration.blockers.destination":
    "Select a support destination.",
  "tenant.group.configuration.blockers.destinationDenied":
    "The selected destination cannot receive new support cases.",
  "tenant.group.configuration.blockers.destinationUnavailable":
    "The selected support destination is unavailable.",
  "tenant.group.configuration.blockers.fixedOwner": "Select a fixed owner.",
  "tenant.group.configuration.blockers.identifierLimit":
    "Maximum identifiers must be between {min} and {max}.",
  "tenant.group.configuration.blockers.name": "Add a group display name.",
  "tenant.group.configuration.blockers.noTriggers":
    "The selected rule set has no active triggers.",
  "tenant.group.configuration.blockers.ownerUnavailable":
    "The selected owner is unavailable for this destination.",
  "tenant.group.configuration.blockers.pendingOperation":
    "Wait for the connection operation to finish.",
  "tenant.group.configuration.blockers.readinessUnavailable":
    "Live readiness could not be verified.",
  "tenant.group.configuration.blockers.retention":
    "Retention must be between {min} and {max} days.",
  "tenant.group.configuration.blockers.routingLoading":
    "Routing options are still loading.",
  "tenant.group.configuration.blockers.routingUnverified":
    "Routing options could not be verified.",
  "tenant.group.configuration.blockers.ruleInactive":
    "The selected rule set is inactive.",
  "tenant.group.configuration.blockers.ruleReadiness":
    "Rule-set readiness could not be verified.",
  "tenant.group.configuration.blockers.ruleSet": "Select a rule set.",
  "tenant.group.configuration.blockers.ruleUnavailable":
    "The selected rule set is unavailable.",
  "tenant.group.configuration.blockers.servicePolicyUnavailable":
    "The selected service policy is unavailable.",
  "tenant.group.configuration.blockers.session":
    "The connection does not have an active session.",
  "tenant.group.configuration.blockers.syncStale":
    "Refresh the provider group list before activation.",
  "tenant.group.configuration.blockers.webhook":
    "The inbound WhatsApp route is not active.",
  "tenant.group.configuration.blockers.worker":
    "The linked-device worker is not ready.",
  "tenant.group.configuration.closeLabel": "Close group configuration",
  "tenant.group.configuration.context.body":
    "Name this group in WasalX and choose the rules that govern its messages.",
  "tenant.group.configuration.context.name": "WasalX group name",
  "tenant.group.configuration.context.ruleOption":
    "{name} · Version {version} · {state}",
  "tenant.group.configuration.context.ruleSet": "Rule set",
  "tenant.group.configuration.context.selectRuleSet": "Select a rule set",
  "tenant.group.configuration.context.sourceName": "WhatsApp name: {name}",
  "tenant.group.configuration.context.state": "Group state",
  "tenant.group.configuration.context.title": "Group context",
  "tenant.group.configuration.defaultAcknowledgement":
    "Thanks — your message has been received. Our team will reply soon.",
  "tenant.group.configuration.defaultAgentPrefix": "Agent",
  "tenant.group.configuration.discard.body":
    "Your changes to this group have not been saved.",
  "tenant.group.configuration.discard.confirm": "Discard changes",
  "tenant.group.configuration.discard.keepEditing": "Keep editing",
  "tenant.group.configuration.discard.title": "Discard unsaved changes?",
  "tenant.group.configuration.errors.load":
    "Group configuration could not be loaded.",
  "tenant.group.configuration.errors.routingLoad":
    "Routing options could not be loaded.",
  "tenant.group.configuration.errors.save":
    "Group configuration could not be saved.",
  "tenant.group.configuration.eyebrow": "Group configuration",
  "tenant.group.configuration.footer.clean": "No unsaved changes",
  "tenant.group.configuration.footer.save": "Save draft",
  "tenant.group.configuration.footer.saveActivate": "Save and activate",
  "tenant.group.configuration.footer.saved": "Saved",
  "tenant.group.configuration.footer.saving": "Saving…",
  "tenant.group.configuration.footer.unsaved": "Unsaved changes",
  "tenant.group.configuration.loading": "Loading group configuration…",
  "tenant.group.configuration.loadingDescription":
    "Loading WhatsApp group details…",
  "tenant.group.configuration.messages.acknowledgement":
    "Acknowledgement message",
  "tenant.group.configuration.messages.acknowledgementHelp":
    "Sent after WasalX accepts a new conversation from this group.",
  "tenant.group.configuration.messages.agentIdentityFooter":
    "Below the message",
  "tenant.group.configuration.messages.agentIdentityHeader":
    "Above the message",
  "tenant.group.configuration.messages.agentIdentityHelp":
    "Choose where the agent name appears in WhatsApp, or hide it.",
  "tenant.group.configuration.messages.agentIdentityOff":
    "Do not add an agent label",
  "tenant.group.configuration.messages.agentIdentityPlacement":
    "Agent name placement",
  "tenant.group.configuration.messages.agentPrefix": "Agent reply label",
  "tenant.group.configuration.messages.preview": "WhatsApp preview",
  "tenant.group.configuration.messages.previewAgent": "Layla",
  "tenant.group.configuration.messages.previewMessage":
    "Your shipment is ready for delivery.",
  "tenant.group.configuration.messages.body":
    "Set the acknowledgement, reply label, and privacy limits for group messages.",
  "tenant.group.configuration.messages.maxIdentifiers":
    "Maximum stored identifiers",
  "tenant.group.configuration.messages.mediaBody":
    "Allow supported attachments from this group to enter the support workflow.",
  "tenant.group.configuration.messages.mediaLabel": "Allow media attachments",
  "tenant.group.configuration.messages.mediaTitle": "Media attachments",
  "tenant.group.configuration.messages.retentionDays":
    "Message retention in days",
  "tenant.group.configuration.messages.title": "Messages and privacy",
  "tenant.group.configuration.noRuleSets":
    "No rule sets are available. Create and activate a rule set before activating this group.",
  "tenant.group.configuration.notFoundBody":
    "The group may have been removed or may not belong to the current workspace.",
  "tenant.group.configuration.notFoundTitle": "Group not found",
  "tenant.group.configuration.readOnlyBody":
    " You can review this configuration, but your workspace role cannot change it.",
  "tenant.group.configuration.readOnlyTitle": "Read-only.",
  "tenant.group.configuration.readiness.blockedBody":
    "Resolve the items below before this group can be activated.",
  "tenant.group.configuration.readiness.blockedTitle": "Not ready to activate",
  "tenant.group.configuration.readiness.activeRefreshTitle":
    "Live checks must pass before saving",
  "tenant.group.configuration.readiness.activeRefreshBody":
    "This group remains active. Resolve the checks below, or refresh the provider group list if a check is out of date, before saving or reactivating its configuration.",
  "tenant.group.configuration.readiness.readyBody":
    "Required settings and live dependencies are ready. Activating this group does not send a message; the workspace disclosure is appended to the next successful case acknowledgement.",
  "tenant.group.configuration.readiness.readyTitle": "Ready to activate",
  "tenant.group.configuration.routing.alwaysActive": "Always active",
  "tenant.group.configuration.routing.assignment": "Assignment",
  "tenant.group.configuration.routing.assignmentAutomatic":
    "Assign automatically",
  "tenant.group.configuration.routing.assignmentFixed":
    "Assign to a fixed owner",
  "tenant.group.configuration.routing.assignmentUnassigned": "Leave unassigned",
  "tenant.group.configuration.routing.availableForCases":
    "Can receive support cases",
  "tenant.group.configuration.routing.body":
    "Choose where new conversations go and how support ownership is assigned.",
  "tenant.group.configuration.routing.afterHoursAcknowledgement":
    "After-hours acknowledgement",
  "tenant.group.configuration.routing.afterHoursDestination":
    "After-hours support destination",
  "tenant.group.configuration.routing.afterHoursHelp":
    "Both are optional and apply only outside the calendar's working hours: a new conversation goes to the after-hours destination and receives the after-hours acknowledgement. If both are empty, routing does not change.",
  "tenant.group.configuration.routing.businessHours": "Business hours",
  "tenant.group.configuration.routing.calendar": "Business-hours calendar",
  "tenant.group.configuration.routing.cannotCreateCases":
    "Cannot receive new support cases",
  "tenant.group.configuration.routing.destination": "Support destination",
  "tenant.group.configuration.routing.fixedOwner": "Fixed owner",
  "tenant.group.configuration.routing.followCalendar": "Follow a calendar",
  "tenant.group.configuration.routing.loading": "Loading routing options",
  "tenant.group.configuration.routing.ownerAvailable":
    "Available for this destination",
  "tenant.group.configuration.routing.priority": "Default priority",
  "tenant.group.configuration.routing.priorityHigh": "High",
  "tenant.group.configuration.routing.priorityLow": "Low",
  "tenant.group.configuration.routing.priorityNormal": "Normal",
  "tenant.group.configuration.routing.refreshed": "Options checked {time}",
  "tenant.group.configuration.routing.searchCalendars": "Search calendars",
  "tenant.group.configuration.routing.searchMembers": "Search team members",
  "tenant.group.configuration.routing.searchPolicies":
    "Search service policies",
  "tenant.group.configuration.routing.searchTeams":
    "Search support destinations",
  "tenant.group.configuration.routing.selectionPreserved":
    "Saved selections remain visible while options are checked.",
  "tenant.group.configuration.routing.servicePolicy": "Service policy",
  "tenant.group.configuration.routing.servicePolicyDescription":
    "Response and resolution targets",
  "tenant.group.configuration.routing.title": "Routing and ownership",
  "tenant.group.configuration.routing.unavailable":
    "Routing options unavailable",
  "tenant.group.configuration.routing.verified": "Routing options verified",
  "tenant.group.configuration.routing.workspaceTimezone": "Workspace time zone",
  "tenant.group.configuration.ruleOptionsUnavailable":
    "Rule-set options could not be loaded. Existing selections remain visible.",
  "tenant.group.configuration.saveFailedTitle":
    "Configuration could not be saved",
  "tenant.group.configuration.saved": "Group configuration saved.",
  "tenant.group.configuration.state.draft": "Draft",
  "tenant.group.invite.title": "Group invite",
  "tenant.group.invite.get": "Get invite link",
  "tenant.group.invite.copy": "Copy invite link",
  "tenant.group.invite.show": "Show link",
  "tenant.group.invite.hide": "Hide link",
  "tenant.group.invite.reset": "Reset link",
  "tenant.group.invite.value": "Invite link",
  "tenant.group.invite.confirmTitle": "Replace this invite link?",
  "tenant.group.invite.confirmBody": "The current link will stop working.",
  "tenant.group.invite.keep": "Keep current link",
  "tenant.group.invite.replace": "Replace link",
  "tenant.group.invite.replaced":
    "New link ready. The old link no longer works.",
  "tenant.group.invite.ready": "Invite link ready.",
  "tenant.group.invite.copied": "Invite link copied.",
  "tenant.group.invite.copyFailed":
    "Copy failed. You can show the link and copy it manually.",
  "tenant.group.invite.getFailed": "Couldn’t get the current invite link.",
  "tenant.group.invite.unconfirmed": "Replacement could not be confirmed.",
  "tenant.group.invite.checkReset": "Retry previous reset",
  "tenant.group.invite.reconcileTitle": "Retry the previous reset?",
  "tenant.group.invite.reconcileBody":
    "If the earlier request didn’t reach the service, this will replace the link. If it already succeeded, this will retrieve the current link.",
  "tenant.group.invite.getting": "Getting the current invite link…",
  "tenant.group.invite.replacing": "Waiting for reset confirmation…",
  "tenant.group.invite.copying": "Copying invite link…",
  "tenant.group.configuration.title": "Configure group",
  "tenant.group.configuration.unavailable":
    "Group configuration is unavailable",
  "tenant.group.configuration.whatsAppGroup": "WhatsApp group",
  "tenant.group.history.access.add": "Add access",
  "tenant.group.history.access.body":
    "Choose the support teams or members who may read this group in the agent workspace.",
  "tenant.group.history.access.empty": "No team or member has access yet.",
  "tenant.group.history.access.granted": "Group history access added.",
  "tenant.group.history.access.help":
    "Ticket access does not automatically grant group history access.",
  "tenant.group.history.access.member": "Team member",
  "tenant.group.history.access.remove": "Remove",
  "tenant.group.history.access.revoked": "Group history access removed.",
  "tenant.group.history.access.saveFirst":
    "Save history settings before changing access.",
  "tenant.group.history.access.searchMembers": "Search team members",
  "tenant.group.history.access.searchTeams": "Search support teams",
  "tenant.group.history.access.team": "Support team",
  "tenant.group.history.access.title": "Agent access",
  "tenant.group.history.access.type": "Grant access to",
  "tenant.group.history.access.unknownMember": "Unavailable team member",
  "tenant.group.history.access.unknownTeam": "Unavailable support team",
  "tenant.group.history.access.updating": "Updating…",
  "tenant.group.history.body":
    "Choose whether this group appears in the agent workspace and who may read its captured messages.",
  "tenant.group.history.captureBody":
    "Capture begins only after this setting is saved. Earlier messages are never imported.",
  "tenant.group.history.captureTitle": "Capture new group messages",
  "tenant.group.history.errors.access":
    "Group history access could not be updated.",
  "tenant.group.history.errors.load":
    "Group history settings could not be loaded.",
  "tenant.group.history.errors.save":
    "Group history settings could not be saved.",
  "tenant.group.history.loading": "Loading group history settings…",
  "tenant.group.history.notStarted": "History has not started.",
  "tenant.group.history.retention": "History retention in days",
  "tenant.group.history.retentionHelp":
    "Captured history is removed according to privacy and legal-hold rules.",
  "tenant.group.history.save": "Save history settings",
  "tenant.group.history.saved": "Group history settings saved.",
  "tenant.group.history.saving": "Saving…",
  "tenant.group.history.started": "History started {time}",
  "tenant.group.history.title": "Agent group history",
  "tenant.group.history.visibility": "Who can view this group",
  "tenant.group.history.visibilityAll": "All support agents",
  "tenant.group.history.visibilityAllHelp":
    "Every agent in this support workspace may read the captured history.",
  "tenant.group.history.visibilityRestricted": "Selected teams and members",
  "tenant.group.history.visibilityRestrictedHelp":
    "Only explicit grants can read the captured history.",
  "tenant.group.history.workspaceDisabled":
    "Enable group history defaults in Settings before capturing messages.",
  "tenant.group.configure": "Configure",
  "tenant.group.configureNamed": "Configure {name}",
  "tenant.group.empty.noMatchBody":
    "Try a different search or connection filter.",
  "tenant.group.empty.noMatchTitle": "No matching groups",
  "tenant.group.empty.noneBody":
    "Groups will appear here after a connected WhatsApp account syncs them.",
  "tenant.group.empty.noneTitle": "No groups yet",
  "tenant.group.filterByConnection": "Filter groups by connection",
  "tenant.group.routing.available": "Available",
  "tenant.group.routing.clear": "Clear {field}",
  "tenant.group.routing.noMatches": "No matching options",
  "tenant.group.routing.optional": "(optional)",
  "tenant.group.routing.options": "{field} options",
  "tenant.group.routing.unavailableSelection":
    "Previously selected support destination is unavailable",
  "tenant.group.search": "Search groups",
  "tenant.group.loadOlder": "Load more groups",
  "tenant.group.loadingOlder": "Loading more groups…",
  "tenant.group.selection.clearVisible": "Clear all visible groups",
  "tenant.group.selection.selectNamed": "Select {name}",
  "tenant.group.selection.selectVisible": "Select all visible groups",
  "tenant.group.state.active": "Active",
  "tenant.group.state.paused": "Paused",
  "tenant.group.view": "View",
  "tenant.group.viewNamed": "View {name}",
  "tenant.group.configuration.messages.workflowManaged":
    "Managed by ticket workflows in Automation.",
  "tenant.metaSignup.scopeChanged":
    "This setup no longer matches the selected connection. Close it and reopen the connection before continuing.",
  "tenant.metaSignup.reconnect.unavailable":
    "Guided access renewal is unavailable for this workspace. Close this form and ask your administrator to review the existing connection.",
  "tenant.metaSignup.reconnect.sdkUnavailable":
    "Meta authorization could not load. Check your network and browser restrictions, then reopen this connection.",
  "tenant.metaSignup.reconnect.title": "Renew Meta access",
  "tenant.metaSignup.reconnect.waiting":
    "Wait for the current connection operation to finish before preparing another authorization. An existing renewal can still be reviewed.",
  "tenant.metaSignup.reconnect.finishChanges":
    "Finish or discard your current connection changes before opening access renewal.",
  "tenant.metaSignup.reconnect.target": "Connection:",
  "tenant.metaSignup.reconnect.body":
    "Renew access to the same Meta account and number while the connection is paused. Renewal does not start messaging or change your workflows.",
  "tenant.metaSignup.reconnect.billing":
    "Existing account and billing arrangements stay unchanged. This renewal does not verify the payer, payment method, or customer ownership.",
  "tenant.metaSignup.reconnect.open": "Renew access with Meta",
  "tenant.metaSignup.reconnect.prepare": "Prepare access renewal",
  "tenant.metaSignup.reconnect.choose":
    "Confirm the existing account and number",
  "tenant.metaSignup.reconnect.select": "Renew access and keep paused",
  "tenant.metaSignup.reconnect.back": "Back to connection",
  "tenant.metaSignup.reconnect.status.SELECTION_REQUIRED":
    "Access verified. Review and select the existing account and number to renew.",
  "tenant.metaSignup.reconnect.status.PROVISIONING":
    "Saving renewed access. The connection remains paused…",
  "tenant.metaSignup.reconnect.status.COMPLETED":
    "Access renewed. The renewal left this connection paused. Messaging, message updates, and payment readiness have not been verified.",
  "tenant.metaSignup.reconnect.status.UNCONFIRMED":
    "Access renewal has no confirmed paused outcome. Check the saved status before making another change.",
  "tenant.metaSignup.reason.META_SIGNUP_RECONNECT_TARGET_CHANGED":
    "The connection changed during renewal. Check its current status and resolve the change before preparing a new authorization.",
  "tenant.metaSignup.reason.META_SIGNUP_RECONNECT_PAUSE_REQUIRED":
    "Pause this Meta connection and wait for pending operations to finish before renewing access.",
  "tenant.metaSignup.title": "Connect with Meta",
  "tenant.metaSignup.ownership":
    "Choose a Meta account and business number you are authorized to manage.",
  "tenant.metaSignup.billing":
    "Selected billing: customer-managed. Manage payment setup in Meta; the payment method and actual payer have not been verified.",
  "tenant.metaSignup.loading": "Checking available setup…",
  "tenant.metaSignup.sdkUnavailable":
    "Meta setup could not load. Check your network and browser restrictions, then reload this page. Advanced manual setup is also available.",
  "tenant.metaSignup.unavailable":
    "Guided Meta setup is not available for this workspace yet. You can use the advanced manual setup.",
  "tenant.metaSignup.guidedUnavailable.title":
    "Guided Meta setup is not available for this workspace yet",
  "tenant.metaSignup.guidedUnavailable.body":
    "Connect this number with manual setup instead. You enter its phone-number ID, WhatsApp Business Account ID and a system-user access token from Meta.",
  "tenant.metaSignup.guidedUnavailable.manual": "Use manual setup",
  "tenant.metaSignup.configurationChanged":
    "Setup changed while you were preparing. Cancel this setup, then reload the page before starting again.",
  "tenant.metaSignup.expired":
    "This authorization has expired. Cancel it and prepare a new setup.",
  "tenant.metaSignup.checking":
    "Checking the saved outcome. Do not repeat authorization or number registration.",
  "tenant.metaSignup.resumeAuthorization":
    "This setup has no current authorization window. Cancel it, then prepare a new setup to continue.",
  "tenant.metaSignup.popupIncomplete":
    "Meta did not complete authorization. Cancel this setup before starting again; allow pop-ups if no window appeared.",
  "tenant.metaSignup.waiting":
    "Complete the steps in the Meta window. If it did not open, allow pop-ups or cancel this setup. Closing the window alone does not confirm completion.",
  "tenant.metaSignup.choose": "Choose a verified business number",
  "tenant.metaSignup.pin": "Six-digit registration PIN",
  "tenant.metaSignup.pinHelp":
    "Choose the six-digit PIN required to register this number with Meta. It is sent securely and is never shown again.",
  "tenant.metaSignup.pinResumeHelp":
    "Resume with the registration details already saved. If the saved PIN is unavailable, enter the same six-digit PIN you chose earlier; do not choose a new PIN.",
  "tenant.metaSignup.resumeSelect": "Resume setup",
  "tenant.metaSignup.workflow":
    "Open the connection to review its status. Then attach your existing workflow in Automation; connecting a number does not activate a workflow.",
  "tenant.metaSignup.prepare": "Prepare Meta setup",
  "tenant.metaSignup.nameHelp":
    "Use 1–100 characters, without control characters, for a name administrators will recognize.",
  "tenant.metaSignup.preparing": "Preparing…",
  "tenant.metaSignup.connect": "Continue in Meta",
  "tenant.metaSignup.select": "Connect selected number",
  "tenant.metaSignup.view": "View connection",
  "tenant.metaSignup.discover": "Check available numbers",
  "tenant.metaSignup.cancel": "Cancel this setup",
  "tenant.metaSignup.refresh": "Check saved status",
  "tenant.metaSignup.manual": "Use advanced manual setup",
  "tenant.metaSignup.readiness.authorization": "Authorization",
  "tenant.metaSignup.readiness.number": "Number registration",
  "tenant.metaSignup.readiness.subscription": "Message updates",
  "tenant.metaSignup.readiness.messaging": "Messaging availability",
  "tenant.metaSignup.readiness.payment": "Meta billing",
  "tenant.metaSignup.value.PENDING": "Pending",
  "tenant.metaSignup.value.VERIFIED": "Verified",
  "tenant.metaSignup.value.FAILED": "Needs attention",
  "tenant.metaSignup.value.UNKNOWN": "Not verified",
  "tenant.metaSignup.value.REGISTRATION_REQUIRED": "Registration needed",
  "tenant.metaSignup.value.REGISTERED": "Registered",
  "tenant.metaSignup.value.CONFIRMED": "Confirmed",
  "tenant.metaSignup.value.AVAILABLE": "Available",
  "tenant.metaSignup.value.LIMITED": "Limited",
  "tenant.metaSignup.value.BLOCKED": "Unavailable",
  "tenant.metaSignup.value.MANAGED_IN_META": "Manage payment in Meta",
  "tenant.metaSignup.value.ACTION_REQUIRED": "Action needed in Meta",
  "tenant.metaSignup.status.AWAITING_AUTHORIZATION":
    "Prepared. Continue in Meta to authorize access.",
  "tenant.metaSignup.status.EXCHANGING": "Checking authorization with Meta…",
  "tenant.metaSignup.status.OUTCOME_UNKNOWN":
    "The outcome needs review. This operation will not be repeated automatically.",
  "tenant.metaSignup.status.SELECTION_REQUIRED":
    "Access verified. Select the number you want to connect.",
  "tenant.metaSignup.status.NUMBER_REQUIRED":
    "Authorization saved. A verified business number is still needed.",
  "tenant.metaSignup.status.ACTION_REQUIRED":
    "Complete the required step before continuing.",
  "tenant.metaSignup.status.PROVISIONING": "Setting up the selected number…",
  "tenant.metaSignup.status.COMPLETED":
    "Connection setup completed. Review the remaining readiness details below.",
  "tenant.metaSignup.status.FAILED":
    "Setup could not complete. Review the guidance before starting again.",
  "tenant.metaSignup.status.CANCELLED":
    "This setup was cancelled. Existing Meta assets were not removed.",
  "tenant.metaSignup.status.EXPIRED":
    "This setup expired. Prepare a new authorization to continue.",
  "tenant.metaSignup.reason.META_SIGNUP_NOT_CONFIGURED":
    "Guided setup needs workspace configuration. Contact your administrator or use manual setup.",
  "tenant.metaSignup.reason.META_SIGNUP_EXPIRED":
    "Prepare a new authorization to continue.",
  "tenant.metaSignup.reason.META_SIGNUP_CONSUMED":
    "This authorization was already handled. Check its saved status.",
  "tenant.metaSignup.reason.META_SIGNUP_STATE_INVALID":
    "The saved setup changed. Check its current status before continuing.",
  "tenant.metaSignup.reason.META_SIGNUP_REVISION_CONFLICT":
    "Another update changed this setup. Check its current status.",
  "tenant.metaSignup.reason.META_SIGNUP_EXCHANGE_REJECTED":
    "Meta did not accept the authorization. Start a new setup when the Meta issue is resolved.",
  "tenant.metaSignup.reason.META_SIGNUP_EXCHANGE_UNKNOWN":
    "Authorization could not be confirmed. Contact your administrator before starting again.",
  "tenant.metaSignup.reason.META_SIGNUP_CREDENTIAL_UNAVAILABLE":
    "Secure access is unavailable. Contact your administrator.",
  "tenant.metaSignup.recovery.checkNumbers":
    "Secure access is unavailable. Check available numbers first. If the check is interrupted, check saved status before trying again. If access is still unavailable after checking numbers, contact your administrator. Use Cancel this setup if it becomes available and you want to stop.",
  "tenant.metaSignup.recovery.checkStatus":
    "Secure access is unavailable. Check saved status for the current outcome. If secure access is still unavailable, contact your administrator. Use Cancel this setup if it becomes available and you want to stop.",
  "tenant.metaSignup.reason.META_SIGNUP_PERMISSION_REQUIRED":
    "Grant the required business permissions in Meta before checking the numbers again.",
  "tenant.metaSignup.reason.META_SIGNUP_DISCOVERY_UNAVAILABLE":
    "Available numbers could not be verified. Complete Meta setup, then check again.",
  "tenant.metaSignup.reason.META_SIGNUP_NO_PHONE":
    "Add or verify a business number in Meta, then check available numbers.",
  "tenant.metaSignup.reason.META_SIGNUP_OWNER_UNVERIFIED":
    "Meta account details could not be verified for this choice. Review access in Meta.",
  "tenant.metaSignup.reason.META_SIGNUP_PHONE_UNVERIFIED":
    "This number could not be verified for the business. Complete verification in Meta.",
  "tenant.metaSignup.reason.META_SIGNUP_MODE_UNKNOWN":
    "This number’s setup type needs review before it can be connected.",
  "tenant.metaSignup.reason.META_SIGNUP_COEXISTENCE_REQUIRED":
    "This number uses the WhatsApp Business app and needs a separate coexistence setup.",
  "tenant.metaSignup.reason.META_SIGNUP_EXISTING_NUMBER_REVIEW":
    "This number already has an existing setup. Review access or migration before making changes.",
  "tenant.metaSignup.reason.META_SIGNUP_ASSET_CONFLICT":
    "This number cannot be connected here. Ask your administrator to review its current connection.",
  "tenant.metaSignup.reason.META_SIGNUP_REGISTRATION_REJECTED":
    "Meta did not accept number registration. Review the number’s requirements in Meta.",
  "tenant.metaSignup.reason.META_SIGNUP_REGISTRATION_UNKNOWN":
    "Registration may have reached Meta. Contact your administrator; do not register the number again.",
  "tenant.metaSignup.reason.META_SIGNUP_PROVIDER_UNAVAILABLE":
    "Meta is unavailable. Check the saved status before making another change.",
  "tenant.metaSignup.reason.META_SIGNUP_PAYMENT_ACTION_REQUIRED":
    "Review the payment requirements in your Meta business account.",
  "tenant.metaSignup.reason.META_SIGNUP_CANCELLED":
    "You can prepare a new setup when you are ready.",
  "tenant.metaCoexistence.signup.variant": "How will you use this number?",
  "tenant.metaCoexistence.signup.STANDARD": "Connect a new Cloud API number",
  "tenant.metaCoexistence.signup.BUSINESS_APP":
    "Keep using WhatsApp Business app",
  "tenant.metaCoexistence.signup.eligibility":
    "Meta checks eligibility in its setup flow. Use WhatsApp Business app version 2.24.17 or later. This connects a supported existing app number without a registration PIN.",
  "tenant.metaCoexistence.signup.devices":
    "Some companion devices may need to be unlinked and linked again, and some are unsupported. Follow Meta’s instructions and use the primary phone if a companion device cannot send. API messaging is limited to 20 messages per second for this mode.",
  "tenant.metaCoexistence.signup.oneShot":
    "Contact and history requests can each be made only once during Meta’s onboarding window. Permission here does not prove that Meta accepted or finished an import. You can stop future capture later; stopping does not delete data already received.",
  "tenant.metaCoexistence.signup.consent": "Choose what WasalX may receive",
  "tenant.metaCoexistence.signup.history":
    "Allow importing eligible direct chat history (optional)",
  "tenant.metaCoexistence.signup.contacts":
    "Allow importing Business app contacts (optional)",
  "tenant.metaCoexistence.signup.echoes":
    "I agree that messages sent from the Business app may appear in WasalX (required)",
  "tenant.metaCoexistence.signup.allowed": "Allowed for this setup",
  "tenant.metaCoexistence.signup.notAllowed": "Not allowed for this setup",
  "tenant.metaCoexistence.title": "Business app imports",
  "tenant.metaCoexistence.intro":
    "Review contact and message observations received from the Business app. Imported content does not run workflows or establish customer identity.",
  "tenant.metaCoexistence.unknown": "Unknown",
  "tenant.metaCoexistence.notObserved": "Nothing received yet",
  "tenant.metaCoexistence.checkSaved":
    "The stop request has no confirmed result. Refresh the saved status before making another change.",
  "tenant.metaCoexistence.contactsRequest": "Contact request",
  "tenant.metaCoexistence.historyRequest": "History request",
  "tenant.metaCoexistence.observation": "History received",
  "tenant.metaCoexistence.capture": "Future capture",
  "tenant.metaCoexistence.captureOn": "Enabled for the agreed data",
  "tenant.metaCoexistence.captureOff": "Stopped",
  "tenant.metaCoexistence.contactsCount": "Current imported contacts",
  "tenant.metaCoexistence.messagesCount": "Retained imported messages",
  "tenant.metaCoexistence.chunksCount": "Processed batches",
  "tenant.metaCoexistence.lastActivity": "Last received activity",
  "tenant.metaCoexistence.countsHelp":
    "These are local observations, not a total supplied by Meta. Contacts have no completion marker; missing callbacks do not mean the import is complete or empty.",
  "tenant.metaCoexistence.providerProgress":
    "Meta-reported progress: {value}%. Even 100% does not prove that every batch reached WasalX.",
  "tenant.metaCoexistence.windowObserved":
    "An onboarding timestamp was observed. It does not reset a previous request or prove a new import allowance.",
  "tenant.metaCoexistence.windowUnknown":
    "Meta’s onboarding-window timestamp has not been verified. No fresh import allowance is inferred.",
  "tenant.metaCoexistence.hold.STOPPED":
    "Future capture is stopped. Existing retained data follows the workspace privacy policy.",
  "tenant.metaCoexistence.hold.REVIEW_REQUIRED":
    "Some observations need review. No import will be replayed automatically.",
  "tenant.metaCoexistence.hold.MEDIA_UNAVAILABLE":
    "Some media is unavailable. The message view shows placeholders only.",
  "tenant.metaCoexistence.stopConfirm":
    "Stop receiving all future history, contact and app-message observations for this connection",
  "tenant.metaCoexistence.stopHelp":
    "This stops capture only. It does not stop messaging or erase retained data. Capture cannot be restarted from this screen.",
  "tenant.metaCoexistence.stop": "Stop future capture",
  "tenant.metaCoexistence.stopping": "Stopping capture…",
  "tenant.metaCoexistence.refresh": "Refresh import status",
  "tenant.metaCoexistence.view": "View received conversations",
  "tenant.metaCoexistence.loading": "Loading received data…",
  "tenant.metaCoexistence.conversations": "Received conversations",
  "tenant.metaCoexistence.removed": "Removed from imported contacts",
  "tenant.metaCoexistence.emptyContacts":
    "No contacts or conversation observations are available yet. This does not confirm an empty or completed import.",
  "tenant.metaCoexistence.more": "Load more",
  "tenant.metaCoexistence.readOnly":
    "Read-only observations. Messages here do not send replies, trigger workflows, resolve tickets or grant permission to contact someone.",
  "tenant.metaCoexistence.back": "Back to received conversations",
  "tenant.metaCoexistence.emptyMessages":
    "No retained messages are available for this conversation.",
  "tenant.metaCoexistence.mediaPlaceholder":
    "Media was referenced. Download and preview are unavailable here.",
  "tenant.metaCoexistence.noText": "Message without displayable text",
  "tenant.metaCoexistence.direction.INBOUND": "Customer message",
  "tenant.metaCoexistence.direction.OUTBOUND": "Business message",
  "tenant.metaCoexistence.source.LIVE": "Existing live conversation",
  "tenant.metaCoexistence.source.HISTORY": "Imported history",
  "tenant.metaCoexistence.source.ECHO": "Sent from Business app",
  "tenant.metaCoexistence.request.NOT_REQUESTED": "Not requested",
  "tenant.metaCoexistence.request.QUEUED": "Queued; not yet accepted by Meta",
  "tenant.metaCoexistence.request.CLAIMED":
    "Request started; result unconfirmed",
  "tenant.metaCoexistence.request.ACCEPTED":
    "Meta accepted the request; import completion is separate",
  "tenant.metaCoexistence.request.REJECTED":
    "Meta rejected the request; it will not be repeated",
  "tenant.metaCoexistence.request.UNKNOWN":
    "Result unknown; request will not be repeated",
  "tenant.metaCoexistence.request.EXPIRED": "Request window expired",
  "tenant.metaCoexistence.request.STOPPED": "Stopped",
  "tenant.metaCoexistence.request.HELD_CONTACTS_UNKNOWN":
    "On hold because the contact request result is unknown",
  "tenant.metaCoexistence.observation.WAITING": "Waiting for observations",
  "tenant.metaCoexistence.observation.RECEIVING": "Receiving history",
  "tenant.metaCoexistence.observation.PROVIDER_FINISHED":
    "Meta reported synchronization finished",
  "tenant.metaCoexistence.observation.DECLINED": "History sharing was declined",
  "tenant.metaCoexistence.observation.PARTIAL":
    "Partial or conflicting history needs review",
  "tenant.connection.accountPreview.execution.terms.title":
    "WasalX billing terms for the target account",
  "tenant.connection.accountPreview.execution.terms.version": "Terms version",
  "tenant.connection.accountPreview.execution.terms.accept":
    "I accept these terms for the reviewed target account change.",
  "tenant.connection.accountPreview.execution.terms.unavailable":
    "The target account terms are unavailable. This managed billing change cannot be started until the approved terms can be reviewed.",
  "tenant.connection.accountPreview.execution.title":
    "Apply the reviewed account change",
  "tenant.connection.accountPreview.execution.resolve":
    "Resolve pending request",
  "tenant.connection.accountPreview.execution.resolveHelp":
    "Recover this request's original result, or cancel it if it was never admitted. This does not repeat a Meta action or cancel an action already in progress.",
  "tenant.connection.accountPreview.execution.boundary":
    "Each step needs its own request. Payment responsibility is a requested setup, not proof of the payer or cardholder. Existing history is retained; connections stay paused after the local change.",
  "tenant.connection.accountPreview.execution.impact":
    "Linked WhatsApp connections affected: {count}.",
  "tenant.connection.accountPreview.execution.providerStatus":
    "Last observed Meta status",
  "tenant.connection.accountPreview.execution.observedAt": "Status checked",
  "tenant.connection.accountPreview.execution.history":
    "Provider request history",
  "tenant.connection.accountPreview.execution.heldRequest":
    "A request may still be in progress. Check its saved result before taking another step. It will not be sent again automatically.",
  "tenant.connection.accountPreview.execution.storageUnavailable":
    "This browser cannot safely retain the pending request. No new request can be sent. Allow session storage, then check the saved status.",
  "tenant.connection.accountPreview.execution.action.initiate":
    "Start account change",
  "tenant.connection.accountPreview.execution.action.complete":
    "Complete change in Meta",
  "tenant.connection.accountPreview.execution.action.observe":
    "Check Meta status",
  "tenant.connection.accountPreview.execution.action.reconcile":
    "Finish locally and keep paused",
  "tenant.connection.accountPreview.execution.confirm.initiate":
    "Start the reviewed change from {from} to {to} for {count} linked WhatsApp connections? Requested responsibility: {mode}. Meta may clone the account and perform the separately approved funding step. Traffic through the previous provider must be paused. Existing history will be retained.",
  "tenant.connection.accountPreview.execution.confirm.complete":
    "Complete the reviewed change to {to} in Meta for {count} linked WhatsApp connections? Target readiness will be checked again. This is a provider action; local reconciliation remains a separate step and will keep the connections paused.",
  "tenant.connection.accountPreview.execution.state.UNPREPARED":
    "No provider change has been started here. Review the requirements before continuing.",
  "tenant.connection.accountPreview.execution.state.RESERVED":
    "The reviewed account scope is reserved while the request is checked.",
  "tenant.connection.accountPreview.execution.state.INITIATED":
    "The account change was initiated. Check Meta for the next verified step.",
  "tenant.connection.accountPreview.execution.state.READY_TO_COMPLETE":
    "The saved checks allow a separate request to complete the change in Meta.",
  "tenant.connection.accountPreview.execution.state.PROVIDER_COMPLETED":
    "Meta reports the provider change complete. Local reconciliation is still required.",
  "tenant.connection.accountPreview.execution.state.RECONCILED_PAUSED":
    "The local account change is complete. Connections remain paused; review them before any later activation.",
  "tenant.connection.accountPreview.execution.state.HELD":
    "Further steps are held until the requirements below are resolved.",
  "tenant.connection.accountPreview.execution.outcome.ATTEMPTED":
    "Request attempted; outcome not yet confirmed",
  "tenant.connection.accountPreview.execution.outcome.SUCCEEDED":
    "Request accepted successfully",
  "tenant.connection.accountPreview.execution.outcome.REJECTED":
    "Request rejected",
  "tenant.connection.accountPreview.execution.outcome.UNKNOWN":
    "Outcome unknown; do not repeat the request",
  "tenant.connection.accountPreview.execution.provider.INITIATED": "Initiated",
  "tenant.connection.accountPreview.execution.provider.ACCEPTED": "Accepted",
  "tenant.connection.accountPreview.execution.provider.IN_PROGRESS":
    "In progress",
  "tenant.connection.accountPreview.execution.provider.READY_TO_COMPLETE":
    "Ready for completion",
  "tenant.connection.accountPreview.execution.provider.COMPLETED": "Completed",
  "tenant.connection.accountPreview.execution.provider.FAILED":
    "Failed; review the original outcome",
  "tenant.connection.accountPreview.execution.provider.FAILED_TO_COMPLETE":
    "Completion failed; review the original outcome",
  "tenant.connection.accountPreview.execution.provider.REJECTED": "Rejected",
  "tenant.connection.accountPreview.execution.reason.PREREQUISITES_UNVERIFIED":
    "Required account checks are not yet verified.",
  "tenant.connection.accountPreview.execution.reason.AUTHORIZATION_EXPIRED":
    "The authorization has expired. Renew the required verification before continuing.",
  "tenant.connection.accountPreview.execution.reason.SCOPE_CHANGED":
    "The affected account or connections changed. Review the current scope.",
  "tenant.connection.accountPreview.execution.reason.IN_FLIGHT_EFFECTS":
    "Earlier actions are still unresolved. Wait for their saved outcomes before changing the account.",
  "tenant.connection.accountPreview.execution.reason.PROVIDER_OUTCOME_UNRESOLVED":
    "The original Meta request has no confirmed outcome. Check its status; do not send it again.",
  "tenant.connection.accountPreview.execution.reason.TARGET_PROOF_REQUIRED":
    "The destination account still needs verified readiness.",
  "tenant.connection.accountPreview.execution.reason.PAYMENT_ACTION_REQUIRED":
    "The required payment setup or funding approval is incomplete.",
  "tenant.connection.accountPreview.execution.reason.TEMPLATE_ACTION_REQUIRED":
    "Message template availability and compatibility need review.",
  "tenant.connection.accountPreview.execution.reason.IDENTITY_ACTION_REQUIRED":
    "The account or number identity needs renewed verification.",
  "tenant.connection.accountPreview.execution.reason.RUNTIME_UNQUALIFIED":
    "The connected service has not passed the required checks for this action.",
  "tenant.connection.accountPreview.execution.reason.PRIVACY_HOLD":
    "A privacy request or retention hold prevents this change.",
  "tenant.connection.accountPreview.execution.reason.CURRENT_PERMISSION_REQUIRED":
    "Current administrator permission and recent verification are required.",
  "tenant.connection.accountPreview.execution.reason.STAGE_ALREADY_ATTEMPTED":
    "This provider step was already attempted. Review its original result; do not repeat it.",
  "tenant.connection.accountPreview.execution.reason.UNKNOWN":
    "Another requirement needs verification. Check the saved status or contact your administrator.",
  "tenant.metaActivation.title": "Enable saved account access",
  "tenant.metaActivation.body":
    "Check the existing Meta setup before this connection starts receiving messages.",
  "tenant.metaActivation.scope":
    "This action does not register the number, change its provider, change payment settings, or subscribe an app. Replies still require permission for each conversation.",
  "tenant.metaActivation.loading": "Loading connection checks…",
  "tenant.metaActivation.checking": "Checking the saved setup…",
  "tenant.metaActivation.completed":
    "The last activation check completed. Current conversation permissions still apply.",
  "tenant.metaActivation.activate": "Check and enable receiving",
  "tenant.metaActivation.refresh": "Refresh saved status",
  "tenant.metaActivation.reason.NOT_APPLICABLE":
    "This connection uses a different setup.",
  "tenant.metaActivation.reason.PAUSE_REQUIRED":
    "Pause this connection before requesting a new activation check.",
  "tenant.metaActivation.reason.SETUP_INCOMPLETE":
    "Review the saved number and account setup first.",
  "tenant.metaActivation.reason.CONNECTION_BUSY":
    "A previous connection action must finish first.",
  "tenant.metaActivation.reason.PRIVACY_HOLD":
    "Privacy processing must finish before activation.",
  "tenant.metaActivation.reason.LIFECYCLE_HOLD":
    "Resolve the Meta account access requirement before activating.",
  "tenant.metaActivation.reason.ROUTING_REVIEW_REQUIRED":
    "Ask your administrator to review the current message-routing setup.",
  "tenant.metaActivation.reason.CONTROL_UNRESOLVED":
    "A conversation-control action needs reconciliation before activation.",
  "tenant.metaActivation.reason.FUNDING_REQUIRED":
    "Select and verify current payment settings before activating.",
  "tenant.metaActivation.reason.CREDENTIAL_REQUIRED":
    "Renew access for this exact number and account before activating.",
  "tenant.metaActivation.reason.READY_TO_CHECK":
    "Local checks are current. Meta will be checked before receiving is enabled.",
  "tenant.metaSignup.readback.title": "Renew read access",
  "tenant.metaSignup.readback.body":
    "Renew permission to check this account change and finish local recovery. The saved connection stays paused; its current credential is not replaced.",
  "tenant.metaSignup.readback.billing":
    "This does not approve migration completion, change payment responsibility or enable messaging. Completion needs its separate current approval.",
  "tenant.metaSignup.readback.choose":
    "Choose the exact source account to renew read access",
  "tenant.metaSignup.readback.prepare": "Prepare read access renewal",
  "tenant.metaSignup.readback.select": "Save read access",
  "tenant.metaSignup.readback.back": "Return to account change",
  "tenant.metaSignup.readback.held":
    "This source is not currently available for renewal. You can still check or cancel an existing request when permitted.",
  "tenant.metaSignup.readback.status.SELECTION_REQUIRED":
    "Select the verified source account. Messaging registration is not required for read access.",
  "tenant.metaSignup.readback.status.PROVISIONING":
    "Saving read access. Check this request before starting another.",
  "tenant.metaSignup.readback.status.COMPLETED":
    "Read access was saved. Return to the account change to check its current status.",
  "tenant.metaSignup.readback.status.UNCONFIRMED":
    "The read access result is not confirmed. Check the same request before continuing.",
  "tenant.connection.accountPreview.execution.renewal.title":
    "Source read access",
  "tenant.connection.accountPreview.execution.renewal.body":
    "Use the original source account to check an outstanding account change. A saved renewal does not prove that access is still valid.",
  "tenant.connection.accountPreview.execution.renewal.approval":
    "Renewing read access does not approve completion. A separate current completion approval is required.",
  "tenant.connection.accountPreview.execution.renewal.access.ORIGINAL":
    "Original access",
  "tenant.connection.accountPreview.execution.renewal.access.RENEWED":
    "Renewal saved",
  "tenant.connection.accountPreview.execution.renewal.open":
    "Review read access",
  "tenant.workspaceAccess.observation.VERIFIED":
    "Ticket account access verified against WasalX membership",
  "tenant.workspaceAccess.observation.DRIFT":
    "Ticket account access differs from WasalX membership. Review whether the account is active and its managed roles; no automatic change was made.",
  "tenant.workspaceAccess.observation.UNAVAILABLE":
    "Ticket account access could not be checked. Reload to verify; the WasalX membership state is unchanged.",
  "tenant.workspaceAccess.observation.UNVERIFIED":
    "Current ticket account access has not been verified.",
  "tenant.workspaceAccess.observation.checked": "Last checked: {time}",
  "tenant.quickJump.trigger": "Quick jump",
  "tenant.quickJump.title": "Quick jump",
  "tenant.quickJump.placeholder": "Jump to a view, triage queue, or workspace…",
  "tenant.quickJump.searchLabel": "Filter quick-jump destinations",
  "tenant.quickJump.listLabel": "Quick-jump destinations",
  "tenant.quickJump.group.views": "Views",
  "tenant.quickJump.group.sections": "Settings sections",
  "tenant.quickJump.group.triage": "Triage",
  "tenant.quickJump.group.workspaces": "Workspaces",
  "tenant.quickJump.current": "Current",
  "tenant.quickJump.triage.attentionDeliveries": "Deliveries needing attention",
  "tenant.quickJump.triage.attentionDeliveriesDescription":
    "Review failed or unconfirmed deliveries.",
  "tenant.quickJump.triage.reviewQueue": "Operator review queue",
  "tenant.quickJump.triage.reviewQueueDescription":
    "Inspect open delivery items waiting for review.",
  "tenant.quickJump.switchWorkspaceDescription": "Switch to this workspace",
  "tenant.quickJump.emptyTitle": "No matching destinations",
  "tenant.quickJump.emptyBody":
    "Try another view name, triage queue, or workspace.",
  "tenant.quickJump.resultsCount": "{count} destinations available",
  "tenant.quickJump.resultsCountOne": "1 destination available",
  "tenant.quickJump.hint.navigate": "Navigate",
  "tenant.quickJump.hint.select": "Open",
  "tenant.quickJump.hint.close": "Close",
  "tenant.quickJump.closeLabel": "Close quick jump",
} as const satisfies MessageDictionary;
